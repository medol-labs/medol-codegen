package <%= rootPackage %>.modelstreaminginference.runtime

import <%= rootPackage %>.modelstreaminginference.beginstreamreconnection.BeginStreamReconnectionCommand
import <%= rootPackage %>.modelstreaminginference.confirmstreamingsessionresumed.ConfirmStreamingSessionResumedCommand
import <%= rootPackage %>.modelstreaminginference.confirmstreamingsessionstarted.ConfirmStreamingSessionStartedCommand
import <%= rootPackage %>.modelstreaminginference.confirmstreamreconnected.ConfirmStreamReconnectedCommand
import <%= rootPackage %>.modelstreaminginference.domain.states.StreamingInferenceSessionStateEnum.*
import <%= rootPackage %>.modelstreaminginference.domain.types.*
import <%= rootPackage %>.modelstreaminginference.failstreamingsession.FailStreamingSessionCommand
import tech.medo.ai.runtime.worker.ExecutionControl
import tech.medo.ai.runtime.worker.RemoteDrain
import tech.medo.ai.runtime.api.StreamServingIdentity as Serving
<% if (servingIdentity) { -%>
import <%= rootPackage %>.modelstreaminginference.domain.types.StreamServingIdentity
<% } -%>
import tech.medo.ai.runtime.api.StreamScope

internal fun StreamServingIdentity.runtime() =
    Serving(servingWorkerId, servingWorkerEpoch, authorizationGeneration, executionGeneration)

// Re-read authoritative session, allocation and catalog together on route establishment.
@org.springframework.stereotype.Component
class StreamRouteInspection(private val inspection: StreamingInspection, private val rules: StreamSupervision) {
    fun scope(snapshot: StreamSessionSnapshot, serving: StreamServingIdentity?): StreamScope? {
        val created = snapshot.created
        val latest = snapshot.latest
        val execution = latest.execution ?: return null
        if (latest.state != Running || latest.evidence == null ||
            created.warmupRequired && !latest.evidence.warmupCompleted ||
            latest.sessionId != created.sessionId || latest.callerScope != created.callerScope ||
            latest.allocationId != execution.allocationId || latest.streamEpoch != execution.streamEpoch ||
            serving != null && serving.servingWorkerId != execution.workerId) return null
        val control = inspection.control(created.callerScope, created.sessionId) ?: return null
        val s = control.session
        if (s.sessionId != created.sessionId || s.requestId != created.requestId || s.sourceIdentity != created.sourceIdentity ||
            s.controlRevision != latest.controlRevision || s.execution != execution) return null
        try {
            // Entry nodes can verify shared control authorization. Only the owner can verify local delivery.
            if (s.currentState != Running || s.callerScope != created.callerScope || !rules.authorized(s) ||
                rules.timeout(s, control.lease, java.time.LocalDateTime.now(java.time.ZoneOffset.UTC)) != null) return null
            control.catalog.requireAllowed(s.bindingId)
            control.lease.verify(s.allocationId, s.streamEpoch, execution)
        } catch (_: IllegalArgumentException) { return null }
        return StreamScope(created.sessionId, created.callerScope, created.sourceIdentity.runtime(),
            execution.runtime(), serving?.runtime())
    }
}

class StreamWorkerExecution(
    private val snapshot: StreamSessionSnapshot, private val who: StreamExecutionIdentity,
    private val fence: StreamServingFence?, private val registry: StreamControlRegistry,
    private val plane: StreamDataPlane, private val remote: StreamRegistration,
    private val dispatch: (Any) -> Unit, private val prepared: (Long, Exception?) -> Unit,
    private val deliver: (StreamControlWindow, StreamPreview) -> Unit
) : ExecutionControl<StreamControlWindow, PreparedStream, StreamPreview> {
    private val c = snapshot.created
    private val id = c.sessionId
    private val latest = snapshot.latest
    private val revision = latest.controlRevision
    override val serving = fence?.identity?.runtime()
    override fun watch() = registry.watch(c.callerScope, id, serving = fence)
    override fun refresh(window: StreamControlWindow) = window.refresh()
    override fun current(window: StreamControlWindow) = window.current(id)?.session?.let {
        it.controlRevision == revision && it.currentState == latest.state
    } == true
    override fun closed(preview: StreamPreview) = preview.closed
    override fun reconnect() = dispatch(BeginStreamReconnectionCommand(id, revision, who))
    override fun publish(window: StreamControlWindow, preview: StreamPreview) {
        if (!preview.sealing && !preview.closed) deliver(window, preview)
    }
    override fun open(prepared: PreparedStream): StreamPreview {
        require(prepared.expectedRevision + 1 == revision && prepared.evidence == latest.evidence &&
            prepared.execution == latest.execution && latest.execution == who)
        return plane.open(prepared)
    }
    override fun prepare(window: StreamControlWindow, register: (RemoteDrain) -> Unit): PreparedStream {
        val start = System.nanoTime()
        return try {
            plane.prepare(id, who, c.callerScope, window, registerExecution = { handle ->
                register(remote.register(id, who, c.routeDigest, handle, c.processingMode))
            }).also { prepared(start, null) }
        } catch (ex: Exception) {
            prepared(start, ex)
            throw ex
        }
    }
    override fun failed() {
        val reason = if (latest.state != Starting && c.streamPolicy.recoveryMode == StreamRecoveryMode.RESUME)
            StreamingFailureReason.RECOVERY_FAILED else StreamingFailureReason.PROVIDER_FAILURE
        dispatch(FailStreamingSessionCommand(id, revision, reason, who))
    }
    override fun confirm(prepared: PreparedStream) {
        require(prepared.expectedRevision == revision && prepared.execution == who)
        dispatch(when (latest.state) {
            Starting -> ConfirmStreamingSessionStartedCommand(id, revision, who, prepared.evidence)
            Resuming -> ConfirmStreamingSessionResumedCommand(id, revision, who, prepared.evidence)
            Reconnecting -> ConfirmStreamReconnectedCommand(id, revision, who, prepared.evidence)
            else -> error("Unexpected preparation state")
        })
    }
}
