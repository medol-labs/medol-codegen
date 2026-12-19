package <%= rootPackage %>.modelstreaminginference.runtime

import <%= rootPackage %>.modelstreaminginference.domain.types.*
import <%= rootPackage %>.modelstreaminginference.domain.states.StreamAllocationStateEnum
import <%= rootPackage %>.modelstreaminginference.domain.states.StreamingInferenceSessionStateEnum.*
import <%= rootPackage %>.modelstreaminginference.streaminginferencesession.StreamingInferenceSessionState
import <%= rootPackage %>.modelstreaminginference.failstreamingsession.*
import <%= rootPackage %>.modelstreaminginference.confirmsessionreleased.ConfirmSessionReleasedCommand
import <%= rootPackage %>.modelstreaminginference.rejectstreamallocation.RejectStreamAllocationCommand
import <%= rootPackage %>.modelstreaminginference.releasestreamallocation.ReleaseStreamAllocationCommand
import <%= rootPackage %>.modelstreaminginference.infrastructure.secondary.persistence.streamallocationstatusreadmodel.StreamAllocationStatusReadModelEntity
import <%= rootPackage %>.modelstreaminginference.infrastructure.secondary.persistence.streamingsessiondetailreadmodel.StreamingSessionDetailReadModelEntity
import jakarta.persistence.EntityManager
import org.axonframework.messaging.commandhandling.annotation.Command
import org.axonframework.messaging.commandhandling.annotation.CommandHandler
import org.axonframework.messaging.commandhandling.gateway.CommandGateway
import org.axonframework.messaging.eventhandling.gateway.EventAppender
import org.axonframework.modelling.annotation.InjectEntity
import org.springframework.scheduling.annotation.Scheduled
import org.springframework.stereotype.Component
import org.slf4j.LoggerFactory
import java.time.LocalDateTime
import java.time.ZoneOffset
import java.util.UUID

// Provider adapters verify the restored state against their own trusted store.
fun interface StreamRestorationVerifier {
    fun restored(sessionId: UUID, execution: StreamExecutionIdentity, checkpoint: StreamRecoveryCheckpoint): Boolean
}

