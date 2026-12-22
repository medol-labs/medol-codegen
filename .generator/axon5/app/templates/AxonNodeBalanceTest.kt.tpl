package <%= rootPackage %>.shared.infrastructure.configuration

import org.junit.jupiter.api.Assertions.*
import org.junit.jupiter.api.Test
import java.time.Duration
import java.util.UUID

class AxonNodeBalanceTest {
    private val settings = AxonNodeSettings(true, "c", "app", "a", allocationEnabled = true,
        handoverBatch = 3, maxPendingReleases = 4, handoverInterval = Duration.ofSeconds(2))
    private val a = AxonCandidate("a", UUID.randomUUID(), 1, 1, mapOf("p" to 20))
    private val b = a.copy(nodeId = "b", incarnation = UUID.randomUUID())
    private val controller = AxonBalanceController(settings)

    private fun at(second: Long, owned: Int, vararg members: AxonCandidate): AxonBalanceStatus {
        val time = Duration.ofSeconds(second).toNanos()
        return controller.update(AxonObservation(members.toList(), mapOf("p" to 20), mapOf("p" to owned),
            0, 0), time, time)
    }

    @Test
    fun joiningGenerationsDoNotChurnAppliedVersions() {
        assertEquals(0, at(0, 0, a.copy(stable = false)).appliedTotal)
        val original = at(1, 0, a).applied
        repeat(5) {
            val warming = b.copy(stable = false, incarnation = UUID.randomUUID(), generation = it + 1L)
            assertSame(original, at(2L + it, 20, a, warming).applied)
        }
        assertSame(original, at(8, 20, a).applied)
        assertEquals(17, at(9, 20, a, b).appliedTotal)
        assertEquals(20, at(10, 17, a).appliedTotal)
    }

    @Test
    fun delayedReleasesConsumeOutstandingBudgetAndNoBurstAccumulates() {
        at(0, 0, a)
        val first = at(1, 20, a, b)
        assertEquals(10, first.targetTotal)
        assertEquals(17, first.appliedTotal)
        assertEquals(3, first.pending)
        assertEquals(7, first.deferred)
        assertEquals(0, at(2, 17, a, b).releasedBudget)
        assertEquals(1, at(3, 20, a, b).releasedBudget)
        assertEquals(0, at(5, 20, a, b).releasedBudget)
        assertEquals(3, at(15, 16, a, b).releasedBudget)
        assertEquals(10, at(17, 13, a, b).appliedTotal)
        assertEquals(0, at(18, 10, a, b).pending)
    }

    @Test
    fun pauseAndRecoveryBypassThrottlingAndExpiredPlansCannotRevive() {
        at(0, 0, a)
        val p = at(1, 20, a.copy(limits = mapOf("p" to 0)))
        assertEquals(0, p.appliedTotal)
        assertEquals(20, p.unassigned["p"])
        assertEquals(20, p.pending)
        val next = at(2, 0, a)
        assertEquals(20, next.deficit)
        assertFalse(next.valid(next.deadlineNanos))
        controller.invalidate()
        val fresh = at(23, 20, a, b)
        assertTrue(fresh.applied.version > next.applied.version)
        assertEquals(10, fresh.appliedTotal)
    }

    @Test
    fun oneBudgetAcrossProcessorsAndNoThrottlingOfUnownedSlots() {
        val counts = mapOf("r" to 10, "s" to 10)
        val x = a.copy(limits = counts)
        val y = b.copy(limits = counts)
        val view = AxonObservation(listOf(x), counts, mapOf("s" to 10), 10, 0)
        controller.update(view, 0, 0)
        val plan = controller.update(view.copy(members = listOf(x,y)), 1, 1)
        assertEquals(mapOf("r" to 5, "s" to 7), plan.applied.limits)
        assertEquals(3, plan.releasedBudget)
        assertEquals(5, plan.deficit)
        assertEquals(10, plan.free)
    }

    @Test
    fun rejectInvalidPacing() {
        assertThrows(IllegalArgumentException::class.java) { settings.copy(handoverBatch = 0) }
        assertThrows(IllegalArgumentException::class.java) { settings.copy(maxPendingReleases = -1) }
        assertThrows(IllegalArgumentException::class.java) { settings.copy(handoverInterval = Duration.ZERO) }
        assertThrows(IllegalArgumentException::class.java) { settings.copy(joinDelay = Duration.ofMillis(-1)) }
    }
}
