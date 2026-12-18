package <%= rootPackage %>.modelstreaminginference.runtime

import <%= rootPackage %>.modelstreaminginference.domain.states.StreamingInferenceSessionStateEnum
import <%= rootPackage %>.modelstreaminginference.domain.types.*
import <%= rootPackage %>.modelstreaminginference.events.*
import <%= rootPackage %>.modelstreaminginference.streaminginferencesession.StreamingInferenceSessionState
import org.axonframework.eventsourcing.annotation.EventSourcingHandler
import org.axonframework.eventsourcing.annotation.reflection.EntityCreator
import org.axonframework.extension.spring.stereotype.EventSourced
import org.axonframework.messaging.commandhandling.CommandMessage
import org.axonframework.messaging.commandhandling.annotation.Command
import org.axonframework.messaging.commandhandling.annotation.CommandHandler
import org.axonframework.messaging.commandhandling.gateway.CommandGateway
import org.axonframework.messaging.core.Metadata
import org.axonframework.modelling.annotation.InjectEntity
import org.springframework.stereotype.Component
import java.time.LocalDateTime
import java.util.UUID

enum class StreamTransition {
<% for (const change of changes) { -%>
    <%= change %>,
<% } -%>
}

// Execution and evidence belong to this event only. In particular a failure or release
// never inherits the last successful worker confirmation.
data class StreamRevision(
    val sessionId: UUID, val callerScope: UUID, val controlRevision: Long,
    val transition: StreamTransition, val state: StreamingInferenceSessionStateEnum,
    val occurredAt: LocalDateTime, val streamEpoch: Long, val allocationId: UUID?,
    val execution: StreamExecutionIdentity?, val evidence: StreamExecutionEvidence?,
    val failure: StreamingFailureReason?
)

data class StreamSessionSnapshot(
    val created: StreamingInferenceSessionCreatedEvent,
    val latest: StreamRevision, val reconnectCount: Long,
    val lastConfirmation: StreamRevision?, val failureReason: StreamingFailureReason?
)

// A second reader of the session tag. No projection, no additional events and no frame data.
@EventSourced(idType = UUID::class, tagKey = "sessionId")
class StreamHistory @EntityCreator constructor() {
    private val state = StreamingInferenceSessionState()
    private lateinit var created: StreamingInferenceSessionCreatedEvent
    private val revisions = mutableMapOf<Long, StreamRevision>()
    private var reconnects = 0L
    private var lastConfirmation: StreamRevision? = null

<% for (const change of changes) {
    const evidence = ['StreamingSessionStarted','StreamingSessionResumed','StreamReconnected'].includes(change);
    const execution = evidence || ['StreamingSessionReady','StreamingSessionPaused','StreamingSessionStopped','StreamReconnectionStarted'].includes(change);
-%>
    @EventSourcingHandler fun evolve(e: <%= change %>Event) = apply {
<% if (change === 'StreamingInferenceSessionCreated') { -%>
        created = e
<% } else if (change === 'StreamReconnectionStarted') { -%>
        reconnects++
<% } -%>
        state.evolve(e)
        record(StreamTransition.<%= change %>, e.<%= change === 'StreamingInferenceSessionCreated' ? 'createdAt' : 'stateEnteredAt' %><% if (execution) { %>, e.execution<% } %><% if (evidence) { %>, e.evidence<% } %><% if (change === 'StreamingSessionFailed') { %>, failure = e.failureReason<% } %>)
    }
<% } -%>

    private fun record(kind: StreamTransition, at: LocalDateTime, execution: StreamExecutionIdentity? = null,
                       evidence: StreamExecutionEvidence? = null, failure: StreamingFailureReason? = null) {
        val revision = requireNotNull(state.controlRevision)
        check(state.sessionId == created.sessionId && state.callerScope == created.callerScope)
        check(revision == revisions.size.toLong() + 1)
        revisions[revision] = StreamRevision(created.sessionId, created.callerScope, revision, kind,
            requireNotNull(state.currentState), at, requireNotNull(state.streamEpoch), state.allocationId,
            execution, evidence, failure)
        if (evidence != null) lastConfirmation = revisions.getValue(revision)
    }

