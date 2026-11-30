package <%= rootPackage %>.management.infrastructure

import com.fasterxml.jackson.databind.JsonNode
import com.fasterxml.jackson.databind.ObjectMapper
import com.fasterxml.jackson.databind.node.ObjectNode
import org.springframework.boot.context.event.ApplicationReadyEvent
import org.springframework.context.event.EventListener
import org.springframework.core.io.ClassPathResource
import org.springframework.security.access.prepost.PreAuthorize
import org.springframework.stereotype.Service
import org.springframework.web.bind.annotation.GetMapping
import org.springframework.web.bind.annotation.RestController
import java.util.UUID

@Service
class AssistantManagementService(private val store: ManagementStore, private val mapper: ObjectMapper) {
    private val catalog = ClassPathResource("assistant-definitions.json").inputStream.use { mapper.readTree(it) }
    private val definitions = catalog.path("assistants").associateBy {
        UUID.nameUUIDFromBytes(("medol:assistant:" + it.path("name").asText()).toByteArray(Charsets.UTF_8))
    }
    private val candidates = catalog.path("candidates").associateBy {
        it.path("kind").asText() + ":" + it.path("context").asText() + "." + it.path("element").asText()
    }
    private val grantKeys = candidates.flatMap { (key, candidate) ->
        if (candidate.path("kind").asText() == "query") candidate.path("fields").map { key + "#" + it.asText() } else listOf(key)
    }.toSet()

    @EventListener(ApplicationReadyEvent::class)
    fun synchronize() = store.locked("assistant") {
        for ((key, candidate) in candidates) {
            val id = UUID.nameUUIDFromBytes(("medol:assistant-capability:" + key).toByteArray(Charsets.UTF_8))
            val fields = candidate.path("fields").map { it.asText() }.sorted()
            val prior = store.record("assistant", id)
            if (prior == null || !prior.path("available").asBoolean() || prior.path("analysisFields").map { it.asText() } != fields) {
                val row = mapper.createObjectNode().put("capabilityId", id.toString()).put("capability", key).put("available", true)
                row.set<JsonNode>("analysisFields", mapper.valueToTree(fields))
                store.save("assistant", "Capability", id, row, "AssistantCapabilitySynced", "system")
            }
        }
        for (row in store.matching("assistant", "Capability", "1=1")) {
            if (row.path("available").asBoolean() && row.path("capability").asText() !in candidates) {
                row.put("available", false)
                store.save("assistant", "Capability", UUID.fromString(row.path("capabilityId").asText()), row, "AssistantCapabilitySynced", "system")
            }
        }
        for ((id, definition) in definitions) {
            val row = store.record("assistant", id)
            if (row == null) {
                val fresh = mapper.createObjectNode().put("assistantId", id.toString())
                    .put("assistantName", definition.path("name").asText()).put("enabled", false)
                fresh.putArray("grantedCapabilities")
                store.save("assistant", "Assistant", id, fresh, "AssistantDefinitionSynced", "system")
            } else {
                val current = grants(row)
                val allowed = if (definition.path("definition").asText() == "custom") current.intersect(grantKeys) else emptySet()
                if (allowed != current) {
                    row.set<JsonNode>("grantedCapabilities", mapper.valueToTree(allowed.sorted()))
                    store.save("assistant", "Assistant", id, row, "AssistantDefinitionSynced", "system")
                }
            }
        }
        for (row in store.matching("assistant", "Assistant", "1=1")) {
            val id = UUID.fromString(row.path("assistantId").asText())
            if (id !in definitions && (row.path("enabled").asBoolean() || grants(row).isNotEmpty())) {
                row.put("enabled", false).putArray("grantedCapabilities")
                store.save("assistant", "Assistant", id, row, "AssistantDisabled", "system")
            }
        }
    }

    private fun grants(row: ObjectNode) = row.path("grantedCapabilities").map { it.asText() }.toSet()

    fun execute(operation: String, input: JsonNode, actor: String) = store.locked("assistant") {
        val id = UUID.fromString(input.path("assistantId").asText())
        val definition = requireNotNull(definitions[id]) { "Assistant is not declared" }
        val row = requireNotNull(store.record("assistant", id)) { "Assistant is not synchronized" }
        require(input.path("expectedRevision").asLong(-1) == row.path("revision").asLong()) { "Assistant configuration has changed" }
        val event = when (operation) {
            "EnableAssistant", "DisableAssistant" -> {
                val enabled = operation == "EnableAssistant"
                row.put("enabled", enabled)
                if (enabled) "AssistantEnabled" else "AssistantDisabled"
            }
            "GrantAssistantCapability", "RevokeAssistantCapability" -> {
                val cap = input.path("capability").asText()
                require(definition.path("definition").asText() == "custom" && cap in candidates) { "Capability outside modeled boundary" }
                val grant = operation == "GrantAssistantCapability"
                val updated = grants(row).filterNot { it == cap || it.startsWith(cap + "#") }.toMutableSet()
                if (grant && candidates.getValue(cap).path("kind").asText() == "query") {
                    val fields = input.path("analysisFields").map { cap + "#" + it.asText() }
                    require(fields.isNotEmpty() && grantKeys.containsAll(fields)) { "Select modeled analysis fields" }
                    updated.addAll(fields)
                } else if (grant) updated.add(cap)
                row.set<JsonNode>("grantedCapabilities", mapper.valueToTree(updated.sorted()))
                if (grant) "AssistantCapabilityGranted" else "AssistantCapabilityRevoked"
            }
            else -> throw IllegalArgumentException("Unknown assistant operation")
        }
        store.save("assistant", "Assistant", id, row, event, actor)
    }

    fun effective() = store.locked("assistant") {
        definitions.keys.mapNotNull { id -> store.record("assistant", id)?.takeIf { it.path("enabled").asBoolean() } }
    }
}

@RestController
class AssistantPolicyEndpoint(private val service: AssistantManagementService) {
    @GetMapping("/api/agent-assistance/effective")
    @PreAuthorize("isAuthenticated()")
    fun effective() = service.effective()
}
