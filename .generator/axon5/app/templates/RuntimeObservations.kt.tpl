package <%= rootPackage %>.shared.infrastructure.configuration

import io.micrometer.core.instrument.MeterRegistry
import org.axonframework.messaging.commandhandling.CommandMessage
import org.axonframework.messaging.core.MessageDispatchInterceptor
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

/** Only opaque identifiers may cross the sampling boundary. Never used as meter tags. */
data class FlowKey(val request: UUID? = null, val task: UUID? = null, val attempt: UUID? = null)

fun interface FlowKeyResolver {
    fun resolve(payload: Any): FlowKey?
}

/** Local meters only. No payloads, business identifiers or exception text in tags. */
@Component
class RuntimeObservations(
    private val registry: MeterRegistry?,
    @param:Value("\${medol.axon.cluster.node-id:local}") node: String,
    @param:Value("\${medol.observability.runtime.enabled:true}") enabled: Boolean = true,
    @param:Value("\${medol.observability.runtime.attempt-sample-rate:0}") private val sampleRate: Double = 0.0,
    private val resolver: FlowKeyResolver? = null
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

    /** Stage and operation must be constants from the application, never request values. */
    fun <T> timed(key: FlowKey, stage: String, operation: String, block: () -> T): T {
        if (!active) return block()
        val start = System.currentTimeMillis()
        val tick = System.nanoTime()
        var result = "error"
        try {
            val value = block()
            result = "success"
            return value
        } finally {
            record(key, stage, operation, result, start, System.nanoTime() - tick)
        }
    }

    private fun record(key: FlowKey, stage: String, operation: String, result: String, start: Long,
                       nanos: Long, processor: String = "-", segment: String = "-") = safely {
        registry!!.timer("medol.flow.duration", "node", node, "stage", stage, "operation", operation,
            "processor", processor, "result", result).record(nanos, TimeUnit.NANOSECONDS)
        val id = key.request ?: key.task ?: key.attempt ?: return@safely
        if (sampled(id)) log.info(
            "Flow timing node={} request={} task={} attempt={} stage={} operation={} processor={} segment={} result={} startMs={} nanos={}",
            node, key.request ?: "-", key.task ?: "-", key.attempt ?: "-", stage, operation, processor, segment, result, start, nanos)
    }

    private fun flow(message: org.axonframework.messaging.core.Message): Pair<FlowKey, String>? {
        if (!active || resolver == null) return null
        var resolved: Pair<FlowKey, String>? = null
        safely {
            val payload = message.payload() ?: return@safely
            resolver.resolve(payload)?.let { resolved = it to payload.javaClass.simpleName }
        }
        return resolved
    }

    @Bean
    fun commandDispatchObservations() = MessageDispatchInterceptor<CommandMessage> { message, context, chain ->
        command(message, "command.send") { chain.proceed(message, context) }
    }

    @Bean
    fun commandObservations() = MessageHandlerInterceptor<CommandMessage> { message, context, chain ->
        command(message, "command.handle") { chain.proceed(message, context) }
    }

    private fun command(message: CommandMessage, stage: String, proceed: () -> MessageStream<*>): MessageStream<*> {
        val flow = flow(message) ?: return proceed()
        val start = System.currentTimeMillis()
        return observe(proceed) { result, nanos -> record(flow.first, stage, flow.second, result, start, nanos) }
    }

    internal fun interceptor(processor: String) = MessageHandlerInterceptor<EventMessage> { message, context, chain ->
        val start = System.currentTimeMillis()
        val segment = context.getResource(Segment.RESOURCE_KEY)?.segmentId?.toString() ?: "unknown"
        val flow = flow(message)
        safely {
            val tags = arrayOf("node", node, "processor", processor, "segment", segment)
            registry!!.counter("medol.axon.event.hits", *tags).increment()
            val created = message.timestamp().toEpochMilli()
            val age = start - created
            if (age >= 0) {
                registry.timer("medol.axon.event.age", *tags).record(age, TimeUnit.MILLISECONDS)
                if (flow != null) record(flow.first, "event.wait", flow.second, "observed", created,
                    TimeUnit.MILLISECONDS.toNanos(age), processor, segment)
            }
        }
        observe({ chain.proceed(message, context) }) { result, nanos ->
            if (flow != null) record(flow.first, "event.handle", flow.second, result, start, nanos, processor, segment)
            registry!!.timer("medol.axon.event.handle", "node", node, "processor", processor,
                "segment", segment, "result", result).record(nanos, TimeUnit.NANOSECONDS)
        }
    }

    private fun observe(proceed: () -> MessageStream<*>, write: (String, Long) -> Unit): MessageStream<*> {
        val started = System.nanoTime()
        val finished = AtomicBoolean()
        fun finish(result: String) {
            if (finished.compareAndSet(false, true)) safely { write(result, System.nanoTime() - started) }
        }
        return try {
            proceed().onComplete { finish("success") }.onErrorContinue {
                finish("error")
                MessageStream.failed(it)
            }
        } catch (ex: Throwable) {
            finish("error")
            throw ex
        }
    }

    val observing get() = active
    val tracing get() = active && sampleRate > 0

    fun capacity(stage: String, tier: String, notification: UUID?, attempt: UUID?, nanos: Long,
                 count: Long, wallMs: Long, tick: Long) = safely {
        val tags = arrayOf("node", node, "tier", tier, "stage", stage)
        registry!!.counter("medol.inference.capacity", *tags).increment()
        if (stage in setOf("SEND", "SENT", "FAILED"))
            registry.timer("medol.inference.notification", *tags).record(nanos, TimeUnit.NANOSECONDS)
        if (sampleRate == 1.0 || notification?.let(::sampled) == true || attempt?.let(::sampled) == true)
            log.info("Capacity timing node={} tier={} stage={} notification={} attempt={} count={} wallMs={} tick={} nanos={}",
                node, tier, stage, notification ?: "-", attempt ?: "-", count, wallMs, tick, nanos)
    }

    fun competition(lane: String, decision: String, lockNanos: Long, attempt: UUID?,
                    scan: <%= rootPackage %>.shared.infrastructure.execution.ExecutionScan?) = safely {
        if (scan == null) return@safely
        val hint = scan.hint
        val origin = hint?.origin?.name ?: scan.trigger.name
        val path = if (scan.ordinal == 1) origin else "INLINE"
        val tags = arrayOf("node", node, "lane", lane)
        registry!!.counter("medol.inference.competition", *tags, "path", path, "decision", decision).increment()
        if (lockNanos > 0) registry.timer("medol.inference.admission.lock", *tags).record(lockNanos, TimeUnit.NANOSECONDS)
        if (scan.ordinal == 1) {
            registry.counter("medol.inference.batch", *tags, "origin", origin).increment()
            if (hint != null) registry.timer("medol.inference.wake.delay", *tags, "origin", origin)
                .record(scan.started - hint.publishedAtNanos, TimeUnit.NANOSECONDS)
        }
        if (sampleRate == 1.0 || attempt?.let(::sampled) == true || hint?.correlation?.let(::sampled) == true ||
            (sampleRate > 0 && attempt == null && hint?.correlation == null &&
                java.util.concurrent.ThreadLocalRandom.current().nextDouble() < sampleRate))
            log.info("Execution scan node={} lane={} batch={} ordinal={} trigger={} origin={} path={} correlation={} attempt={} decision={} wallMs={} tick={} lockNanos={} thread={}",
                node, lane, scan.batch, scan.ordinal, scan.trigger, origin, path, hint?.correlation ?: "-",
                attempt ?: "-", decision, scan.wallMs, scan.started, lockNanos, Thread.currentThread().name)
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
    private fun sampled(id: UUID) = sampleRate > 0 && id.hashCode().toUInt().toLong() < sampleRate * 4294967296.0

    private fun trace(attempt: UUID, stage: String, result: String, nanos: Long) {
        if (sampled(attempt))
            log.info("Inference timing node={} attempt={} stage={} result={} nanos={}", node, attempt, stage, result, nanos)
    }
}
