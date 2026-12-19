package <%= rootPackage %>.modelstreaminginference.runtime

import <%= rootPackage %>.modelstreaminginference.domain.types.*
import java.util.UUID

<% if (!executionLifecycle) { -%>
enum class StreamTerminationStatus { DRAINED, TERMINATED, PENDING, UNKNOWN }
data class StreamExecutionReference(val executionId: UUID, val remoteExecutionId: String, val allocationEpoch: Long)

<% } -%>
// Each operation is idempotent and returns promptly. A transport error cannot prove termination.
interface StreamExecutionHandle {
    val reference: StreamExecutionReference
    fun drain(): StreamTerminationStatus
    fun terminate(): StreamTerminationStatus
    fun inspectTermination(): StreamTerminationStatus
}

interface RemoteStreamFrameChannel : StreamFrameChannel {
    val handle: StreamExecutionHandle
}

// For synchronous unary providers only. Cancellation of a local future is not a remote acknowledgement.
class UnaryStreamExecution(epoch: Long) : StreamExecutionHandle {
    override val reference = StreamExecutionReference(UUID.randomUUID(), UUID.randomUUID().toString(), epoch)
    private var accepting = true
    private var unresolved = false
    private var active = 0

    fun <T> invoke(send: () -> T): T {
        synchronized(this) {
            check(accepting && !unresolved)
            active++
        }
        var replied = false
        try {
            return send().also { replied = true }
        } finally {
            synchronized(this) {
                if (!replied) unresolved = true
                active--
            }
        }
    }

    @Synchronized override fun drain(): StreamTerminationStatus {
        accepting = false
        return inspectTermination()
    }

    // No cancellation protocol exists for a plain unary call.
    override fun terminate() = drain()

    @Synchronized override fun inspectTermination() = when {
        active != 0 -> StreamTerminationStatus.PENDING
        unresolved -> StreamTerminationStatus.UNKNOWN
        accepting -> StreamTerminationStatus.PENDING
        else -> StreamTerminationStatus.DRAINED
    }
}