@Component
class StreamSupervision(
    private val sources: List<StreamingSourceAuthorizer>,
    private val verifiers: List<StreamRestorationVerifier>
) {
    fun authorized(s: StreamingInferenceSessionState): Boolean {
        val pinned = s.sourceIdentity ?: return false
        return sources.singleOrNull()?.resolve(requireNotNull(s.callerScope), requireNotNull(s.streamId),
            requireNotNull(s.capabilityId), requireNotNull(s.inputFormat)) == pinned
    }

    fun timeout(s: StreamingInferenceSessionState, lease: SessionLease, now: LocalDateTime): StreamingFailureReason? {
        val entered = s.stateEnteredAt ?: requireNotNull(s.createdAt)
        val t = requireNotNull(s.streamPolicy).timeouts
        val (seconds, reason) = when (s.currentState) {
            Created, Allocating -> t.allocationTimeoutSeconds to StreamingFailureReason.ALLOCATION_TIMEOUT
            Ready -> t.readyTimeoutSeconds to StreamingFailureReason.READY_TIMEOUT
            Starting -> t.controlTimeoutSeconds to StreamingFailureReason.START_TIMEOUT
            Pausing, Resuming -> t.controlTimeoutSeconds to StreamingFailureReason.CONTROL_TIMEOUT
            Paused -> t.pauseTimeoutSeconds to StreamingFailureReason.PAUSE_TIMEOUT
            Reconnecting -> t.reconnectTimeoutSeconds to StreamingFailureReason.RECONNECT_TIMEOUT
            Stopping -> t.controlTimeoutSeconds to StreamingFailureReason.STOP_TIMEOUT
            Running -> t.idleTimeoutSeconds to StreamingFailureReason.IDLE_TIMEOUT
            else -> return null
        }
        val activity = lease.activity?.takeIf { s.currentState == Running && it.first == s.streamEpoch }?.second
        return reason.takeIf { now >= maxOf(entered, activity ?: entered).plusSeconds(seconds) }
    }

    fun requireCurrent(s: StreamingInferenceSessionState, lease: SessionLease) {
        require(timeout(s, lease, LocalDateTime.now(ZoneOffset.UTC)) == null) { "Streaming operation expired" }
        val pinned = requireNotNull(s.sourceIdentity)
        require(sources.singleOrNull()?.resolveServing(requireNotNull(s.callerScope), requireNotNull(s.streamId),
            requireNotNull(s.capabilityId), requireNotNull(s.inputFormat)) == pinned) { "Streaming worker authorization changed" }
    }

    // Called with current authoritative state for subscription and each result handoff.
    fun requireDelivery(s: StreamingInferenceSessionState, lease: SessionLease, execution: StreamExecutionIdentity, caller: UUID<% if (managed) { %>, catalog: StreamingCatalog<% } %>) {
<% if (managed) { -%>
        catalog.requireAllowed(s.bindingId)
<% } -%>
        require(s.currentState == Running && s.callerScope == caller)
        lease.requireActive(s.allocationId)
        lease.verify(s.allocationId, s.streamEpoch, execution)
        requireCurrent(s, lease)
    }

    // Invoked only after the normal decision has checked the source state and control revision.
    fun reconnect(s: StreamingInferenceSessionState, lease: SessionLease, accepted: List<Any>): List<Any> {
        val reason = when (requireNotNull(s.streamPolicy).recoveryMode) {
            StreamRecoveryMode.FAIL -> StreamingFailureReason.SOURCE_DISCONNECTED
            StreamRecoveryMode.RESUME -> if (lease.recovery?.streamEpoch != s.streamEpoch)
                StreamingFailureReason.RECOVERY_FAILED else return accepted
            StreamRecoveryMode.RESTART -> return accepted
        }
        return StreamLeaseRules.failure(s, reason)
    }

    fun check(s: StreamingInferenceSessionState, lease: SessionLease, execution: StreamExecutionIdentity?,
              evidence: StreamExecutionEvidence?, action: String) {
        require(timeout(s, lease, LocalDateTime.now(ZoneOffset.UTC)) == null) { "Streaming operation expired" }
        if (execution != null || action == "ConfirmStreamingSessionStopped")
            lease.verify(s.allocationId, s.streamEpoch, execution)
        if (action == "ConfirmStreamingSessionStopped") return
        require(authorized(s)) { "Streaming source authorization changed" }
        if (evidence == null) return
        require(evidence.actualModelVersion == s.modelVersion && evidence.actualSchemaDigest == s.schemaDigest &&
            evidence.routeDigest == s.routeDigest && (s.warmupRequired == false || evidence.warmupCompleted)) {
            "Execution does not match the frozen binding"
        }
        val continuing = action == "ConfirmStreamReconnected" || action == "ConfirmStreamingSessionResumed"
        if (continuing && s.processingMode == StreamProcessingMode.STATEFUL)
            require(s.streamPolicy?.recoveryMode != StreamRecoveryMode.FAIL)
        if (continuing && s.streamPolicy?.recoveryMode == StreamRecoveryMode.RESUME) {
            val saved = requireNotNull(lease.checkpoint)
            val cp = requireNotNull(saved.recovery)
            require(saved.streamEpoch == cp.streamEpoch && saved.lastAcceptedSequence == cp.processedSequence &&
                saved.lastProcessedSequence == cp.processedSequence && cp.processedSequence > 0 &&
                saved.lastDeliveredSequence in 0..cp.processedSequence)
            require(cp.streamEpoch == requireNotNull(s.streamEpoch) - 1 && cp.modelVersion == s.modelVersion &&
                evidence.restoredStateDigest == cp.stateDigest &&
                verifiers.count { it.restored(requireNotNull(s.sessionId), requireNotNull(execution), cp) } == 1)
        } else require(evidence.restoredStateDigest == null)
    }
}

