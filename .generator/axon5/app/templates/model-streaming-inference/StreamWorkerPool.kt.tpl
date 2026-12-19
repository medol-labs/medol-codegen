package <%= rootPackage %>.modelstreaminginference.runtime

import <%= rootPackage %>.modelstreaminginference.domain.types.*
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty
import org.springframework.boot.context.event.ApplicationReadyEvent
import org.springframework.boot.sql.init.dependency.DependsOnDatabaseInitialization
import org.springframework.context.annotation.Bean
import org.springframework.context.annotation.Configuration
import org.springframework.context.event.ContextClosedEvent
import org.springframework.context.event.EventListener
import org.springframework.core.Ordered
import org.springframework.core.annotation.Order
import org.springframework.core.env.Environment
import tech.medo.ai.runtime.api.WorkerDirectory
import tech.medo.ai.runtime.worker.JdbcWorkerDirectory
import tech.medo.ai.runtime.worker.WorkerProcess
import tech.medo.ai.runtime.worker.WorkerPool
import java.net.URI
import java.time.Duration
import tech.medo.ai.runtime.worker.WorkerSettings
import tech.medo.ai.runtime.worker.StreamResourceRequirement as Demand
import tech.medo.ai.runtime.worker.StreamResourceGrant as Grant
import tech.medo.ai.runtime.api.StreamTerminationStatus as Outcome
import java.time.LocalDateTime
import java.util.UUID
import javax.sql.DataSource

internal fun StreamResourceRequirement.runtime() = Demand(resourceClass, resourcePoolKey, capacityUnits)
internal fun StreamResourceGrant.runtime() = Grant(capacityScope, reservationId, resourceClass, grantedCapacityUnits)
internal fun Grant.domain() = StreamResourceGrant(capacityScope, reservationId, resourceClass, grantedCapacityUnits)
internal fun StreamExecutionReference.runtime() = tech.medo.ai.runtime.api.StreamExecutionReference(
    executionId, remoteExecutionId, allocationEpoch)

class StreamRegistration(private val pool: WorkerPool) {
    fun unresolved(id: UUID) = pool.remote.unresolved(id)
    fun register(session: UUID, who: StreamExecutionIdentity, route: String, handle: StreamExecutionHandle,
                 mode: StreamProcessingMode? = null) = pool.remote.register(session, who.runtime(), route,
        object : tech.medo.ai.runtime.api.StreamExecutionHandle {
            override val reference get() = handle.reference.runtime()
            override fun drain() = Outcome.valueOf(handle.drain().name)
            override fun terminate() = Outcome.valueOf(handle.terminate().name)
            override fun inspectTermination() = Outcome.valueOf(handle.inspectTermination().name)
        }, mode?.let { tech.medo.ai.runtime.api.StreamProcessingMode.valueOf(it.name) })
}

// Entry-only applications enable discovery without supplying a local WorkerSettings bean.
@Configuration(proxyBeanMethods = false)
class StreamWorkerConfiguration {
    @Bean
    @DependsOnDatabaseInitialization
    @ConditionalOnProperty(name = ["medol.ai.worker.directory-enabled"], havingValue = "true")
    fun workerDirectory(source: DataSource, env: Environment): WorkerDirectory =
        JdbcWorkerDirectory(source, Duration.ofMillis(env.getProperty("medol.ai.worker.ttl-ms", Long::class.java, 6000L)))

    @Bean
    fun streamRouteResolver(directory: WorkerDirectory?, process: WorkerProcess?) =
        tech.medo.ai.runtime.worker.StreamRouteResolver(directory, process)

    @Bean(destroyMethod = "close")
    fun workerProcess(settings: WorkerSettings?, directory: WorkerDirectory?, env: Environment): WorkerProcess? {
        val endpoint = env.getProperty("medol.ai.worker.internal-endpoint")
        if (settings == null) {
            require(endpoint.isNullOrBlank()) { "An entry-only node cannot advertise an endpoint" }
            return null
        }
        return WorkerProcess(requireNotNull(settings.workerId), directory, endpoint?.let(URI::create),
            Duration.ofMillis(env.getProperty("medol.ai.worker.heartbeat-ms", Long::class.java, 2000L)))
    }
}

// Explicitly constructed by the application after its database and worker policy are ready.
open class StreamWorkerPool(source: DataSource, config: WorkerSettings,
    process: WorkerProcess = WorkerProcess(requireNotNull(config.workerId))) :
    StreamReservationVerifier, StreamReleaseVerifier, AutoCloseable {
    val resources = WorkerPool(source, config, process)

    @EventListener(ApplicationReadyEvent::class)
    @Order(Ordered.HIGHEST_PRECEDENCE)
    fun readyWorker() = resources.process.ready()

    @EventListener(ContextClosedEvent::class)
    @Order(Ordered.HIGHEST_PRECEDENCE)
    fun drainWorker() = resources.process.drain()

    val remote = StreamRegistration(resources)
    val worker get() = resources.worker

    override fun reserved(allocationId: UUID, workerId: UUID, epoch: Long, requirement: StreamResourceRequirement,
                          grant: StreamResourceGrant, until: LocalDateTime) =
        resources.reserved(allocationId, workerId, epoch, requirement.runtime(), grant.runtime(), until)

    override fun released(allocation: UUID, session: UUID, worker: UUID, epoch: Long, reservation: UUID) =
        resources.released(allocation, session, worker, epoch, reservation)

    override fun close() = resources.close()
}
