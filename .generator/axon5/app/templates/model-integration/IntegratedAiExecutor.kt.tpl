package <%= rootPackage %>.modelintegration.runtime

import <%= rootPackage %>.modelintegration.domain.types.*
import <%= rootPackage %>.modelintegration.domain.types.ModelAction.*
import <%= rootPackage %>.shared.infrastructure.ai.AiDirectory
import tech.medo.ai.runtime.core.integration.ExecutionRoutes
import tech.medo.ai.runtime.core.integration.ProviderCalls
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
            val action = ExecutionRoutes.aiAction(route.model.runtime(), route.adapter.runtime(), kind)
            return mapper.valueToTree(route.freeze(action.domain()))
        }

        override fun execute(snapshot: JsonNode, operation: String, id: String, input: JsonNode,
                             instructions: String?, remoteId: String?): JsonNode {
            val frozen = mapper.treeToValue(snapshot, ModelRouteSnapshot::class.java)
            val route = routes.frozen(directory, frozen)
            return ProviderCalls.ai(mapper, frozen.submissionAction.runtime(), operation, id, input, instructions, remoteId) {
                route.adapter.execute(route, it.domain())
            }
        }
    }
}
