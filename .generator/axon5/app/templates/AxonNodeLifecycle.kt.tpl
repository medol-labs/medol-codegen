package <%= rootPackage %>.shared.infrastructure.configuration

import jakarta.persistence.EntityManagerFactory
import org.axonframework.conversion.GeneralConverter
import org.axonframework.extension.springboot.TokenStoreProperties
import org.axonframework.messaging.core.MessageHandlerInterceptor
import org.axonframework.messaging.core.unitofwork.ProcessingContext
import org.axonframework.messaging.core.unitofwork.transaction.jpa.JpaTransactionalExecutorProvider
import org.axonframework.messaging.eventhandling.EventMessage
import org.axonframework.messaging.eventhandling.processing.streaming.pooled.MaxSegmentProvider
import org.axonframework.messaging.eventhandling.processing.streaming.pooled.PooledStreamingEventProcessorModule
import org.axonframework.messaging.eventhandling.processing.streaming.segmenting.Segment
import org.axonframework.messaging.eventhandling.processing.streaming.token.TrackingToken
import org.axonframework.messaging.eventhandling.processing.streaming.token.store.TokenStore
import org.axonframework.messaging.eventhandling.processing.streaming.token.store.UnableToClaimTokenException
import org.axonframework.messaging.eventhandling.processing.streaming.token.store.jpa.JpaTokenStore
import org.axonframework.messaging.eventhandling.processing.streaming.token.store.jpa.JpaTokenStoreConfiguration
import org.slf4j.LoggerFactory
import org.springframework.beans.factory.DisposableBean
import org.springframework.beans.factory.InitializingBean
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty
import org.springframework.boot.context.event.ApplicationReadyEvent
import org.springframework.boot.context.properties.EnableConfigurationProperties
import org.springframework.boot.sql.init.dependency.DependsOnDatabaseInitialization
import org.springframework.context.ApplicationContext
import org.springframework.context.annotation.Bean
import org.springframework.context.annotation.Configuration
import org.springframework.context.event.ContextClosedEvent
import org.springframework.context.event.EventListener
import java.security.MessageDigest
import java.util.UUID
import java.util.concurrent.CompletableFuture
import java.util.concurrent.ConcurrentSkipListSet
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import javax.sql.DataSource

data class AxonEffectivePolicy(val mode: String, val digest: String, val epoch: Long, val blocked: Boolean = false)

/** Frozen once per process. Candidate digests and process generations are not effective policies. */
internal class AxonConsumptionContracts private constructor(val policies: Map<String, AxonEffectivePolicy>) {
    val names = policies.keys
    val json: String = if (names.isEmpty()) "{}" else mapper.writeValueAsString(policies)

    companion object {
        private val mapper = com.fasterxml.jackson.databind.ObjectMapper()
        val empty = AxonConsumptionContracts(emptyMap())

        fun legacyDigest(name: String, methods: List<String>): String {
            val bytes = mapper.writeValueAsBytes(listOf("medol-axon-legacy-v1", name, methods.sorted()))
            return java.util.HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(bytes))
        }

        fun freeze(
            settings: AxonNodeSettings, processors: Set<String>, registrations: List<AxonSequencingGuard.Registration>
        ): AxonConsumptionContracts {
            val actual = registrations.associateBy { it.namespace }
            val policies = processors.sorted().filter { settings.role(it) in settings.roles }.associateWith { name ->
                val entry = checkNotNull(actual[name]) { "Missing Axon registration for $name" }
                check(entry.propagating && entry.actual.isNotEmpty() && entry.actual.none { it.startsWith("unresolved:") } &&
                    entry.status in setOf(AxonSequencingGuard.Status.VERIFIED, AxonSequencingGuard.Status.UNMAPPED,
                        AxonSequencingGuard.Status.UNKNOWN) && entry.effective.name == "LEGACY") {
                    "Axon sequencing cannot admit $name with status ${entry.status}"
                }
                val digest = legacyDigest(name, entry.actual)
                AxonEffectivePolicy(entry.effective.name, digest, settings.sequencingEpochs[name] ?: 1L)
            }
            return AxonConsumptionContracts(java.util.Collections.unmodifiableMap(policies))
        }
    }
}

