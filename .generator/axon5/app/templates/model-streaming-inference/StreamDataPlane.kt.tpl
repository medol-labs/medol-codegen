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
import java.util.concurrent.ConcurrentHashMap

@Component
class StreamDataPlane(
    private val rules: StreamSupervision, private val telemetry: StreamTelemetry,
    private val providers: List<StreamFrameProvider>, private val gateway: CommandGateway
) {
    private val progress = StreamProgress({ gateway.send(it).resultMessage }) {
        gateway.send(it).resultMessage.get(5, java.util.concurrent.TimeUnit.SECONDS).payload() as StreamAllocationState
    }

    fun renew(command: RenewStreamLeaseCommand) { progress.publish(command).join() }

    private val active = ConcurrentHashMap<UUID, StreamPreview>()
    @Volatile private var stopping = false

    fun prepare(sessionId: UUID, execution: StreamExecutionIdentity, caller: UUID, source: StreamControlSource,
                limits: StreamBufferLimits = StreamBufferLimits(),
                registerExecution: ((StreamExecutionHandle) -> Unit)? = null): PreparedStream {
        check(!stopping)
        val control = requireNotNull(source.current(sessionId))
        val s = control.session
        require(s.sessionId == sessionId)
        val target = PreparationTarget(control, execution, caller, source, limits)
        target.verify(control, rules, null)
        val provider = providers.single { it.supports(requireNotNull(s.providerKey), requireNotNull(s.executionMode)) }
        val preparing = if (registerExecution == null) control else control.copy(registerExecution = registerExecution)
        val prepared = provider.prepare(preparing, execution, limits)
        try {
            check(!stopping)
            if (target.resumable) {
                require(prepared.channel is RecoverableStreamChannel)
                require(prepared.evidence.restoredStateDigest == null)
                require(prepared.evidence.actualModelVersion == s.modelVersion &&
                    prepared.evidence.actualSchemaDigest == s.schemaDigest && prepared.evidence.routeDigest == s.routeDigest &&
                    (s.warmupRequired == false || prepared.evidence.warmupCompleted))
                target.verify(requireNotNull(source.current(sessionId)), rules, null)
            }
            val evidence = target.restore?.let { progress ->
                val actual = (prepared.channel as RecoverableStreamChannel).restore(progress)
                require(actual == progress.recovery)
                prepared.evidence.copy(restoredStateDigest = actual.stateDigest)
            } ?: prepared.evidence
            target.verify(requireNotNull(source.current(sessionId)), rules, evidence)
            return PreparedStream(target, prepared.copy(evidence = evidence))
        } catch (ex: Throwable) {
            prepared.channel.close()
            throw ex
        }
    }

    @Synchronized
    fun open(prepared: PreparedStream): StreamPreview = prepared.use {
        val t = it.target
        check(!stopping && !active.containsKey(t.sessionId))
        val control = requireNotNull(t.source.current(t.sessionId))
        t.verify(control, rules, it.evidence, running = true)
        launch(t.sessionId, control, t.source, t.limits, it.take())
    }

    // Only the trusted worker can open a channel. No frame command, projection or REST endpoint.
    @Synchronized
    fun open(sessionId: UUID, execution: StreamExecutionIdentity, caller: UUID, source: StreamControlSource,
             limits: StreamBufferLimits = StreamBufferLimits()): StreamPreview {
        check(!stopping && !active.containsKey(sessionId))
        val control = requireNotNull(source.current(sessionId))
        val s = control.session
        require(s.sessionId == sessionId && s.execution == execution && s.correlationMode == StreamCorrelationMode.PER_FRAME)
        require(s.processingMode != StreamProcessingMode.STATEFUL && s.streamPolicy?.recoveryMode != StreamRecoveryMode.RESUME)
        rules.requireDelivery(s,control.lease,execution,caller,control.catalog)
        val provider = providers.single { it.supports(requireNotNull(s.providerKey),requireNotNull(s.executionMode)) }
        return launch(sessionId, control, source, limits, provider.open(control,execution,limits))
    }

    private fun launch(sessionId: UUID, control: StreamControl, source: StreamControlSource,
                       limits: StreamBufferLimits, channel: StreamFrameChannel): StreamPreview {
        try {
            val preview = StreamPreview(control,source,channel,rules,telemetry,limits,Clock.systemUTC(),
                progress::publish, { active.remove(sessionId,it) })
            active[sessionId] = preview
            Thread.startVirtualThread { preview.runLoop() }
            return preview
        } catch (ex: Exception) {
            active.remove(sessionId)
            channel.close()
            throw ex
        }
    }

    @PreDestroy
    @Synchronized
    fun shutdown() {
        stopping = true
        active.values.toList().forEach { it.close() }
    }
}

