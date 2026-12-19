package <%= rootPackage %>.modelstreaminginference.runtime

import <%= rootPackage %>.modelstreaminginference.createstreaminginferencesession.*
import <%= rootPackage %>.modelstreaminginference.events.StreamingInferenceSessionCreatedEvent
import org.axonframework.eventsourcing.annotation.EventSourcingHandler
import org.axonframework.eventsourcing.annotation.reflection.EntityCreator
import org.axonframework.extension.spring.stereotype.EventSourced
import org.springframework.stereotype.Component
import java.time.LocalDateTime
import java.time.ZoneOffset
import java.util.UUID

// Business adapters must check the caller's scope, stream ownership and actual input format.
fun interface StreamingSourceAuthorizer {
<% if (supervised) { -%>
    fun resolve(caller: UUID, streamId: UUID, capabilityId: UUID, inputFormat: String): <%= rootPackage %>.modelstreaminginference.domain.types.StreamSourceIdentity?
    // Worker-side checks use a local, bounded view. Control authorization can be shared.
    fun resolveServing(caller: UUID, streamId: UUID, capabilityId: UUID, inputFormat: String) =
        resolve(caller, streamId, capabilityId, inputFormat)
<% } else { -%>
    fun allows(caller: UUID, streamId: UUID, capabilityId: UUID, inputFormat: String): Boolean
<% } -%>
}

@Component
class StreamingSessionFactory(private val authorizers: List<StreamingSourceAuthorizer>) : CreateStreamingInferenceSessionService {
    override fun execute(input: CreateStreamingInferenceSessionInput): CreateStreamingInferenceSessionResult = with(input) {
        val b = selectedBinding
        val c = contract
        require(b.capabilityId == capabilityId && c.capabilityId == capabilityId &&
            b.operation == c.operation && b.schemaDigest == c.schemaDigest)
<% if (supervised) { -%>
        val source = requireNotNull(authorizers.singleOrNull()?.resolve(caller, streamId, capabilityId, c.inputFormat))
        require(source.streamId == streamId && source.sourceRevision > 0 && b.routeDigest.isNotBlank())
        CreateStreamingInferenceSessionResult.Succeeded(caller, source, c.operation, c.schemaDigest, b.routeDigest, c.inputFormat, c.outputFormat,
<% } else { -%>
        require(authorizers.singleOrNull()?.allows(caller, streamId, capabilityId, c.inputFormat) == true) {
            "Missing or ambiguous authorization, or stream access denied"
        }
        CreateStreamingInferenceSessionResult.Succeeded(caller, c.operation, c.schemaDigest, c.inputFormat, c.outputFormat,
<% } -%>
            c.processingMode, c.correlationMode, c.allowsFrameSkipping,<% if (managed) { %> c.continuity,<% } %> b.bindingId, b.revision, b.providerKey,
            b.modelVersion, b.executionMode, b.maxInFlightFrames, b.maxBatchSize, b.warmupRequired, b.defaultPolicy,
<% if (managed) { -%>
            <% if (integrated) { %>b.modelRoute?.serviceRevisionId ?: <% } %>b.bindingId, b.defaultPolicy.resources,
<% } -%>
            LocalDateTime.now(ZoneOffset.UTC))
    }
}

@EventSourced(idType = UUID::class, tagKey = "streamingRequest")
class StreamingRequests @EntityCreator constructor() {
    private val byCaller = mutableMapOf<UUID, StreamingInferenceSessionCreatedEvent>()

    @EventSourcingHandler fun evolve(e: StreamingInferenceSessionCreatedEvent) = apply { byCaller[e.callerScope] = e }

<% if (managed) { -%>
    internal fun creation(caller: UUID, requestId: UUID) = byCaller[caller]?.also {
        check(it.requestId == requestId && it.callerScope == caller)
    }

<% } -%>
    fun previous(caller: UUID, command: CreateStreamingInferenceSessionCommand): CreateStreamingInferenceSessionCommand? {
        val previous = byCaller[caller] ?: return null
        require(previous.streamId == command.streamId && previous.capabilityId == command.capabilityId) {
            "Request ID reused with different streaming input"
        }
        return command.copy(sessionId = previous.sessionId)
    }
}
