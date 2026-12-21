package <%= rootPackage %>.shared.infrastructure.configuration

import org.junit.jupiter.api.Assertions.*
import org.junit.jupiter.api.Test
import org.springframework.boot.test.context.runner.ApplicationContextRunner
import java.time.Duration
import java.util.concurrent.CountDownLatch
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.TimeUnit.SECONDS

class AxonExecutorPoolsTest {
    private val context = ApplicationContextRunner().withUserConfiguration(AxonExecutionResources::class.java)

    @Test
    fun sharingAndShutdownAreScopedToOneApplication() {
        lateinit var pools: AxonExecutorPools
        context.withPropertyValues("medol.axon.executors.automation-threads=1").run { app ->
            pools = app.getBean(AxonExecutorPools::class.java)
            assertEquals(1, app.getBean(AxonExecutorSettings::class.java).automationThreads)
            val auto = pools.worker("automation-first")
            val view = pools.worker("readmodel-a")
            val runtime = pools.worker("model-inference-queue")
            assertSame(auto, pools.worker("integration-second"))
            assertSame(view, pools.worker("readmodel-b"))
            assertSame(runtime, pools.worker("example.runtime"))
            assertEquals(4, setOf(auto, view, runtime, pools.coordinator).size)
            val started = CountDownLatch(1)
            val release = CountDownLatch(1)
            auto.submit { started.countDown(); release.await(5, SECONDS) }
            try {
                assertTrue(started.await(2, SECONDS))
                auto.shutdown()
                auto.shutdownNow()
                auto.close()
                pools.coordinator.shutdown()
                val next = pools.worker("automation-second").submit<String> { "alive" }
                for (pool in listOf(view, runtime, pools.coordinator)) {
                    assertEquals("ready", pool.schedule<String>({ "ready" }, 0, SECONDS).get(2, SECONDS))
                }
                assertFalse(next.isDone)
                release.countDown()
                assertEquals("alive", next.get(2, SECONDS))
            } finally {
                release.countDown()
            }
            pools.coordinator.schedule({}, 3600, SECONDS)
        }
        pools.close()
        for (pool in listOf(pools.coordinator, pools.worker("readmodel-x"), pools.worker("automation-x"), pools.worker("other"))) {
            assertTrue(pool.isTerminated)
            assertThrows(RejectedExecutionException::class.java) { pool.execute {} }
        }
    }

    @Test
    fun disabledAndInvalidSettings() {
        context.withPropertyValues("medol.axon.executors.enabled=false").run {
            assertTrue(it.getBeansOfType(AxonExecutorPools::class.java).isEmpty())
        }
        assertThrows(IllegalArgumentException::class.java) { AxonExecutorSettings(runtimeThreads = 0) }
        assertThrows(IllegalArgumentException::class.java) { AxonExecutorSettings(shutdownTimeout = Duration.ZERO) }
    }

    @Test
    fun drainTimeoutInterruptsBlockedWork() {
        val pools = AxonExecutorPools(AxonExecutorSettings(shutdownTimeout = Duration.ofMillis(100)))
        val started = CountDownLatch(1)
        val interrupted = CountDownLatch(1)
        pools.use {
            it.coordinator.execute {
                started.countDown()
                try {
                    CountDownLatch(1).await(10, SECONDS)
                } catch (_: InterruptedException) {
                    interrupted.countDown()
                }
            }
            assertTrue(started.await(2, SECONDS))
        }
        assertTrue(interrupted.await(2, SECONDS))
    }
}
