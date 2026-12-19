package <%= rootPackage %>.modelstreaminginference.runtime

import <%= rootPackage %>.modelstreaminginference.domain.types.*
import <%= rootPackage %>.modelstreaminginference.failstreamingsession.FailStreamingSessionCommand
import <%= rootPackage %>.modelstreaminginference.recordstreamcheckpoint.RecordStreamCheckpointCommand
import <%= rootPackage %>.modelstreaminginference.recordstreamingmetrics.RecordStreamingMetricsCommand
import <%= rootPackage %>.modelstreaminginference.renewstreamlease.RenewStreamLeaseCommand
import <%= rootPackage %>.modelstreaminginference.streamallocation.StreamAllocationState
import jakarta.annotation.PreDestroy
import org.axonframework.messaging.commandhandling.gateway.CommandGateway
import org.springframework.stereotype.Component
import java.time.*
import java.util.UUID
import java.util.concurrent.CompletableFuture
import tech.medo.ai.runtime.api.StreamFrameChannel as RuntimeChannel
import tech.medo.ai.runtime.api.StreamOutcome
import tech.medo.ai.runtime.api.StreamScope
import tech.medo.ai.runtime.core.streaming.PreviewBinding
import tech.medo.ai.runtime.core.streaming.StreamRegistry
import tech.medo.ai.runtime.core.streaming.StreamPreview as RuntimePreview

@Component
class StreamDataPlane(
    private val rules: StreamSupervision, private val telemetry: StreamTelemetry,
    private val providers: List<StreamFrameProvider>, private val gateway: CommandGateway
) {
    private val progress = StreamProgress({ gateway.send(it).resultMessage }) {
        gateway.send(it).resultMessage.get(5, java.util.concurrent.TimeUnit.SECONDS).payload() as StreamAllocationState
    }

    fun renew(command: RenewStreamLeaseCommand) { progress.publish(command).join() }

    private val registry = StreamRegistry<StreamPreview>()

    fun prepare(sessionId: UUID, execution: StreamExecutionIdentity, caller: UUID, source: StreamControlSource,
                limits: StreamBufferLimits = StreamBufferLimits(),
                registerExecution: ((StreamExecutionHandle) -> Unit)? = null): PreparedStream {
        registry.checkAvailable(sessionId)
        val control = requireNotNull(source.current(sessionId))
        val s = control.session
        require(s.sessionId == sessionId)
        val target = PreparationTarget(control, execution, caller, source, limits)
        val ready = target.warmup.prepare({
            val provider = providers.single { it.supports(requireNotNull(s.providerKey), requireNotNull(s.executionMode)) }
            val preparing = if (registerExecution == null) control else control.copy(registerExecution = registerExecution)
            val prepared = provider.prepare(preparing, execution, limits)
            tech.medo.ai.runtime.api.PreparedStreamChannel(prepared.channel.runtime(limits), prepared.evidence.runtime())
        }) { evidence ->
            registry.checkAvailable(sessionId)
            target.verify(requireNotNull(source.current(sessionId)), rules, evidence?.domain())
        }
        return PreparedStream(target, ready)
    }

    fun open(prepared: PreparedStream): StreamPreview = prepared.use {
        val t = it.target
        val control = requireNotNull(t.source.current(t.sessionId))
        t.verify(control, rules, it.evidence, running = true)
        launch(t.sessionId, control, t.source, t.limits, it::take)
    }

    // Only the trusted worker can open a channel. No frame command, projection or REST endpoint.
    fun open(sessionId: UUID, execution: StreamExecutionIdentity, caller: UUID, source: StreamControlSource,
             limits: StreamBufferLimits = StreamBufferLimits()): StreamPreview {
        registry.checkAvailable(sessionId)
        val control = requireNotNull(source.current(sessionId))
        val s = control.session
        require(s.sessionId == sessionId && s.execution == execution && s.correlationMode == StreamCorrelationMode.PER_FRAME)
        require(s.processingMode != StreamProcessingMode.STATEFUL && s.streamPolicy?.recoveryMode != StreamRecoveryMode.RESUME)
        rules.requireDelivery(s,control.lease,execution,caller,control.catalog)
        val provider = providers.single { it.supports(requireNotNull(s.providerKey),requireNotNull(s.executionMode)) }
        return launch(sessionId, control, source, limits) { provider.open(control,execution,limits).runtime(limits) }
    }

    private fun launch(sessionId: UUID, control: StreamControl, source: StreamControlSource,
                       limits: StreamBufferLimits, connect: () -> RuntimeChannel) =
        registry.launch(sessionId, connect, { channel, remove ->
            StreamPreview(control, source, channel, rules, telemetry, limits, Clock.systemUTC(), progress::publish, remove)
        }, StreamPreview::runLoop)

    @PreDestroy fun shutdown() = registry.close()
}

