package <%= rootPackage %>.shared.infrastructure.configuration

import jakarta.persistence.EntityManagerFactory
import <%= rootPackage %>.infra.umadb.GrpcUmaDbClient
import <%= rootPackage %>.shared.infrastructure.sequencing.EventSequencing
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
import org.springframework.boot.actuate.health.Health
import org.springframework.boot.actuate.health.HealthIndicator
import org.springframework.boot.availability.AvailabilityChangeEvent
import org.springframework.boot.availability.LivenessState
import org.springframework.boot.availability.ReadinessState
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

data class AxonCutover(
    val plan: String, val segments: Int, val position: Long, val source: String,
    val catalog: String, val previousDigest: String
)

data class AxonEffectivePolicy(
    val mode: String, val digest: String, val epoch: Long, val blocked: Boolean = false,
    val cutover: AxonCutover? = null
)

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
            settings: AxonNodeSettings, processors: Set<String>, registrations: List<AxonSequencingGuard.Registration>,
            cutovers: Map<String, AxonCutover> = emptyMap()
        ): AxonConsumptionContracts {
            val actual = registrations.associateBy { it.namespace }
            val policies = processors.sorted().filter { settings.role(it) in settings.roles }.associateWith { name ->
                val entry = checkNotNull(actual[name]) { "Missing Axon registration for $name" }
                check(entry.propagating && entry.actual.isNotEmpty() && entry.actual.none { it.startsWith("unresolved:") } &&
                    entry.status in setOf(AxonSequencingGuard.Status.VERIFIED, AxonSequencingGuard.Status.UNMAPPED,
                        AxonSequencingGuard.Status.UNKNOWN)) {
                    "Axon sequencing cannot admit $name with status ${entry.status}"
                }
                val digest = legacyDigest(name, entry.actual)
                val epoch = settings.sequencingEpochs[name] ?: 1L
                val cutover = cutovers[name]
                if (entry.effective == EventSequencing.Mode.LEGACY) {
                    check(cutover == null && entry.plan == null)
                    AxonEffectivePolicy("LEGACY", digest, epoch)
                } else {
                    val group = EventSequencing.groups.getValue(name)
                    check(entry.status == AxonSequencingGuard.Status.VERIFIED && entry.bound &&
                        entry.effective == group.candidate && epoch > 1 && cutover != null &&
                        cutover.plan == entry.plan && cutover.catalog == EventSequencing.catalogHash &&
                        cutover.previousDigest == digest) { "Unverified sequencing cutover for $name" }
                    AxonEffectivePolicy(group.candidate.name, checkNotNull(group.digest), epoch, cutover = cutover)
                }
            }
            check(policies.keys.containsAll(cutovers.keys)) { "Sequencing plan outside local consumer roles" }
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
    private val guard: AxonSequencingGuard? = null,
    private val onLoss: () -> Unit = {}
) : InitializingBean, DisposableBean {
    val incarnationId: UUID = UUID.randomUUID()
    val tokenOwner = "axon-$incarnationId"
    var generation: Long = 0
        private set
    private val log = LoggerFactory.getLogger(javaClass)
    private val processors = ConcurrentSkipListSet<String>()
    private val watchdog = Executors.newSingleThreadScheduledExecutor { task ->
        Thread(task, "axon-node-deadline").apply { isDaemon = true }
    }
    private val scheduler = Executors.newSingleThreadScheduledExecutor { task ->
        Thread(task, "axon-node-heartbeat").apply { isDaemon = true }
    }
    private data class Lease(val state: AxonNodeState, val until: Long)
    @Volatile private var lease = Lease(AxonNodeState.STARTING, 0)
    private val fence = Any()
    @Volatile private var closing = false
    private var started = false
    private var catalog = ""
    @Volatile private var contracts = AxonConsumptionContracts.empty
    fun effectivePolicies(): Map<String, AxonEffectivePolicy> = contracts.policies
    private val allocation = if (settings.allocationEnabled) AxonNodeAllocation(settings, registry, this) else null
    private var advertisedVersion = -1L

    fun allocationStatus(): AxonBalanceStatus? = allocation?.status()
    fun allocationFailures(): Long = allocation?.failures ?: 0

    fun allocationSnapshot(): AxonCapacitySnapshot? = if (eligible()) allocation?.snapshot() else null

    // A cutover always starts from a verified topology, never from newly initialized segments.
    internal fun fixedTopology(name: String) = (settings.sequencingEpochs[name] ?: 1L) > 1L ||
        guard?.plans?.containsKey(name) == true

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
        // Do not queue expiry behind a stalled JDBC call or the lifecycle monitor.
        val checkMs = minOf(period, 250L)
        watchdog.scheduleWithFixedDelay({ expire(false) }, checkMs, checkMs, TimeUnit.MILLISECONDS)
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
        val anchors = mutableMapOf<Long, String>()
        val cutovers = sequencing.plans.mapValues { (name, plan) ->
            check(name in processors && settings.role(name) in settings.roles) { "Not a local sequencing group: $name" }
            val epoch = checkNotNull(settings.sequencingEpochs[name]) { "Missing sequencing epoch for $name" }
            val proof = registry.cutover(name, plan, epoch)
            check(proof.segments == context.getBean(AxonSegmentPolicy::class.java).count(name)) {
                "Segment configuration changed since cutover for $name"
            }
            val source = anchors.getOrPut(proof.position) {
                val endpoint = context.environment.getRequiredProperty("medol.axon.umadb.target")
                val client = context.getBean(GrpcUmaDbClient::class.java)
                AxonSequencingMigration.boundary(client, endpoint, proof.position).source
            }
            check(source == proof.source) {
                "UmaDB cutover event changed for $name"
            }
            proof
        }
        contracts = AxonConsumptionContracts.freeze(settings, processors, sequencing.snapshot(), cutovers)
        check(transition(AxonNodeState.READY, admission = true)) { "Axon readiness rejected for generation $generation" }
        contracts.policies.forEach { (name, policy) ->
            if (policy.epoch > 1) log.info("Axon admitted processor={} mode={} epoch={} digest={} plan={}",
                name, policy.mode, policy.epoch, policy.digest, policy.cutover?.plan)
        }
        allocation?.start()
    }

    private fun transition(target: AxonNodeState, admission: Boolean = false): Boolean {
        // Start the local deadline before the round trip, never at receipt of the response.
        val until = System.nanoTime() + settings.membershipTimeout.toNanos()
        val local = capacity.snapshot()
        val entries = if (allocation != null && target == AxonNodeState.READY && advertisedVersion != local.version)
            AxonProcessorCatalog.encode(contracts.names, settings, local) else null
        val accepted = state() != AxonNodeState.EXPIRED &&
            registry.renew(incarnationId, generation, target, catalog, entries, contracts, admission)
        synchronized(fence) {
            if (accepted && state() != AxonNodeState.EXPIRED && System.nanoTime() - until < 0) {
                if (entries != null) advertisedVersion = local.version
                lease = Lease(target, until)
                return true
            }
        }
        expire(true)
        return false
    }

    private fun expire(rejected: Boolean) {
        val previous = synchronized(fence) {
            val current = lease.state
            if (current == AxonNodeState.STOPPED || current == AxonNodeState.EXPIRED ||
                (!rejected && state() != AxonNodeState.EXPIRED)) return
            lease = Lease(AxonNodeState.EXPIRED, 0)
            current
        }
        allocation?.stop()
        scheduler.shutdown()
        watchdog.shutdown()
        log.error("Axon node {} generation {} lost registration (previous={}, rejected={})",
            settings.nodeId, generation, previous, rejected)
        if (!closing && previous != AxonNodeState.DRAINING) onLoss()
    }

    @Synchronized
    internal fun heartbeat() {
        if (lease.state == AxonNodeState.STOPPED || lease.state == AxonNodeState.EXPIRED) return
        try {
            transition(lease.state)
        } catch (failure: Exception) {
            // Retry on the next tick, without ever moving the last confirmed deadline.
            log.warn("Axon registration heartbeat failed for {}", settings.nodeId, failure)
            expire(false)
        }
    }

    @EventListener
    fun closing(event: ContextClosedEvent) {
        if (event.applicationContext === context) {
            closing = true
            drain()
        }
    }

    @Synchronized
    fun drain() {
        synchronized(fence) {
            if (state() !in setOf(AxonNodeState.STARTING, AxonNodeState.READY)) return
            lease = lease.copy(state = AxonNodeState.DRAINING)
        }
        allocation?.stop()
        runCatching { transition(AxonNodeState.DRAINING) }
            .onFailure { log.warn("Axon drain registration failed", it) }
    }

    @Synchronized
    override fun destroy() {
        closing = true
        allocation?.stop()
        scheduler.shutdownNow()
        watchdog.shutdownNow()
        synchronized(fence) {
            if (generation == 0L || state() in setOf(AxonNodeState.EXPIRED, AxonNodeState.STOPPED)) return
            lease = lease.copy(state = AxonNodeState.DRAINING)
        }
        runCatching { transition(AxonNodeState.STOPPED) }
            .onFailure { log.warn("Axon stop registration failed, awaiting expiry", it) }
    }
}

