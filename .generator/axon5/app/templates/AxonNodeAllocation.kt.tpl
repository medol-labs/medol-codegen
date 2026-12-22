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
    val nodeId: String, val incarnation: UUID, val generation: Long, val weight: Int, val limits: Map<String, Int>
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
    private data class Plan(val until: Long, val snapshot: AxonCapacitySnapshot)
    @Volatile private var plan: Plan? = null
    private var previous: AxonAllocationInputs? = null

    fun start() {
        worker.scheduleWithFixedDelay(::refresh, 0, settings.heartbeatInterval.toMillis(), TimeUnit.MILLISECONDS)
    }

    fun stop() { worker.shutdownNow() }

    fun snapshot(): AxonCapacitySnapshot? = plan?.takeIf { System.nanoTime() - it.until < 0 }?.snapshot

    private fun refresh() {
        if (!node.eligible()) return
        val until = System.nanoTime() + settings.membershipTimeout.toNanos()
        try {
            val input = registry.allocationInputs()
            if (!node.eligible() || input.members.none {
                    it.nodeId == settings.nodeId && it.generation == node.generation && it.incarnation == node.incarnationId
                }) {
                plan = null
                previous = null
                return
            }
            val last = plan
            if (last != null && input == previous) {
                plan = last.copy(until = until)
                return
            }
            val result = AxonSegmentAllocator.distribute(input)
            val next = AxonCapacitySnapshot((last?.snapshot?.version ?: 0L) + 1, result.limits.getValue(settings.nodeId))
            if (result.unassigned.isNotEmpty()) log.warn("Axon segments without capacity: {}", result.unassigned)
            log.info("Axon allocation {}: {} ready nodes, {} local segments", next.version, input.members.size,
                next.limits.values.sum())
            previous = input
            plan = Plan(until, next)
        } catch (failure: Exception) {
            if (node.eligible()) log.warn("Axon allocation refresh failed, keeping the previous deadline", failure)
        }
    }
}