/** Reads never wait for a connection. A lost lease is terminal for this process. */
class AxonNodeLifecycle @JvmOverloads constructor(
    private val settings: AxonNodeSettings,
    private val registry: AxonNodeRegistry,
    private val context: ApplicationContext,
    private val capacity: AxonSegmentCapacity = AxonSegmentCapacity(AxonCapacitySettings()),
    private val guard: AxonSequencingGuard? = null
) : InitializingBean, DisposableBean {
    val incarnationId: UUID = UUID.randomUUID()
    val tokenOwner = "axon-$incarnationId"
    var generation: Long = 0
        private set
    private val log = LoggerFactory.getLogger(javaClass)
    private val processors = ConcurrentSkipListSet<String>()
    private val scheduler = Executors.newSingleThreadScheduledExecutor { task ->
        Thread(task, "axon-node-heartbeat").apply { isDaemon = true }
    }
    private data class Lease(val state: AxonNodeState, val until: Long)
    @Volatile private var lease = Lease(AxonNodeState.STARTING, 0)
    private var started = false
    private var catalog = ""
    @Volatile private var contracts = AxonConsumptionContracts.empty
    fun effectivePolicies(): Map<String, AxonEffectivePolicy> = contracts.policies
    private val allocation = if (settings.allocationEnabled) AxonNodeAllocation(settings, registry, this) else null
    private var advertisedVersion = -1L

    fun allocationStatus(): AxonBalanceStatus? = allocation?.status()
    fun allocationFailures(): Long = allocation?.failures ?: 0

    fun allocationSnapshot(): AxonCapacitySnapshot? = if (eligible()) allocation?.snapshot() else null

    internal fun ceiling(name: String, local: Int): Int {
        if (name !in contracts.names) return 0
        if (allocation == null) return local
        return minOf(local, allocationSnapshot()?.limits?.get(name) ?: 0)
    }

    @Synchronized
    internal fun processor(name: String) {
        check(!started) { "Axon processor registration is frozen" }
        processors.add(name)
    }

    fun state(): AxonNodeState {
        val current = lease
        return if (current.state != AxonNodeState.STOPPED && current.until != 0L &&
            System.nanoTime() - current.until >= 0) AxonNodeState.EXPIRED else current.state
    }

    fun eligible(): Boolean = state() == AxonNodeState.READY

    @Synchronized
    override fun afterPropertiesSet() {
        val until = System.nanoTime() + settings.membershipTimeout.toNanos()
        generation = registry.register(incarnationId)
        lease = Lease(AxonNodeState.STARTING, until)
        check(state() == AxonNodeState.STARTING) { "Axon registration expired before acknowledgement" }
        val period = settings.heartbeatInterval.toMillis()
        scheduler.scheduleWithFixedDelay(::heartbeat, period, period, TimeUnit.MILLISECONDS)
    }

    @EventListener
    @Synchronized
    fun applicationReady(event: ApplicationReadyEvent) {
        if (event.applicationContext !== context) return
        started = true
        catalog = java.util.HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256")
            .digest(processors.joinToString("\n").toByteArray()))
        if (settings.autoReady) markReady()
    }

    /** Manual admission is allowed only after Spring has started the processors. */
    @Synchronized
    fun markReady() {
        if (eligible()) return
        check(started && state() == AxonNodeState.STARTING) { "Axon node cannot become READY from ${state()}" }
        val sequencing = guard ?: context.getBean(AxonSequencingGuard::class.java)
        contracts = AxonConsumptionContracts.freeze(settings, processors, sequencing.snapshot())
        check(transition(AxonNodeState.READY, admission = true)) { "Axon readiness rejected for generation $generation" }
        allocation?.start()
    }

    private fun transition(target: AxonNodeState, admission: Boolean = false): Boolean {
        // Start the local deadline before the round trip, never at receipt of the response.
        val until = System.nanoTime() + settings.membershipTimeout.toNanos()
        val local = capacity.snapshot()
        val entries = if (allocation != null && target == AxonNodeState.READY && advertisedVersion != local.version)
            AxonProcessorCatalog.encode(contracts.names, settings, local) else null
        if (state() == AxonNodeState.EXPIRED || !registry.renew(incarnationId, generation, target, catalog, entries, contracts, admission) ||
            state() == AxonNodeState.EXPIRED || System.nanoTime() - until >= 0) {
            lease = Lease(AxonNodeState.EXPIRED, 0)
            allocation?.stop()
            scheduler.shutdown()
            log.error("Axon node {} generation {} lost its registration", settings.nodeId, generation)
            return false
        }
        if (entries != null) advertisedVersion = local.version
        lease = Lease(target, until)
        return true
    }

    @Synchronized
    internal fun heartbeat() {
        if (lease.state == AxonNodeState.STOPPED) return
        try {
            transition(lease.state)
        } catch (failure: Exception) {
            // Keep only the previously confirmed deadline. An unavailable registry cannot extend it.
            log.warn("Axon registration heartbeat failed for {}", settings.nodeId, failure)
        }
    }

    @EventListener
    fun closing(event: ContextClosedEvent) {
        if (event.applicationContext === context) drain()
    }

    @Synchronized
    fun drain() {
        if (state() !in setOf(AxonNodeState.STARTING, AxonNodeState.READY)) return
        lease = lease.copy(state = AxonNodeState.DRAINING)
        allocation?.stop()
        runCatching { transition(AxonNodeState.DRAINING) }
            .onFailure { log.warn("Axon drain registration failed", it) }
    }

    @Synchronized
    override fun destroy() {
        allocation?.stop()
        scheduler.shutdownNow()
        if (generation == 0L || state() in setOf(AxonNodeState.EXPIRED, AxonNodeState.STOPPED)) return
        lease = lease.copy(state = AxonNodeState.DRAINING)
        runCatching { transition(AxonNodeState.STOPPED) }
            .onFailure { log.warn("Axon stop registration failed, awaiting expiry", it) }
    }
}

