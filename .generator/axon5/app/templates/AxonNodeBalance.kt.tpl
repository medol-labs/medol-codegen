package <%= rootPackage %>.shared.infrastructure.configuration

import io.micrometer.core.instrument.Gauge
import io.micrometer.core.instrument.MeterRegistry
import io.micrometer.core.instrument.binder.MeterBinder

internal data class AxonObservation(
    val members: List<AxonCandidate>, val segments: Map<String, Int>, val owned: Map<String, Int>,
    val free: Int, val unknownOwners: Int
)

/** Last observation, including the last applied plan even if its deadline has elapsed. */
data class AxonBalanceStatus(
    val target: Map<String, Int>, val applied: AxonCapacitySnapshot, val owned: Map<String, Int>,
    val unassigned: Map<String, Int>, val readyNodes: Int, val stableNodes: Int,
    val free: Int, val unknownOwners: Int, val releasedBudget: Int,
    val observedAtNanos: Long, val deadlineNanos: Long, val failures: Long = 0
) {
    val targetTotal = target.values.sum()
    val appliedTotal = applied.limits.values.sum()
    val ownedTotal = owned.values.sum()
    val pending = owned.entries.sumOf { (key, n) -> (n - (applied.limits[key] ?: 0)).coerceAtLeast(0) }
    val deferred = appliedTotal - targetTotal
    val deficit = target.entries.sumOf { (key, n) -> (n - (owned[key] ?: 0)).coerceAtLeast(0) }
    fun valid(now: Long = System.nanoTime()) = now - deadlineNanos < 0
}

/** Single writer. Only voluntary reductions consume budget. No carry-over after idle intervals. */
internal class AxonBalanceController(private val settings: AxonNodeSettings) {
    private var inputs: AxonAllocationInputs? = null
    private var result: AxonDistribution? = null
    private var applied: AxonCapacitySnapshot? = null
    private var lastBatch: Long? = null
    private var version = 0L

    fun invalidate() {
        applied = null
        lastBatch = null
    }

    fun update(view: AxonObservation, started: Long, now: Long): AxonBalanceStatus {
        val stable = view.members.filter { it.stable }
        val current = AxonAllocationInputs(stable, view.segments)
        if (inputs != current) {
            result = AxonSegmentAllocator.distribute(current)
            inputs = current
        }
        val distribution = checkNotNull(result)
        val target = distribution.limits[settings.nodeId].orEmpty()
        val local = stable.firstOrNull { it.nodeId == settings.nodeId }?.limits.orEmpty()
        val prior = applied?.limits.orEmpty()
        val limits = target.toMutableMap()
        var outstanding = 0
        // Keep only already-owned excess. A hard local cap, removed processor or role always wins.
        for ((name, owned) in view.owned) {
            val keep = minOf(owned, prior[name] ?: 0, local[name] ?: 0, view.segments[name] ?: 0)
            val desired = target[name] ?: 0
            if (keep > desired) limits[name] = keep
            outstanding += (owned - maxOf(keep, desired)).coerceAtLeast(0)
        }
        val due = lastBatch?.let { now - it >= settings.handoverInterval.toNanos() } ?: true
        val budget = if (due) minOf(settings.handoverBatch,
            (settings.maxPendingReleases - outstanding).coerceAtLeast(0)) else 0
        var released = 0
        if (budget > 0) {
            for (name in limits.keys.sorted()) {
                val value = limits.getValue(name)
                val step = minOf(value - (target[name] ?: 0), budget - released)
                if (step > 0) {
                    limits[name] = value - step
                    released += step
                    if (released == budget) break
                }
            }
        }
        if (released > 0) lastBatch = now
        // Missing entries and explicit zero both deny claims in cluster mode.
        val positive = limits.filterValues { it > 0 }
        val next = applied?.takeIf { it.limits == positive } ?: AxonCapacitySnapshot(++version, positive)
        applied = next
        return AxonBalanceStatus(java.util.Map.copyOf(target), next, java.util.Map.copyOf(view.owned),
            java.util.Map.copyOf(distribution.unassigned), view.members.size, stable.size, view.free,
            view.unknownOwners, released, started, started + settings.membershipTimeout.toNanos())
    }
}

/** Fixed-cardinality, local gauges. Meter collection never reads the database. */
class AxonBalanceMetrics : MeterBinder {
    @Volatile internal var node: AxonNodeLifecycle? = null

    override fun bindTo(registry: MeterRegistry) {
        fun gauge(name: String, read: (AxonBalanceStatus?) -> Number) {
            Gauge.builder("medol.axon.balance.$name", this) { read(it.node?.allocationStatus()).toDouble() }
                .register(registry)
        }
        gauge("valid") { if (node?.eligible() == true && it?.valid() == true) 1 else 0 }
        gauge("age.seconds") { if (it == null) Double.NaN else (System.nanoTime() - it.observedAtNanos) / 1e9 }
        gauge("failures") { node?.allocationFailures() ?: 0L }
        gauge("version") { it?.applied?.version ?: 0 }
        gauge("nodes.ready") { it?.readyNodes ?: 0 }
        gauge("nodes.stable") { it?.stableNodes ?: 0 }
        gauge("segments.target") { it?.targetTotal ?: 0 }
        gauge("segments.applied") { it?.appliedTotal ?: 0 }
        gauge("segments.owned") { it?.ownedTotal ?: 0 }
        gauge("segments.pending") { it?.pending ?: 0 }
        gauge("segments.deferred") { it?.deferred ?: 0 }
        gauge("segments.deficit") { it?.deficit ?: 0 }
        gauge("segments.free") { it?.free ?: 0 }
        gauge("segments.unknown") { it?.unknownOwners ?: 0 }
        gauge("segments.unassigned") { it?.unassigned?.values?.sum() ?: 0 }
    }
}
