package <%= rootPackage %>.modelinference.runtime

import <%= rootPackage %>.modelinference.createinferencetask.*
import <%= rootPackage %>.modelinference.definecapability.*
import <%= rootPackage %>.modelinference.dispatchcancellation.*
import <%= rootPackage %>.modelinference.dispatchinference.*
import <%= rootPackage %>.modelinference.observedueinferences.*
import <%= rootPackage %>.modelinference.retryinference.*
import <%= rootPackage %>.modelinference.startinferenceattempt.*
<% if (serviceClasses) { -%>
import <%= rootPackage %>.modelinference.domain.types.InferenceServiceClass
import <%= rootPackage %>.modelinference.events.BindingActivatedEvent
<% } -%>
import com.fasterxml.jackson.databind.*
import com.github.fge.jsonschema.main.JsonSchemaFactory
import org.springframework.stereotype.Component
import java.security.MessageDigest
import java.time.LocalDateTime
import java.time.ZoneOffset

internal fun inferenceNow(): LocalDateTime = LocalDateTime.now(ZoneOffset.UTC)

object InferenceJson {
    private val mapper = ObjectMapper().enable(DeserializationFeature.FAIL_ON_READING_DUP_TREE_KEY)
        .enable(DeserializationFeature.FAIL_ON_TRAILING_TOKENS)
        .enable(DeserializationFeature.USE_BIG_DECIMAL_FOR_FLOATS)
    private val factory = JsonSchemaFactory.byDefault()

    fun parse(text: String): JsonNode = mapper.readTree(text).also { require(!it.isMissingNode) }

    private fun normalized(n: JsonNode): Any = when {
        n.isObject -> n.fields().asSequence().associate { it.key to normalized(it.value) }.toSortedMap()
        n.isArray -> n.map { normalized(it) }
        else -> n
    }

    fun digest(text: String): String = java.util.HexFormat.of().formatHex(
        MessageDigest.getInstance("SHA-256").digest(mapper.writeValueAsBytes(normalized(parse(text))))
    )

    private fun schema(text: String): JsonNode {
        val node = parse(text)
        require(node.isObject)
        // Self-contained draft-04 only. Never resolve provider-supplied URLs.
        fun check(n: JsonNode) {
            if (n.isObject) {
                require(!n.has("\$ref")) { "Schema references are not supported" }
                if (n.has("\$schema")) require(n["\$schema"].asText() == "http://json-schema.org/draft-04/schema#")
            }
            n.forEach { check(it) }
        }
        check(node)
        require(factory.syntaxValidator.schemaIsValid(node)) { "Invalid JSON schema" }
        return node
    }

    fun contract(input: String, output: String): String = digest(listOf(schema(input), schema(output)).toString())

    fun matches(contract: String, value: JsonNode): Boolean =
        factory.getJsonSchema(schema(contract)).validate(value).isSuccess

    fun validate(contract: String, value: String) {
        require(matches(contract, parse(value))) { "Inference schema mismatch" }
    }
}

<% if (serviceClasses) { -%>
// Called only for a new, validated request. Implementations must verify business
// eligibility on the server, never trust a class supplied in the input document.
fun interface InferenceServiceClassPolicy {
    fun resolve(input: CreateInferenceTaskInput, binding: BindingActivatedEvent): InferenceServiceClass
}

<% } -%>
@Component
class InferencePorts<% if (serviceClasses) { %>(private val policy: InferenceServiceClassPolicy?)<% } %> : DefineCapabilityService, CreateInferenceTaskService,
    StartInferenceAttemptService, RetryInferenceService, DispatchInferenceService,
    DispatchCancellationService, ObserveDueInferencesService {

    override fun execute(input: DefineCapabilityInput): DefineCapabilityResult {
        require(input.operation.isNotBlank() && input.operation == input.operation.trim())
        return DefineCapabilityResult.Succeeded(InferenceJson.contract(input.inputSchema, input.outputSchema))
    }

    override fun execute(input: CreateInferenceTaskInput): CreateInferenceTaskResult {
        val b = input.catalog.resolve(input)
        return CreateInferenceTaskResult.Succeeded(input.caller, InferenceJson.digest(input.inputJson),
            b.bindingId, b.capabilityId, b.schemaDigest, b.revision, b.providerKey, b.modelVersion,
            b.executionMode, b.timeoutSeconds, b.maxAttempts, b.supportsCancellation, inferenceNow()<% if (serviceClasses) { %>,
            serviceClass = policy?.resolve(input, b) ?: InferenceServiceClass.BATCH<% } %>)
    }

    override fun execute(input: StartInferenceAttemptInput): StartInferenceAttemptResult =
        inferenceNow().let { StartInferenceAttemptResult.Succeeded(it, it.plusSeconds(input.timeoutSeconds)) }

    override fun execute(input: RetryInferenceInput): RetryInferenceResult =
        inferenceNow().let { RetryInferenceResult.Succeeded(it, it.plusSeconds(input.timeoutSeconds)) }

    override fun execute(input: DispatchInferenceInput): DispatchInferenceResult =
        DispatchInferenceResult.Succeeded(inferenceNow())

    override fun execute(input: DispatchCancellationInput): DispatchCancellationResult =
        DispatchCancellationResult.Succeeded(inferenceNow())

    override fun execute(input: ObserveDueInferencesInput): ObserveDueInferencesResult =
        ObserveDueInferencesResult.Succeeded(inferenceNow())
}
