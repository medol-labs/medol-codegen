package <%= rootPackage %>.shared.infrastructure.execution

import org.slf4j.LoggerFactory
import org.springframework.boot.context.properties.ConfigurationProperties
import org.springframework.context.SmartLifecycle
import org.springframework.stereotype.Component
import org.springframework.transaction.event.TransactionPhase
import org.springframework.transaction.event.TransactionalEventListener
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.ScheduledThreadPoolExecutor
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger

enum class ExecutionTrigger { POLL, SIGNAL, DEADLINE, CONTINUATION }

enum class DispatchMode { QUEUED, IMMEDIATE }

data class ExecutionProfile(
    var dispatch: DispatchMode = DispatchMode.QUEUED,
    var concurrency: Int = 1,
    var pollMs: Long? = null,
)

@ConfigurationProperties("medol.execution")
data class ExecutionProperties(var profiles: Map<String, ExecutionProfile> = emptyMap())

// A hint only. Durable work and receipts stay in the source's store.
enum class WakeOrigin { WORK, LOCAL, REMOTE, BACKOFF }

data class WorkAvailable(val key: String, val origin: WakeOrigin = WakeOrigin.WORK,
                         val correlation: java.util.UUID? = null) {
    val publishedAtNanos = System.nanoTime()
}

/** Scoped only to claim(), including nested drains. One trigger can start many claims. */
data class ExecutionScan(val batch: Long, val ordinal: Int, val trigger: ExecutionTrigger,
                         val hint: WorkAvailable?, val started: Long, val wallMs: Long) {
    companion object {
        internal val sequence = java.util.concurrent.atomic.AtomicLong()
        private val current = ThreadLocal<ExecutionScan>()
        fun current(): ExecutionScan? = current.get()
        internal fun <T> within(scan: ExecutionScan, action: () -> T): T {
            val previous = current.get()
            current.set(scan)
            return try { action() } finally {
                if (previous == null) current.remove() else current.set(previous)
            }
        }
    }
}

fun interface ExecutionSource {
    fun lanes(): List<ExecutionLane<*>>
}

class ExecutionLane<W : Any>(
    val signals: Set<String>,
    val profile: String,
    val pollMs: Long,
    private val claim: (ExecutionTrigger) -> W?,
    private val process: (W) -> Unit,
    private val defer: (W, Exception) -> Unit,
    val batchSize: Int = DEFAULT_BATCH_SIZE,
    // Optional durable deadline, in epoch milliseconds, for an immediate lane.
    val nextDueMs: (() -> Long?)? = null,
) {
    companion object { const val DEFAULT_BATCH_SIZE = 16 }

    init {
        require(signals.isNotEmpty() && signals.none { it.isBlank() })
        require(profile.isNotBlank() && pollMs > 0 && batchSize > 0)
    }

    // Both paths acquire a lease from the same store. The adapter decides
    // whether a recovered lease permits sending, reconciliation or receipt replay.
    internal fun drain(trigger: ExecutionTrigger, hint: WorkAvailable? = null): Boolean {
        val batch = ExecutionScan.sequence.incrementAndGet()
        repeat(batchSize) {
            val scan = ExecutionScan(batch, it + 1, trigger, hint, System.nanoTime(), System.currentTimeMillis())
            val work = ExecutionScan.within(scan) { claim(trigger) } ?: return false
            try {
                process(work)
            } catch (ex: Exception) {
                defer(work, ex)
            }
        }
        return true
    }
}