@Command
data class InspectStreamingSession(val sessionId: UUID, val revision: Long)<% if (managed) { %> {
    val streamingCatalogKey: String get() = "catalog"
}<% } %>

@Component
class StreamingSessionTimeouts(
    private val em: EntityManager, private val gateway: CommandGateway,
    private val supervision: StreamSupervision, private val failures: FailStreamingSessionDecision
) {
    private val log = LoggerFactory.getLogger(javaClass)

    // Projection rows only nominate candidates. Always decide on freshly loaded event streams.
    @CommandHandler
    fun inspect(c: InspectStreamingSession,
<% if (managed) { -%>
                @InjectEntity(idProperty="streamingCatalogKey") catalog: StreamingCatalog,
<% } -%>
                @InjectEntity(idProperty="sessionId") session: StreamingInferenceSessionState,
                @InjectEntity(idProperty="sessionId") lease: SessionLease, appender: EventAppender): Boolean {
        if (session.controlRevision != c.revision || session.currentState == Released) return false
        val now = LocalDateTime.now(ZoneOffset.UTC)
        if (session.currentState in setOf(Stopped, Failed)) {
            val overdue = now >= requireNotNull(session.stateEnteredAt).plusSeconds(requireNotNull(session.streamPolicy).timeouts.cleanupTimeoutSeconds)
<% if (managed) { -%>
            if (overdue) log.warn("Stream session cleanup overdue for {}", c.sessionId)
            return true
<% } else { -%>
            return overdue
<% } -%>
        }
        val reason = <% if (managed) { %>if (catalog.isRevoked(session.bindingId)) StreamingFailureReason.BINDING_REVOKED
            else <% } %>supervision.timeout(session, lease, now)
            ?: if (session.currentState != Stopping && !supervision.authorized(session)) StreamingFailureReason.AUTHORIZATION_REVOKED else return false
        appender.append(failures.decide(FailStreamingSessionCommand(c.sessionId, c.revision, reason, null, now), session))
        return false
    }

    @Scheduled(fixedDelayString = "\${medol.streaming.session-scan-ms:5000}")
    fun scan() {
        var after: UUID? = null
        do {
            val query = em.createQuery("select s from StreamingSessionDetailReadModelEntity s where s.state <> :released " +
                (if (after == null) "" else "and s.sessionId > :after ") + "order by s.sessionId",
                StreamingSessionDetailReadModelEntity::class.java).setParameter("released", Released)
            if (after != null) query.setParameter("after", after)
            val rows = query.setMaxResults(100).resultList
            for (row in rows) {
                val id = requireNotNull(row.sessionId)
                after = id
                try {
                    val revision = requireNotNull(row.controlRevision)
                    if (gateway.send(InspectStreamingSession(id, revision)).resultMessage.join().payload() == true)
                        cleanup(id, revision, row.allocationId)
                } catch (ex: Exception) {
                    log.warn("Stream inspection failed or superseded for {} ({})", id, ex.javaClass.simpleName)
                }
            }
        } while (rows.size == 100)
    }

    private fun cleanup(id: UUID, revision: Long, allocation: UUID?) {
        val a = allocation?.let { em.find(StreamAllocationStatusReadModelEntity::class.java, it) }
        val command = when (a?.state) {
            StreamAllocationStateEnum.Requested ->
                RejectStreamAllocationCommand(requireNotNull(allocation), id, AllocationRejectionReason.SESSION_CLOSED)
            StreamAllocationStateEnum.Granted, StreamAllocationStateEnum.Active ->
                ReleaseStreamAllocationCommand(requireNotNull(allocation), id, requireNotNull(a.workerId), requireNotNull(a.allocationEpoch))
            StreamAllocationStateEnum.Releasing, StreamAllocationStateEnum.Expired -> {
<% if (!managed) { -%>
                log.warn("Physical stream cleanup overdue for {}", allocation)
<% } -%>
                return
            }
            else -> ConfirmSessionReleasedCommand(id, revision)
        }
        gateway.send(command).resultMessage.join()
    }
}
