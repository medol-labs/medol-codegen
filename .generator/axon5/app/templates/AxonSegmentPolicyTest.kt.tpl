package <%= rootPackage %>.shared.infrastructure.configuration

import org.axonframework.messaging.eventhandling.configuration.EventProcessorConfiguration
import org.axonframework.messaging.eventhandling.processing.streaming.pooled.PooledStreamingEventProcessorConfiguration
import org.junit.jupiter.api.Assertions.*
import org.junit.jupiter.api.Test
import org.springframework.boot.test.context.runner.ApplicationContextRunner
import java.time.Duration

class AxonSegmentPolicyTest {
    @Test
    fun rolesAndExactOverridesConfigureNewProcessors() {
        ApplicationContextRunner().withUserConfiguration(AxonSegmentConfiguration::class.java)
            .withPropertyValues(
                "medol.axon.segments.automation=4",
                "medol.axon.segments.projection=1",
                "medol.axon.segments.overrides.readmodel-hot=8",
                "axon.eventhandling.tokenstore.claim-timeout=30s"
            ).run { app ->
                val policy = app.getBean(AxonSegmentPolicy::class.java)
                assertEquals(4, policy.count("automation-a"))
                assertEquals(4, policy.count("integration-b"))
                assertEquals(1, policy.count("readmodel-a"))
                assertEquals(2, policy.count("runtime"))
                val processor = policy.configure(PooledStreamingEventProcessorConfiguration(
                    EventProcessorConfiguration("readmodel-hot", null)))
                assertEquals(8, processor.initialSegmentCount())
                assertEquals(5000L, processor.tokenClaimInterval())
                assertEquals(10000L, processor.claimExtensionThreshold())
                assertTrue(processor.coordinatorExtendsClaims())
            }
    }

    @Test
    fun unsafeLeaseWindowsAndUnbalancedCountsFailEarly() {
        for (bad in listOf(-1, 0, 3, 1025)) {
            assertThrows(IllegalArgumentException::class.java) { AxonSegmentPolicy(projection = bad) }
            assertThrows(IllegalArgumentException::class.java) { AxonSegmentPolicy(overrides = mapOf("a" to bad)) }
        }
        assertThrows(IllegalArgumentException::class.java) { AxonSegmentPolicy(renewalThreshold = Duration.ZERO) }
        assertThrows(IllegalArgumentException::class.java) { AxonSegmentPolicy().validateTimeout(Duration.ofSeconds(10)) }
        assertFalse(AxonSegmentPolicy(coordinatorRenewal = false).configure(
            PooledStreamingEventProcessorConfiguration(EventProcessorConfiguration("manual", null))
        ).coordinatorExtendsClaims())
    }
}
