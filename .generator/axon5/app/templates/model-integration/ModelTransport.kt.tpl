package <%= rootPackage %>.modelintegration.runtime

import <%= rootPackage %>.modelintegration.domain.types.*
import <%= rootPackage %>.modelintegration.domain.types.ModelAction.*
import <%= rootPackage %>.modelintegration.events.ModelServiceRevisionDefinedEvent
import com.fasterxml.jackson.databind.JsonNode
import com.fasterxml.jackson.databind.ObjectMapper
import org.springframework.core.env.Environment
import org.springframework.stereotype.Component
import java.net.URI
import java.net.URLEncoder
import java.net.http.HttpClient
import java.net.http.HttpRequest
import java.net.http.HttpResponse
import java.time.Duration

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

@Component
class ModelTransport(private val env: Environment, private val mapper: ObjectMapper) {
    private val client = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(5))
        .followRedirects(HttpClient.Redirect.NEVER).build()
    private val placeholder = Regex("\\{(executionId|callId|remoteModelName)\\}")
    private val path = Regex("/[A-Za-z0-9_~.-]+(?:/[A-Za-z0-9_~.-]+)*")
    private fun safe(value: String) = path.matches(value) && value.split('/').none { it == "." || it == ".." }

    // Deployment controls exact base URL and credential scope, including unauthenticated targets.
    private fun token(s: ModelServiceRevisionDefinedEvent): String? {
        val ref = s.credentialRef ?: "anonymous"
        require(ref.matches(Regex("[a-zA-Z0-9_-]{1,80}")) && (s.credentialRef == null || ref != "anonymous"))
        val prefix = "medol.model-integration.targets.$ref."
        val base = URI.create(s.baseUrl)
        require(base.scheme in setOf("https","http") && base.host != null && base.userInfo == null &&
            base.query == null && base.fragment == null && (base.rawPath.isEmpty() || safe(base.rawPath)))
        require(s.baseUrl in env.getProperty(prefix + "urls").orEmpty().split(',').map { it.trim() }) {
            "Model target is not authorized"
        }
        if (s.credentialRef == null) return null
        return requireNotNull(env.getProperty(prefix + "token")?.takeIf { it.isNotBlank() }) { "Missing model credential" }
    }

    fun validate(s: ModelServiceRevisionDefinedEvent, endpoints: List<ModelEndpoint>, adapter: ModelServiceAdapter) {
        token(s)
        require(endpoints.distinctBy { it.action }.size == endpoints.size)
        for (e in endpoints) {
<% if (streamTypes) { -%>
            require(e.action != STREAM && e.action != WARMUP)
<% } -%>
            require(e.action in adapter.actions && e.requestTimeoutSeconds in 1..3600)
            require(e.method == ModelHttpMethod.POST || e.action in setOf(OBSERVE, HEALTH))
            require(safe(placeholder.replace(e.path, "value")))
            require(e.action in setOf(OBSERVE, CANCEL) || !e.path.contains("{executionId}"))
            require(e.action != HEALTH || !e.path.contains('{'))
            if (e.action == OBSERVE && e.method == ModelHttpMethod.GET)
                require(e.path.contains("{executionId}") || e.path.contains("{callId}"))
        }
    }

