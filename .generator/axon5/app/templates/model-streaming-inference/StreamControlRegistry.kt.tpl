package <%= rootPackage %>.modelstreaminginference.runtime

import <%= rootPackage %>.modelstreaminginference.domain.states.StreamingInferenceSessionStateEnum.*
import <%= rootPackage %>.modelstreaminginference.events.*
import org.axonframework.messaging.eventhandling.annotation.EventHandler
import org.axonframework.messaging.eventhandling.replay.annotation.DisallowReplay
import org.springframework.stereotype.Component
<% if (servingIdentity) { -%>
import <%= rootPackage %>.modelstreaminginference.domain.types.StreamServingIdentity
<% } -%>
import java.time.Duration
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap

<% if (!servingIdentity) { -%>
data class StreamServingIdentity(val servingWorkerId: UUID, val servingWorkerEpoch: UUID,
    val authorizationGeneration: UUID, val executionGeneration: UUID)

<% } -%>
// Pin one immutable authority to a window, including provider work already queued.
class StreamServingFence(val identity: StreamServingIdentity, private val current: (StreamServingIdentity) -> Boolean) {
    internal fun permits(control: StreamControl) = control.lease.servedBy(identity.servingWorkerId) && current(identity)
}

// One local worker per session. The worker refreshes off the frame path and closes on handoff.
@Component
@DisallowReplay
class StreamControlRegistry(private val inspection: StreamingInspection, private val rules: StreamSupervision) {
    private val windows = ConcurrentHashMap<UUID, StreamControlWindow>()

    fun watch(caller: UUID, sessionId: UUID, ttl: Duration = Duration.ofSeconds(2),
              serving: StreamServingFence? = null): StreamControlWindow {
        val window = StreamControlWindow(sessionId, caller, rules, ttl, { inspection.control(caller, sessionId) },
            { windows.remove(sessionId, it) }, serving = serving)
        check(windows.putIfAbsent(sessionId, window) == null) { "Session already watched" }
        return window
    }

    fun invalidate(sessionId: UUID) { windows[sessionId]?.invalidate() }

<% for (const change of changes) { -%>
    @EventHandler fun changed(e: <%= change %>Event) { windows[e.sessionId]?.advance(e.controlRevision) }
<% } -%>
<% for (const change of ['StreamAllocationReleaseRequested','StreamAllocationExpired','StreamAllocationReleased','StreamAllocationReclaimed']) { -%>
    @EventHandler fun lost(e: <%= change %>Event) { invalidate(e.sessionId) }
<% } -%>
    @EventHandler fun revoked(e: StreamingBindingRevokedEvent) {
        windows.values.forEach { it.revoke(e.bindingId) }
    }
}

class StreamControlWindow internal constructor(
    private val id: UUID, private val caller: UUID, private val rules: StreamSupervision,
    ttl: Duration, private val load: () -> StreamControl?,
    private val remove: (StreamControlWindow) -> Unit = {}, private val ticks: () -> Long = System::nanoTime,
    private val serving: StreamServingFence? = null
) : StreamControlSource, AutoCloseable {
    private val window = tech.medo.ai.runtime.core.streaming.AuthorityWindow(ttl, load, ticks,
        { it.session.bindingId }) { v ->
        val s = v.session
        require(serving == null || serving.permits(v))
        require(s.sessionId == id && s.callerScope == caller)
        when (s.currentState) {
            Starting, Resuming, Reconnecting -> {
                v.catalog.requireAllowed(s.bindingId)
                v.lease.requireActive(s.allocationId)
                rules.requireCurrent(s, v.lease)
            }
            Running -> rules.requireDelivery(s, v.lease, requireNotNull(s.execution), caller, v.catalog)
            else -> error("Stream unavailable")
        }
        requireNotNull(s.controlRevision)
    }

    fun invalidate() = window.invalidate()
    internal fun advance(revision: Long) = window.advance(revision)
    internal fun revoke(binding: UUID) = window.revoke(binding)
    fun refresh() = window.refresh()
    override fun current(sessionId: UUID) = if (sessionId == id) window.current() else null
    override fun close() {
        window.close()
        remove(this)
    }
}
