package <%= rootPackage %>.modelintegration.runtime

import <%= rootPackage %>.modelintegration.domain.types.ModelAction.INVOKE
import <%= rootPackage %>.modelintegration.domain.types.ModelAction.STREAM
import <%= rootPackage %>.modelstreaminginference.runtime.*
import <%= rootPackage %>.modelstreaminginference.domain.types.*
import tech.medo.ai.runtime.core.streaming.JsonUnaryChannel
import tech.medo.ai.runtime.api.StreamScope
import com.fasterxml.jackson.databind.JsonNode
import com.fasterxml.jackson.databind.ObjectMapper
import org.springframework.stereotype.Component
import java.util.concurrent.CompletableFuture

// Construct a local handle only. Remote calls start after registration, in prepare or submit.
interface NativeModelStreamAdapter : ModelServiceAdapter {
    fun openStream(route: ModelRoute, control: StreamControl, execution: StreamExecutionIdentity, limits: StreamBufferLimits): RemoteStreamFrameChannel
}

// Explicit opt-in for typed, repeated single requests (e.g. binary tensors).
// The platform resolves the frozen route and still requires independent preparation evidence.
interface RepeatedUnaryStreamAdapter : ModelServiceAdapter {
    fun openUnary(route: ModelRoute, control: StreamControl, execution: StreamExecutionIdentity,
                  limits: StreamBufferLimits): RemoteStreamFrameChannel
}

interface ModelStreamReadiness {
    fun supports(route: ModelRoute): Boolean
    fun prepare(route: ModelRoute, control: StreamControl, execution: StreamExecutionIdentity,
                channel: StreamFrameChannel): StreamExecutionEvidence
}

// One invocation per sampled frame. Directory credentials and target validation stay in ModelTransport.
@Component
class IntegratedStreamFrames(private val routes: ModelRouteResolver, private val mapper: ObjectMapper,
    private val readiness: List<ModelStreamReadiness> = emptyList()) : StreamFrameProvider {
    override fun supports(providerKey: String, mode: StreamingExecutionMode) =
        providerKey.startsWith("mi_stream_")

    override fun open(control: StreamControl, execution: StreamExecutionIdentity, limits: StreamBufferLimits): RemoteStreamFrameChannel {
        require(control.session.execution == execution)
        return connect(resolve(control),control,execution,limits)
    }

    override fun prepare(control: StreamControl, execution: StreamExecutionIdentity, limits: StreamBufferLimits): PreparedStreamChannel {
        val route = resolve(control)
        val probe = readiness.single { it.supports(route) }
        val channel = connect(route,control,execution,limits)
        try {
            return PreparedStreamChannel(channel,probe.prepare(route,control,execution,channel))
        } catch (ex: Throwable) {
            channel.close()
            throw ex
        }
    }

    private fun resolve(control: StreamControl): ModelRoute {
        val s = control.session
        val snapshot = requireNotNull(s.modelRoute)
        val route = routes.frozen(requireNotNull(control.directory),snapshot)
        require(snapshot.routeDigest == s.routeDigest && snapshot.modelVersion == s.modelVersion)
        require(s.providerKey == "mi_stream_" + snapshot.modelRevisionId.toString().replace("-",""))
        return route
    }

    private fun connect(route: ModelRoute, control: StreamControl, execution: StreamExecutionIdentity, limits: StreamBufferLimits): RemoteStreamFrameChannel {
        val channel = createChannel(route, control, execution, limits)
        try {
            val handle = channel.handle
            require(handle.reference.allocationEpoch == execution.allocationEpoch)
            control.registerExecution(handle)
            return channel
        } catch (failure: Throwable) {
            channel.close()
            throw failure
        }
    }

    private fun createChannel(route: ModelRoute, control: StreamControl, execution: StreamExecutionIdentity,
                              limits: StreamBufferLimits): RemoteStreamFrameChannel {
        val s = control.session
        val snapshot = requireNotNull(s.modelRoute)
        if (s.executionMode == StreamingExecutionMode.NATIVE_STREAM) {
            require(snapshot.submissionAction == STREAM)
            val adapter = requireNotNull(route.adapter as? NativeModelStreamAdapter) { "Missing native streaming adapter" }
            return adapter.openStream(route,control,execution,limits)
        }
        require(snapshot.submissionAction == INVOKE && s.executionMode == StreamingExecutionMode.REPEATED_UNARY)
        if (route.adapter is RepeatedUnaryStreamAdapter) {
            require(snapshot.streamingCapabilities.supportsRepeatedUnary)
            return route.adapter.openUnary(route, control, execution, limits)
        }
        require(s.inputFormat == "application/json" && s.outputFormat == "application/json")
        val scope = StreamScope(requireNotNull(s.sessionId), requireNotNull(s.callerScope),
            requireNotNull(s.sourceIdentity).runtime(), execution.runtime(), null)
        val unary = JsonUnaryChannel(mapper, scope, requireNotNull(s.operation),
            requireNotNull(s.streamPolicy).maxResultAgeMs, limits) { route.adapter.execute(route, it.domain()) }
        return object : RemoteStreamFrameChannel, RuntimeBackedChannel {
            override val delegate = unary
            override val handle = RuntimeExecutionHandle(unary.handle)
            override fun submit(frame: StreamFrameEnvelope): CompletableFuture<StreamFrameReply> =
                unary.submit(frame.runtime()).convert { it.domain() }
            override fun close() = unary.close()
        }
    }

    internal fun decode(key: StreamFrameKey, callId: String, response: JsonNode) =
        JsonUnaryChannel.decode(mapper, key.runtime(), callId, response).domain()
}
