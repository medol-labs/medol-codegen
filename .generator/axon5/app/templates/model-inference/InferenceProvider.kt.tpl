package <%= rootPackage %>.modelinference.runtime

import com.fasterxml.jackson.databind.JsonNode
import com.fasterxml.jackson.databind.ObjectMapper
import org.springframework.core.env.Environment
import org.springframework.stereotype.Component
import tech.medo.ai.runtime.core.inference.AttemptAction
import tech.medo.ai.runtime.core.inference.HttpInferenceClient
import tech.medo.ai.runtime.core.inference.InferenceCall as RuntimeCall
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
class HttpInferenceProvider(env: Environment, mapper: ObjectMapper) : InferenceProvider {
    private val client = HttpInferenceClient(env::getProperty, mapper)
    override fun supports(providerKey: String) = client.supports(providerKey)
    override fun submit(call: InferenceCall) = client.exchange(call.runtime(), AttemptAction.SUBMIT)
    override fun observe(call: InferenceCall) = client.exchange(call.runtime(), AttemptAction.OBSERVE)
    override fun cancel(call: InferenceCall) = client.exchange(call.runtime(), AttemptAction.CANCEL)

    private fun InferenceCall.runtime() = RuntimeCall(taskId, attemptId, providerKey, operation,
        modelVersion, executionMode, executionId, timeoutSeconds, input)
}
