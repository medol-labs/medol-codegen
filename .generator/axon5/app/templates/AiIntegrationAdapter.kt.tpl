package <%= rootPackage %>.shared.infrastructure.ai

import com.fasterxml.jackson.databind.DeserializationFeature
import com.fasterxml.jackson.databind.JsonNode
import com.fasterxml.jackson.databind.ObjectMapper
import org.springframework.beans.factory.annotation.Value
import org.springframework.core.env.Environment
import org.springframework.stereotype.Component
import java.io.IOException
import java.net.URI
import java.net.http.HttpClient
import java.net.http.HttpRequest
import java.net.http.HttpResponse
import java.security.MessageDigest
import java.time.Duration
import java.util.HexFormat
import javax.sql.DataSource

class AiExecutionUnresolved(val status: String = "unknown") :
    IllegalStateException("AI execution is pending or its outcome could not be verified.")

class AiExecutionFailed(val status: String = "failed") :
    IllegalStateException("AI execution returned an unsuccessful result.")

interface AiDirectory {
    fun prepare(config: JsonNode): JsonNode
    fun execute(snapshot: JsonNode, operation: String, id: String, input: JsonNode,
                instructions: String?, remoteId: String?): JsonNode
}

@Component
class AiIntegrationAdapter(
    private val mapper: ObjectMapper,
    dataSource: DataSource,
    @Value("\${medol.ai.operations:}") operationsJson: String,
    private val environment: Environment,
) {
    private val records = AiInvocationRecords(dataSource)
    private val http = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(5)).build()
    private val operations by lazy {
        val value = mapper.readTree(operationsJson.ifBlank { "{}" })
        check(value.isObject) { "MEDOL_AI_OPERATIONS must be a JSON object." }
        value
    }

    fun validateOperation(operation: String, integrated: Boolean) {
        val config = operations.path(operation)
        if (!config.has("modelRevisionId")) return
        require(integrated) { "AI operation has no local model directory binding" }
        require(!config.has("endpoint") && !config.has("model") && !config.has("tokenEnv"))
        java.util.UUID.fromString(config.path("modelRevisionId").asText())
        when (config.path("kind").asText()) {
            "model" -> require(config.path("instructions").asText("").isNotBlank())
            "externalAgent" -> require(!config.has("instructions"))
            else -> error("Unsupported AI execution kind")
        }
    }

    fun <T> execute(operation: String, invocationId: String, input: Any, resultType: Class<T>,
                    directory: AiDirectory? = null): T {
        val route = operations.path(operation)
        val payload = mapper.valueToTree<JsonNode>(input)
        val fingerprint = HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(
            mapper.writeValueAsBytes(canonical(mapper.valueToTree(mapOf("operation" to operation, "input" to payload)))),
        ))
        val record = try {
            records.find(invocationId) ?: run {
                val initial = state("dispatching")
                if (route.has("modelRevisionId")) {
                    validateOperation(operation, directory != null)
                    initial.set<JsonNode>("modelRoute", requireNotNull(directory).prepare(route))
                    initial.put("operationDigest", HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256")
                        .digest(mapper.writeValueAsBytes(canonical(route)))))
                    initial.put("contract", operation + "/" + resultType.name)
                } else direct(route)
                records.claim(invocationId, fingerprint, initial.toString())
            }
        } catch (_: java.sql.SQLException) {
            throw AiExecutionUnresolved()
        }
        check(record.fingerprint == fingerprint) { "AI invocation ID was already used with different input." }
        val previous = mapper.readTree(record.state)
        val status = previous.path("status").asText()
        val current = if (record.claimed || status == "running") {
            val next = if (previous.has("modelRoute")) {
                if (previous.path("contract").asText() != operation + "/" + resultType.name) throw AiExecutionUnresolved()
                val snapshot = previous.path("modelRoute")
                val result = try {
                    val remote = if (record.claimed) null else previous.path("remoteId").asText()
                    val reply = requireNotNull(directory).execute(snapshot, operation, invocationId, payload,
                        if (record.claimed) route.get("instructions")?.asText() else null, remote)
                    terminalAgentState(reply) ?: run {
                        val handle = reply.path("executionId").asText("")
                        require(snapshot.path("submissionAction").asText() == "SUBMIT" &&
                            handle.matches(Regex("[A-Za-z0-9_-]{1,128}")) &&
                            reply.path("status").asText() in setOf("running", "pending", "accepted"))
                        state("running").put("remoteId", handle)
                    }
                } catch (_: Exception) {
                    if (record.claimed) state("unknown") else previous
                }
                result.deepCopy<com.fasterxml.jackson.databind.node.ObjectNode>().apply {
                    set<JsonNode>("modelRoute", snapshot)
                    put("operationDigest", previous.path("operationDigest").asText())
                    put("contract", previous.path("contract").asText())
                }
            } else try {
                if (route.has("modelRevisionId")) throw AiExecutionUnresolved()
                val (kind, endpoint, token) = direct(route)
                if (record.claimed) {
                    if (kind == "model") runModel(route, endpoint, token, payload)
                    else submitAgent(endpoint, token, operation, invocationId, payload)
                } else if (kind == "externalAgent" && previous.path("endpoint").asText() == endpoint) {
                    observeAgent(endpoint, token, previous.path("remoteId").asText()) ?: previous
                } else previous
            } catch (_: AiExecutionUnresolved) {
                if (record.claimed) state("unknown") else previous
            }
            try {
                mapper.readTree(records.update(invocationId, record.state, mapper.writeValueAsString(next)))
            } catch (_: java.sql.SQLException) {
                throw AiExecutionUnresolved()
            }
        } else previous
        return when (current.path("status").asText()) {
            "completed" -> decodeOutput(current.path("output"), resultType)
            "failed", "rejected" -> throw AiExecutionFailed(current.path("status").asText())
            "running", "dispatching" -> throw AiExecutionUnresolved("pending")
            else -> throw AiExecutionUnresolved()
        }
    }

    private fun direct(route: JsonNode): Triple<String,String,String> {
        check(route.isObject) { "AI operation is not configured." }
        val kind = route.path("kind").asText()
        check(kind == "model" || kind == "externalAgent") { "Unsupported AI execution kind." }
        check(kind != "model" || (route.path("model").asText().isNotBlank() &&
            route.path("instructions").asText().isNotBlank())) { "AI model and instructions are required." }
        val endpoint = endpoint(route)
        val tokenEnv = route.path("tokenEnv").asText()
        check(tokenEnv.isNotBlank()) { "AI upstream credential property is missing." }
        val token = environment.getProperty(tokenEnv).orEmpty()
        check(token.isNotBlank()) { "AI upstream credential is missing." }
        return Triple(kind, endpoint, token)
    }

    private fun canonical(node: JsonNode): JsonNode = when {
        node.isObject -> mapper.createObjectNode().apply {
            node.fieldNames().asSequence().sorted().forEach { key -> set<JsonNode>(key, canonical(node.get(key))) }
        }
        node.isArray -> mapper.createArrayNode().apply { node.forEach { add(canonical(it)) } }
        else -> node
    }

    private fun runModel(route: JsonNode, endpoint: String, token: String, input: JsonNode): JsonNode {
        val model = route.path("model").asText()
        val instructions = route.path("instructions").asText()
        val response = request(endpoint, token, mapOf(
            "model" to model,
            "response_format" to mapOf("type" to "json_object"),
            "messages" to listOf(
                mapOf("role" to "system", "content" to instructions),
                mapOf("role" to "user", "content" to mapper.writeValueAsString(input)),
            ),
        )).path("choices").path(0)
        if (response.path("finish_reason").asText() != "stop") return state("failed")
        val output = try {
            mapper.readTree(response.path("message").path("content").asText())
        } catch (_: IOException) {
            return state("failed")
        }
        return completed(output)
    }

    private fun submitAgent(
        endpoint: String, token: String, operation: String, invocationId: String, input: JsonNode,
    ): JsonNode {
        val response = request("$endpoint/executions", token, mapOf(
            "operation" to operation, "invocationId" to invocationId, "input" to input,
        ))
        if (response.path("invocationId").asText() != invocationId) throw AiExecutionUnresolved()
        terminalAgentState(response)?.let { return it }
        val remoteId = response.path("executionId").asText()
        if (!remoteId.matches(Regex("[A-Za-z0-9_-]{1,128}")) ||
            response.path("status").asText() !in setOf("accepted", "running", "pending")) throw AiExecutionUnresolved()
        return state("running").put("remoteId", remoteId).put("endpoint", endpoint)
    }

    private fun observeAgent(endpoint: String, token: String, remoteId: String): JsonNode? {
        if (!remoteId.matches(Regex("[A-Za-z0-9_-]{1,128}"))) throw AiExecutionUnresolved()
        val response = request("$endpoint/executions/$remoteId", token)
        if (response.path("executionId").asText() != remoteId) throw AiExecutionUnresolved()
        return terminalAgentState(response)
    }

    private fun terminalAgentState(response: JsonNode): JsonNode? = when (val status = response.path("status").asText()) {
        "completed" -> completed(response.path("output"))
        "failed", "rejected" -> state(status)
        else -> null
    }

    private fun state(status: String) = mapper.createObjectNode().put("status", status)

    private fun completed(output: JsonNode?): JsonNode =
        if (output?.isObject == true) state("completed").set<JsonNode>("output", output) else state("failed")

    private fun endpoint(route: JsonNode): String {
        val value = route.path("endpoint").asText().trimEnd('/')
        val uri = URI.create(value)
        check(uri.host != null && uri.rawUserInfo == null && uri.rawQuery == null && uri.rawFragment == null &&
            (uri.scheme == "https" || (uri.scheme == "http" && uri.host in setOf("localhost", "127.0.0.1", "[::1]")))) {
            "AI upstream must use HTTPS (HTTP is allowed on loopback only)."
        }
        return value
    }

    private fun request(endpoint: String, token: String, body: Any? = null): JsonNode {
        val request = HttpRequest.newBuilder(URI.create(endpoint))
            .timeout(Duration.ofSeconds(15))
            .header("Authorization", "Bearer $token")
            .apply {
                if (body != null) header("Content-Type", "application/json")
                    .POST(HttpRequest.BodyPublishers.ofString(mapper.writeValueAsString(body)))
            }.build()
        try {
            val response = http.send(request, HttpResponse.BodyHandlers.ofString())
            if (response.statusCode() !in 200..299) throw AiExecutionUnresolved()
            return mapper.readTree(response.body()) ?: throw AiExecutionUnresolved()
        } catch (_: IOException) {
            throw AiExecutionUnresolved()
        } catch (_: InterruptedException) {
            Thread.currentThread().interrupt()
            throw AiExecutionUnresolved()
        }
    }

    private fun <T> decodeOutput(output: JsonNode, resultType: Class<T>): T {
        if (!output.isObject) throw AiExecutionFailed()
        try {
            return mapper.readerFor(resultType)
                .with(DeserializationFeature.FAIL_ON_UNKNOWN_PROPERTIES)
                .with(DeserializationFeature.FAIL_ON_NULL_FOR_PRIMITIVES)
                .with(DeserializationFeature.FAIL_ON_MISSING_CREATOR_PROPERTIES)
                .readValue<T>(output.traverse(mapper))
        } catch (_: IOException) {
            throw AiExecutionFailed()
        }
    }
}

