package <%= rootPackage %>.shared.infrastructure.configuration

import org.slf4j.LoggerFactory
import java.util.Base64
import java.util.UUID
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

/** A node advertises only processors permitted by its configured roles. */
internal object AxonProcessorCatalog {
    fun encode(names: Collection<String>, settings: AxonNodeSettings, capacity: AxonCapacitySnapshot): String =
        names.sorted().filter { settings.role(it) in settings.roles }.joinToString("\n") { name ->
            val key = Base64.getEncoder().encodeToString(name.toByteArray())
            "$key:" + (capacity.limits[name] ?: Short.MAX_VALUE.toInt())
        }

    fun decode(text: String): Map<String, Int> = text.lineSequence().filter { it.isNotEmpty() }.associate {
        val name = String(Base64.getDecoder().decode(it.substringBefore(':')), Charsets.UTF_8)
        val limit = it.substringAfter(':').toInt()
        require(name.isNotBlank() && limit in 0..Short.MAX_VALUE.toInt())
        name to limit
    }
}

internal data class AxonCandidate(
    val nodeId: String, val incarnation: UUID, val generation: Long, val weight: Int, val limits: Map<String, Int>,
    val stable: Boolean = true
)

internal data class AxonAllocationInputs(val members: List<AxonCandidate>, val segments: Map<String, Int>)

internal data class AxonDistribution(val limits: Map<String, Map<String, Int>>, val unassigned: Map<String, Int>)

/** Smooth weighted round robin. Carry credit across processors with the same eligible nodes. */
internal object AxonSegmentAllocator {
    fun distribute(input: AxonAllocationInputs): AxonDistribution {
        val nodes = input.members.sortedBy { it.nodeId }
        val plans = nodes.associate { it.nodeId to mutableMapOf<String, Int>() }
        val credits = mutableMapOf<List<String>, LongArray>()
        val missing = sortedMapOf<String, Int>()
        for ((name, count) in input.segments.toSortedMap()) {
            val eligible = nodes.filter { (it.limits[name] ?: 0) > 0 }
            if (eligible.isEmpty()) {
                missing[name] = count
                continue
            }
            val credit = credits.getOrPut(eligible.map { it.nodeId }) { LongArray(eligible.size) }
            val assigned = IntArray(eligible.size)
            for (slot in 0 until count) {
                var winner = -1
                var total = 0L
                for ((i, node) in eligible.withIndex()) {
                    if (assigned[i] >= node.limits.getValue(name)) continue
                    total += node.weight
                    credit[i] += node.weight
                    if (winner < 0 || credit[i] > credit[winner]) winner = i
                }
                if (winner < 0) {
                    missing[name] = count - slot
                    break
                }
                credit[winner] -= total
                assigned[winner]++
            }
            eligible.forEachIndexed { i, node -> plans.getValue(node.nodeId)[name] = assigned[i] }
        }
        return AxonDistribution(plans, missing)
    }
}

/** Read-only reconciliation. No I/O in the coordinator callback or on the heartbeat thread. */
internal class AxonNodeAllocation(
    private val settings: AxonNodeSettings, private val registry: AxonNodeRegistry, private val node: AxonNodeLifecycle
) {
    private val log = LoggerFactory.getLogger(javaClass)
    private val worker = Executors.newSingleThreadScheduledExecutor { task ->
        Thread(task, "axon-node-allocation").apply { isDaemon = true }
    }
    private val balance = AxonBalanceController(settings)
    @Volatile private var published: AxonBalanceStatus? = null
    @Volatile var failures: Long = 0
        private set

    fun start() {
        worker.scheduleWithFixedDelay(::refresh, 0, settings.heartbeatInterval.toMillis(), TimeUnit.MILLISECONDS)
    }

    fun stop() { worker.shutdownNow() }

    fun status(): AxonBalanceStatus? = published
    fun snapshot(): AxonCapacitySnapshot? = published?.takeIf { it.valid() }?.applied

    private fun refresh() {
        if (!node.eligible()) return
        val started = System.nanoTime()
        try {
            val observation = registry.allocationInputs(node.tokenOwner)
            if (!node.eligible() || observation.members.none {
                    it.nodeId == settings.nodeId && it.generation == node.generation && it.incarnation == node.incarnationId
                }) {
                published = null
                balance.invalidate()
                return
            }
            val now = System.nanoTime()
            check(now - started < settings.membershipTimeout.toNanos()) { "Expired Axon observation" }
            val last = published
            if (last != null && !last.valid(now)) balance.invalidate()
            val next = balance.update(observation, started, now)
            published = next
            failures = 0
            if (next.unassigned.isNotEmpty() && next.readyNodes == next.stableNodes &&
                (last?.unassigned != next.unassigned || last.stableNodes != next.stableNodes))
                log.warn("Axon segments without capacity: {}", next.unassigned)
            if (last?.applied?.version != next.applied.version || last.failures > 0)
                log.info("Axon allocation {}: stable={}, target={}, applied={}, owned={}, pending={}, free={}",
                    next.applied.version, next.stableNodes, next.targetTotal, next.appliedTotal, next.ownedTotal,
                    next.pending, next.free)
        } catch (failure: Exception) {
            failures++
            published = published?.copy(failures = failures)
            if (node.eligible()) log.warn("Axon allocation refresh failed, keeping the previous deadline", failure)
        }
    }
}
