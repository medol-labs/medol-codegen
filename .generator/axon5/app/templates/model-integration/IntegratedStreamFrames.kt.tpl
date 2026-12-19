package <%= rootPackage %>.modelintegration.runtime

import <%= rootPackage %>.modelintegration.domain.types.ModelAction.INVOKE
import <%= rootPackage %>.modelintegration.domain.types.ModelAction.STREAM
import <%= rootPackage %>.modelstreaminginference.runtime.*
import <%= rootPackage %>.modelstreaminginference.domain.types.*
import com.fasterxml.jackson.databind.DeserializationFeature
import com.fasterxml.jackson.databind.JsonNode
import com.fasterxml.jackson.databind.ObjectMapper
import org.springframework.stereotype.Component
import java.util.concurrent.CompletableFuture
import java.util.concurrent.Executors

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
        val timeout = ((requireNotNull(s.streamPolicy).maxResultAgeMs - 1) / 1000 + 1).coerceIn(1,3600)
        // Allow a bounded envelope in addition to the decoded output.
        val wireLimit = Math.addExact(limits.maxResultBytes,64 * 1024)
        return object : RemoteStreamFrameChannel {
            override val handle = UnaryStreamExecution(execution.allocationEpoch)
            private val executor = Executors.newVirtualThreadPerTaskExecutor()
            override fun submit(frame: StreamFrameEnvelope): CompletableFuture<StreamFrameReply> =
                CompletableFuture.supplyAsync({
                    val k = frame.key
                    require(k.sessionId == s.sessionId && k.execution == execution && k.source == s.sourceIdentity)
                    val input: JsonNode = mapper.reader().with(DeserializationFeature.FAIL_ON_READING_DUP_TREE_KEY)
                        .with(DeserializationFeature.FAIL_ON_TRAILING_TOKENS).readTree(frame.payload)
                    require(!input.isMissingNode && !input.isNull)
                    val callId = "${handle.reference.remoteExecutionId}-${k.sessionId}-${execution.allocationEpoch}-${execution.streamEpoch}-${k.sequence}"
                    val body = mapper.createObjectNode().put("callId",callId).put("operation",s.operation)
                        .put("sequence",k.sequence).put("capturedAt",k.capturedAt.toString())
                        .put("width",k.width).put("height",k.height)
                    body.set<JsonNode>("input",input)
                    val response = handle.invoke {
                        route.adapter.execute(route,ModelCall(INVOKE,callId,payload = body,timeoutSeconds = timeout,responseLimitBytes = wireLimit))
                            .also { require(it.path("callId").textValue() == callId) }
                    }
                    decode(k,callId,response)
                },executor)
            override fun close() { handle.drain(); executor.shutdown() }
        }
    }

    internal fun decode(key: StreamFrameKey, callId: String, response: JsonNode): StreamFrameReply {
        require(response.path("callId").textValue() == callId)
        val version = requireNotNull(response.path("actualModelVersion").textValue())
        val geometry = response.path("geometry")
        fun dimension(name: String) = geometry.path(name).also { require(it.isIntegralNumber && it.canConvertToInt()) }.intValue()
        fun coefficient(name: String) = geometry.path(name).also { require(it.isNumber) }.doubleValue()
        val transform = StreamGeometry(dimension("width"),dimension("height"),
            coefficient("xx"),coefficient("xy"),coefficient("dx"),coefficient("yx"),coefficient("yy"),coefficient("dy"))
        val output = requireNotNull(response.get("output"))
        require(!output.isNull)
        return StreamFrameReply(key,version,"application/json",transform,mapper.writeValueAsBytes(output))
    }
}