private data class PendingFrame(val frame: StreamFrameEnvelope, val received: Instant, val original: StreamFrameEnvelope?) {
    val size = frame.payload.size.toLong() + (original?.payload?.size ?: 0)
}
private class Retained(val pair: StreamCapturePair, val until: Instant, var pin: StreamCapturePin? = null)

private data class Inference(
    val key: StreamFrameKey, val received: Instant, val started: Instant, val size: Long, val original: StreamFrameEnvelope?,
    val future: CompletableFuture<StreamFrameReply>
)
// Keep constant memory even if a slow control channel delays a window.
private class Latencies {
    private val samples = LongArray(512)
    private var next = 0
    private var used = 0
    fun record(ms: Long) {
        samples[next] = ms.coerceAtLeast(0)
        next = (next + 1) % samples.size
        used = minOf(used + 1,samples.size)
    }
    fun percentile(percent: Int): Long? = if (used == 0) null else
        samples.copyOf(used).sortedArray()[(used * percent - 1) / 100]
}

private class Counters(val start: Instant) {
    val inference = Latencies()
    val delivery = Latencies()
    var inputs = 0L
    var processed = 0L
    var delivered = 0L
    var dropped = 0L
    var expired = 0L
    var rejected = 0L
    var maxGap = 0L
}

private fun Instant.utc() = LocalDateTime.ofInstant(this,ZoneOffset.UTC)

