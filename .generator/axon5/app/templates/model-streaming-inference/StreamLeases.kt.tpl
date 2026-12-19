package <%= rootPackage %>.modelstreaminginference.runtime

import <%= rootPackage %>.modelstreaminginference.domain.types.*
import <%= rootPackage %>.modelstreaminginference.domain.states.StreamAllocationStateEnum
import <%= rootPackage %>.modelstreaminginference.domain.states.StreamingInferenceSessionStateEnum.*
import <%= rootPackage %>.modelstreaminginference.events.*
import <%= rootPackage %>.modelstreaminginference.expirestreamallocation.ExpireStreamAllocationCommand
import <%= rootPackage %>.modelstreaminginference.streamallocation.StreamAllocationState
import <%= rootPackage %>.modelstreaminginference.streaminginferencesession.StreamingInferenceSessionState
import <%= rootPackage %>.modelstreaminginference.infrastructure.secondary.persistence.streamallocationstatusreadmodel.StreamAllocationStatusReadModelEntity
import jakarta.persistence.EntityManager
import org.axonframework.eventsourcing.annotation.EventSourcingHandler
import org.axonframework.eventsourcing.annotation.reflection.EntityCreator
import org.axonframework.extension.spring.stereotype.EventSourced
import org.axonframework.messaging.commandhandling.gateway.CommandGateway
import org.springframework.scheduling.annotation.Scheduled
import org.springframework.stereotype.Component
import org.slf4j.LoggerFactory
import java.time.LocalDateTime
import java.time.ZoneOffset
import java.util.UUID

private fun now() = LocalDateTime.now(ZoneOffset.UTC)

// Session commands read the same allocation events as the allocator, without relying on a projection.
@EventSourced(idType = UUID::class, tagKey = "leaseSession")
class SessionLease @EntityCreator constructor() {
<% if (supervised) { -%>
    private var worker: UUID? = null
    internal fun servedBy(id: UUID) = worker == id
    private var epoch: Long? = null
    val recovery: StreamRecoveryCheckpoint? get() = checkpoint?.recovery
    final var checkpoint: StreamCheckpoint? = null
        private set
    final var activity: Pair<Long,LocalDateTime>? = null
        private set
    @EventSourcingHandler fun evolve(e: StreamCheckpointRecordedEvent) = apply { checkpoint = e.checkpoint }
    @EventSourcingHandler fun evolve(e: StreamingMetricsRecordedEvent) = apply {
        e.metrics.lastFrameAt?.let { frame ->
            val previous = activity
            if (previous == null || previous.first != e.metrics.streamEpoch || frame > previous.second)
                activity = e.metrics.streamEpoch to frame
        }
    }
    fun verify(id: UUID?, streamEpoch: Long?, execution: StreamExecutionIdentity?) {
        if (!active && execution == null) return
        requireActive(id)
        require(execution != null && execution.allocationId == id && execution.workerId == worker &&
            execution.allocationEpoch == epoch && execution.streamEpoch == streamEpoch) { "Stale stream execution" }
    }
<% } -%>
    private var allocation: UUID? = null
    private var active = false
    private var deadline: LocalDateTime? = null

    @EventSourcingHandler fun evolve(e: StreamAllocationRequestedEvent) = apply { allocation = e.allocationId }
    @EventSourcingHandler fun evolve(e: StreamAllocationGrantedEvent) = apply {
        deadline = e.leaseExpiresAt
<% if (supervised) { -%>
        worker = e.workerId
        epoch = e.allocationEpoch
<% } -%>
    }
    @EventSourcingHandler fun evolve(e: StreamAllocationActivatedEvent) = apply { active = e.allocationId == allocation }
    @EventSourcingHandler fun evolve(e: StreamLeaseRenewedEvent) = apply { deadline = e.leaseExpiresAt }
    @EventSourcingHandler fun evolve(e: StreamAllocationReleaseRequestedEvent) = apply { active = false }
    @EventSourcingHandler fun evolve(e: StreamAllocationExpiredEvent) = apply { active = false }
    @EventSourcingHandler fun evolve(e: StreamAllocationRejectedEvent) = clear(e.allocationId)
    @EventSourcingHandler fun evolve(e: StreamAllocationReleasedEvent) = clear(e.allocationId)
    @EventSourcingHandler fun evolve(e: StreamAllocationReclaimedEvent) = clear(e.allocationId)