/** Initialization creates unowned rows. Both claim overloads must also protect direct claim attempts. */
internal class RegisteredTokenStore(private val delegate: TokenStore, private val node: AxonNodeLifecycle) :
    TokenStore by delegate {
    private fun <T> denied(): CompletableFuture<T> = CompletableFuture.failedFuture(
        UnableToClaimTokenException("Axon consumer is ${node.state()}"))

    override fun initializeTokenSegments(name: String, count: Int, token: TrackingToken?, context: ProcessingContext?) =
        if (node.fixedTopology(name)) denied<List<Segment>>()
        else delegate.initializeTokenSegments(name, count, token, context)

    override fun initializeSegment(token: TrackingToken?, name: String, segment: Segment, context: ProcessingContext?) =
        if (node.fixedTopology(name)) denied<Void>() else delegate.initializeSegment(token, name, segment, context)

    override fun deleteToken(name: String, segment: Int, context: ProcessingContext?) =
        if (node.fixedTopology(name) || !node.eligible() || node.ceiling(name, 1) == 0) denied<Void>()
        else delegate.deleteToken(name, segment, context)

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
    @Bean(destroyMethod = "close")
    @DependsOnDatabaseInitialization
    fun axonLeaseConnections(source: DataSource, settings: AxonNodeSettings) = AxonLeaseConnections(source, settings)

    @Bean
    fun axonNodeRegistry(source: DataSource, settings: AxonNodeSettings, leases: AxonLeaseConnections) =
        AxonNodeRegistry(source, settings, leases.pool)

    @Bean
    fun axonRegistrationHealthIndicator(node: AxonNodeLifecycle) = HealthIndicator {
        val state = node.state()
        when (state) {
            AxonNodeState.READY -> Health.up()
            AxonNodeState.EXPIRED -> Health.down()
            else -> Health.outOfService()
        }.withDetail("state", state).withDetail("generation", node.generation).build()
    }

    @Bean
    fun axonNodeLifecycle(settings: AxonNodeSettings, registry: AxonNodeRegistry, context: ApplicationContext,
                          guard: AxonSequencingGuard, capacity: AxonSegmentCapacity,
                          metrics: org.springframework.beans.factory.ObjectProvider<AxonBalanceMetrics>) =
        AxonNodeLifecycle(settings, registry, context, capacity, guard) {
            // JpaTokenStore binds its owner once. A new JVM must repeat the complete admission sequence.
            // Run shutdown off the heartbeat thread so Spring destruction can acquire the lifecycle monitor.
            Thread({
                try {
                    AvailabilityChangeEvent.publish(context, ReadinessState.REFUSING_TRAFFIC)
                    AvailabilityChangeEvent.publish(context, LivenessState.BROKEN)
                } finally {
                    if (settings.restartOnExpiry) kotlin.system.exitProcess(75)
                }
            }, "axon-node-registration-loss").start()
        }.also { node ->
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
