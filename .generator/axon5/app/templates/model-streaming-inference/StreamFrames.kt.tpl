package <%= rootPackage %>.modelstreaminginference.runtime

import <%= rootPackage %>.modelstreaminginference.domain.types.*
import <%= rootPackage %>.modelstreaminginference.streaminginferencesession.StreamingInferenceSessionState
import java.time.Instant
import java.util.UUID
import java.util.concurrent.CompletableFuture

// Frame identity refers to the original acquisition, never to a resized model input.
data class StreamFrameKey(
    val sessionId: UUID, val source: StreamSourceIdentity, val execution: StreamExecutionIdentity,
    val sequence: Long, val sourceFrameId: String, val capturedAt: Instant,
    val width: Int, val height: Int
) {
    init {
        require(sequence > 0 && sourceFrameId.isNotBlank() && sourceFrameId.length <= 256)
        require(width > 0 && height > 0)
    }
}

// Pixel coordinates in the output raster -> original source pixels, including rotation and padding.
data class StreamGeometry(
    val width: Int, val height: Int,
    val xx: Double, val xy: Double, val dx: Double,
    val yx: Double, val yy: Double, val dy: Double
) {
    init {
        require(width > 0 && height > 0)
        val det = xx * yy - xy * yx
        require(listOf(xx,xy,dx,yx,yy,dy,det).all { it.isFinite() } && det != 0.0)
    }
    fun sourcePixel(x: Double, y: Double): Pair<Double,Double> = (xx*x + xy*y + dx) to (yx*x + yy*y + dy)
}

data class StreamFrameEnvelope(val key: StreamFrameKey, val format: String, val payload: ByteArray)
data class StreamFrameReply(
    val key: StreamFrameKey, val actualModelVersion: String, val format: String,
    val geometry: StreamGeometry, val payload: ByteArray
)
data class StreamResultEnvelope(
    val reply: StreamFrameReply, val bindingId: UUID, val routeDigest: String, val schemaDigest: String,
    val receivedAt: Instant, val submittedAt: Instant, val completedAt: Instant, val expiresAt: Instant
) {
    fun visibleFor(displayed: StreamFrameKey, now: Instant) =
        displayed == reply.key && !now.isBefore(completedAt) && now < expiresAt
}

enum class FrameAdmission { ACCEPTED, RETRY, STALE, OUT_OF_ORDER, CLOSED }

data class StreamControl(
    val session: StreamingInferenceSessionState, val lease: SessionLease, val catalog: StreamingCatalog, val reconnectCount: Long = 0<% if (integrated) { %>,
    val directory: <%= rootPackage %>.modelintegration.runtime.ModelDirectory? = null<% } %>,
    val registerExecution: (StreamExecutionHandle) -> Unit = { error("Remote execution requires a release tracker") }
)

// Worker-owned live view. Return null on loss of authority. Never load an event stream per frame.
fun interface StreamControlSource {
    fun current(sessionId: UUID): StreamControl?
}

// One channel per epoch. submit must return promptly. close stops local admission. Remote completion requires a separate acknowledgement.
interface StreamFrameChannel : AutoCloseable {
    fun submit(frame: StreamFrameEnvelope): CompletableFuture<StreamFrameReply>
}

// All operations must be bounded. A reference identifies an immutable, durably published
// provider state bound to the source, execution, route and exact progress (including delivery).
interface RecoverableStreamChannel : StreamFrameChannel {
    fun snapshot(progress: StreamCheckpoint): StreamRecoveryCheckpoint
    // Durably fence the previous snapshot BEFORE admitting or delivering more frames.
    fun invalidate(previous: StreamRecoveryCheckpoint)
    // Load and validate actual state. Reject stale or invalidated references, never reset.
    fun restore(progress: StreamCheckpoint): StreamRecoveryCheckpoint
}

interface StreamFrameProvider {
    fun prepare(control: StreamControl, execution: StreamExecutionIdentity, limits: StreamBufferLimits): PreparedStreamChannel =
        error("Provider has no verified preparation support")
    fun supports(providerKey: String, mode: StreamingExecutionMode): Boolean
    fun open(control: StreamControl, execution: StreamExecutionIdentity, limits: StreamBufferLimits): StreamFrameChannel
}

// Only the trusted acquisition adapter may supply original bytes. Never infer them from model input.
data class StreamCapturePin(val selectionId: UUID, val key: StreamFrameKey, val expiresAt: Instant)
// A trusted sink returns hashes from reading both staged objects, not from the incoming buffers.
data class StreamStageReceipt(
    val selectionId: UUID, val stagingId: UUID, val key: StreamFrameKey,
    val sourceDigest: String, val resultDigest: String
)
fun interface StreamCaptureSink {
    fun stage(selectionId: UUID, pair: StreamCapturePair): StreamStageReceipt
}

data class StreamCapturePair(val original: StreamFrameEnvelope, val result: StreamResultEnvelope) {
    init { require(original.key == result.reply.key) }
    internal val size get() = original.payload.size.toLong() + result.reply.payload.size
    internal fun detached() = StreamCapturePair(original.copy(payload = original.payload.copyOf()),
        result.copy(reply = result.reply.copy(payload = result.reply.payload.copyOf())))
}

data class StreamBufferLimits(
    val maxFrameBytes: Int = 8 * 1024 * 1024, val maxResultBytes: Int = 8 * 1024 * 1024,
    val maxPendingBytes: Long = 64L * 1024 * 1024, val providerTimeoutMs: Long = 5000,
    val maxRetainedFrames: Int = 32, val maxRetainedBytes: Long = 64L * 1024 * 1024,
    val selectionWindowMs: Long = 2000, val pinLifetimeMs: Long = 30000
) {
    init {
        require(maxRetainedFrames > 0 && maxRetainedBytes > 0 && selectionWindowMs > 0 && pinLifetimeMs > 0)
        require(maxFrameBytes > 0 && maxResultBytes > 0 && maxPendingBytes >= maxFrameBytes && providerTimeoutMs > 0)
    }
}
