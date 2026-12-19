package <%= rootPackage %>.modelstreaminginference.runtime

import <%= rootPackage %>.modelinference.runtime.InferenceJson
import <%= rootPackage %>.modelstreaminginference.definestreamingbinding.*
import <%= rootPackage %>.modelstreaminginference.definestreamingcapability.*
import <%= rootPackage %>.modelstreaminginference.domain.types.*
import <%= rootPackage %>.modelstreaminginference.events.*
import <%= rootPackage %>.modelstreaminginference.streamingbinding.StreamingBindingState
<% if (managed) { -%>
import <%= rootPackage %>.modelstreaminginference.activatestreamingbinding.*
<% } -%>
import com.fasterxml.jackson.databind.ObjectMapper
import org.axonframework.eventsourcing.annotation.EventSourcingHandler
import org.axonframework.eventsourcing.annotation.reflection.EntityCreator
import org.axonframework.extension.spring.stereotype.EventSourced
import org.springframework.stereotype.Component
import java.util.UUID

@Component
class StreamingSchemaService : DefineStreamingCapabilityService {
<% if (!managed) { -%>
    private val mapper = ObjectMapper()
<% } -%>
    override fun execute(input: DefineStreamingCapabilityInput): DefineStreamingCapabilityResult = with(input) {
        require(operation.matches(Regex("[A-Za-z0-9_-]+(?:[.][A-Za-z0-9_-]+)*[.@]v[1-9][0-9]*")))
<% if (managed) { -%>
        val contract = tech.medo.ai.runtime.api.StreamContract(inputFormat, outputFormat,
            tech.medo.ai.runtime.api.StreamProcessingMode.valueOf(processingMode.name),
            tech.medo.ai.runtime.api.StreamCorrelationMode.valueOf(correlationMode.name), allowsFrameSkipping,
            tech.medo.ai.runtime.api.StreamContinuityRequirement.valueOf(continuity.name), allowsRestart, allowsResume)
        DefineStreamingCapabilityResult.Succeeded(tech.medo.ai.runtime.core.StreamingSchema.digest(inputSchema, outputSchema, contract))
<% } else { -%>
        require(listOf(inputFormat, outputFormat).all { it.isNotBlank() && it == it.trim() })
        val schemas = InferenceJson.contract(inputSchema, outputSchema)
        val contract = listOf(schemas, inputFormat, outputFormat, processingMode.name, correlationMode.name, allowsFrameSkipping<% if (managed) { %>, continuity.name<% } %><% if (supervised) { %>, allowsRestart, allowsResume<% } %>)
        DefineStreamingCapabilityResult.Succeeded(InferenceJson.digest(mapper.writeValueAsString(contract)))
<% } -%>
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

<% if (managed) { -%>
    private val revoked = mutableSetOf<UUID>()

    private fun removeActive(capability: UUID, binding: UUID) {
        if (active[capability]?.bindingId == binding) active.remove(capability)
    }
    @EventSourcingHandler fun evolve(e: StreamingBindingRetiredEvent) = apply { removeActive(e.capabilityId,e.bindingId) }
    @EventSourcingHandler fun evolve(e: StreamingBindingSwitchedEvent) = apply { removeActive(e.capabilityId,e.bindingId) }
    @EventSourcingHandler fun evolve(e: StreamingBindingRevokedEvent) = apply {
        revoked.add(e.bindingId)
        removeActive(e.capabilityId,e.bindingId)
    }

    // A worker needs only the revocation status of its pinned binding.
    internal fun forDelivery(binding: UUID) = StreamingCatalog().also {
        if (isRevoked(binding)) it.revoked.add(binding)
    }

    fun isRevoked(id: UUID?) = id in revoked
    fun requireAllowed(id: UUID?) = require(id != null && !isRevoked(id)) { "Streaming revision revoked" }

    fun checkSwitch(current: StreamingBindingState, replacement: StreamingBindingState) {
        checkDeactivation(current)
        val contract = capability(requireNotNull(current.capabilityId))
        requireAllowed(replacement.bindingId)
        require(current.bindingId != replacement.bindingId && replacement.capabilityId == current.capabilityId)
        require(contract.operation == replacement.operation && contract.schemaDigest == replacement.schemaDigest)
    }

    fun activateReplacement(replacement: StreamingBindingState, decision: ActivateStreamingBindingDecision): List<Any> {
        val command = ActivateStreamingBindingCommand(requireNotNull(replacement.bindingId))
        val activated = decision.decide(command, replacement).single() as StreamingBindingActivatedEvent
        require(activated.bindingId == replacement.bindingId && activated.capabilityId == replacement.capabilityId)
        return listOf(activated<% if (integrated) { %>.copy(modelRoute = replacement.modelRoute)<% } %>)
    }
<% } -%>
    fun newCapability(id: UUID) = require(id !in definitions) { "Capability ID already used" }

    fun capability(id: UUID): StreamingCapabilityDefinedEvent {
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
<% if (supervised) { -%>
            with(timeouts) {
                require(listOf(allocationTimeoutSeconds, readyTimeoutSeconds, controlTimeoutSeconds, pauseTimeoutSeconds,
                    cleanupTimeoutSeconds, idleTimeoutSeconds, reconnectTimeoutSeconds).all { it in 1..Int.MAX_VALUE.toLong() })
            }
<% if (managed) { -%>
            require(resources.resourceClass.isNotBlank() && resources.resourcePoolKey.isNotBlank() && resources.capacityUnits > 0)
            require(checkpointIntervalSeconds in 1..Int.MAX_VALUE.toLong())
            require(metricsIntervalSeconds in 1 until timeouts.idleTimeoutSeconds)
            if (contract.continuity == StreamContinuityRequirement.GAP_TOLERANT) {
                require(contract.allowsFrameSkipping && maxGapFrames > 0)
            } else require(maxGapFrames == 0L)
            if (contract.continuity == StreamContinuityRequirement.CONTIGUOUS)
                require(!contract.allowsFrameSkipping && backpressurePolicy == StreamBackpressurePolicy.BLOCK)
<% } -%>
            when (recoveryMode) {
                StreamRecoveryMode.RESTART -> require(contract.allowsRestart)
                StreamRecoveryMode.RESUME -> require(contract.allowsResume && executionMode == StreamingExecutionMode.NATIVE_STREAM)
                StreamRecoveryMode.FAIL -> Unit
            }
<% } else { -%>
            require(idleTimeoutSeconds > 0 && reconnectTimeoutSeconds > 0)
<% } -%>
            require(contract.allowsFrameSkipping || backpressurePolicy == StreamBackpressurePolicy.BLOCK)
        }
        if (contract.processingMode == StreamProcessingMode.STATEFUL || contract.correlationMode != StreamCorrelationMode.PER_FRAME) {
            require(executionMode == StreamingExecutionMode.NATIVE_STREAM && maxInFlightFrames == 1 && maxBatchSize == 1)
        }
        contract
    }

    fun checkManual(event: StreamingBindingDefinedEvent) {
        val contract = capability(event.capabilityId)
<% if (supervised) { -%>
        require(event.routeDigest.isNotBlank())
<% } -%>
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
