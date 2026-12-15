package <%= rootPackage %>.modelinference.runtime

import com.fasterxml.jackson.databind.JsonNode
import com.fasterxml.jackson.databind.ObjectMapper
import org.springframework.core.env.Environment
import org.springframework.stereotype.Component
import java.net.URI
import java.net.http.HttpClient
import java.net.http.HttpRequest
import java.net.http.HttpResponse
import java.time.Duration
import java.util.UUID

data class InferenceCall(
    val taskId: UUID, val attemptId: UUID, val providerKey: String, val operation: String,
    val modelVersion: String, val executionMode: String, val executionId: String?,
    val timeoutSeconds: Long, val input: JsonNode<% if (integrated) { %>,
    val modelRoute: <%= rootPackage %>.modelintegration.domain.types.ModelRouteSnapshot? = null,
    val directory: <%= rootPackage %>.modelintegration.runtime.ModelDirectory? = null<% } %>
)

interface InferenceProvider {
    fun supports(providerKey: String): Boolean
    fun submit(call: InferenceCall): JsonNode
    fun observe(call: InferenceCall): JsonNode
    fun cancel(call: InferenceCall): JsonNode
}

// Endpoints are deployment configuration, never URLs taken from commands or remote responses.
@Component
class HttpInferenceProvider(private val env: Environment, private val mapper: ObjectMapper) : InferenceProvider {
    private val client = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(10)).build()
    private fun key(provider: String) = "medol.inference.providers." + provider
    override fun supports(providerKey: String) = env.containsProperty(key(providerKey) + ".url")
    override fun submit(call: InferenceCall) = exchange(call, "submit")
    override fun observe(call: InferenceCall) = exchange(call, "observe")
    override fun cancel(call: InferenceCall) = exchange(call, "cancel")

    private fun exchange(c: InferenceCall, action: String): JsonNode {
        val prefix = key(c.providerKey)
        val uri = URI.create(env.getRequiredProperty(prefix + ".url").trimEnd('/') + "/" + action)
        require(uri.scheme in setOf("http","https") && uri.host != null && uri.userInfo == null &&
            uri.query == null && uri.fragment == null)
        val body = mapper.createObjectNode().put("taskId", c.taskId.toString())
            .put("attemptId", c.attemptId.toString()).put("operation", c.operation)
            .put("modelVersion", c.modelVersion).put("executionMode", c.executionMode)
        c.executionId?.let { body.put("executionId", it) }
        if (action == "submit") body.set<JsonNode>("input", c.input)
        val request = HttpRequest.newBuilder(uri).timeout(Duration.ofSeconds(c.timeoutSeconds))
            .header("Content-Type", "application/json")
            .header("Idempotency-Key", c.attemptId.toString() + "-" + action)
            .POST(HttpRequest.BodyPublishers.ofString(body.toString()))
        env.getProperty(prefix + ".token")?.takeIf { it.isNotBlank() }?.let {
            request.header("Authorization", "Bearer " + it)
        }
        val response = client.send(request.build(), HttpResponse.BodyHandlers.ofString())
        require(response.statusCode() in 200..299)
        val receipt = InferenceJson.parse(response.body())
        require(receipt.path("attemptId").asText() == c.attemptId.toString())
        return receipt
    }
}