class StreamPreview internal constructor(
    initial: StreamControl, private val source: StreamControlSource, private val channel: StreamFrameChannel,
    private val rules: StreamSupervision, private val telemetry: StreamTelemetry,
    private val limits: StreamBufferLimits, private val clock: Clock,
    private val publish: (Any) -> CompletableFuture<*>, private val detached: (StreamPreview) -> Unit
) : AutoCloseable {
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
    private val queue = ArrayDeque<PendingFrame>()
    private val pending = mutableListOf<Inference>()
    private var bytes = 0L
    private var queueBytes = 0L
    private var latest: StreamResultEnvelope? = null
    private var latestOriginal: StreamFrameEnvelope? = null
    private val retained = linkedMapOf<StreamFrameKey,Retained>()
    private var retainedBytes = 0L
    private val recovery = if (policy.recoveryMode == StreamRecoveryMode.RESUME)
        channel as RecoverableStreamChannel else null
    private val restored = initial.lease.checkpoint?.takeIf { recovery != null &&
        it.streamEpoch == execution.streamEpoch - 1 && it.recovery != null &&
        it.recovery.stateDigest == initial.session.evidence?.restoredStateDigest }
    val resumedAfter = restored?.lastProcessedSequence
    val resumedDelivery = restored?.lastDeliveredSequence
    val continuity = initial.session.continuity
    private var accepted = resumedAfter ?: 0L
    private var submitted: Long? = resumedAfter
    private var processed = accepted
    private var delivered = resumedDelivery ?: 0L
    private var boundary = restored?.recovery
    @Volatile var sealing = false
        private set

    @Synchronized fun sealForReconnect() {
        check(!closed && recovery != null && accepted > 0)
        sealing = true
    }

    // Do not invalidate a state object while its event append is unresolved.
    private fun pendingSnapshot() = recovery != null && checkpointAck?.let {
        !it.isDone || it.isCompletedExceptionally
    } == true

    private fun invalidate() {
        val previous = boundary ?: return
        try {
            requireNotNull(recovery).invalidate(previous)
            boundary = null
        } catch (ex: Exception) {
            fail(StreamingFailureReason.RECOVERY_FAILED)
            throw ex
        }
    }
    private var lastFrame: Instant? = null
    private var lastResult: Instant? = null
    private var nextDispatch = Instant.MIN
    private var nextControlCheck = Instant.MIN
    private var counters = Counters(clock.instant())
    private var lastCheckpoint = counters.start
    @Volatile private var metricsCommitted = counters.start
    @Volatile private var checkpointCommitted = counters.start
    private var metricsAck: CompletableFuture<*>? = null
    private var checkpointAck: CompletableFuture<*>? = null
    @Volatile var closed = false
        private set

    private fun live(): StreamControl {
        check(!closed)
        try {
            val c = requireNotNull(source.current(id))
            val s = c.session
            require(s.sessionId == id && s.controlRevision == revision && s.execution == execution &&
                s.bindingId == binding && s.sourceIdentity == origin && s.modelVersion == version &&
                s.routeDigest == route && s.schemaDigest == schema && s.streamPolicy == policy)
            rules.requireDelivery(s,c.lease,execution,caller,c.catalog)
            return c
        } catch (ex: Exception) {
            close()
            throw ex
        }
    }

    // BLOCK is a non-consuming retry signal. The producer retains ownership until ACCEPTED.
    @Synchronized
    fun offer(frame: StreamFrameEnvelope): FrameAdmission = offer(frame,null)

    // Pass the same envelope twice only when the model input itself is the original frame.
    @Synchronized
    fun offer(frame: StreamFrameEnvelope, original: StreamFrameEnvelope?): FrameAdmission {
        if (closed || sealing) return FrameAdmission.CLOSED
        val k = frame.key
        require(k.sessionId == id && k.execution == execution && k.source == origin && frame.format == input)
        require(frame.payload.size in 1..limits.maxFrameBytes)
        if (original != null) {
            require(original.key == k && original.format.isNotBlank() && original.payload.size in 1..limits.maxFrameBytes)
        }
        val control = live()
        if (k.sequence <= accepted) return FrameAdmission.OUT_OF_ORDER
        val now = clock.instant()
        require(!k.capturedAt.isAfter(now))
        if (stale(k,now)) {
            counters.inputs++
            counters.dropped++
            counters.maxGap = maxOf(counters.maxGap,1)
            if (!StreamContinuity.accepts(control.session,1)) {
                fail(StreamingFailureReason.CONTINUITY_LOST)
                return FrameAdmission.CLOSED
            }
            return FrameAdmission.STALE
        }
        if (pendingSnapshot()) return FrameAdmission.RETRY
        if (recovery != null && processed > 0 && checkpointDue(now) &&
            (queue.isNotEmpty() || pending.isNotEmpty() || latest != null)) return FrameAdmission.RETRY
        val size = frame.payload.size.toLong() + (original?.payload?.size ?: 0)
        require(size <= limits.maxPendingBytes)
        fun full() = queue.size >= policy.maxBufferedFrames || bytes + size > limits.maxPendingBytes
        if (policy.backpressurePolicy == StreamBackpressurePolicy.BLOCK && full()) return FrameAdmission.RETRY
        if (bytes - queueBytes + size > limits.maxPendingBytes) return FrameAdmission.RETRY
        if (submitted == null) submitted = k.sequence - 1
        if (accepted > 0 && !StreamContinuity.accepts(control.session,k.sequence - accepted - 1)) {
            fail(StreamingFailureReason.CONTINUITY_LOST)
            return FrameAdmission.CLOSED
        }
        invalidate()
        while (queue.isNotEmpty() && (policy.backpressurePolicy == StreamBackpressurePolicy.LATEST_ONLY || full())) {
            discard()
        }
        queue.addLast(PendingFrame(frame.copy(payload = frame.payload.copyOf()),now,original?.copy(payload = original.payload.copyOf())))
        bytes += size
        queueBytes += size
        accepted = k.sequence
        counters.inputs++
        lastFrame = now
        return FrameAdmission.ACCEPTED
    }

    private fun discard() {
        val size = queue.removeFirst().size
        bytes -= size
        queueBytes -= size
        counters.dropped++
        counters.maxGap = maxOf(counters.maxGap,1)
    }

    private fun stale(key: StreamFrameKey, now: Instant) =
        Duration.between(key.capturedAt, now).toMillis() >= policy.maxFrameAgeMs

    private fun gap(c: StreamControl, sequence: Long): Boolean {
        val missing = sequence - requireNotNull(submitted) - 1
        if (StreamContinuity.accepts(c.session,missing)) return true
        fail(StreamingFailureReason.CONTINUITY_LOST)
        return false
    }

    internal fun runLoop() {
        try {
            while (!closed) {
                advance()
                Thread.sleep(2)
            }
        } catch (_: InterruptedException) {
            Thread.currentThread().interrupt()
        } catch (_: Exception) {
            fail(StreamingFailureReason.PROVIDER_FAILURE)
        } finally { close() }
    }

    @Synchronized
    internal fun advance() {
        if (closed) return
        val now = clock.instant()
        if (now >= nextControlCheck) {
            live()
            nextControlCheck = now.plusMillis(100)
        }
        expireRetained(now)
        if (latest?.let { now >= it.expiresAt } == true) {
            latest = null
            latestOriginal = null
            counters.expired++
        }
        val iterator = pending.iterator()
        while (iterator.hasNext()) {
            val job = iterator.next()
            if (Duration.between(job.started,now).toMillis() >= limits.providerTimeoutMs) {
                fail(StreamingFailureReason.PROVIDER_FAILURE)
                return
            }
            if (!job.future.isDone) continue
            iterator.remove()
            bytes -= job.size
            val response = try { requireNotNull(job.future.join()) } catch (_: Exception) {
                fail(StreamingFailureReason.PROVIDER_FAILURE)
                return
            }
            complete(job,response,live())
            if (closed) return
        }
        if (queue.isNotEmpty() && pending.size < concurrency && now >= nextDispatch) {
            val control = live()
            while (queue.isNotEmpty() && stale(queue.first().frame.key,clock.instant())) {
                discard()
                if (!StreamContinuity.accepts(control.session,1)) {
                    fail(StreamingFailureReason.CONTINUITY_LOST)
                    return
                }
            }
            if (queue.isNotEmpty()) {
                val head = queue.first()
                val seq = head.frame.key.sequence
                if (!gap(control,seq)) return
                counters.maxGap = maxOf(counters.maxGap,seq - requireNotNull(submitted) - 1)
                queue.removeFirst()
                queueBytes -= head.size
                val start = clock.instant()
                val future = channel.submit(head.frame)
                pending.add(Inference(head.frame.key,head.received,start,head.size,head.original,future))
                submitted = seq
                nextDispatch = start.plusNanos((999_999_999L + policy.targetFramesPerSecond) / policy.targetFramesPerSecond)
            }
        }
        report(clock.instant())
    }

    private fun complete(job: Inference, reply: StreamFrameReply, c: StreamControl) {
        val now = clock.instant()
        if (reply.key != job.key || reply.actualModelVersion != version || reply.format != output ||
            reply.payload.size !in 1..limits.maxResultBytes) {
            counters.rejected++
            fail(StreamingFailureReason.PROVIDER_FAILURE)
            return
        }
        counters.processed++
        counters.inference.record(Duration.between(job.started,now).toMillis())
        val seq = reply.key.sequence
        if (seq <= processed) {
            counters.rejected++
            return
        }
        processed = seq
        val expires = job.key.capturedAt.plusMillis(policy.maxResultAgeMs)
        if (now >= expires) {
            counters.expired++
            return
        }
        if (latest != null) counters.rejected++
        latestOriginal = job.original
        latest = StreamResultEnvelope(reply.copy(payload = reply.payload.copyOf()),binding,route,schema,
            job.received,job.started,now,expires)
        signalResultChange()
        lastResult = now
        telemetry.sample(c.session,c.lease,c.catalog,execution,Duration.between(job.started,now).toMillis(),queue.size)
    }

    // Coalesced wake-up only. No payloads or callbacks on the inference thread.
    private val resultSignal = Object()
    private var resultRevision = 0L

    private fun signalResultChange() = synchronized(resultSignal) {
        resultRevision++
        resultSignal.notifyAll()
    }

    // Sample before reading. All viewers can observe the same change, even after take().
    // The caller must recheck authorization and visibility before publishing any bytes.
    fun awaitResultChange(viewer: UUID, observed: Long, timeoutMs: Long): Long {
        require(viewer == caller && timeoutMs in 0..1000)
        return synchronized(resultSignal) {
            if (!closed && timeoutMs > 0 && observed == resultRevision) resultSignal.wait(timeoutMs)
            resultRevision
        }
    }

    // Lets a viewer locate the matching frame in its own bounded display buffer.
    @Synchronized
    fun available(viewer: UUID): StreamFrameKey? {
        require(viewer == caller)
        if (closed) return null
        live()
        return latest?.takeIf { it.visibleFor(it.reply.key,clock.instant()) }?.reply?.key
    }

    // One replaceable output slot. A slow viewer never builds a backlog.
    @Synchronized
    fun take(viewer: UUID, displayed: StreamFrameKey): StreamResultEnvelope? {
        require(viewer == caller)
        if (closed) return null
        live()
        if (sealing || pendingSnapshot()) return null
        val result = latest ?: return null
        val now = clock.instant()
        if (!result.visibleFor(displayed,now)) return null
        invalidate()
        counters.delivery.record(Duration.between(displayed.capturedAt,now).toMillis())
        latest = null
        val original = latestOriginal
        latestOriginal = null
        if (original != null) retain(StreamCapturePair(original,result),now)
        delivered = displayed.sequence
        counters.delivered++
        return if (original == null) result else result.copy(reply = result.reply.copy(payload = result.reply.payload.copyOf()))
    }

    private fun expireRetained(now: Instant) {
        val it = retained.values.iterator()
        while (it.hasNext()) {
            val item = it.next()
            if (now >= (item.pin?.expiresAt ?: item.until)) {
                retainedBytes -= item.pair.size
                it.remove()
            }
        }
    }

    private fun retain(pair: StreamCapturePair, now: Instant) {
        if (pair.size > limits.maxRetainedBytes) return
        expireRetained(now)
        val it = retained.values.iterator()
        while (retained.size >= limits.maxRetainedFrames || retainedBytes > limits.maxRetainedBytes - pair.size) {
            if (!it.hasNext()) return // Do not evict a pin or block preview for a slow consumer.
            val item = it.next()
            if (item.pin != null) continue
            retainedBytes -= item.pair.size
            it.remove()
        }
        retained[pair.original.key] = Retained(pair,now.plusMillis(limits.selectionWindowMs))
        retainedBytes += pair.size
    }

    // Pin only a delivered pair. Neither a retry nor a read extends the deadline.
    @Synchronized
    fun pin(viewer: UUID, displayed: StreamFrameKey): StreamCapturePin? {
        require(viewer == caller)
        if (closed) return null
        live()
        val now = clock.instant()
        expireRetained(now)
        val item = retained[displayed] ?: return null
        return item.pin ?: StreamCapturePin(UUID.randomUUID(),displayed,now.plusMillis(limits.pinLifetimeMs))
            .also { item.pin = it }
    }

    @Synchronized
    fun readPinned(viewer: UUID, pin: StreamCapturePin): StreamCapturePair? {
        require(viewer == caller)
        if (closed) return null
        live()
        expireRetained(clock.instant())
        return retained[pin.key]?.takeIf { it.pin == pin }?.pair?.detached()
    }

    // Hashing and storage run outside the preview monitor. A rejected stage must remain private.
    fun stagePinned(viewer: UUID, pin: StreamCapturePin, sink: StreamCaptureSink): StreamStageReceipt {
        val pair = requireNotNull(readPinned(viewer,pin)) { "Expired or missing selection" }
        fun digest(bytes: ByteArray) = java.util.HexFormat.of().formatHex(
            java.security.MessageDigest.getInstance("SHA-256").digest(bytes))
        val sourceHash = digest(pair.original.payload)
        val resultHash = digest(pair.result.reply.payload)
        val receipt = sink.stage(pin.selectionId,pair)
        require(receipt.selectionId == pin.selectionId && receipt.key == pin.key &&
            receipt.sourceDigest == sourceHash && receipt.resultDigest == resultHash) { "Staged pair mismatch" }
        synchronized(this) {
            live()
            expireRetained(clock.instant())
            check(retained[pin.key]?.pin == pin) { "Selection expired while staging" }
        }
        return receipt
    }

    @Synchronized
    fun release(viewer: UUID, pin: StreamCapturePin) {
        require(viewer == caller)
        val item = retained[pin.key] ?: return
        if (item.pin != pin) return
        retained.remove(pin.key)
        retainedBytes -= item.pair.size
    }

    private fun checkpointDue(now: Instant) = checkpointAck?.isDone != false &&
        (sealing && checkpointAck == null && restored == null ||
            now >= maxOf(lastCheckpoint,checkpointCommitted).plusSeconds(policy.checkpointIntervalSeconds))

    private fun report(now: Instant) {
        if (recovery != null && checkpointAck?.isCompletedExceptionally == true) {
            fail(StreamingFailureReason.RECOVERY_FAILED)
            return
        }
        if (metricsAck?.isCompletedExceptionally == true || checkpointAck?.isCompletedExceptionally == true) {
            // A rejected control update can mean that ownership or the source has changed.
            close()
            return
        }
        if (metricsAck?.isDone != false && now >= metricsCommitted.plusSeconds(policy.metricsIntervalSeconds)) {
            val c = live()
            val w = counters
            val metrics = StreamMetricsWindow(execution.streamEpoch,w.start.utc(),now.utc(),w.inputs,w.processed,
                w.delivered,w.dropped,w.expired,w.rejected,queue.size,pending.size,
                w.inference.percentile(50),w.inference.percentile(95),w.delivery.percentile(95),
                c.reconnectCount,lastFrame?.utc(),lastResult?.utc(),w.maxGap)
            metricsAck = publish(RecordStreamingMetricsCommand(execution.allocationId,id,execution.workerId,
                execution.allocationEpoch,metrics)).thenRun { metricsCommitted = clock.instant() }
            counters = Counters(now)
        }
        if (recovery != null) {
            if (queue.isNotEmpty() || pending.isNotEmpty()) return
            // Let a visible result advance the delivery cursor before freezing the snapshot.
            if (!sealing && latest != null) return
            if (accepted != processed) {
                if (sealing) fail(StreamingFailureReason.RECOVERY_FAILED)
                return
            }
            if (boundary?.streamEpoch == execution.streamEpoch) {
                if (sealing && checkpointAck?.isDone == true) close()
                return
            }
        }
        if (processed > 0 && checkpointDue(now)) {
            live()
            lastCheckpoint = now
            val progress = StreamCheckpoint(execution.streamEpoch,accepted,processed,delivered,now.utc(),null)
            try {
                boundary = recovery?.snapshot(progress)?.also {
                    require(it.streamEpoch == execution.streamEpoch && it.processedSequence == processed &&
                        it.modelVersion == version && it.stateRef.isNotBlank() && it.stateDigest.isNotBlank())
                }
            } catch (_: Exception) {
                fail(StreamingFailureReason.RECOVERY_FAILED)
                return
            }
            val checkpoint = progress.copy(recovery = boundary)
            checkpointAck = publish(RecordStreamCheckpointCommand(execution.allocationId,id,execution.workerId,
                execution.allocationEpoch,checkpoint)).thenRun { checkpointCommitted = clock.instant() }
        }
    }

    @Synchronized
    private fun fail(reason: StreamingFailureReason) {
        if (closed) return
        try { publish(FailStreamingSessionCommand(id,revision,reason,execution)) } finally { close() }
    }

    @Synchronized
    override fun close() {
        if (closed) return
        closed = true
        signalResultChange()
        queue.clear()
        latest = null
        latestOriginal = null
        retained.clear()
        retainedBytes = 0L
        pending.forEach { it.future.cancel(true) }
        pending.clear()
        try { channel.close() } finally { detached(this) }
    }
}
