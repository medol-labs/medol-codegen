package <%= rootPackage %>.modelintegration.runtime

import <%= rootPackage %>.modelintegration.domain.types.*
import <%= rootPackage %>.modelintegration.events.RemoteModelRevisionDefinedEvent
import <%= rootPackage %>.modelintegration.events.ModelServiceRevisionDefinedEvent
import com.fasterxml.jackson.databind.JsonNode
import com.fasterxml.jackson.databind.ObjectMapper
import org.springframework.core.env.Environment
import org.springframework.stereotype.Component
import java.net.http.HttpResponse
import tech.medo.ai.runtime.api.ModelAction as Action
import tech.medo.ai.runtime.core.integration.AdapterCapabilities
import tech.medo.ai.runtime.core.integration.BuiltinAdapters
import tech.medo.ai.runtime.core.integration.HttpModelTransport
import tech.medo.ai.runtime.core.integration.HttpProvider
import tech.medo.ai.runtime.core.integration.ModelCall as RuntimeCall
import tech.medo.ai.runtime.core.integration.ModelHttpMethod as Method
import tech.medo.ai.runtime.core.integration.RemoteRevision
import tech.medo.ai.runtime.core.integration.RouteEndpoint
import tech.medo.ai.runtime.core.integration.ServiceRevision
<% if (streamTypes) { -%>
import tech.medo.ai.runtime.api.TransportProtocol
import tech.medo.ai.runtime.core.integration.StreamingAdapterSupport as StreamSupport
import tech.medo.ai.runtime.core.integration.ModelStreamingTransport as StreamTransport
import tech.medo.ai.runtime.core.integration.ModelStreamingCapabilities as StreamCapabilities
<% } -%>

data class ModelCall(
    val action: ModelAction, val callId: String, val executionId: String? = null,
    val payload: JsonNode? = null, val timeoutSeconds: Long = 60<% if (managed && streaming) { %>, val responseLimitBytes: Int? = null<% } %>
)

interface ModelServiceAdapter {
    val key: String
    val actions: Set<ModelAction>
<% if (streamTypes) { -%>
    val streaming: StreamingAdapterSupport? get() = null
<% } -%>
    val inferenceJson: Boolean get() = false
    val aiKinds: Set<String> get() = emptySet()
    fun execute(route: ModelRoute, call: ModelCall): JsonNode
}

internal fun ModelAction.runtime() = Action.valueOf(name)
internal fun Action.domain() = ModelAction.valueOf(name)
internal fun ModelEndpoint.runtime() = RouteEndpoint(action.runtime(), Method.valueOf(method.name), path, requestTimeoutSeconds)
internal fun RouteEndpoint.domain() = ModelEndpoint(action.domain(), ModelHttpMethod.valueOf(method.name), path, requestTimeoutSeconds)
internal fun ModelServiceRevisionDefinedEvent.runtime() = ServiceRevision(
    serviceRevisionId, serviceKey, serviceRevision, serviceName, adapterKey, baseUrl, credentialRef,
    endpoints.map { it.runtime() },
<% if (streamTypes) { -%>
    streamingTransport?.run { StreamTransport(TransportProtocol.valueOf(transportProtocol.name),
        nativeStreamPath, warmupPath, connectionTimeoutSeconds, maxConcurrentStreams) },
<% } else { -%>
    null,
<% } -%>
    configDigest)

internal fun RemoteModelRevisionDefinedEvent.runtime() = RemoteRevision(
    modelRevisionId, modelKey, revision, serviceRevisionId, remoteModelName, modelVersion,
    supportedActions.map { it.runtime() }, supportsLookupByCallId, idempotentSubmit, reportsActualVersion,
    endpointOverrides.map { it.runtime() },
<% if (streamTypes) { -%>
    streamingCapabilities?.run { StreamCapabilities(supportsRepeatedUnary, supportsNativeStreaming,
        supportsCancellation, supportsResume, supportsStatefulInference, maxInFlightFrames, maxBatchSize,
        inputFormats, outputFormats, warmupRequired) },
<% } else { -%>
    null,
<% } -%>
    serviceKey, serviceRevision, adapterKey, configDigest, routeDigest)

internal fun ModelServiceAdapter.runtime() = AdapterCapabilities(key, actions.map { it.runtime() }.toSet(),
<% if (streamTypes) { -%>
    streaming?.run { StreamSupport(protocols.map { TransportProtocol.valueOf(it.name) }.toSet(),
        inputFormats, outputFormats, repeatedUnary, cancellation, resume, stateful) },
<% } else { -%>
    null,
<% } -%>
    inferenceJson, aiKinds)

internal fun RuntimeCall.domain() = ModelCall(action.domain(), callId, executionId, payload, timeoutSeconds<% if (managed && streaming) { %>, responseLimitBytes<% } %>)
private fun ModelCall.runtime() = RuntimeCall(action.runtime(), callId, executionId, payload, timeoutSeconds<% if (managed && streaming) { %>, responseLimitBytes<% } %>)

@Component
class ModelTransport(env: Environment, mapper: ObjectMapper) {
    internal val http = HttpModelTransport(env::getProperty, mapper)
    internal val provider = HttpProvider(http, mapper)

<% if (managed && streaming) { -%>
    fun sendBinary(route: ModelRoute, action: ModelAction, timeoutMs: Long, limit: Int,
                   body: ByteArray? = null, headers: Map<String, String> = emptyMap()): HttpResponse<ByteArray> =
        http.sendBinary(route.execution,
            action.runtime(), timeoutMs, limit, body, headers)
<% } -%>
}

abstract class HttpModelAdapter(private val transport: ModelTransport, protected val mapper: ObjectMapper) : ModelServiceAdapter {
    override fun execute(route: ModelRoute, call: ModelCall): JsonNode {
        require(key == route.adapter.key)
        return transport.provider.execute(route.execution, call.runtime())
    }

    protected fun exchange(route: ModelRoute, call: ModelCall, body: Any): JsonNode {
        require(key == route.adapter.key)
        return transport.http.send(route.execution, call.copy(payload = mapper.valueToTree(body)).runtime())
    }
}

abstract class BuiltinHttpAdapter(transport: ModelTransport, mapper: ObjectMapper, spec: AdapterCapabilities) :
    HttpModelAdapter(transport, mapper) {
    override val key = spec.key
    override val actions = spec.actions.map { it.domain() }.toSet()
    override val aiKinds = spec.aiKinds
    override val inferenceJson = spec.inferenceJson
<% if (streamTypes) { -%>
    override val streaming = spec.streaming?.run {
        StreamingAdapterSupport(protocols.map { ModelTransportProtocol.valueOf(it.name) }.toSet(),
            inputFormats, outputFormats, repeatedUnary, cancellation, resume, stateful)
    }
<% } -%>
}

@Component
class MedolHttpAdapter(transport: ModelTransport, mapper: ObjectMapper) :
    BuiltinHttpAdapter(transport, mapper, BuiltinAdapters.medol)

@Component
class AgentAdapter(transport: ModelTransport, mapper: ObjectMapper) :
    BuiltinHttpAdapter(transport, mapper, BuiltinAdapters.agent)

@Component
class ChatAdapter(transport: ModelTransport, mapper: ObjectMapper) :
    BuiltinHttpAdapter(transport, mapper, BuiltinAdapters.chat)
