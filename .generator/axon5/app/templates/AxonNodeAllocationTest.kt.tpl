package <%= rootPackage %>.shared.infrastructure.configuration

import org.junit.jupiter.api.Assertions.*
import org.junit.jupiter.api.Test
import java.util.UUID

class AxonNodeAllocationTest {
    private fun member(id: String, weight: Int = 1, vararg entries: Pair<String, Int>) =
        AxonCandidate(id, UUID.randomUUID(), 1L, weight, mapOf(*entries))

    @Test
    fun weightedSingletonsAreSpreadAcrossTheCatalogRegardlessOfInputOrder() {
        val segments = (1..100).associate { "p$it" to 1 }
        val a = member("a", 1, *segments.toList().toTypedArray())
        val b = member("b", 3, *segments.toList().toTypedArray())
        val result = AxonSegmentAllocator.distribute(AxonAllocationInputs(listOf(b,a), segments))
        assertEquals(25, result.limits.getValue("a").values.sum())
        assertEquals(75, result.limits.getValue("b").values.sum())
        assertEquals(result, AxonSegmentAllocator.distribute(AxonAllocationInputs(
            listOf(a.copy(generation = 2, incarnation = UUID.randomUUID()), b), segments.toList().reversed().toMap())))
    }

    @Test
    fun actualCountsRespectLocalCeilingsAndMissingProcessors() {
        val a = member("a", 1, "p" to 4, "q" to 3, "paused" to 0)
        val b = member("b", 3, "p" to 4, "q" to 1, "only" to 2)
        val result = AxonSegmentAllocator.distribute(AxonAllocationInputs(listOf(a,b),
            mapOf("p" to 4, "q" to 4, "only" to 3, "paused" to 2, "unknown" to 1)))
        assertEquals(mapOf("p" to 1, "q" to 3), result.limits["a"])
        assertEquals(mapOf("p" to 3, "q" to 1, "only" to 2), result.limits["b"])
        assertEquals(mapOf("only" to 1, "paused" to 2, "unknown" to 1), result.unassigned)
    }

    @Test
    fun roleOverridesAndExactCatalogNamesArePreserved() {
        val settings = AxonNodeSettings(true, "c", "a", "n", roles = setOf("reader"),
            projectionRole = "reader", requiredRoles = mapOf("readmodel-private" to "admin", "special:x" to "reader"))
        val names = listOf("readmodel-x", "readmodel-private", "automation-x", "integration-x", "special:x", "other")
        val text = AxonProcessorCatalog.encode(names, settings, AxonCapacitySnapshot(1, mapOf("special:x" to 2)))
        assertEquals(mapOf("readmodel-x" to 32767, "special:x" to 2), AxonProcessorCatalog.decode(text))
        assertTrue(AxonProcessorCatalog.decode("").isEmpty())
    }

    @Test
    fun allocationConservesCapacityWithUnequalWeightsAndPartialCoverage() {
        val counts = (1..64).associate { "p$it" to it }
        val members = (1..5).map { i -> AxonCandidate("n$i", UUID.randomUUID(), 1, Int.MAX_VALUE / i,
            counts.mapValues { (_, n) -> (n + i) % 12 }) }
        val result = AxonSegmentAllocator.distribute(AxonAllocationInputs(members, counts))
        counts.forEach { (name, count) ->
            val assigned = members.sumOf { node ->
                val limit = result.limits.getValue(node.nodeId)[name] ?: 0
                assertTrue(limit in 0..node.limits.getValue(name))
                limit
            }
            assertEquals(minOf(count, members.sumOf { it.limits.getValue(name) }), assigned)
            assertEquals(count, assigned + (result.unassigned[name] ?: 0))
        }
    }
}
