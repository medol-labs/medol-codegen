package <%= rootPackage %>.shared.infrastructure.configuration

import org.axonframework.messaging.eventhandling.configuration.EventProcessorConfiguration
import org.axonframework.messaging.eventhandling.processing.streaming.pooled.PooledStreamingEventProcessorConfiguration
import org.junit.jupiter.api.Assertions.*
import org.junit.jupiter.api.Test
import org.springframework.boot.test.context.runner.ApplicationContextRunner
import java.util.concurrent.CompletableFuture

class AxonSegmentCapacityTest {
    @Test
    fun providerReadsReplacementPlansWithoutRebuildingTheProcessor() {
        ApplicationContextRunner().withUserConfiguration(AxonSegmentConfiguration::class.java)
            .withPropertyValues("medol.axon.capacity.limits.readmodel-hot=4", "axon.eventhandling.tokenstore.claim-timeout=30s")
            .run { app ->
                val capacity = app.getBean(AxonSegmentCapacity::class.java)
                val processor = PooledStreamingEventProcessorConfiguration(EventProcessorConfiguration("readmodel-hot", null))
                    .initialSegmentCount(8).maxClaimedSegments(6)
                val provider = capacity.install(processor).maxSegmentProvider()
                val name = processor.processorName()
                assertEquals(4, provider.getMaxSegments(name))
                listOf(2, 0, 4, 8).forEachIndexed { index, limit ->
                    assertTrue(capacity.publish(AxonCapacitySnapshot(index + 1L, mapOf(name to limit))))
                    assertEquals(minOf(limit, 6), provider.getMaxSegments(name))
                    assertEquals(6, provider.getMaxSegments("other"))
                    assertEquals(8, processor.initialSegmentCount())
                }
                assertTrue(capacity.publish(AxonCapacitySnapshot(5, emptyMap())))
                assertEquals(6, provider.getMaxSegments(name))
            }
    }

    @Test
    fun rejectsConflictsAndInvalidInputAndNeverRollsBack() {
        assertThrows(IllegalArgumentException::class.java) { AxonCapacitySettings(mapOf("a" to 0)) }
        val capacity = AxonSegmentCapacity(AxonCapacitySettings())
        val input = mutableMapOf("a" to 0)
        val plan = AxonCapacitySnapshot(1, input)
        input.clear()
        assertTrue(capacity.publish(plan))
        assertEquals(0, capacity.snapshot().limits["a"])
        assertFalse(capacity.publish(AxonCapacitySnapshot(1, mapOf("a" to 0))))
        assertThrows(IllegalArgumentException::class.java) { capacity.publish(AxonCapacitySnapshot(1, emptyMap())) }
        assertThrows(IllegalArgumentException::class.java) { AxonCapacitySnapshot(-1, emptyMap()) }
        for (bad in listOf(" " to 1, "a " to 2, "a" to -1, "a" to 32768)) {
            assertThrows(IllegalArgumentException::class.java) { AxonCapacitySnapshot(2, mapOf(bad)) }
        }
        assertSame(plan, capacity.snapshot())
        val updates = (2L..100L).map { v ->
            CompletableFuture.runAsync { capacity.publish(AxonCapacitySnapshot(v, mapOf("a" to v.toInt()))) }
        }
        updates.forEach { it.join() }
        assertFalse(capacity.publish(plan))
        assertEquals(100L, capacity.snapshot().version)
        assertEquals(100, capacity.snapshot().limits["a"])
    }
}
