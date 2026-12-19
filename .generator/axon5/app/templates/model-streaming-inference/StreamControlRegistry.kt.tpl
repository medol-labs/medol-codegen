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
    private val lifetime = ttl.toNanos().also { require(it in 1..Duration.ofSeconds(5).toNanos()) }
    private var closed = false
    private var generation = 0L
    private var floor = 0L
    private var view: StreamControl? = null
    private var sampled = 0L

    @Synchronized fun invalidate() {
        generation++
        view = null
    }

    @Synchronized internal fun advance(revision: Long) {
        if (revision > floor) {
            // A concurrent read can already contain this event. Fence by version,
            // reserving the generation fence for unversioned invalidations.
            floor = revision
            view = null
        }
    }

    @Synchronized internal fun revoke(binding: UUID) {
        if (view == null || view?.session?.bindingId == binding) invalidate()
    }

    fun refresh(): Boolean {
        val token = synchronized(this) {
            if (closed) return false
            ++generation
        }
        val start = ticks()
        val next = try { load() } catch (ex: Exception) {
            synchronized(this) { if (generation == token) invalidate() }
            throw ex
        }
        return synchronized(this) {
            if (closed || generation != token) return false
            sampled = start
            view = next
            val valid = current(id) ?: return false
            floor = requireNotNull(valid.session.controlRevision)
            true
        }
    }

    // Only local checks here. The source authorizer must use a local, revocable identity view.
    @Synchronized override fun current(sessionId: UUID): StreamControl? {
        if (closed || sessionId != id) return null
        val v = view ?: return null
        val s = v.session
        return try {
            require(serving == null || serving.permits(v))
            require(ticks() - sampled < lifetime && s.sessionId == id && s.callerScope == caller)
            require(requireNotNull(s.controlRevision) >= floor)
            when (s.currentState) {
                Starting, Resuming, Reconnecting -> {
                    v.catalog.requireAllowed(s.bindingId)
                    v.lease.requireActive(s.allocationId)
                    rules.requireCurrent(s, v.lease)
                }
                Running -> rules.requireDelivery(s, v.lease, requireNotNull(s.execution), caller, v.catalog)
                else -> error("Stream unavailable")
            }
            v
        } catch (_: Exception) {
            view = null
            null
        }
    }

    @Synchronized override fun close() {
        closed = true
        invalidate()
        remove(this)
    }
}