@Component
class ExecutionRuntime(
    private val properties: ExecutionProperties,
    private val sources: List<ExecutionSource>,
) : SmartLifecycle {
    private val log = LoggerFactory.getLogger(javaClass)
    private val pools = mutableMapOf<String, ScheduledThreadPoolExecutor>()
    @Volatile private var routes: Map<String, Runner>? = null

    override fun isRunning() = routes != null

    @Synchronized
    override fun start() {
        if (isRunning) return
        val lanes = sources.flatMap { it.lanes() }
        val profiles = mapOf("default" to ExecutionProfile()) + properties.profiles
        profiles.forEach { (name, p) ->
            require(name.isNotBlank() && p.concurrency > 0 && (p.pollMs ?: 1L) > 0) { "Invalid execution profile: $name" }
        }
        val keys = mutableSetOf<String>()
        for (lane in lanes) {
            require(lane.profile in profiles) { "Unknown execution profile: ${lane.profile}" }
            for (key in lane.signals) require(keys.add(key)) { "Duplicate execution signal: $key" }
        }

        val runners = lanes.map { lane ->
            val profile = profiles.getValue(lane.profile)
            val pool = pools.getOrPut(lane.profile) {
                val sequence = AtomicInteger()
                ScheduledThreadPoolExecutor(profile.concurrency) { job ->
                    Thread(job, "medol-execution-${lane.profile}-${sequence.incrementAndGet()}").apply { isDaemon = true }
                }.apply {
                    setExecuteExistingDelayedTasksAfterShutdownPolicy(false)
                    removeOnCancelPolicy = true
                }
            }
            Runner(lane, pool, profile)
        }
        routes = runners.flatMap { r -> r.lane.signals.map { it to r } }.toMap()
        runners.forEach { it.start() }
    }

    // Without a Spring transaction the source must have committed before publishing.
    @TransactionalEventListener(phase = TransactionPhase.AFTER_COMMIT, fallbackExecution = true)
    fun onAvailable(event: WorkAvailable) {
        routes?.get(event.key)?.wake(hint = event)
    }

    @Synchronized
    override fun stop() {
        routes = null
        pools.values.forEach { it.shutdown() }
        pools.values.forEach { pool ->
            if (!pool.awaitTermination(5, TimeUnit.SECONDS)) pool.shutdownNow()
        }
        pools.clear()
    }

    private inner class Runner(
        val lane: ExecutionLane<*>,
        private val pool: ScheduledThreadPoolExecutor,
        private val profile: ExecutionProfile,
    ) {
        // One outstanding hint per slot, regardless of the size of the event burst.
        private val pending = List(profile.concurrency) { AtomicBoolean() }

        fun start() {
            repeat(profile.concurrency) {
                pool.scheduleWithFixedDelay({ runBatch(ExecutionTrigger.POLL) }, 0, profile.pollMs ?: lane.pollMs, TimeUnit.MILLISECONDS)
            }
        }

        fun wake(trigger: ExecutionTrigger = ExecutionTrigger.SIGNAL, hint: WorkAvailable? = null) {
            if (profile.dispatch != DispatchMode.IMMEDIATE || pool.isShutdown) return
            val slot = pending.firstOrNull { it.compareAndSet(false, true) } ?: return
            try {
                pool.execute {
                    slot.set(false)
                    runBatch(trigger, hint)
                }
            } catch (_: RejectedExecutionException) {
                slot.set(false) // Shutdown raced with commit. The next scan will recover the work.
            }
        }

        // One timer per lane. An earlier deadline preempts it. After firing,
        // re-read the store so later deadlines need no per-item timers.
        private var dueAt = Long.MAX_VALUE
        private var timer: java.util.concurrent.ScheduledFuture<*>? = null

        @Synchronized private fun schedule(at: Long) {
            if (pool.isShutdown || at >= dueAt) return
            timer?.cancel(false)
            dueAt = at
            timer = pool.schedule(tick@{
                synchronized(this) {
                    if (dueAt != at) return@tick
                    dueAt = Long.MAX_VALUE
                    timer = null
                }
                runBatch(ExecutionTrigger.DEADLINE)
            }, (at - System.currentTimeMillis()).coerceAtLeast(1L), TimeUnit.MILLISECONDS)
        }

        private fun runBatch(trigger: ExecutionTrigger, hint: WorkAvailable? = null) {
            if (pool.isShutdown) return
            try {
                if (lane.drain(trigger, hint)) wake(ExecutionTrigger.CONTINUATION)
                else if (profile.dispatch == DispatchMode.IMMEDIATE) lane.nextDueMs?.invoke()?.let { schedule(it) }
            } catch (ex: Exception) {
                // Never cancel future fixed-delay scans on transient store failures.
                log.warn("Execution scan failed profile={} signals={} error={}", lane.profile, lane.signals, ex.javaClass.simpleName)
            }
        }
    }
}
