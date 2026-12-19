package <%= rootPackage %>.modelstreaminginference.runtime

import <%= rootPackage %>.modelstreaminginference.domain.types.*
import <%= rootPackage %>.modelstreaminginference.domain.states.StreamingInferenceSessionStateEnum.*
import <%= rootPackage %>.modelstreaminginference.events.*
import <%= rootPackage %>.modelstreaminginference.failstreamingsession.*
import <%= rootPackage %>.modelstreaminginference.grantstreamallocation.GrantStreamAllocationCommand
import <%= rootPackage %>.modelstreaminginference.streaminginferencesession.StreamingInferenceSessionState
import org.axonframework.eventsourcing.annotation.EventSourcingHandler
import org.axonframework.eventsourcing.annotation.reflection.EntityCreator
import org.axonframework.extension.spring.stereotype.EventSourced
import org.springframework.stereotype.Component
import java.time.LocalDateTime
import java.time.ZoneOffset
import java.util.UUID

// The allocator is authoritative across deployments and task classes. Verification must be read-only.
fun interface StreamReservationVerifier {
    fun reserved(allocationId: UUID, workerId: UUID, epoch: Long, requirement: StreamResourceRequirement,
                 grant: StreamResourceGrant, until: LocalDateTime): Boolean
}

// The allocator seals a reservation against new execution before this read-only check.
fun interface StreamReleaseVerifier {
    fun released(allocation: UUID, session: UUID, worker: UUID, epoch: Long, reservation: UUID): Boolean
}

// Only physical release or reclamation returns capacity. Never count telemetry or renewals.
@EventSourced(idType = String::class, tagKey = "streamCapacity")
class StreamCapacity @EntityCreator constructor() {
    private val held = mutableMapOf<UUID, StreamResourceGrant>()
    @EventSourcingHandler fun evolve(e: StreamAllocationGrantedEvent) = apply { held[e.allocationId] = e.grant }
    @EventSourcingHandler fun evolve(e: StreamAllocationReleasedEvent) = apply { held.remove(e.allocationId) }
    @EventSourcingHandler fun evolve(e: StreamAllocationReclaimedEvent) = apply { held.remove(e.allocationId) }

    fun check(grant: StreamResourceGrant, limit: Int?) {
        require(held.values.none { it.reservationId == grant.reservationId }) { "Reservation already held" }
        if (limit != null) require(held.values.count { it.capacityScope == grant.capacityScope } < limit) {
            "Concurrent stream limit reached"
        }
    }
}

// Per-frame samples go to observability adapters, never to the command gateway or event store.
fun interface StreamTelemetrySink {
    fun record(sessionId: UUID, execution: StreamExecutionIdentity, latencyMs: Long, queueDepth: Int)
}

@Component
class StreamTelemetry(private val sinks: List<StreamTelemetrySink>) {
    // A worker calls this with its current lease. It never appends events or extends idle deadlines.
    fun sample(s: StreamingInferenceSessionState, lease: SessionLease, catalog: StreamingCatalog,
               execution: StreamExecutionIdentity, latencyMs: Long, queueDepth: Int) {
        require(s.currentState == Running && latencyMs >= 0 && queueDepth in 0..requireNotNull(s.streamPolicy).maxBufferedFrames)
        catalog.requireAllowed(s.bindingId)
        lease.verify(s.allocationId,s.streamEpoch,execution)
        val sessionId = requireNotNull(s.sessionId)
        sinks.forEach { it.record(sessionId,execution,latencyMs,queueDepth) }
    }
}

@Component
class StreamResources(
    val supervision: StreamSupervision,
    private val reservations: List<StreamReservationVerifier>,
    private val failures: FailStreamingSessionDecision,
    private val releases: List<StreamReleaseVerifier> = emptyList()
) {
    fun verifyRelease(state: <%= rootPackage %>.modelstreaminginference.streamallocation.StreamAllocationState,
                      worker: UUID, epoch: Long) {
        require(state.workerId == worker && state.allocationEpoch == epoch)
        require(releases.singleOrNull()?.released(requireNotNull(state.allocationId), requireNotNull(state.sessionId),
            worker, epoch, requireNotNull(state.grant).reservationId) == true) { "Physical release unconfirmed" }
    }

    fun grant(s: StreamingInferenceSessionState, capacity: StreamCapacity, c: GrantStreamAllocationCommand) {
        require(c.resourcePoolKey == s.streamPolicy?.resources?.resourcePoolKey)
        capacity.check(c.grant, <% if (integrated) { %>s.modelRoute?.maxConcurrentStreams<% } else { %>null<% } %>)
        verify(s,c.grant,c.workerId,c.allocationEpoch,c.leaseExpiresAt)
    }

    fun verify(s: StreamingInferenceSessionState, grant: StreamResourceGrant, worker: UUID, epoch: Long, until: LocalDateTime) {
        val requirement = requireNotNull(s.streamPolicy).resources
        val scope = requireNotNull(s.capacityScope)
        require(grant.capacityScope == scope && grant.resourceClass == requirement.resourceClass &&
            grant.grantedCapacityUnits >= requirement.capacityUnits)
        require(reservations.singleOrNull()?.reserved(requireNotNull(s.allocationId),worker,epoch,requirement,grant,until) == true) {
            "Allocator reservation not verified"
        }
    }

    fun fail(s: StreamingInferenceSessionState, reason: StreamingFailureReason): List<Any> {
        if (s.currentState in setOf(Stopped, Failed, Released) ||
            (s.currentState == Stopping && reason == StreamingFailureReason.ALLOCATION_REJECTED)) return emptyList()
        val cmd = FailStreamingSessionCommand(requireNotNull(s.sessionId),requireNotNull(s.controlRevision),
            reason,null,LocalDateTime.now(ZoneOffset.UTC))
        return failures.decide(cmd,s)
    }

    // The frame ingress must check the gap before inference. The durable window is a second check.
    fun checkContinuity(s: StreamingInferenceSessionState, window: StreamMetricsWindow): List<Any> {
        val lost = window.maxSequenceGap
        require(window.droppedFrames == 0L || lost > 0L) { "Missing sequence gap for dropped frames" }
        return if (StreamContinuity.accepts(s,lost)) emptyList() else fail(s,StreamingFailureReason.CONTINUITY_LOST)
    }
}

object StreamContinuity {
    fun accepts(s: StreamingInferenceSessionState, missingFrames: Long): Boolean {
        require(missingFrames >= 0)
        if (missingFrames == 0L) return true
        if (s.allowsFrameSkipping != true) return false
        return when (requireNotNull(s.continuity)) {
            StreamContinuityRequirement.INDEPENDENT -> true
            StreamContinuityRequirement.GAP_TOLERANT -> missingFrames <= requireNotNull(s.streamPolicy).maxGapFrames
            StreamContinuityRequirement.CONTIGUOUS -> false
        }
    }
}
