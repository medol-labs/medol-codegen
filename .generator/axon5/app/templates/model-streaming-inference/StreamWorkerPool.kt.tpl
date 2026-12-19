package <%= rootPackage %>.modelstreaminginference.runtime

import <%= rootPackage %>.modelstreaminginference.domain.types.*
import tech.medo.ai.runtime.worker.WorkerPool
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

// Explicitly constructed by the application after its database and worker policy are ready.
open class StreamWorkerPool(source: DataSource, config: WorkerSettings) :
    StreamReservationVerifier, StreamReleaseVerifier, AutoCloseable {
    val resources = WorkerPool(source, config)
    val remote = StreamRegistration(resources)
    val worker get() = resources.worker

    override fun reserved(allocationId: UUID, workerId: UUID, epoch: Long, requirement: StreamResourceRequirement,
                          grant: StreamResourceGrant, until: LocalDateTime) =
        resources.reserved(allocationId, workerId, epoch, requirement.runtime(), grant.runtime(), until)

    override fun released(allocation: UUID, session: UUID, worker: UUID, epoch: Long, reservation: UUID) =
        resources.released(allocation, session, worker, epoch, reservation)

    override fun close() = resources.close()
}
