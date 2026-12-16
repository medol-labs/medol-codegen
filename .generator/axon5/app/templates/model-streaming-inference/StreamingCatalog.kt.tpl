package <%= rootPackage %>.modelstreaminginference.runtime

import <%= rootPackage %>.modelinference.runtime.InferenceJson
import <%= rootPackage %>.modelstreaminginference.definestreamingbinding.*
import <%= rootPackage %>.modelstreaminginference.definestreamingcapability.*
import <%= rootPackage %>.modelstreaminginference.domain.types.*
import <%= rootPackage %>.modelstreaminginference.events.*
import <%= rootPackage %>.modelstreaminginference.streamingbinding.StreamingBindingState
import com.fasterxml.jackson.databind.ObjectMapper
import org.axonframework.eventsourcing.annotation.EventSourcingHandler
import org.axonframework.eventsourcing.annotation.reflection.EntityCreator
import org.axonframework.extension.spring.stereotype.EventSourced
import org.springframework.stereotype.Component
import java.util.UUID

@Component
class StreamingSchemaService : DefineStreamingCapabilityService {
    private val mapper = ObjectMapper()
    override fun execute(input: DefineStreamingCapabilityInput): DefineStreamingCapabilityResult = with(input) {
        require(operation.matches(Regex("[A-Za-z0-9_-]+(?:[.][A-Za-z0-9_-]+)*[.@]v[1-9][0-9]*")))
        require(listOf(inputFormat, outputFormat).all { it.isNotBlank() && it == it.trim() })
        val schemas = InferenceJson.contract(inputSchema, outputSchema)
        val contract = listOf(schemas, inputFormat, outputFormat, processingMode.name, correlationMode.name, allowsFrameSkipping)
        DefineStreamingCapabilityResult.Succeeded(InferenceJson.digest(mapper.writeValueAsString(contract)))
    }
}

// Read and append against the same catalog tag so competing activations cannot both win.
@EventSourced(idType = String::class, tagKey = "streamingCatalog")
class StreamingCatalog @EntityCreator constructor() {
    private val definitions = mutableMapOf<UUID, StreamingCapabilityDefinedEvent>()
    private val enabled = mutableSetOf<UUID>()
    private val bindings = mutableSetOf<UUID>()
    private val active = mutableMapOf<UUID, StreamingBindingActivatedEvent>()

    @EventSourcingHandler fun evolve(e: StreamingCapabilityDefinedEvent) = apply { definitions[e.capabilityId] = e }
    @EventSourcingHandler fun evolve(e: StreamingCapabilityEnabledEvent) = apply { enabled.add(e.capabilityId) }
    @EventSourcingHandler fun evolve(e: StreamingCapabilityDisabledEvent) = apply { enabled.remove(e.capabilityId) }
    @EventSourcingHandler fun evolve(e: StreamingBindingDefinedEvent) = apply { bindings.add(e.bindingId) }
    @EventSourcingHandler fun evolve(e: StreamingBindingActivatedEvent) = apply { active[e.capabilityId] = e }
    @EventSourcingHandler fun evolve(e: StreamingBindingDisabledEvent) = apply {
        if (active[e.capabilityId]?.bindingId == e.bindingId) active.remove(e.capabilityId)
    }

    fun newCapability(id: UUID) = require(id !in definitions) { "Capability ID already used" }

    private fun capability(id: UUID): StreamingCapabilityDefinedEvent {
        require(id in enabled) { "Streaming capability is disabled or unknown" }
        return requireNotNull(definitions[id])
    }

    fun checkDefinition(command: DefineStreamingBindingCommand): StreamingCapabilityDefinedEvent = with(command) {
        require(bindingId !in bindings && revision > 0)
        require(providerKey.matches(Regex("[A-Za-z0-9_-]{1,100}")) && modelVersion.isNotBlank())
        val contract = capability(capabilityId)
        require(maxInFlightFrames > 0 && maxBatchSize > 0)
        with(defaultPolicy) {
            require(targetFramesPerSecond > 0 && maxBufferedFrames > 0 && maxFrameAgeMs > 0 && maxResultAgeMs > 0)
            require(idleTimeoutSeconds > 0 && reconnectTimeoutSeconds > 0)
            require(contract.allowsFrameSkipping || backpressurePolicy == StreamBackpressurePolicy.BLOCK)
        }
        if (contract.processingMode == StreamProcessingMode.STATEFUL || contract.correlationMode != StreamCorrelationMode.PER_FRAME) {
            require(executionMode == StreamingExecutionMode.NATIVE_STREAM && maxInFlightFrames == 1 && maxBatchSize == 1)
        }
        contract
    }

    fun checkManual(event: StreamingBindingDefinedEvent) {
        val contract = capability(event.capabilityId)
        require(event.operation == contract.operation && event.schemaDigest == contract.schemaDigest)
<% if (integrated) { -%>
        require(event.modelRoute == null)
<% } -%>
    }

    fun checkActivation(state: StreamingBindingState) {
        val contract = capability(requireNotNull(state.capabilityId))
        require(contract.operation == state.operation && contract.schemaDigest == state.schemaDigest)
        require(contract.capabilityId !in active) { "Another streaming revision is active" }
    }

    fun checkDeactivation(state: StreamingBindingState) {
        require(requireNotNull(active[state.capabilityId]).bindingId == state.bindingId)
    }

    fun resolve(id: UUID): StreamingBindingActivatedEvent {
        capability(id)
        return requireNotNull(active[id]) { "No active streaming binding" }
    }
}
