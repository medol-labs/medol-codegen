package <%= rootPackage %>.shared.infrastructure.configuration

import io.micrometer.core.instrument.MeterRegistry
import org.axonframework.messaging.core.MessageHandlerInterceptor
import org.axonframework.messaging.core.MessageStream
import org.axonframework.messaging.eventhandling.EventMessage
import org.axonframework.messaging.eventhandling.processing.streaming.pooled.PooledStreamingEventProcessorModule
import org.axonframework.messaging.eventhandling.processing.streaming.segmenting.Segment
import org.slf4j.LoggerFactory
import org.springframework.beans.factory.annotation.Value
import org.springframework.context.annotation.Bean
import org.springframework.stereotype.Component
import java.time.Instant
import java.util.UUID
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

/** Local meters only. No payloads, business identifiers or exception text in tags. */
@Component
class RuntimeObservations(
    private val registry: MeterRegistry?,
    @param:Value("\${medol.axon.cluster.node-id:local}") node: String,
    @param:Value("\${medol.observability.runtime.enabled:true}") enabled: Boolean = true,
    @param:Value("\${medol.observability.runtime.attempt-sample-rate:0}") private val sampleRate: Double = 0.0
) {
    private val node = node.ifBlank { "local" }
    private val log = LoggerFactory.getLogger(javaClass)
    private val active = enabled && registry != null
    private val warned = AtomicBoolean()

    init { require(sampleRate in 0.0..1.0) }

    private inline fun safely(write: () -> Unit) {
        if (!active) return
        try { write() } catch (ex: Exception) {
            if (warned.compareAndSet(false, true)) log.warn("Runtime meter unavailable: {}", ex.javaClass.simpleName)
        }
    }

    @Bean
    fun processorObservations() = PooledStreamingEventProcessorModule.Customization { _, config ->
        if (active) config.withInterceptor(interceptor(config.processorName())) else config
    }

    internal fun interceptor(processor: String) = MessageHandlerInterceptor<EventMessage> { message, context, chain ->
        val segment = context.getResource(Segment.RESOURCE_KEY)?.segmentId?.toString() ?: "unknown"
        safely {
            val tags = arrayOf("node", node, "processor", processor, "segment", segment)
            registry!!.counter("medol.axon.event.hits", *tags).increment()
            val age = System.currentTimeMillis() - message.timestamp().toEpochMilli()
            if (age >= 0) registry.timer("medol.axon.event.age", *tags).record(age, TimeUnit.MILLISECONDS)
        }
        val started = System.nanoTime()
        val finished = AtomicBoolean()
        fun finish(result: String) {
            if (finished.compareAndSet(false, true)) safely {
                registry!!.timer("medol.axon.event.handle", "node", node, "processor", processor,
                    "segment", segment, "result", result).record(System.nanoTime() - started, TimeUnit.NANOSECONDS)
            }
        }
        try {
            chain.proceed(message, context).onComplete { finish("success") }.onErrorContinue {
                finish("error")
                MessageStream.failed(it)
            }
        } catch (ex: Throwable) {
            finish("error")
            throw ex
        }
    }

    fun signal(lane: String, publishedAt: Long) = safely {
        registry!!.timer("medol.inference.signal", "node", node, "lane", lane)
            .record(System.nanoTime() - publishedAt, TimeUnit.NANOSECONDS)
    }

    fun <T> claim(lane: String, trigger: String, attemptOf: (T) -> UUID? = { null }, block: () -> T?): T? {
        if (!active) return block()
        val started = System.nanoTime()
        var result = "error"
        var work: T? = null
        try {
            work = block()
            result = if (work == null) "empty" else "claimed"
            return work
        } finally {
            safely {
                val elapsed = System.nanoTime() - started
                registry!!.timer("medol.inference.claim", "node", node, "lane", lane,
                    "trigger", trigger, "result", result).record(elapsed, TimeUnit.NANOSECONDS)
                if (sampleRate > 0) work?.let(attemptOf)?.let { trace(it, "claim.$lane.$trigger", result, elapsed) }
            }
        }
    }

    fun queued(tier: String, queuedAt: Instant, claimedAt: Long, attempt: UUID) = safely {
        val ms = claimedAt - queuedAt.toEpochMilli()
        if (ms >= 0) {
            registry!!.timer("medol.inference.dispatch.to.claim", "node", node, "tier", tier)
                .record(ms, TimeUnit.MILLISECONDS)
            trace(attempt, "dispatch.to.claim", "claimed", TimeUnit.MILLISECONDS.toNanos(ms))
        }
    }

    fun <T> stage(stage: String, tier: String, attempt: UUID, block: () -> T): T {
        if (!active) return block()
        val started = System.nanoTime()
        var result = "error"
        try {
            val value = block()
            result = when {
                value == null -> "absent"
                value is Boolean && !value -> "rejected"
                else -> "success"
            }
            return value
        } finally {
            val elapsed = System.nanoTime() - started
            safely {
                registry!!.timer("medol.inference.stage", "node", node, "stage", stage,
                    "tier", tier, "result", result).record(elapsed, TimeUnit.NANOSECONDS)
                trace(attempt, stage, result, elapsed)
            }
        }
    }

    // Stable sampling across processes, without storing per-attempt state.
    private fun trace(attempt: UUID, stage: String, result: String, nanos: Long) {
        if (sampleRate > 0 && attempt.hashCode().toUInt().toLong() < sampleRate * 4294967296.0)
            log.info("Inference timing node={} attempt={} stage={} result={} nanos={}", node, attempt, stage, result, nanos)
    }
}
