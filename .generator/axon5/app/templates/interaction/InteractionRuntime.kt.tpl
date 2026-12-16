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
import java.util.concurrent.atomic.AtomicLong

// Keys are generated model names, never client supplied identifiers.
class InteractionTopic {
    private val version = AtomicLong()
    fun revision() = version.get()

    fun changed() {
        if (!TransactionSynchronizationManager.isActualTransactionActive()) {
            version.incrementAndGet()
        } else if (TransactionSynchronizationManager.isSynchronizationActive()) {
            TransactionSynchronizationManager.registerSynchronization(object : TransactionSynchronization {
                override fun afterCommit() { version.incrementAndGet() }
            })
        }
    }
}

@Component
class InteractionRuntime(
    @Value("\${medol.interaction.enabled:true}") private val enabled: Boolean,
    @Value("\${medol.interaction.max-streams:128}") private val maxStreams: Int
) {
    private val topics = ConcurrentHashMap<String, InteractionTopic>()
    private val clients = ConcurrentHashMap.newKeySet<SseEmitter>()
    private val pool = ScheduledThreadPoolExecutor(2) { task ->
        Thread(task, "interaction-stream").apply { isDaemon = true }
    }.apply { removeOnCancelPolicy = true }

    fun changed(key: String) { topics[key]?.changed() }

    @Synchronized
    fun subscribe(key: String): ResponseEntity<SseEmitter> {
        if (!enabled) return ResponseEntity.noContent().build()
        if (clients.size >= maxStreams) throw ResponseStatusException(HttpStatus.SERVICE_UNAVAILABLE)
        val topic = topics.computeIfAbsent(key) { InteractionTopic() }
        val stream = SseEmitter(60000L)
        clients.add(stream)
        var seen = topic.revision()
        var ticks = 0
        // Coalesce bursts. No network I/O on the projection or commit thread.
        val job = pool.scheduleWithFixedDelay({
            try {
                val current = topic.revision()
                if (current != seen) {
                    stream.send(SseEmitter.event().name("refresh").data("1"))
                    seen = current
                } else if (++ticks >= 60) {
                    stream.send(SseEmitter.event().comment("heartbeat"))
                    ticks = 0
                }
            } catch (error: Exception) {
                clients.remove(stream)
                stream.completeWithError(error)
                throw error
            }
        }, 250, 250, TimeUnit.MILLISECONDS)
        fun close() { job.cancel(false); clients.remove(stream) }
        stream.onCompletion { close() }
        stream.onTimeout { close(); stream.complete() }
        stream.onError { close() }
        stream.send(SseEmitter.event().name("ready").data("1"))
        return ResponseEntity.ok().header("Cache-Control", "no-store")
            .header("X-Accel-Buffering", "no").body(stream)
    }

    @PreDestroy fun shutdown() {
        pool.shutdownNow()
        clients.forEach { it.complete() }
    }
}
