package <%= rootPackage %>.modelintegration.runtime

import <%= rootPackage %>.modelintegration.domain.types.*
import <%= rootPackage %>.modelstreaminginference.definestreamingbinding.*
import <%= rootPackage %>.modelstreaminginference.domain.types.*
import <%= rootPackage %>.modelstreaminginference.events.StreamingBindingDefinedEvent
import <%= rootPackage %>.modelstreaminginference.streamingbinding.*
import <%= rootPackage %>.shared.application.metadata.MetadataFactory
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
<% if (streamingCatalog) { -%>
import <%= rootPackage %>.modelstreaminginference.runtime.StreamingCatalog
<% } -%>

@Command
data class DefineIntegratedStreamingBinding(
    val capabilityId: UUID, val modelRevisionId: UUID, val revision: Long,
    val executionMode: StreamingExecutionMode, val maxInFlightFrames: Int,
    val maxBatchSize: Int, val defaultPolicy: StreamPolicy
) {
    @get:TargetEntityId val bindingId = UUID.randomUUID()
<% if (streamingCatalog) { -%>
    val streamingCatalogKey get() = "catalog"
<% } -%>
    val directoryKey get() = "directory"
    val reservation get() = StreamingBindingCapabilityIdRevisionSelection(capabilityId.toString(), revision.toString())
}

@RestController
class IntegratedStreamingBindingResource(private val gateway: CommandGateway, private val mapper: ObjectMapper) {
    @PreAuthorize("hasAuthority('*:*') or hasAuthority('define_streaming_binding:execute')")
    @PostMapping("/streamingbinding/defineintegratedstreamingbinding")
    fun define(@RequestBody body: JsonNode, request: HttpServletRequest): java.util.concurrent.CompletableFuture<DefineStreamingBindingCommand> {
        require(body.isObject && body.fieldNames().asSequence().toSet() == setOf(<%- streaming.inputs.map(i => JSON.stringify(i)).join(', ') %>))
        val command = mapper.treeToValue(body, DefineIntegratedStreamingBinding::class.java)
        return gateway.send(command, MetadataFactory.from(request)).resultMessage.thenApply { it.payload() as DefineStreamingBindingCommand }
    }
}

@Component
class IntegratedStreamingProvider(private val routes: ModelRouteResolver,
<% if (!streamingCatalog) { -%>
                                  private val capability: DefineStreamingBindingService,
<% } -%>
                                  private val decision: DefineStreamingBindingDecision) {
    @CommandHandler
    fun define(command: DefineIntegratedStreamingBinding,
               @InjectEntity(idProperty="bindingId") existing: StreamingBindingState,
               @InjectEntity(idProperty="reservation") reserved: StreamingBindingCapabilityIdRevisionReservationState,
               @InjectEntity(idProperty="directoryKey") directory: ModelDirectory,
<% if (streamingCatalog) { -%>
               @InjectEntity(idProperty="streamingCatalogKey") catalog: StreamingCatalog,
<% } -%>
               appender: EventAppender): DefineStreamingBindingCommand = with(command) {
        require(existing.currentState == null && !reserved.reserved && revision > 0)
        val route = routes.resolve(directory, modelRevisionId)
        val action = when (executionMode) {
<% for (const [mode, rule] of Object.entries(streaming.modes)) { -%>
            StreamingExecutionMode.<%= mode %> -> ModelAction.<%= rule.submissionActions[0].toUpperCase() %>
<% } -%>
        }
        val snapshot = route.freezeStreaming(action)
        val c = snapshot.streamingCapabilities
<% for (const field of streaming.boundedByCapabilities) { -%>
        require(<%= field %> in 1..c.<%= field %>)
<% } -%>
        with(defaultPolicy) {
            require(targetFramesPerSecond > 0 && maxBufferedFrames > 0 && maxFrameAgeMs > 0 && maxResultAgeMs > 0)
<% if (supervised) { -%>
            require(recoveryMode != StreamRecoveryMode.RESUME || c.supportsResume)
<% } else { -%>
            require(idleTimeoutSeconds > 0 && reconnectTimeoutSeconds > 0)
<% } -%>
        }
        val key = "mi_stream_" + modelRevisionId.toString().replace("-", "")
        val binding = DefineStreamingBindingCommand(bindingId, capabilityId, revision, key, snapshot.modelVersion,
            executionMode, maxInFlightFrames, maxBatchSize, c.warmupRequired, defaultPolicy)
<% if (streamingCatalog) { -%>
        val contract = catalog.checkDefinition(binding)
        require(contract.inputFormat in c.inputFormats && contract.outputFormat in c.outputFormats)
        require(contract.processingMode != StreamProcessingMode.STATEFUL || c.supportsStatefulInference)
        val result = DefineStreamingBindingResult.Succeeded(contract.operation, contract.schemaDigest<% if (supervised) { %>, snapshot.routeDigest<% } %>)
<% } else { -%>
        val input = DefineStreamingBindingInput(bindingId, capabilityId, revision, key, snapshot.modelVersion,
            executionMode, maxInFlightFrames, maxBatchSize, c.warmupRequired, defaultPolicy, snapshot)
        val result = capability.execute(input) as DefineStreamingBindingResult.Succeeded
        require(result.operation.isNotBlank() && result.schemaDigest.isNotBlank())
<% } -%>
        appender.append(decision.decide(binding, reserved, result).map {
            if (it is StreamingBindingDefinedEvent) it.copy(modelRoute = snapshot) else it
        })
        binding
    }
}
