package <%= rootPackage %>.modelintegration.runtime

import <%= rootPackage %>.modelintegration.domain.types.*
import <%= rootPackage %>.modelintegration.domain.types.ModelAction.*
import <%= rootPackage %>.modelinference.runtime.*
import <%= rootPackage %>.modelinference.inferencebinding.*
import <%= rootPackage %>.modelinference.events.BindingDefinedEvent
import <%= rootPackage %>.modelinference.definebinding.*
import <%= rootPackage %>.modelinference.domain.types.InferenceExecutionMode
import <%= rootPackage %>.shared.application.metadata.MetadataFactory
import tech.medo.ai.runtime.core.integration.ExecutionRoutes
import tech.medo.ai.runtime.core.integration.ProviderCalls
import com.fasterxml.jackson.databind.JsonNode
import com.fasterxml.jackson.databind.ObjectMapper
import jakarta.servlet.http.HttpServletRequest
import org.axonframework.messaging.commandhandling.annotation.Command
import org.axonframework.messaging.commandhandling.annotation.CommandHandler
import org.axonframework.messaging.commandhandling.gateway.CommandGateway
import org.axonframework.messaging.eventhandling.gateway.EventAppender
import org.axonframework.modelling.annotation.InjectEntity
import org.axonframework.modelling.annotation.TargetEntityId
import org.springframework.security.access.prepost.PreAuthorize
import org.springframework.stereotype.Component
import org.springframework.web.bind.annotation.*
import java.util.UUID

@Command
data class DefineIntegratedBinding(
    val capabilityId: UUID, val modelRevisionId: UUID, val revision: Long,
    val executionMode: InferenceExecutionMode, val timeoutSeconds: Long, val maxAttempts: Long
) {
    @get:TargetEntityId val bindingId = UUID.randomUUID()
    val catalogKey get() = "catalog"
    val directoryKey get() = "directory"
    val reservation get() = InferenceBindingCapabilityIdRevisionSelection(capabilityId.toString(), revision.toString())
}

@Command
data class ListBindingModels(val mode: InferenceExecutionMode) {
    @get:TargetEntityId val directoryKey = "directory"
}

data class BindingModelOption(val id: UUID, val label: String, val lookup: Boolean)

// Axon unwraps iterable command results. Preserve empty and multi-model responses.
data class BindingModelOptions(val items: List<BindingModelOption>)

@CrossOrigin
@RestController
class IntegratedBindingResource(private val gateway: CommandGateway, private val mapper: ObjectMapper) {
    @PreAuthorize("hasAuthority('*:*') or hasAuthority('define_binding:execute')")
    @GetMapping("/inferencebinding/models")
    fun options(@RequestParam("mode") mode: InferenceExecutionMode, request: HttpServletRequest) =
        gateway.send(ListBindingModels(mode), MetadataFactory.from(request)).resultMessage.thenApply { (it.payload() as BindingModelOptions).items }

    @PreAuthorize("hasAuthority('*:*') or hasAuthority('define_binding:execute')")
    @PostMapping("/inferencebinding/defineintegratedbinding")
    fun define(@RequestBody body: JsonNode, request: HttpServletRequest): java.util.concurrent.CompletableFuture<DefineBindingCommand> {
        require(body.isObject && body.fieldNames().asSequence().toSet() == setOf(<%- inference.inputs.map(i => JSON.stringify(i)).join(', ') %>))
        val command = mapper.treeToValue(body, DefineIntegratedBinding::class.java)
        return gateway.send(command, MetadataFactory.from(request)).resultMessage.thenApply { it.payload() as DefineBindingCommand }
    }
}

@Component
class IntegratedBindingHandler(private val routes: ModelRouteResolver, private val decision: DefineBindingDecision) {
    @CommandHandler
    fun options(command: ListBindingModels, @InjectEntity(idProperty="directoryKey") directory: ModelDirectory) =
        BindingModelOptions(directory.publishedIds().mapNotNull { id ->
            try {
                val route = routes.resolve(directory, id)
                val snapshot = bindingRoute(route, command.mode)
                val m = route.model
                BindingModelOption(id, "${m.serviceKey} #${m.serviceRevision} / ${m.modelKey} #${m.revision} (${m.modelVersion})",
                    snapshot.supportsLookupByCallId)
            } catch (_: IllegalArgumentException) { null }
              catch (_: NoSuchElementException) { null }
        })

    @CommandHandler
    fun define(command: DefineIntegratedBinding,
               @InjectEntity(idProperty="bindingId") existing: InferenceBindingState,
               @InjectEntity(idProperty="reservation") reserved: InferenceBindingCapabilityIdRevisionReservationState,
               @InjectEntity(idProperty="catalogKey") catalog: InferenceCatalog,
               @InjectEntity(idProperty="directoryKey") directory: ModelDirectory,
               appender: EventAppender): DefineBindingCommand {
        require(existing.currentState == null)
        val capability = catalog.capability(command.capabilityId)
        val route = routes.resolve(directory, command.modelRevisionId)
        val snapshot = bindingRoute(route, command.executionMode)
        val binding = DefineBindingCommand(command.bindingId, command.capabilityId, capability.operation,
            capability.schemaDigest, command.revision, "mi_" + command.modelRevisionId.toString().replace("-", ""),
            snapshot.modelVersion, command.executionMode, command.timeoutSeconds, command.maxAttempts,
            command.executionMode == InferenceExecutionMode.ASYNC && CANCEL in snapshot.supportedActions)
        catalog.checkBinding(binding)
        appender.append(decision.decide(binding, reserved).map {
            if (it is BindingDefinedEvent) it.copy(modelRoute = snapshot) else it
        })
        return binding
    }
}

fun bindingRoute(route: ModelRoute, mode: InferenceExecutionMode): ModelRouteSnapshot {
    val action = ExecutionRoutes.inferenceAction(route.model.runtime(), route.adapter.runtime(),
        mode == InferenceExecutionMode.ASYNC)
    return route.freeze(action.domain())
}

@Component
class IntegratedInferenceProvider(private val resolver: ModelRouteResolver, private val mapper: ObjectMapper) : InferenceProvider {
    // The worker selects this adapter only by an explicit frozen snapshot.
    override fun supports(providerKey: String) = false
    override fun submit(call: InferenceCall) = send(call, requireNotNull(call.modelRoute).submissionAction)
    override fun observe(call: InferenceCall) = send(call, OBSERVE)
    override fun cancel(call: InferenceCall) = send(call, CANCEL)

    fun verify(c: InferenceCall): ModelRoute {
        val snapshot = requireNotNull(c.modelRoute)
        val route = resolver.frozen(requireNotNull(c.directory), snapshot)
        require(snapshot == bindingRoute(route, InferenceExecutionMode.valueOf(c.executionMode)))
        require(c.modelVersion == snapshot.modelVersion)
        return route
    }

    private fun send(c: InferenceCall, action: ModelAction): JsonNode {
        val route = verify(c)
        val snapshot = requireNotNull(c.modelRoute)
        return ProviderCalls.inference(mapper, route.model.runtime(), snapshot.submissionAction.runtime(), action.runtime(),
            c.taskId, c.attemptId, c.operation, c.executionMode, c.executionId, c.input, c.timeoutSeconds) {
            route.adapter.execute(route, it.domain())
        }
    }
}
