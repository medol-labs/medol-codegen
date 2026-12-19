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

internal class RuntimeExecutionHandle(private val delegate: tech.medo.ai.runtime.api.StreamExecutionHandle) :
    StreamExecutionHandle {
    override val reference = delegate.reference.run { StreamExecutionReference(executionId, remoteExecutionId, allocationEpoch) }
    override fun drain() = StreamTerminationStatus.valueOf(delegate.drain().name)
    override fun terminate() = StreamTerminationStatus.valueOf(delegate.terminate().name)
    override fun inspectTermination() = StreamTerminationStatus.valueOf(delegate.inspectTermination().name)
}

class UnaryStreamExecution(epoch: Long) : StreamExecutionHandle {
    private val delegate = tech.medo.ai.runtime.core.UnaryStreamExecution(epoch)
    private val handle = RuntimeExecutionHandle(delegate)
    override val reference = handle.reference
    override fun drain() = handle.drain()
    override fun terminate() = handle.terminate()
    override fun inspectTermination() = handle.inspectTermination()
    fun <T> invoke(send: () -> T) = delegate.invoke(send)
}
