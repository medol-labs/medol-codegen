package <%= rootPackage %>.modelinference.runtime

import <%= rootPackage %>.modelinference.events.*
import <%= rootPackage %>.modelinference.createinferencetask.*
import <%= rootPackage %>.modelinference.completeinference.CompleteInferenceCommand
import <%= rootPackage %>.modelinference.definebinding.DefineBindingCommand
import <%= rootPackage %>.modelinference.inferencebinding.InferenceBindingState
import <%= rootPackage %>.modelinference.inferencetask.InferenceTaskState
import org.axonframework.eventsourcing.annotation.EventSourcingHandler
import org.axonframework.eventsourcing.annotation.reflection.EntityCreator
import org.axonframework.extension.spring.stereotype.EventSourced
import java.util.UUID

// Only catalog events share this consistency boundary. Task traffic has independent tags.
@EventSourced(idType = String::class, tagKey = "inferenceCatalog")
class InferenceCatalog @EntityCreator constructor() {
    private val definitions = mutableMapOf<UUID, CapabilityDefinedEvent>()
    private val enabled = mutableSetOf<UUID>()
    private val active = mutableMapOf<String, BindingActivatedEvent>()

    @EventSourcingHandler
    fun evolve(e: CapabilityDefinedEvent) = apply { definitions[e.capabilityId] = e }

    @EventSourcingHandler
    fun evolve(e: CapabilityEnabledEvent) = apply { enabled.add(e.capabilityId) }

    @EventSourcingHandler
    fun evolve(e: CapabilityDisabledEvent) = apply { enabled.remove(e.capabilityId) }

    @EventSourcingHandler
    fun evolve(e: BindingActivatedEvent) = apply { active[e.operation] = e }

    @EventSourcingHandler
    fun evolve(e: BindingDisabledEvent) = apply {
        if (active[e.operation]?.bindingId == e.bindingId) active.remove(e.operation)
    }

    private fun definition(id: UUID?, operation: String?, digest: String?): CapabilityDefinedEvent {
        val d = requireNotNull(definitions[id]) { "Unknown inference capability" }
        require(d.operation == operation && d.schemaDigest == digest) { "Capability snapshot mismatch" }
        return d
    }

<% if (integrated) { -%>
    fun capability(id: UUID) = requireNotNull(definitions[id]).also { require(id in enabled) }
    fun route(operation: String) = active[operation]?.modelRoute
<% } -%>
    fun checkBinding(c: DefineBindingCommand) {
        require(c.capabilityId in enabled)
        definition(c.capabilityId, c.operation, c.schemaDigest)
        require(c.providerKey.matches(Regex("[a-zA-Z0-9_-]{1,100}")) && c.modelVersion.isNotBlank())
    }

    fun checkActivation(s: InferenceBindingState) {
        require(s.capabilityId in enabled)
        definition(s.capabilityId, s.operation, s.schemaDigest)
        require(s.operation !in active) { "An inference binding is already active" }
    }

    fun resolve(i: CreateInferenceTaskInput): BindingActivatedEvent {
        val b = requireNotNull(active[i.operation]) { "No active inference binding" }
        require(b.capabilityId in enabled)
        val d = definition(b.capabilityId, b.operation, b.schemaDigest)
        InferenceJson.validate(d.inputSchema, i.inputJson)
        return b
    }

    fun outputSchema(s: InferenceTaskState): String =
        definition(s.capabilityId, s.operation, s.schemaDigest).outputSchema

    fun checkOutput(s: InferenceTaskState, c: CompleteInferenceCommand) {
        InferenceJson.validate(outputSchema(s), c.outputJson)
        require(c.outputDigest == InferenceJson.digest(c.outputJson))
    }
}

@EventSourced(idType = UUID::class, tagKey = "inferenceRequest")
class InferenceRequests @EntityCreator constructor() {
    private val byCaller = mutableMapOf<UUID, InferenceTaskCreatedEvent>()

    @EventSourcingHandler
    fun evolve(e: InferenceTaskCreatedEvent) = apply { byCaller[e.callerScope] = e }

    fun previous(caller: UUID, c: CreateInferenceTaskCommand): CreateInferenceTaskCommand? {
        val e = byCaller[caller] ?: return null
        require(e.operation == c.operation && e.inputDigest == InferenceJson.digest(c.inputJson)) {
            "Request ID already used with different input"
        }
        return c.copy(taskId = e.taskId)
    }
}