<% if (streamTypes) { -%>
    fun validateStreaming(s: ModelServiceRevisionDefinedEvent, adapter: ModelServiceAdapter) {
        val t = s.streamingTransport ?: return
        val support = requireNotNull(adapter.streaming) { "Adapter does not support streaming" }
        require(t.transportProtocol in support.protocols)
        require(t.maxConcurrentStreams > 0 && t.connectionTimeoutSeconds in 1..3600)
        require(t.nativeStreamPath != null || s.endpoints.any { it.action == INVOKE })
        t.nativeStreamPath?.let { require(STREAM in adapter.actions && safe(it)) }
        t.warmupPath?.let { require(WARMUP in adapter.actions && safe(it)) }
    }

<% } -%>
<% if (managed && streaming) { -%>
    // Keep binary calls on the same deployment allowlist and credential scope as JSON calls.
    // Paths must be concrete entries from the resolved route, never supplied by the frame.
    fun sendBinary(route: ModelRoute, action: ModelAction, timeoutMs: Long, limit: Int,
                   body: ByteArray? = null, headers: Map<String, String> = emptyMap()): HttpResponse<ByteArray> {
        val s = route.service
        require(action in route.model.supportedActions && action in setOf(HEALTH, WARMUP, INVOKE))
        val endpoint = if (action == WARMUP) {
            val transport = requireNotNull(s.streamingTransport)
            ModelEndpoint(WARMUP, ModelHttpMethod.POST, requireNotNull(transport.warmupPath), transport.connectionTimeoutSeconds)
        } else route.endpoints.getValue(action)
        require(safe(endpoint.path) && timeoutMs > 0 && limit > 0)
        val timeout = minOf(timeoutMs, endpoint.requestTimeoutSeconds * 1000)
        val request = HttpRequest.newBuilder(URI.create(s.baseUrl + endpoint.path))
            .timeout(Duration.ofMillis(timeout))
        token(s)?.let { request.header("Authorization", "Bearer " + it) }
        for ((name, value) in headers) {
            require(name.lowercase() !in setOf("authorization", "proxy-authorization", "cookie", "host", "content-length"))
            request.header(name, value)
        }
        if (endpoint.method == ModelHttpMethod.POST) {
            request.header("Content-Type", "application/octet-stream")
                .POST(HttpRequest.BodyPublishers.ofByteArray(requireNotNull(body)))
        } else require(endpoint.method == ModelHttpMethod.GET && body == null)
        val pending = client.sendAsync(request.build(), HttpResponse.BodyHandler { limitedBody(limit) })
        try {
            return pending.get(timeout, java.util.concurrent.TimeUnit.MILLISECONDS).also {
                check(it.statusCode() == 200) { "Model HTTP ${it.statusCode()}" }
            }
        } finally {
            if (!pending.isDone) pending.cancel(true)
        }
    }

    private fun limitedBody(limit: Int): HttpResponse.BodySubscriber<ByteArray> {
        val sink = HttpResponse.BodySubscribers.ofByteArray()
        return object : HttpResponse.BodySubscriber<ByteArray> by sink {
            private lateinit var upstream: java.util.concurrent.Flow.Subscription
            private var remaining = limit.toLong()
            override fun onSubscribe(subscription: java.util.concurrent.Flow.Subscription) {
                upstream = subscription
                sink.onSubscribe(subscription)
            }
            override fun onNext(buffers: List<java.nio.ByteBuffer>) {
                remaining -= buffers.sumOf { it.remaining().toLong() }
                if (remaining < 0) {
                    upstream.cancel()
                    sink.onError(IllegalArgumentException("Binary model response too large"))
                } else sink.onNext(buffers)
            }
        }
    }

<% } -%>
    fun send(s: ModelServiceRevisionDefinedEvent, e: ModelEndpoint, c: ModelCall, model: String?): JsonNode {
        val bearer = token(s)
        val relative = placeholder.replace(e.path) {
            val value = when (it.groupValues[1]) {
                "callId" -> c.callId
                "executionId" -> requireNotNull(c.executionId)
                else -> requireNotNull(model)
            }
            require(value.isNotBlank() && value != "." && value != ".." && value.none { ch -> ch in "/\\%" })
            URLEncoder.encode(value, Charsets.UTF_8).replace("+", "%20")
        }
        val request = HttpRequest.newBuilder(URI.create(s.baseUrl + relative))
            .timeout(Duration.ofSeconds(minOf(c.timeoutSeconds, e.requestTimeoutSeconds)))
            .header("Idempotency-Key", c.callId + "-" + c.action.name.lowercase())
        if (bearer != null) request.header("Authorization", "Bearer " + bearer)
        if (e.method == ModelHttpMethod.POST) request.header("Content-Type", "application/json")
            .POST(HttpRequest.BodyPublishers.ofString(c.payload?.toString() ?: "{}"))
<% if (managed && streaming) { -%>
        c.responseLimitBytes?.let { limit ->
            require(limit in 1 until Int.MAX_VALUE)
            val response = client.send(request.build(), HttpResponse.BodyHandlers.ofInputStream())
            return response.body().use { body ->
                require(response.statusCode() in 200..299) { "Model request unresolved" }
                require(response.headers().firstValueAsLong("Content-Length").orElse(0) <= limit)
                val bytes = body.readNBytes(limit + 1)
                require(bytes.size <= limit) { "Streaming response too large" }
                mapper.reader().with(com.fasterxml.jackson.databind.DeserializationFeature.FAIL_ON_READING_DUP_TREE_KEY)
                    .with(com.fasterxml.jackson.databind.DeserializationFeature.FAIL_ON_TRAILING_TOKENS)
                    .readTree(bytes)
            }
        }
<% } -%>
        val response = client.send(request.build(), HttpResponse.BodyHandlers.ofString())
        require(response.statusCode() in 200..299) { "Model request unresolved" }
        if (e.action == HEALTH) return mapper.createObjectNode()
        return mapper.reader().with(com.fasterxml.jackson.databind.DeserializationFeature.FAIL_ON_READING_DUP_TREE_KEY)
            .with(com.fasterxml.jackson.databind.DeserializationFeature.FAIL_ON_TRAILING_TOKENS)
            .readTree(response.body())
    }
}