private class AiInvocationRecords(private val dataSource: DataSource) {
    data class Record(val fingerprint: String, val state: String, val claimed: Boolean)

    // Use an independent committed connection: rolling back the command must not undo the dispatch claim.
    fun find(id: String): Record? = dataSource.connection.use { read(it, id, false) }

    fun claim(id: String, fingerprint: String, initial: String): Record = dataSource.connection.use { connection ->
        connection.autoCommit = true
        val claimed = connection.prepareStatement(
            "INSERT INTO medol_ai_invocation (invocation_id, fingerprint, state) VALUES (?, ?, ?) ON CONFLICT DO NOTHING",
        ).use {
            it.setString(1, id)
            it.setString(2, fingerprint)
            it.setString(3, initial)
            it.executeUpdate() == 1
        }
        read(connection, id, claimed) ?: throw AiExecutionUnresolved()
    }

    fun update(id: String, previous: String, next: String): String = dataSource.connection.use { connection ->
        connection.autoCommit = true
        connection.prepareStatement("UPDATE medol_ai_invocation SET state = ? WHERE invocation_id = ? AND state = ?").use {
            it.setString(1, next)
            it.setString(2, id)
            it.setString(3, previous)
            it.executeUpdate()
        }
        read(connection, id, false)?.state ?: throw AiExecutionUnresolved()
    }

    private fun read(connection: java.sql.Connection, id: String, claimed: Boolean): Record? =
        connection.prepareStatement("SELECT fingerprint, state FROM medol_ai_invocation WHERE invocation_id = ?").use {
            it.setString(1, id)
            it.executeQuery().use { result ->
                if (result.next()) Record(result.getString(1), result.getString(2), claimed) else null
            }
        }
}