    private fun clear(id: UUID) = apply {
        if (allocation == id) {
            allocation = null
            active = false
            deadline = null
        }
    }
<% if (managed) { -%>
    internal fun snapshot() = SessionLease().also {
        it.worker = worker
        it.epoch = epoch
        it.allocation = allocation
        it.active = active
        it.deadline = deadline
        it.activity = activity
        it.checkpoint = checkpoint
    }
<% } -%>
    fun requireActive(id: UUID?) {
        require(active && id != null && allocation == id && now() < requireNotNull(deadline)) { "No live stream allocation" }
    }
    fun requireCleared(id: UUID?) {
        require(allocation == null && !active) { "Allocation cleanup pending for $id" }
    }
}

object StreamLeaseRules {
    private val done = setOf(Stopped, Failed, Released)
    fun live(state: StreamAllocationState) = require(now() < requireNotNull(state.leaseExpiresAt)) { "Lease expired" }
    fun expired(state: StreamAllocationState) = require(now() >= requireNotNull(state.leaseExpiresAt)) { "Lease still live" }
    fun grant(session: StreamingInferenceSessionState, pool: String, deadline: LocalDateTime) {
        require(session.currentState == Allocating && pool.isNotBlank() && deadline > now())
    }
    fun reject(session: StreamingInferenceSessionState) {
        require(session.currentState in setOf(Allocating, Stopping, Stopped, Failed))
    }
    fun activate(session: StreamingInferenceSessionState, state: StreamAllocationState) {
        require(session.currentState == Allocating)
        live(state)
    }
    fun renew(session: StreamingInferenceSessionState, state: StreamAllocationState, deadline: LocalDateTime) {
        live(state)
        require(session.currentState !in done && session.currentState != Stopping)
        require(deadline > requireNotNull(state.leaseExpiresAt))
    }
    fun release(session: StreamingInferenceSessionState, state: StreamAllocationState) {
        require(session.currentState in setOf(Stopped, Failed))
        live(state)
    }

    // Append the failure atomically with the allocation outcome. Never reopen a stopped session.
    fun failure(session: StreamingInferenceSessionState, reason: StreamingFailureReason): List<Any> {
        if (session.currentState in done ||
            (reason == StreamingFailureReason.ALLOCATION_REJECTED && session.currentState == Stopping)) return emptyList()
        return listOf(StreamingSessionFailedEvent(requireNotNull(session.sessionId), requireNotNull(session.callerScope),
            Math.addExact(requireNotNull(session.controlRevision), 1L), reason<% if (supervised) { %>, now()<% } %>))
    }

    fun checkpoint(session: StreamingInferenceSessionState, state: StreamAllocationState, next: StreamCheckpoint) {
        live(state)
        require(session.currentState in setOf(Running, Pausing, Paused, Stopping))
        require(next.streamEpoch == session.streamEpoch && next.checkpointAt <= now())
        require(next.checkpointAt >= requireNotNull(session.createdAt))
        require(next.lastDeliveredSequence in 0..next.lastProcessedSequence && next.lastProcessedSequence <= next.lastAcceptedSequence)
<% if (supervised) { -%>
<% if (managed) { -%>
        state.checkpointRecordedAt?.let {
            require(now() >= it.plusSeconds(requireNotNull(session.streamPolicy).checkpointIntervalSeconds))
        }
<% } -%>
        if (session.streamPolicy?.recoveryMode == StreamRecoveryMode.RESUME) {
            require(next.recovery != null && next.lastProcessedSequence > 0 && next.lastAcceptedSequence == next.lastProcessedSequence)
            state.checkpoint?.let {
                require(next.lastProcessedSequence >= it.lastProcessedSequence && next.lastDeliveredSequence >= it.lastDeliveredSequence)
            }
        }
        next.recovery?.let {
            require(session.streamPolicy?.recoveryMode == StreamRecoveryMode.RESUME)
            require(it.modelVersion == session.modelVersion && it.streamEpoch == next.streamEpoch &&
                it.processedSequence == next.lastProcessedSequence && it.stateRef.isNotBlank() && it.stateDigest.isNotBlank())
        }
<% } -%>
        state.checkpoint?.let { progress(it, next) }
    }