abstract class HttpModelAdapter(private val transport: ModelTransport, protected val mapper: ObjectMapper) : ModelServiceAdapter {
    override fun execute(route: ModelRoute, call: ModelCall): JsonNode {
        val body = requireNotNull(call.payload).deepCopy<com.fasterxml.jackson.databind.node.ObjectNode>()
            .put("model", route.model.remoteModelName).put("modelVersion", route.model.modelVersion)
        return exchange(route, call, body)
    }

    protected fun exchange(route: ModelRoute, call: ModelCall, body: Any): JsonNode {
        require(call.action in route.model.supportedActions && call.action in actions)
        return transport.send(route.service, route.endpoints.getValue(call.action),
            call.copy(payload = mapper.valueToTree(body)), route.model.remoteModelName)
    }
}

@Component
class MedolHttpAdapter(transport: ModelTransport, mapper: ObjectMapper) : HttpModelAdapter(transport, mapper) {
    override val key = "medol-http-v1"
    override val actions = setOf(INVOKE, SUBMIT, OBSERVE, CANCEL, HEALTH)
<% if (streamTypes) { -%>
    override val streaming = StreamingAdapterSupport(setOf(ModelTransportProtocol.HTTP),
        setOf("application/json"), setOf("application/json"), repeatedUnary = true)
<% } -%>
    override val inferenceJson = true
    override val aiKinds = setOf("model", "externalAgent")
}

@Component
class AgentAdapter(transport: ModelTransport, mapper: ObjectMapper) : HttpModelAdapter(transport, mapper) {
    override val key = "external-agent-v1"
    override val actions = setOf(SUBMIT, OBSERVE, HEALTH)
    override val aiKinds = setOf("externalAgent")
}

@Component
class ChatAdapter(transport: ModelTransport, mapper: ObjectMapper) : HttpModelAdapter(transport, mapper) {
    override val key = "openai-chat-completions-v1"
    override val actions = setOf(INVOKE, HEALTH)
    override val aiKinds = setOf("model")
    override fun execute(route: ModelRoute, call: ModelCall): JsonNode {
        val payload = requireNotNull(call.payload)
        val choice = exchange(route, call, mapOf(
            "model" to route.model.remoteModelName, "response_format" to mapOf("type" to "json_object"),
            "messages" to listOf(mapOf("role" to "system", "content" to payload.path("instructions").asText()),
                mapOf("role" to "user", "content" to payload.path("input").toString()))
        )).path("choices").path(0)
        val result = mapper.createObjectNode().put("invocationId", call.callId)
        if (choice.path("finish_reason").asText() != "stop") return result.put("status", "failed")
        return result.put("status", "completed").set<JsonNode>("output",
            mapper.readTree(choice.path("message").path("content").asText()))
    }
}
