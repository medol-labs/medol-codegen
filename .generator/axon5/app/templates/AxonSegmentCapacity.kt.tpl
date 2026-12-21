package <%= rootPackage %>.shared.infrastructure.configuration

import org.axonframework.messaging.eventhandling.processing.streaming.pooled.MaxSegmentProvider
import org.axonframework.messaging.eventhandling.processing.streaming.pooled.PooledStreamingEventProcessorConfiguration
import org.springframework.boot.context.properties.ConfigurationProperties
import java.util.concurrent.atomic.AtomicReference

/** Startup ceilings by exact processor name. Axon validates a positive maximum at construction. */
@ConfigurationProperties("medol.axon.capacity")
data class AxonCapacitySettings(val limits: Map<String, Int> = emptyMap()) {
    init {
        require(limits.values.all { it > 0 }) {
            "Axon startup capacities must be positive. Publish zero only after processor startup."
        }
    }
}

class AxonCapacitySnapshot(val version: Long, limits: Map<String, Int>) {
    val limits: Map<String, Int> = java.util.Map.copyOf(limits)

    init {
        require(version >= 0) { "Negative Axon capacity version" }
        this.limits.forEach { (name, count) ->
            require(name.isNotBlank() && name == name.trim()) { "Invalid Axon processor name" }
            require(count in 0..Short.MAX_VALUE.toInt()) { "Invalid Axon capacity for $name: $count" }
        }
    }
}

/**
 * One local, full-replacement plan per application context. Publishing changes desired capacity only.
 * The native coordinator releases excess claims and acquires available tokens on its own schedule.
 */
class AxonSegmentCapacity(settings: AxonCapacitySettings) {
    private val current = AtomicReference(AxonCapacitySnapshot(0, settings.limits))

    fun snapshot(): AxonCapacitySnapshot = current.get()

    /** Returns false on stale or identical delivery. A version cannot name two different plans. */
    fun publish(next: AxonCapacitySnapshot): Boolean {
        while (true) {
            val previous = current.get()
            if (next.version < previous.version) return false
            if (next.version == previous.version) {
                require(next.limits == previous.limits) { "Conflicting Axon capacity version ${next.version}" }
                return false
            }
            if (current.compareAndSet(previous, next)) return true
        }
    }

    fun install(processor: PooledStreamingEventProcessorConfiguration): PooledStreamingEventProcessorConfiguration {
        // Preserve any more restrictive provider installed before this customization.
        val original = processor.maxSegmentProvider()
        return processor.maxSegmentProvider(MaxSegmentProvider { name ->
            val limit = current.get().limits[name]
            val ceiling = original.getMaxSegments(name)
            if (limit == null) ceiling else minOf(limit, ceiling)
        })
    }
}