/** Initialization creates unowned rows. Both claim overloads must also protect direct claim attempts. */
internal class RegisteredTokenStore(private val delegate: TokenStore, private val node: AxonNodeLifecycle) :
    TokenStore by delegate {
    private fun <T> denied(): CompletableFuture<T> = CompletableFuture.failedFuture(
        UnableToClaimTokenException("Axon consumer is ${node.state()}"))

    override fun fetchAvailableSegments(name: String, context: ProcessingContext?) =
        if (node.eligible() && node.ceiling(name, 1) > 0) delegate.fetchAvailableSegments(name, context)
        else CompletableFuture.completedFuture(emptyList<Segment>())

    override fun fetchToken(name: String, segment: Segment, context: ProcessingContext?) =
        if (node.eligible() && node.ceiling(name, 1) > 0) delegate.fetchToken(name, segment, context) else denied<TrackingToken>()

    override fun fetchToken(name: String, segment: Int, context: ProcessingContext?) =
        if (node.eligible() && node.ceiling(name, 1) > 0) delegate.fetchToken(name, segment, context) else denied<TrackingToken>()

    override fun storeToken(token: TrackingToken?, name: String, segment: Int, context: ProcessingContext?) =
        if (node.canFinish(name)) delegate.storeToken(token, name, segment, context) else denied<Void>()

    override fun extendClaim(name: String, segment: Int, context: ProcessingContext?) =
        if (node.canFinish(name)) delegate.extendClaim(name, segment, context) else denied<Void>()
}

private fun AxonNodeLifecycle.canFinish(name: String): Boolean = name in effectivePolicies() && when (state()) {
    AxonNodeState.READY, AxonNodeState.DRAINING -> true
    else -> false
}

@Configuration(proxyBeanMethods = false)
@ConditionalOnProperty(prefix = "medol.axon.cluster", name = ["enabled"], havingValue = "true")
@EnableConfigurationProperties(AxonNodeSettings::class)
class AxonNodeConfiguration {
    @Bean
    @DependsOnDatabaseInitialization
    fun axonNodeRegistry(source: DataSource, settings: AxonNodeSettings) = AxonNodeRegistry(source, settings)

    @Bean
    fun axonNodeLifecycle(settings: AxonNodeSettings, registry: AxonNodeRegistry, context: ApplicationContext,
                          guard: AxonSequencingGuard, capacity: AxonSegmentCapacity,
                          metrics: org.springframework.beans.factory.ObjectProvider<AxonBalanceMetrics>) =
        AxonNodeLifecycle(settings, registry, context, capacity, guard).also { node ->
            metrics.ifAvailable { it.node = node }
        }

    @Bean
    @ConditionalOnProperty(prefix = "medol.axon.cluster", name = ["allocation-enabled"], havingValue = "true")
    fun axonBalanceMetrics() = AxonBalanceMetrics()

    @Bean
    fun tokenStore(factory: EntityManagerFactory, properties: TokenStoreProperties,
                   converter: GeneralConverter, node: AxonNodeLifecycle): TokenStore {
        val config = JpaTokenStoreConfiguration.DEFAULT.claimTimeout(properties.claimTimeout).nodeId(node.tokenOwner)
        return RegisteredTokenStore(JpaTokenStore(JpaTransactionalExecutorProvider(factory), converter, config), node)
    }

    @Bean
    fun axonConsumerEligibility(node: AxonNodeLifecycle) =
        PooledStreamingEventProcessorModule.Customization { _, processor ->
            val processorName = processor.processorName()
            node.processor(processorName)
            val capacity = processor.maxSegmentProvider()
            // Construction needs a positive ceiling. STARTING is blocked inside the TokenStore.
            processor.maxSegmentProvider(MaxSegmentProvider { name ->
                when (node.state()) {
                    AxonNodeState.STARTING -> capacity.getMaxSegments(name)
                    AxonNodeState.READY -> node.ceiling(name, capacity.getMaxSegments(name))
                    else -> 0
                }
            }).withInterceptor(MessageHandlerInterceptor<EventMessage> { message, context, chain ->
                if (!node.canFinish(processorName)) throw UnableToClaimTokenException("Axon registration expired")
                chain.proceed(message, context)
            })
        }
}
