package <%= rootPackage %>.shared.infrastructure.configuration

import org.axonframework.messaging.eventhandling.processing.streaming.pooled.PooledStreamingEventProcessorModule
import org.slf4j.LoggerFactory
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty
import org.springframework.boot.context.properties.ConfigurationProperties
import org.springframework.boot.context.properties.EnableConfigurationProperties
import org.springframework.context.annotation.Bean
import org.springframework.context.annotation.Configuration
import java.time.Duration
import java.util.concurrent.ScheduledExecutorService
import java.util.concurrent.ScheduledThreadPoolExecutor
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger

@ConfigurationProperties("medol.axon.executors")
data class AxonExecutorSettings(
    val coordinatorThreads: Int = 4,
    val automationThreads: Int = 8,
    val projectionThreads: Int = 8,
    val runtimeThreads: Int = 4,
    val shutdownTimeout: Duration = Duration.ofSeconds(10)
) {
    init {
        require(listOf(coordinatorThreads, automationThreads, projectionThreads, runtimeThreads).all { it > 0 }) {
            "medol.axon.executors thread counts must be positive"
        }
        require(!shutdownTimeout.isNegative && !shutdownTimeout.isZero) {
            "medol.axon.executors.shutdown-timeout must be positive"
        }
    }
}

@Configuration(proxyBeanMethods = false)
@ConditionalOnProperty(prefix = "medol.axon.executors", name = ["enabled"], matchIfMissing = true)
@EnableConfigurationProperties(AxonExecutorSettings::class)
class AxonExecutionResources {
    @Bean(destroyMethod = "close")
    fun axonExecutorPools(settings: AxonExecutorSettings) = AxonExecutorPools(settings)

    // Spring's module customization also covers processors discovered without an explicit definition.
    @Bean
    fun sharedAxonExecutors(pools: AxonExecutorPools) =
        PooledStreamingEventProcessorModule.Customization { _, processor ->
            processor.coordinatorExecutor(pools.coordinator)
                .workerExecutor(pools.worker(processor.processorName()))
        }
}

// Axon shuts down both executors per module. Only the application context owns the pools.
private class BorrowedExecutor(delegate: ScheduledExecutorService) : ScheduledExecutorService by delegate {
    override fun shutdown() = Unit
    override fun shutdownNow(): MutableList<Runnable> = mutableListOf()
    override fun close() = Unit
}

class AxonExecutorPools(settings: AxonExecutorSettings) : AutoCloseable {
    private val timeout = settings.shutdownTimeout.toNanos()
    private val owned = mutableListOf<ScheduledThreadPoolExecutor>()
    val coordinator: ScheduledExecutorService = pool("coord", settings.coordinatorThreads)
    private val automation = pool("auto", settings.automationThreads)
    private val projection = pool("view", settings.projectionThreads)
    private val runtime = pool("runtime", settings.runtimeThreads)

    fun worker(name: String): ScheduledExecutorService = when {
        name.startsWith("readmodel-") -> projection
        name.startsWith("automation-") || name.startsWith("integration-") -> automation
        else -> runtime
    }

    private fun pool(role: String, size: Int): ScheduledExecutorService {
        val sequence = AtomicInteger()
        val executor = ScheduledThreadPoolExecutor(size) { task ->
            Thread(task, "axon-$role-${sequence.incrementAndGet()}").apply { isDaemon = false }
        }.apply {
            removeOnCancelPolicy = true
            setExecuteExistingDelayedTasksAfterShutdownPolicy(false)
            setContinueExistingPeriodicTasksAfterShutdownPolicy(false)
        }
        owned.add(executor)
        return BorrowedExecutor(executor)
    }

    // Spring destroys this bean after Axon's lifecycle stop. All pools share one drain deadline.
    override fun close() {
        val start = System.nanoTime()
        owned.forEach { it.shutdown() }
        try {
            for (pool in owned) {
                val remaining = timeout - (System.nanoTime() - start)
                if (remaining <= 0 || !pool.awaitTermination(remaining, TimeUnit.NANOSECONDS)) break
            }
        } catch (_: InterruptedException) {
            Thread.currentThread().interrupt()
        } finally {
            for (pool in owned.filterNot { it.isTerminated }) {
                val dropped = pool.shutdownNow()
                LoggerFactory.getLogger(javaClass).warn("Forced Axon executor shutdown, {} queued tasks removed", dropped.size)
            }
        }
    }
}
