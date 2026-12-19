package <%= rootPackage %>.modelinference.runtime

<% if (inferenceRuntime) { -%>
typealias InferenceJson = tech.medo.ai.runtime.core.InferenceJson
<% } else { -%>
import com.fasterxml.jackson.databind.*
import com.github.fge.jsonschema.main.JsonSchemaFactory
import java.security.MessageDigest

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
<% } -%>