class StreamPreview internal constructor(
    initial: StreamControl, private val source: StreamControlSource, channel: RuntimeChannel,
    private val rules: StreamSupervision, private val telemetry: StreamTelemetry,
    private val limits: StreamBufferLimits, clock: Clock,
    private val publish: (Any) -> CompletableFuture<*>, detached: (StreamPreview) -> Unit
) : AutoCloseable {
    internal constructor(initial: StreamControl, source: StreamControlSource, channel: StreamFrameChannel,
                         rules: StreamSupervision, telemetry: StreamTelemetry, limits: StreamBufferLimits, clock: Clock,
                         publish: (Any) -> CompletableFuture<*>, detached: (StreamPreview) -> Unit) :
        this(initial, source, channel.runtime(limits), rules, telemetry, limits, clock, publish, detached)

    private val id = requireNotNull(initial.session.sessionId)
    private val execution = requireNotNull(initial.session.execution)
    private val caller = requireNotNull(initial.session.callerScope)
    private val origin = requireNotNull(initial.session.sourceIdentity)
    private val binding = requireNotNull(initial.session.bindingId)
    private val revision = requireNotNull(initial.session.controlRevision)
    private val version = requireNotNull(initial.session.modelVersion)
    private val route = requireNotNull(initial.session.routeDigest)
    private val schema = requireNotNull(initial.session.schemaDigest)
    private val input = requireNotNull(initial.session.inputFormat)
    private val output = requireNotNull(initial.session.outputFormat)
    private val policy = requireNotNull(initial.session.streamPolicy)
    private val concurrency = requireNotNull(initial.session.maxInFlightFrames)
    val continuity = initial.session.continuity
    private val scope = StreamScope(id, caller, origin.runtime(), execution.runtime(), null)
    private val frozen = PreviewBinding(scope, binding, version, route, schema, input, output,
        with(policy) {
            tech.medo.ai.runtime.api.StreamPolicy(targetFramesPerSecond, maxBufferedFrames, maxFrameAgeMs,
                maxResultAgeMs, tech.medo.ai.runtime.api.StreamBackpressurePolicy.valueOf(backpressurePolicy.name),
                tech.medo.ai.runtime.api.StreamRecoveryMode.valueOf(recoveryMode.name), maxGapFrames,
                checkpointIntervalSeconds, metricsIntervalSeconds)
        }, concurrency, initial.session.allowsFrameSkipping == true,
        tech.medo.ai.runtime.api.StreamContinuityRequirement.valueOf(requireNotNull(continuity).name),
        initial.session.evidence?.restoredStateDigest, initial.lease.checkpoint?.runtime())

    private fun current(): StreamControl {
        val c = requireNotNull(source.current(id))
        val s = c.session
        require(s.sessionId == id && s.controlRevision == revision && s.execution == execution &&
            s.bindingId == binding && s.sourceIdentity == origin && s.modelVersion == version &&
            s.routeDigest == route && s.schemaDigest == schema && s.streamPolicy == policy &&
            s.inputFormat == input && s.outputFormat == output && s.continuity == continuity &&
            (s.allowsFrameSkipping == true) == frozen.allowsFrameSkipping && s.maxInFlightFrames == concurrency)
        rules.requireDelivery(s,c.lease,execution,caller,c.catalog)
        return c
    }

    private val preview = RuntimePreview(frozen, channel, limits, clock, { current().reconnectCount },
        { latency, depth ->
            val c = current()
            telemetry.sample(c.session, c.lease, c.catalog, execution, latency, depth)
        }, { update ->
            when (update) {
                is StreamOutcome.Checkpoint -> publish(RecordStreamCheckpointCommand(execution.allocationId, id,
                    execution.workerId, execution.allocationEpoch, update.progress.domain()))
                is StreamOutcome.Metrics -> publish(RecordStreamingMetricsCommand(execution.allocationId, id,
                    execution.workerId, execution.allocationEpoch, update.window.domain()))
                else -> error("Unsupported stream progress")
            }
        }, { reason -> publish(FailStreamingSessionCommand(id, revision, StreamingFailureReason.valueOf(reason.name), execution)) },
        { detached(this) })

    val resumedAfter get() = preview.resumedAfter
    val resumedDelivery get() = preview.resumedDelivery
    val sealing get() = preview.sealing
    val closed get() = preview.closed
    fun sealForReconnect() = preview.sealForReconnect()
    internal fun runLoop() = preview.runLoop()
    internal fun advance() = preview.advance()
    fun offer(frame: StreamFrameEnvelope) = offer(frame, null)
    fun offer(frame: StreamFrameEnvelope, original: StreamFrameEnvelope?): FrameAdmission {
        if (closed || sealing) return FrameAdmission.CLOSED
        require(frame.payload.size in 1..limits.maxFrameBytes)
        if (original != null) require(original.payload.size in 1..limits.maxFrameBytes)
        val input = frame.runtime()
        return preview.offer(input, if (original === frame) input else original?.runtime())
    }
    fun awaitResultChange(viewer: UUID, observed: Long, timeoutMs: Long) =
        preview.awaitResultChange(viewer, observed, timeoutMs)
    fun available(viewer: UUID) = preview.available(viewer)?.domain()
    fun take(viewer: UUID, displayed: StreamFrameKey) = preview.take(viewer, displayed.runtime())?.domain()
    fun pin(viewer: UUID, displayed: StreamFrameKey) = preview.pin(viewer, displayed.runtime())?.domain()
    fun readPinned(viewer: UUID, pin: StreamCapturePin) = preview.readPinned(viewer, pin.runtime())?.domain()
    fun stagePinned(viewer: UUID, pin: StreamCapturePin, sink: StreamCaptureSink) =
        preview.stagePinned(viewer, pin.runtime()) { selection, pair -> sink.stage(selection, pair.domain()).runtime() }.domain()
    fun release(viewer: UUID, pin: StreamCapturePin) = preview.release(viewer, pin.runtime())
    override fun close() = preview.close()
}
