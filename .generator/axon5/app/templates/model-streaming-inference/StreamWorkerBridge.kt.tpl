package <%= rootPackage %>.modelstreaminginference.runtime

import org.axonframework.messaging.commandhandling.annotation.Command
import org.axonframework.messaging.commandhandling.annotation.CommandHandler
import org.axonframework.modelling.annotation.InjectEntity
import org.springframework.stereotype.Component
import <%= rootPackage %>.modelstreaminginference.activatestreamallocation.ActivateStreamAllocationCommand
import <%= rootPackage %>.modelstreaminginference.confirmsessionready.ConfirmSessionReadyCommand
import <%= rootPackage %>.modelstreaminginference.confirmsessionreleased.ConfirmSessionReleasedCommand
import <%= rootPackage %>.modelstreaminginference.confirmstreamallocationreleased.ConfirmStreamAllocationReleasedCommand
import <%= rootPackage %>.modelstreaminginference.confirmstreamingsessionpaused.ConfirmStreamingSessionPausedCommand
import <%= rootPackage %>.modelstreaminginference.confirmstreamingsessionstopped.ConfirmStreamingSessionStoppedCommand
import <%= rootPackage %>.modelstreaminginference.domain.types.*
import <%= rootPackage %>.modelstreaminginference.expirestreamallocation.ExpireStreamAllocationCommand
import <%= rootPackage %>.modelstreaminginference.grantstreamallocation.GrantStreamAllocationCommand
import <%= rootPackage %>.modelstreaminginference.reclaimstreamallocation.ReclaimStreamAllocationCommand
import <%= rootPackage %>.modelstreaminginference.rejectstreamallocation.RejectStreamAllocationCommand
import <%= rootPackage %>.modelstreaminginference.releasestreamallocation.ReleaseStreamAllocationCommand
import <%= rootPackage %>.modelstreaminginference.renewstreamlease.RenewStreamLeaseCommand
import <%= rootPackage %>.modelstreaminginference.streamallocation.StreamAllocationState
import tech.medo.ai.runtime.worker.WorkerAllocation
import tech.medo.ai.runtime.worker.WorkerAction
import tech.medo.ai.runtime.worker.WorkerReservation
import tech.medo.ai.runtime.worker.AllocationPhase
import tech.medo.ai.runtime.worker.SessionPhase
import java.util.UUID

@Command data class ReadWorkerAllocation(val id: UUID)

@Component
class WorkerAllocationQuery {
    @CommandHandler fun read(c: ReadWorkerAllocation, @InjectEntity(idProperty = "id") state: StreamAllocationState) = state
}

class StreamWorkerBridge(
    private val id: UUID, private val a: StreamAllocationState, private val snapshot: StreamSessionSnapshot,
    private val plane: StreamDataPlane, private val providers: List<StreamFrameProvider>,
    private val send: (Any) -> Unit, private val linked: () -> Boolean, private val permitted: () -> Boolean,
    private val owner: (UUID) -> Boolean, private val advance: (StreamExecutionIdentity) -> Unit
) : WorkerAllocation {
    private val c = snapshot.created
    private val v = snapshot.latest.controlRevision
    override val session = c.sessionId
    override val capacityScope = c.capacityScope
    override val requirement = c.resources.runtime()
    override val allocation = AllocationPhase.valueOf(requireNotNull(a.currentState).name)
    override val phase = SessionPhase.valueOf(snapshot.latest.state.name)
    override val expiresAt = a.leaseExpiresAt

    init {
        require(a.allocationId == id && snapshot.latest.allocationId == id && a.sessionId == session &&
            a.callerScope == c.callerScope && c.capacityScope == a.capacityScope && c.resources == a.resources)
    }

    override fun matches(reservation: WorkerReservation) = a.workerId == reservation.worker &&
        a.allocationEpoch == reservation.epoch && a.grant == reservation.grant.domain()
    override fun linked() = linked.invoke()
    override fun permitted() = permitted.invoke()
    override fun local(worker: UUID) = owner(worker)
    override fun supported() = providers.count { it.supports(c.providerKey, c.executionMode) } == 1
    private fun identity(r: WorkerReservation) = StreamExecutionIdentity(id, r.worker, r.epoch, snapshot.latest.streamEpoch)
    override fun execute(r: WorkerReservation) = advance(identity(r))
    override fun renew(r: WorkerReservation) = plane.renew(
        RenewStreamLeaseCommand(id, session, r.worker, r.epoch, requireNotNull(a.leaseRevision), r.until))

    override fun dispatch(action: WorkerAction, reservation: WorkerReservation?) {
        val r by lazy { requireNotNull(reservation) }
        send(when (action) {
            WorkerAction.GRANT -> GrantStreamAllocationCommand(id, session, r.worker, r.epoch,
                requirement.resourcePoolKey, r.grant.domain(), r.until)
            WorkerAction.INCOMPATIBLE_WORKER, WorkerAction.NO_CAPACITY, WorkerAction.ALLOCATION_TIMEOUT,
            WorkerAction.SESSION_CLOSED -> RejectStreamAllocationCommand(id, session, AllocationRejectionReason.valueOf(action.name))
            WorkerAction.STOP -> ConfirmStreamingSessionStoppedCommand(session, v, null)
            WorkerAction.STOP_ACTIVE -> ConfirmStreamingSessionStoppedCommand(session, v, identity(r))
            WorkerAction.RELEASE_SESSION -> ConfirmSessionReleasedCommand(session, v)
            WorkerAction.READY -> ConfirmSessionReadyCommand(session, v, id, identity(r))
            WorkerAction.PAUSE -> ConfirmStreamingSessionPausedCommand(session, v, identity(r))
            WorkerAction.RECLAIM -> ReclaimStreamAllocationCommand(id, session, r.worker, r.epoch)
            WorkerAction.EXPIRE -> ExpireStreamAllocationCommand(id, session, r.worker, r.epoch, requireNotNull(a.leaseRevision))
            WorkerAction.CONFIRM_RELEASE -> ConfirmStreamAllocationReleasedCommand(id, session, r.worker, r.epoch)
            WorkerAction.RELEASE -> ReleaseStreamAllocationCommand(id, session, r.worker, r.epoch)
            WorkerAction.ACTIVATE -> ActivateStreamAllocationCommand(id, session, r.worker, r.epoch)
        })
    }
}