    internal fun progress(prev: StreamCheckpoint, next: StreamCheckpoint) {
        require(next.checkpointAt > prev.checkpointAt && next.streamEpoch >= prev.streamEpoch)
        if (next.streamEpoch == prev.streamEpoch) {
            require(next.lastAcceptedSequence >= prev.lastAcceptedSequence &&
                next.lastProcessedSequence >= prev.lastProcessedSequence && next.lastDeliveredSequence >= prev.lastDeliveredSequence)
<% if (supervised) { -%>
            if (prev.recovery != null && next.lastProcessedSequence == prev.lastProcessedSequence &&
                next.lastDeliveredSequence == prev.lastDeliveredSequence) require(next.recovery == prev.recovery)
<% } -%>
        }
    }

    fun metrics(session: StreamingInferenceSessionState, state: StreamAllocationState, next: StreamMetricsWindow) = with(next) {
        live(state)
        require(session.currentState in setOf(Running, Pausing, Paused, Stopping))
        require(streamEpoch == session.streamEpoch && windowStartedAt >= requireNotNull(session.createdAt))
        require(windowStartedAt < windowEndedAt && windowEndedAt <= now())
        require(listOfNotNull(lastFrameAt, lastResultAt).all { it >= requireNotNull(session.createdAt) && it <= windowEndedAt })
<% if (managed) { -%>
        require(maxSequenceGap >= 0)
        state.metricsRecordedAt?.let {
            require(now() >= it.plusSeconds(requireNotNull(session.streamPolicy).metricsIntervalSeconds))
        }
<% } -%>
        state.metrics?.let { prev ->
            require(windowStartedAt >= prev.windowEndedAt && reconnectCount >= prev.reconnectCount)
            if (prev.streamEpoch == streamEpoch) {
                if (prev.lastFrameAt != null && lastFrameAt != null) require(lastFrameAt >= prev.lastFrameAt)
                if (prev.lastResultAt != null && lastResultAt != null) require(lastResultAt >= prev.lastResultAt)
            }
        }
        // In-flight frames may cross a window boundary, so output counts need not be bounded by this window's inputs.
        require(listOf(inputFrames,processedFrames,deliveredFrames,droppedFrames,expiredResults,rejectedResults,reconnectCount).all { it >= 0 })
        require(queueDepth in 0..requireNotNull(session.streamPolicy).maxBufferedFrames)
        require(inFlightFrames in 0..requireNotNull(session.maxInFlightFrames))
        require(listOfNotNull(inferenceP50Ms,inferenceP95Ms,endToEndP95Ms).all { it >= 0 })
        if (inferenceP50Ms != null && inferenceP95Ms != null) require(inferenceP50Ms <= inferenceP95Ms)
    }
}

// The operational scan only proposes expirations. The command checks authoritative time, state and revision.
@Component
class StreamLeaseTimeouts(private val em: EntityManager, private val gateway: CommandGateway) {
    private val log = LoggerFactory.getLogger(javaClass)

    @Scheduled(fixedDelayString = "\${medol.streaming.lease-scan-ms:5000}")
    fun scan() {
        val rows = em.createQuery("select a from StreamAllocationStatusReadModelEntity a " +
            "where a.state in :states and a.leaseExpiresAt <= :now order by a.leaseExpiresAt, a.allocationId",
            StreamAllocationStatusReadModelEntity::class.java)
            .setParameter("states", listOf(StreamAllocationStateEnum.Granted, StreamAllocationStateEnum.Active, StreamAllocationStateEnum.Releasing))
            .setParameter("now", now()).setMaxResults(100).resultList
        for (row in rows) {
            try {
                gateway.send(ExpireStreamAllocationCommand(requireNotNull(row.allocationId), requireNotNull(row.sessionId),
                    requireNotNull(row.workerId), requireNotNull(row.allocationEpoch), requireNotNull(row.leaseRevision))).resultMessage.join()
            } catch (ex: Exception) {
                log.warn("Stream lease expiry rejected or superseded for allocation {} ({})", row.allocationId, ex.javaClass.simpleName)
            }
        }
    }
}
