package <%= rootPackage %>.shared.infrastructure.interaction

import jakarta.annotation.PreDestroy
import org.springframework.beans.factory.annotation.Value
import org.springframework.http.HttpStatus
import org.springframework.http.ResponseEntity
import org.springframework.stereotype.Component
import org.springframework.transaction.support.TransactionSynchronization
import org.springframework.transaction.support.TransactionSynchronizationManager
import org.springframework.web.server.ResponseStatusException
import org.springframework.web.servlet.mvc.method.annotation.SseEmitter
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.ScheduledThreadPoolExecutor
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.UUID

data class InteractionKey(
    val model: String, val tenant: String? = null, val scope: UUID? = null, val resource: Any? = null
)

interface InteractionProjection {
    var previousInteractionKey: InteractionKey?
    fun interactionKey(): InteractionKey?
}

// Hibernate merges detached projections into managed rows. Remember the loaded scope
// before the merge, including for a subsequent remove in the same transaction.
class InteractionListener {
    @field:org.springframework.beans.factory.annotation.Autowired
    lateinit var runtime: InteractionRuntime

    @jakarta.persistence.PostLoad
    fun loaded(row: InteractionProjection) { row.previousInteractionKey = row.interactionKey() }

    @jakarta.persistence.PostPersist
    @jakarta.persistence.PostUpdate
    fun saved(row: InteractionProjection) {
        val current = row.interactionKey()
        runtime.changed(row.previousInteractionKey, current)
        row.previousInteractionKey = current
    }

    @jakarta.persistence.PostRemove
    fun removed(row: InteractionProjection) {
        runtime.changed(row.previousInteractionKey ?: row.interactionKey(), null)
    }
}

@Component
class InteractionRuntime(
    @Value("\${medol.interaction.enabled:true}") private val enabled: Boolean,
    @Value("\${medol.interaction.max-streams:128}") private val maxStreams: Int
) {
    private val clients = ConcurrentHashMap.newKeySet<Client>()
    private val pool = ScheduledThreadPoolExecutor(2) { task ->
        Thread(task, "interaction-stream").apply { isDaemon = true }
    }.apply { removeOnCancelPolicy = true }

    fun changed(key: String) = changed(null, InteractionKey(key))

    fun changed(before: InteractionKey?, after: InteractionKey?) {
        if (!enabled) return
        val keys = listOfNotNull(before, after).flatMap { listOf(it, it.copy(resource = null)) }.toSet()
        fun publish() {
            clients.forEach { if (it.key in keys) it.invalidate() }
        }
        if (!TransactionSynchronizationManager.isActualTransactionActive()) publish()
        else if (TransactionSynchronizationManager.isSynchronizationActive()) {
            TransactionSynchronizationManager.registerSynchronization(object : TransactionSynchronization {
                override fun afterCommit() = publish()
            })
        }
    }

    private inner class Client(val key: InteractionKey) {
        // Short leases bound the lifetime of a stale scope. Reconnect through normal authorization.
        val stream = SseEmitter(if (key.scope != null || key.tenant != null) 15000L else 60000L)
        private val dirty = AtomicBoolean()
        private val queued = AtomicBoolean()
        private var ticks = 0
        private var job: java.util.concurrent.ScheduledFuture<*>? = null

        fun start() {
            stream.onCompletion { close() }
            stream.onTimeout { close(); stream.complete() }
            stream.onError { close() }
            stream.send(SseEmitter.event().name("ready").data("1"))
            job = pool.scheduleWithFixedDelay({ flush(true) }, 250, 250, TimeUnit.MILLISECONDS)
        }

        fun invalidate() {
            dirty.set(true)
            if (key.resource == null || !queued.compareAndSet(false, true)) return
            try {
                pool.execute {
                    try { flush(false) } finally {
                        queued.set(false)
                        if (dirty.get() && clients.contains(this)) invalidate()
                    }
                }
            } catch (_: java.util.concurrent.RejectedExecutionException) { close() }
        }

        @Synchronized private fun flush(periodic: Boolean) {
            if (!clients.contains(this)) return
            try {
                if (dirty.getAndSet(false)) {
                    stream.send(SseEmitter.event().name("refresh").data("1"))
                } else if (periodic && ++ticks >= 60) {
                    stream.send(SseEmitter.event().comment("heartbeat"))
                    ticks = 0
                }
            } catch (error: Exception) {
                close()
                stream.completeWithError(error)
            }
        }

        fun close() { clients.remove(this); job?.cancel(false) }
    }

    fun subscribe(key: String) = subscribe(InteractionKey(key))

    @Synchronized
    fun subscribe(key: InteractionKey): ResponseEntity<SseEmitter> {
        if (!enabled) return ResponseEntity.noContent().build()
        if (clients.size >= maxStreams) throw ResponseStatusException(HttpStatus.SERVICE_UNAVAILABLE)
        val client = Client(key)
        clients.add(client)
        try { client.start() } catch (error: Exception) { client.close(); throw error }
        return ResponseEntity.ok().header("Cache-Control", "no-store")
            .header("X-Accel-Buffering", "no").body(client.stream)
    }

    @PreDestroy @Synchronized fun shutdown() {
        pool.shutdownNow()
        clients.toList().forEach { it.close(); it.stream.complete() }
    }
}
