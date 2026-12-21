package <%= rootPackage %>.shared.infrastructure.configuration

import org.axonframework.extension.springboot.TokenStoreProperties
import org.axonframework.messaging.eventhandling.processing.streaming.pooled.PooledStreamingEventProcessorConfiguration
import org.axonframework.messaging.eventhandling.processing.streaming.pooled.PooledStreamingEventProcessorModule
import org.springframework.boot.context.properties.ConfigurationProperties
import org.springframework.boot.context.properties.EnableConfigurationProperties
import org.springframework.context.annotation.Bean
import org.springframework.context.annotation.Configuration
import java.time.Duration

@ConfigurationProperties("medol.axon.segments")
data class AxonSegmentPolicy(
    val projection: Int = 2,
    val automation: Int = 2,
    val runtime: Int = 2,
    val overrides: Map<String, Int> = emptyMap(),
    val claimInterval: Duration = Duration.ofSeconds(5),
    val renewalThreshold: Duration = Duration.ofSeconds(10),
    val coordinatorRenewal: Boolean = true
) {
    init {
        (listOf(projection, automation, runtime) + overrides.values).forEach(::validateCount)
        require(claimInterval.toMillis() > 0 && renewalThreshold.toMillis() > 0) {
            "Axon claim and renewal intervals must be at least 1 ms"
        }
    }

    fun validateTimeout(timeout: Duration) {
        require(timeout > renewalThreshold.multipliedBy(2).plus(claimInterval)) {
            "axon.eventhandling.tokenstore.claim-timeout must exceed twice the renewal threshold plus the claim interval"
        }
    }

    fun count(name: String): Int = overrides[name] ?: when {
        name.startsWith("readmodel-") -> projection
        name.startsWith("automation-") || name.startsWith("integration-") -> automation
        else -> runtime
    }

    fun configure(processor: PooledStreamingEventProcessorConfiguration): PooledStreamingEventProcessorConfiguration {
        processor.initialSegmentCount(count(processor.processorName()))
            .tokenClaimInterval(claimInterval.toMillis())
            .claimExtensionThreshold(renewalThreshold.toMillis())
        if (coordinatorRenewal) processor.enableCoordinatorClaimExtension()
        return processor
    }

    companion object {
        fun validateCount(count: Int) {
            require(count in 1..1024 && count.countOneBits() == 1) {
                "Segment count must be a power of two from 1 to 1024, got $count"
            }
        }
    }
}

@Configuration(proxyBeanMethods = false)
@EnableConfigurationProperties(AxonSegmentPolicy::class, AxonCapacitySettings::class, TokenStoreProperties::class)
class AxonSegmentConfiguration {
    @Bean
    fun axonSegmentCapacity(settings: AxonCapacitySettings) = AxonSegmentCapacity(settings)

    @Bean
    fun axonSegmentCustomization(policy: AxonSegmentPolicy, store: TokenStoreProperties, capacity: AxonSegmentCapacity):
        PooledStreamingEventProcessorModule.Customization {
        policy.validateTimeout(store.claimTimeout)
        return PooledStreamingEventProcessorModule.Customization { _, processor -> capacity.install(policy.configure(processor)) }
    }
}
