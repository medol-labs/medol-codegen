package <%= rootPackage %>.modelintegration.runtime

import <%= rootPackage %>.modelintegration.domain.types.*
import <%= rootPackage %>.modelintegration.domain.types.ModelAction.*
import <%= rootPackage %>.shared.infrastructure.ai.AiDirectory
import com.fasterxml.jackson.databind.JsonNode
import com.fasterxml.jackson.databind.ObjectMapper
import org.springframework.stereotype.Component
import java.util.UUID

@Component
class IntegratedAiExecutor(private val routes: ModelRouteResolver, private val mapper: ObjectMapper) {
    fun bind(directory: ModelDirectory) = object : AiDirectory {
        override fun prepare(config: JsonNode): JsonNode {
            val route = routes.resolve(directory, UUID.fromString(config.path("modelRevisionId").asText()))
            val kind = config.path("kind").asText()
            require(kind in route.adapter.aiKinds)
            val action = if (kind == "model") INVOKE else SUBMIT
            if (action == SUBMIT) require(OBSERVE in route.model.supportedActions)
            return mapper.valueToTree(route.freeze(action))
        }

        override fun execute(snapshot: JsonNode, operation: String, id: String, input: JsonNode,
                             instructions: String?, remoteId: String?): JsonNode {
            val frozen = mapper.treeToValue(snapshot, ModelRouteSnapshot::class.java)
            val route = routes.frozen(directory, frozen)
            val action = if (remoteId == null) frozen.submissionAction else OBSERVE
            val body = mapper.createObjectNode().put("operation", operation).put("invocationId", id)
            if (remoteId == null) {
                body.set<JsonNode>("input", input)
                if (instructions != null) body.put("instructions", instructions)
            } else body.put("executionId", remoteId)
            val reply = route.adapter.execute(route, ModelCall(action, id, remoteId, body))
            if (remoteId == null || reply.has("invocationId")) require(reply.path("invocationId").asText() == id)
            if (remoteId != null) require(reply.path("executionId").asText() == remoteId)
            return reply
        }
    }
}
