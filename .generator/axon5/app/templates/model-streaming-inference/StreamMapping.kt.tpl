package <%= rootPackage %>.modelstreaminginference.runtime

import <%= rootPackage %>.modelstreaminginference.domain.types.*
import java.time.Instant
import java.time.LocalDateTime
import java.time.ZoneOffset
import java.util.concurrent.CompletableFuture
import tech.medo.ai.runtime.api.Payload
import tech.medo.ai.runtime.api.StreamSourceIdentity as RSourceIdentity
import tech.medo.ai.runtime.api.StreamExecutionIdentity as RExecutionIdentity
import tech.medo.ai.runtime.api.StreamExecutionEvidence as RExecutionEvidence
import tech.medo.ai.runtime.api.StreamRecoveryCheckpoint as RRecoveryCheckpoint
import tech.medo.ai.runtime.api.StreamCheckpoint as RCheckpoint
import tech.medo.ai.runtime.api.StreamFrameKey as RFrameKey
import tech.medo.ai.runtime.api.StreamFrameEnvelope as RFrameEnvelope
import tech.medo.ai.runtime.api.StreamFrameReply as RFrameReply
import tech.medo.ai.runtime.api.StreamCapturePin as RCapturePin
import tech.medo.ai.runtime.api.StreamStageReceipt as RStageReceipt
import tech.medo.ai.runtime.api.StreamMetricsWindow as RMetricsWindow
import tech.medo.ai.runtime.api.StreamResultEnvelope as RResultEnvelope
import tech.medo.ai.runtime.api.StreamCapturePair as RCapturePair
import tech.medo.ai.runtime.api.StreamFrameChannel as RFrameChannel
import tech.medo.ai.runtime.api.RecoverableStreamChannel as RRecoverable

private fun Instant.utc() = LocalDateTime.ofInstant(this, ZoneOffset.UTC)

internal fun StreamSourceIdentity.runtime() = RSourceIdentity(streamId, sourceRevision, authorizationScopeId)
internal fun RSourceIdentity.domain() = StreamSourceIdentity(streamId, sourceRevision, authorizationScopeId)

internal fun StreamExecutionIdentity.runtime() = RExecutionIdentity(allocationId, workerId, allocationEpoch, streamEpoch)
internal fun RExecutionIdentity.domain() = StreamExecutionIdentity(allocationId, workerId, allocationEpoch, streamEpoch)

internal fun StreamExecutionEvidence.runtime() = RExecutionEvidence(actualModelVersion, actualSchemaDigest, routeDigest, warmupCompleted, restoredStateDigest)
internal fun RExecutionEvidence.domain() = StreamExecutionEvidence(actualModelVersion, actualSchemaDigest, routeDigest, warmupCompleted, restoredStateDigest)

internal fun StreamRecoveryCheckpoint.runtime() = RRecoveryCheckpoint(stateRef, stateDigest, modelVersion, streamEpoch, processedSequence)
internal fun RRecoveryCheckpoint.domain() = StreamRecoveryCheckpoint(stateRef, stateDigest, modelVersion, streamEpoch, processedSequence)

internal fun StreamCheckpoint.runtime() = RCheckpoint(
    streamEpoch, lastAcceptedSequence, lastProcessedSequence, lastDeliveredSequence, checkpointAt.toInstant(ZoneOffset.UTC), recovery?.runtime())
internal fun RCheckpoint.domain() = StreamCheckpoint(
    streamEpoch, lastAcceptedSequence, lastProcessedSequence, lastDeliveredSequence, checkpointAt.utc(), recovery?.domain())

internal fun StreamFrameKey.runtime() = RFrameKey(
    sessionId, source.runtime(), execution.runtime(), sequence, sourceFrameId, capturedAt, width, height)
internal fun RFrameKey.domain() = StreamFrameKey(
    sessionId, source.domain(), execution.domain(), sequence, sourceFrameId, capturedAt, width, height)

internal fun StreamFrameEnvelope.runtime() = RFrameEnvelope(key.runtime(), format, Payload(payload))
internal fun RFrameEnvelope.domain() = StreamFrameEnvelope(key.domain(), format, payload.bytes())

internal fun StreamFrameReply.runtime() = RFrameReply(key.runtime(), actualModelVersion, format, geometry, Payload(payload))
internal fun RFrameReply.domain() = StreamFrameReply(key.domain(), actualModelVersion, format, geometry, payload.bytes())

internal fun StreamCapturePin.runtime() = RCapturePin(selectionId, key.runtime(), expiresAt)
internal fun RCapturePin.domain() = StreamCapturePin(selectionId, key.domain(), expiresAt)

internal fun StreamStageReceipt.runtime() = RStageReceipt(selectionId, stagingId, key.runtime(), sourceDigest, resultDigest)
internal fun RStageReceipt.domain() = StreamStageReceipt(selectionId, stagingId, key.domain(), sourceDigest, resultDigest)

internal fun StreamMetricsWindow.runtime() = RMetricsWindow(
    streamEpoch, windowStartedAt.toInstant(ZoneOffset.UTC), windowEndedAt.toInstant(ZoneOffset.UTC),
    inputFrames, processedFrames, deliveredFrames, droppedFrames, expiredResults, rejectedResults, queueDepth, inFlightFrames,
    reconnectCount, maxSequenceGap, inferenceP50Ms, inferenceP95Ms, endToEndP95Ms,
    lastFrameAt?.toInstant(ZoneOffset.UTC), lastResultAt?.toInstant(ZoneOffset.UTC))
internal fun RMetricsWindow.domain() = StreamMetricsWindow(
    streamEpoch, windowStartedAt.utc(), windowEndedAt.utc(),
    inputFrames, processedFrames, deliveredFrames, droppedFrames, expiredResults, rejectedResults, queueDepth, inFlightFrames,
    inferenceP50Ms, inferenceP95Ms, endToEndP95Ms, reconnectCount,
    lastFrameAt?.utc(), lastResultAt?.utc(), maxSequenceGap)

internal fun RResultEnvelope.domain() =
    StreamResultEnvelope(reply.domain(), bindingId, routeDigest, schemaDigest, receivedAt, submittedAt, completedAt, expiresAt)

internal fun RCapturePair.domain() = StreamCapturePair(original.domain(), result.domain())

// Preserve cancellation of the underlying future when the preview closes.
internal fun <T, U> CompletableFuture<T>.convert(map: (T) -> U): CompletableFuture<U> {
    val result = thenApply(map)
    result.whenComplete { _, _ -> if (result.isCancelled) cancel(true) }
    return result
}

internal interface RuntimeBackedChannel { val delegate: RFrameChannel }

internal fun StreamFrameChannel.runtime(limits: StreamBufferLimits): RFrameChannel {
    val channel = this
    if (channel is RuntimeBackedChannel) return channel.delegate
    val base = object : RFrameChannel {
        override fun submit(frame: RFrameEnvelope) = channel.submit(frame.domain()).convert {
            require(it.payload.size <= limits.maxResultBytes)
            it.runtime()
        }
        override fun close() = channel.close()
    }
    if (channel !is RecoverableStreamChannel) return base
    return object : RRecoverable, RFrameChannel by base {
        override fun snapshot(progress: RCheckpoint) = channel.snapshot(progress.domain()).runtime()
        override fun restore(progress: RCheckpoint) = channel.restore(progress.domain()).runtime()
        override fun invalidate(previous: RRecoveryCheckpoint) = channel.invalidate(previous.domain())
    }
}
