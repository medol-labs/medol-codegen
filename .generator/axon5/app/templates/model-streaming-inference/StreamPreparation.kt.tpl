package <%= rootPackage %>.modelstreaminginference.runtime

import <%= rootPackage %>.modelstreaminginference.domain.states.StreamingInferenceSessionStateEnum.*
import <%= rootPackage %>.modelstreaminginference.domain.types.*
import java.util.UUID
import java.util.concurrent.atomic.AtomicReference

// The provider must observe the loaded model, perform required warmup and restore state
// on this channel. Never construct evidence by copying the requested binding.
data class PreparedStreamChannel(val channel: StreamFrameChannel, val evidence: StreamExecutionEvidence)

internal class PreparationTarget(
    control: StreamControl, val execution: StreamExecutionIdentity, val caller: UUID,
    val source: StreamControlSource, val limits: StreamBufferLimits
) {
    val sessionId = requireNotNull(control.session.sessionId)
    val revision = requireNotNull(control.session.controlRevision)
    private val state = control.session.currentState
    private val binding = control.session.bindingId
    private val origin = control.session.sourceIdentity
    private val policy = control.session.streamPolicy
    val resumable = policy?.recoveryMode == StreamRecoveryMode.RESUME
    val restore = if (resumable && state != Starting) requireNotNull(control.lease.checkpoint).also {
        val state = requireNotNull(it.recovery)
        require(it.streamEpoch == execution.streamEpoch - 1 && state.streamEpoch == it.streamEpoch &&
            state.modelVersion == control.session.modelVersion && state.processedSequence == it.lastProcessedSequence &&
            it.lastProcessedSequence == it.lastAcceptedSequence && it.lastProcessedSequence > 0 &&
            it.lastDeliveredSequence in 0..it.lastProcessedSequence)
    } else null
    private val key = control.session.providerKey
    private val mode = control.session.executionMode
<% if (integrated) { -%>
    private val route = control.session.modelRoute
<% } -%>
    private val version = control.session.modelVersion
    private val schema = control.session.schemaDigest
    private val digest = control.session.routeDigest
    private val action = when (state) {
        Starting -> "ConfirmStreamingSessionStarted"
        Resuming -> "ConfirmStreamingSessionResumed"
        Reconnecting -> "ConfirmStreamReconnected"
        else -> error("Session is not preparing")
    }

    fun verify(v: StreamControl, rules: StreamSupervision, evidence: StreamExecutionEvidence?, running: Boolean = false) {
        val s = v.session
        require(s.sessionId == sessionId && s.callerScope == caller && s.bindingId == binding &&
            s.sourceIdentity == origin && s.streamPolicy == policy && s.providerKey == key &&
            s.modelVersion == version && s.schemaDigest == schema && s.routeDigest == digest &&
            s.executionMode == mode && <% if (integrated) { %>s.modelRoute == route && <% } %>s.correlationMode == StreamCorrelationMode.PER_FRAME)
        if (restore != null) require(v.lease.checkpoint == restore)
        v.catalog.requireAllowed(binding)
        if (running) {
            require(s.controlRevision == revision + 1 && s.execution == execution && s.evidence == evidence)
            rules.requireDelivery(s, v.lease, execution, caller, v.catalog)
        } else {
            require(s.currentState == state && s.controlRevision == revision)
            rules.check(s, v.lease, execution, evidence, action)
        }
    }
}

// Owned by the worker until open transfers the channel to StreamPreview. Use with use { ... }.
class PreparedStream internal constructor(internal val target: PreparationTarget, prepared: PreparedStreamChannel) : AutoCloseable {
    val sessionId = target.sessionId
    val expectedRevision = target.revision
    val execution = target.execution
    val evidence = prepared.evidence
    private val channel = AtomicReference<StreamFrameChannel?>(prepared.channel)
    internal fun take() = checkNotNull(channel.getAndSet(null)) { "Preparation already consumed" }
    override fun close() { channel.getAndSet(null)?.close() }
}