    internal fun snapshot(id: UUID, owner: UUID): StreamSessionSnapshot? {
        if (state.sessionId != id || state.callerScope != owner) return null
        return StreamSessionSnapshot(created, revisions.getValue(requireNotNull(state.controlRevision)), reconnects,
            lastConfirmation, state.failureReason)
    }

    internal fun revision(id: UUID, owner: UUID, version: Long) =
        revisions[version]?.takeIf { it.sessionId == id && it.callerScope == owner }

    // Do not let a worker mutate Axon-owned state.
    internal fun detached() = StreamingInferenceSessionState().evolve(created).also {
        it.currentState = state.currentState
        it.controlRevision = state.controlRevision
        it.streamEpoch = state.streamEpoch
        it.allocationId = state.allocationId
        it.capacityScope = state.capacityScope
        it.resources = state.resources
        it.stateEnteredAt = state.stateEnteredAt
        it.execution = state.execution
        it.evidence = state.evidence
        it.failureReason = state.failureReason
    }
}

@Command internal data class ReadStreamRequest(val requestId: UUID)
@Command internal data class ReadStreamSession(val sessionId: UUID, val revision: Long?)
@Command internal data class ReadStreamControl(val sessionId: UUID) {
    val catalogKey: String get() = "catalog"
<% if (integrated) { -%>
    val directoryKey: String get() = "directory"
<% } -%>
}

internal data class RequestAnswer(val created: StreamingInferenceSessionCreatedEvent?)
internal data class SessionAnswer(val snapshot: StreamSessionSnapshot?, val revision: StreamRevision?)
internal data class ControlAnswer(val control: StreamControl?)

@Component
internal class StreamingInspectionHandlers {
    private fun owner(message: CommandMessage) = UUID.fromString(requireNotNull(message.metadata()["userId"]))

    @CommandHandler fun request(c: ReadStreamRequest, message: CommandMessage,
        @InjectEntity(idProperty = "requestId") requests: StreamingRequests) =
        RequestAnswer(requests.creation(owner(message), c.requestId))

    @CommandHandler fun session(c: ReadStreamSession, message: CommandMessage,
        @InjectEntity(idProperty = "sessionId") history: StreamHistory): SessionAnswer {
        val caller = owner(message)
        return SessionAnswer(history.snapshot(c.sessionId, caller),
            c.revision?.let { history.revision(c.sessionId, caller, it) })
    }

    @CommandHandler fun control(c: ReadStreamControl, message: CommandMessage,
        @InjectEntity(idProperty = "sessionId") history: StreamHistory,
        @InjectEntity(idProperty = "sessionId") lease: SessionLease,
<% if (integrated) { -%>
        @InjectEntity(idProperty = "directoryKey") directory: <%= rootPackage %>.modelintegration.runtime.ModelDirectory,
<% } -%>
        @InjectEntity(idProperty = "catalogKey") catalog: StreamingCatalog): ControlAnswer {
        val snapshot = history.snapshot(c.sessionId, owner(message)) ?: return ControlAnswer(null)
        return ControlAnswer(StreamControl(history.detached(), lease.snapshot(),
            catalog.forDelivery(snapshot.created.bindingId), snapshot.reconnectCount<% if (integrated) { %>,
            snapshot.created.modelRoute?.let(directory::streamSnapshot)<% } %>))
    }
}

// Trusted, in-process control plane only. Derive the caller from an authenticated actor
// or durable ownership record, never from a viewer-supplied field. No REST exposure.
@Component
class StreamingInspection(private val gateway: CommandGateway) {
    private fun read(caller: UUID, query: Any) =
        gateway.send(query, Metadata.from(mapOf("userId" to caller.toString()))).resultMessage.join().payload()

    fun request(caller: UUID, requestId: UUID) =
        (read(caller, ReadStreamRequest(requestId)) as RequestAnswer).created

    fun session(caller: UUID, sessionId: UUID) =
        (read(caller, ReadStreamSession(sessionId, null)) as SessionAnswer).snapshot

    fun revision(caller: UUID, sessionId: UUID, revision: Long): StreamRevision? {
        require(revision > 0)
        return (read(caller, ReadStreamSession(sessionId, revision)) as SessionAnswer).revision
    }

    internal fun control(caller: UUID, sessionId: UUID) =
        (read(caller, ReadStreamControl(sessionId)) as ControlAnswer).control
}
