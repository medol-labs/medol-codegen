package <%= rootPackage %>.shared.infrastructure.sequencing

import java.util.Optional
import java.util.UUID
import org.axonframework.messaging.core.sequencing.SequencingPolicy
import org.axonframework.messaging.core.unitofwork.ProcessingContext
import org.axonframework.messaging.eventhandling.EventMessage

// Offline candidates only. No beans, handler annotations or processor overrides.
object EventSequencing {
    const val version = 1
    const val catalogHash = "<%= catalogHash %>"
    const val deployment = <%- literal(deployment) %>
    enum class Mode { LEGACY, SERIAL, KEYED }
    data class Group(
        val namespace: String,
        val candidate: Mode,
        val digest: String? = null,
        val policy: Class<out SequencingPolicy<EventMessage>>? = null
    ) {
        val effective: Mode get() = Mode.LEGACY
    }

    val groups: Map<String, Group> = buildMap {
<% chunks.forEach((_, i) => { -%>
        addGroupBatch<%= i %>()
<% }) -%>
    }
<% chunks.forEach((chunk, i) => { -%>

    private fun MutableMap<String, Group>.addGroupBatch<%= i %>() {
<% for (const g of chunk) { -%>
        Group(<%- literal(g.namespace) %>, Mode.<%= g.candidate %><% if (g.className) { %>, "<%= g.digest %>", <%= g.className %>::class.java<% } %>).let { put(it.namespace, it) }
<% } -%>
    }
<% }) -%>
}
<% if (candidates.some(g => g.tenantMetadata)) { -%>

// Kotlin data class hashing uses 31 * tenant.hashCode() + value.hashCode().
// Keep this order and the scalar's native type stable for TENANT_PAIR_V1.
private data class TenantKey(val tenant: String, val value: Any) {
    override fun toString() = "TenantKey(redacted)"
}
<% } -%>
<% if (candidates.length) { -%>

// UmaDB retains the original version in metadata even when rebuilding a
// default-version MessageType. Never let either source mask a future revision.
private fun checkEventVersion(message: EventMessage, expected: String) {
    val stored = message.metadata()["axon_event_version"]
    require(message.type().version() == expected && (stored == null || stored == expected)) {
        "Unsupported sequencing event version"
    }
}
<% } -%>
<% for (const g of candidates) { -%>

class <%= g.className %> : SequencingPolicy<EventMessage> {
    override fun sequenceIdentifierFor(message: EventMessage, context: ProcessingContext?): Optional<Any> =
        Optional.of(extract(message))

    fun extract(message: EventMessage): Any {
        checkEventVersion(message, "<%= g.eventVersion %>")
<% if (g.candidate === 'SERIAL') { -%>
        return <%- literal(g.serialKey) %>
<% } else { -%>
<% if (g.tenantMetadata) { -%>
        val tenant = message.metadata()[<%- literal(g.tenantMetadata) %>]
        require(!tenant.isNullOrBlank()) { "Missing tenant identity for <%= g.namespace %>" }
<% } -%>
        val key: <%= g.methods[0].type %>? = when (val event = message.payload()) {
<% for (const m of g.branches) { -%>
<% if (g.tenantMetadata) { -%>
            is <%= m.eventClass %> -> {
                require(event.<%= g.tenantField %> == tenant) { "Tenant mismatch for <%= g.namespace %>" }
                event.`<%= m.path[0] %>`
            }
<% } else { -%>
            is <%= m.eventClass %> -> event.`<%= m.path[0] %>`
<% } -%>
<% } -%>
            else -> error("Unexpected event payload for <%= g.namespace %>")
        }
        require(<%= g.methods[0].type === 'String' ? '!key.isNullOrBlank()' : 'key != null' %>) { "Missing sequence key for <%= g.namespace %>" }
<% if (g.tenantMetadata) { -%>
        return TenantKey(tenant, key)
<% } else { -%>
        return key
<% } -%>
<% } -%>
    }
}
<% } -%>
