package <%= rootPackage %>.shared.infrastructure.configuration

import com.fasterxml.jackson.databind.ObjectMapper
import java.sql.Connection
import java.util.UUID
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference
import javax.sql.DataSource
import org.axonframework.conversion.jackson2.Jackson2Converter
import org.axonframework.eventsourcing.eventstore.*
import org.axonframework.extension.spring.messaging.unitofwork.SpringTransactionManager
import org.axonframework.messaging.core.*
import org.axonframework.messaging.core.annotation.AnnotationMessageTypeResolver
import org.axonframework.messaging.core.unitofwork.SimpleUnitOfWorkFactory
import org.axonframework.messaging.core.unitofwork.TransactionalUnitOfWorkFactory
import org.axonframework.messaging.core.unitofwork.transaction.jpa.JpaTransactionalExecutorProvider
import org.axonframework.messaging.eventhandling.*
import org.axonframework.messaging.eventhandling.configuration.EventProcessorConfiguration
import org.axonframework.messaging.eventhandling.processing.streaming.pooled.PooledStreamingEventProcessor
import org.axonframework.messaging.eventhandling.processing.streaming.pooled.PooledStreamingEventProcessorConfiguration
import org.axonframework.messaging.eventhandling.processing.streaming.token.store.jpa.*
import org.axonframework.messaging.eventstreaming.EventCriteria
import org.hibernate.cfg.Configuration
import org.springframework.orm.jpa.JpaTransactionManager
import org.springframework.orm.jpa.SharedEntityManagerCreator
import <%= rootPackage %>.infra.umadb.*
import <%= rootPackage %>.shared.infrastructure.sequencing.EventSequencing

/** Offline only. Prove negative coverage before letting a native processor consume the unrelated tail. */
internal object AxonSequencingDrain {
    private data class Target(val name: String, val count: Int, val from: Long, val types: Set<String>,
                              val policy: List<String>, val snapshot: String)

    fun execute(source: DataSource, db: Connection, settings: AxonNodeSettings, segments: AxonSegmentPolicy,
                client: UmaDbClient, props: UmaDbEventStorageProperties, names: List<String>, timeout: Int,
                approval: String?): String {
        require(settings.enabled && db.autoCommit && timeout in 1..3600)
        require(names.isNotEmpty() && names.distinct().size == names.size)
        val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(timeout.toLong())
        val cluster = settings.clusterId
        val app = settings.applicationId
        val guard = AxonSequencingGuard(AxonSequencingSettings())
        val resolver = AnnotationMessageTypeResolver()
        val migration = AxonSequencingMigration
        fun head() = migration.boundary(client, props.target(), deadline = deadline)
        val boundary = head()
        db.isReadOnly = approval == null
        db.autoCommit = false
        try {
            val identity = db.createStatement().use { sql ->
                sql.execute("SET LOCAL lock_timeout='3s'")
                sql.execute("SET LOCAL statement_timeout='15s'")
                if (approval != null) {
                    // Block registrations, competing drains and topology/policy changes. JPA owns Token row locks.
                    sql.execute("LOCK TABLE medol_axon_node, medol_axon_sequencing, medol_axon_sequencing_history IN SHARE ROW EXCLUSIVE MODE NOWAIT")
                    sql.execute("LOCK TABLE token_entry IN ROW EXCLUSIVE MODE NOWAIT")
                }
                sql.executeQuery("""select current_database(),current_schema(),current_user,
                    'token_entry'::regclass::oid,'medol_axon_sequencing'::regclass::oid,
                    inet_server_addr(),inet_server_port()""").use { r ->
                    check(r.next())
                    (1..7).map { r.getString(it) }
                }
            }
            db.createStatement().use { s ->
                s.executeQuery("select 1 from medol_axon_node where state<>'STOPPED' and expires_at>clock_timestamp() limit 1")
                    .use { check(!it.next()) { "Stop all consumers before draining the shared Token store" } }
            }
            val targets = names.sorted().map { name ->
                remaining(deadline)
                val group = requireNotNull(EventSequencing.groups[name]) { "Unknown processor $name" }
                require(group.policy != null && group.digest != null) { "Unmapped processor $name" }
                val count = segments.count(name)
                val methods = guard.expected.getValue(name)
                check(methods.isNotEmpty() && methods.distinct().size == methods.size)
                val types = methods.map { method ->
                    val type = Class.forName(method.substringAfter('(').removeSuffix(")"), false, javaClass.classLoader)
                    resolver.resolve(type).orElseThrow().name()
                }.toSet()
                val positions = mutableListOf<Long>()
                val proof = migration.tokens(db, name, count, boundary, drainPositions = positions)
                val policy = db.prepareStatement("""select s.effective_mode,s.effective_digest,s.epoch,s.xmin::text,
                    h.plan_id,h.token_position,h.source_fingerprint,h.catalog_hash,h.segment_count,h.next_digest,h.next_mode
                    from medol_axon_sequencing s left join medol_axon_sequencing_history h
                    on (s.cluster_id,s.application_id,s.processor_name,s.epoch) =
                       (h.cluster_id,h.application_id,h.processor_name,h.next_epoch)
                    where s.cluster_id=? and s.application_id=? and s.processor_name=? and not s.blocked""").use { q ->
                    q.setString(1,cluster); q.setString(2,app); q.setString(3,name)
                    q.executeQuery().use { r ->
                        check(r.next()) { "Missing or blocked policy for $name" }
                        val legacy = r.getString(1) == "LEGACY"
                        val digest = if (legacy) AxonConsumptionContracts.legacyDigest(name, methods) else group.digest
                        check((legacy || r.getString(1) == group.candidate.name) && digest == r.getString(2)) {
                            "Incompatible policy for $name"
                        }
                        if (r.getLong(3) > 1) {
                            val at = r.getLong(6)
                            check(r.getString(5) != null && r.getInt(9) == count && at in 2..boundary.position &&
                                positions.all { it >= at } && (legacy || r.getString(8) == EventSequencing.catalogHash) &&
                                r.getString(10) == digest && r.getString(11) == r.getString(1) &&
                                migration.boundary(client, props.target(), at, deadline).source == r.getString(7)) {
                                "Unverified policy history or rewound Token for $name"
                            }
                        } else check(legacy)
                        (1..4).map { r.getString(it) }
                    }
                }
                Target(name, count, maxOf(1L, positions.min()), types, policy, proof)
            }
            // Scan once for all groups, without server-side filtering. Never infer progress from silence.
            var cursor = targets.minOf { it.from }
            while (cursor < boundary.position) {
                val page = page(client, cursor, boundary.position, deadline)
                for (event in page.events()) for (target in targets) {
                    if (event.position() >= target.from) rejectMatch(target, event)
                }
                cursor += page.events().size
            }
            val plan = migration.hash(listOf("medol-axon-drain-v1", identity, cluster, app, EventSequencing.catalogHash,
                boundary, timeout, targets))
            check(head() == boundary) { "UmaDB changed during drain preflight" }
            for (t in targets) println("axon-drain processor=${t.name} segments=${t.count} from=${t.from} position=${boundary.position}")
            if (approval != null) {
                check(approval == plan) { "Stale drain plan. Review a new dry run" }
                remaining(deadline)
                val pending = targets.filter { it.from < boundary.position }
                if (pending.isNotEmpty()) consume(source, db, client, props, pending, boundary, deadline)
                targets.forEach { migration.tokens(db, it.name, it.count, boundary) }
                check(head() == boundary) { "UmaDB changed during drain. Repeat preflight" }
            }
            remaining(deadline)
            db.commit()
            println("axon-drain ${if (approval == null) "DRY_RUN" else "DRAINED"} plan=$plan cluster=$cluster application=$app groups=${targets.size} position=${boundary.position} source=${boundary.source}")
            return plan
        } catch (failure: Throwable) {
            db.rollback()
            throw failure
        }
    }

    private fun remaining(deadline: Long): Long {
        val millis = TimeUnit.NANOSECONDS.toMillis(deadline - System.nanoTime())
        check(millis > 0) { "Axon drain timed out. Check committed progress and repeat preflight" }
        return millis
    }

    private fun page(client: UmaDbClient, start: Long, end: Long, deadline: Long): UmaDbClient.ReadResult {
        val limit = minOf(128L, end - start).toInt()
        val result = client.read(UmaDbClient.ReadRequest(start, limit, limit, emptyList()))
            .get(remaining(deadline), TimeUnit.MILLISECONDS)
        check(result.events().size in 1..limit) { "Incomplete UmaDB page at $start" }
        result.events().forEachIndexed { index, row ->
            check(row.position() == start + index && row.event().eventType().isNotBlank() &&
                row.event().eventIdentifier().isNotBlank()) { "Incomplete UmaDB history at ${start + index}" }
        }
        return result
    }

    private fun rejectMatch(target: Target, row: UmaDbClient.SequencedStoredEvent) {
        check(row.event().eventType() !in target.types) {
            "Pending business event for ${target.name} at ${row.position()}. Resume the current consumers first"
        }
    }

    // Feed only bounded, contiguous pages into the production tracking adapter. No live subscription,
    // domain handlers, application scheduler or SQL cursor updates run in this process.
    private fun consume(source: DataSource, db: Connection, client: UmaDbClient, props: UmaDbEventStorageProperties,
                        targets: List<Target>, boundary: AxonSequencingMigration.Boundary, deadline: Long) {
        val cfg = Configuration().addAnnotatedClass(TokenEntry::class.java)
            .setProperty("hibernate.hbm2ddl.auto", "none")
            .setProperty("hibernate.physical_naming_strategy", "org.hibernate.boot.model.naming.CamelCaseToUnderscoresNamingStrategy")
        cfg.properties["hibernate.connection.datasource"] = source
        cfg.buildSessionFactory().use { factory ->
            val shared = SharedEntityManagerCreator.createSharedEntityManager(factory)
            val tx = SpringTransactionManager(JpaTransactionManager(factory), { shared }, null)
            val owner = "drain-" + UUID.randomUUID()
            val tokens = JpaTokenStore(JpaTransactionalExecutorProvider(factory),
                Jackson2Converter(ObjectMapper().findAndRegisterModules()),
                JpaTokenStoreConfiguration.DEFAULT.nodeId(owner))
            val executor = Executors.newScheduledThreadPool(4)
            try {
                for (target in targets) {
                    val name = target.name
                    val migration = AxonSequencingMigration
                    check(migration.boundary(client, props.target(), deadline = deadline) == boundary &&
                        migration.tokens(db, name, target.count, boundary, drainPositions = mutableListOf()) == target.snapshot) {
                        "Drain inputs changed for $name"
                    }
                    val failure = AtomicReference<Throwable>()
                    // Force the existing reader through its bounded catch-up path instead of opening
                    // a live stream that could deliver events beyond the reviewed position.
                    val bounded = object : UmaDbClient by client {
                        override fun openSubscription(request: UmaDbClient.SubscribeRequest) = object : UmaDbClient.Subscription {
                            override fun nextBatch() = UmaDbClient.ReadResult(emptyList())
                            override fun close() = Unit
                        }
                        override fun readCatchUp(request: UmaDbClient.ReadRequest): UmaDbClient.ReadResult {
                            try {
                                val start = maxOf(1L, request.start())
                                check(start in target.from..boundary.position) { "Unexpected cursor for $name" }
                                if (start == boundary.position) return UmaDbClient.ReadResult(emptyList())
                                val result = page(client, start, boundary.position, deadline)
                                result.events().forEach { rejectMatch(target, it) }
                                return result
                            } catch (e: Exception) {
                                failure.compareAndSet(null, e)
                                throw e
                            }
                        }
                    }
                    val store = StorageEngineBackedEventStore(UmaDbEventStorageEngine(props, bounded),
                        SimpleEventBus(), TagResolver { emptySet() })
                    val config = PooledStreamingEventProcessorConfiguration(EventProcessorConfiguration(name, null))
                        .eventSource(store).eventCriteria { EventCriteria.havingAnyTag() }
                        .tokenStore(tokens).initialSegmentCount(target.count)
                        .initialToken { error("Drain cannot initialize missing Tokens") }
                        .coordinatorExecutor(executor).workerExecutor(executor)
                        .unitOfWorkFactory(TransactionalUnitOfWorkFactory(tx, SimpleUnitOfWorkFactory(EmptyApplicationContext.INSTANCE)))
                        .claimExtensionThreshold(250).tokenClaimInterval(100)
                    val propagate = config.errorHandler()
                    config.errorHandler { error ->
                        failure.compareAndSet(null, error.error())
                        propagate.handleError(error)
                    }
                    val processor = PooledStreamingEventProcessor(name, listOf(SimpleEventHandlingComponent.create(name)), config)
                    try {
                        processor.start().get(remaining(deadline), TimeUnit.MILLISECONDS)
                        // processingStatus can reach the head before the ignored-event batch is committed.
                        db.prepareStatement("""select count(*),count(*) filter (where owner=? and
                            convert_from(lo_get(token),'UTF8')::jsonb->>'globalIndex'=?)
                            from token_entry where processor_name=?""").use { q ->
                            q.setString(1, owner)
                            q.setString(2, boundary.position.toString())
                            q.setString(3, name)
                            while (true) {
                                failure.get()?.let { throw it }
                                remaining(deadline)
                                val done = q.executeQuery().use { rows ->
                                    check(rows.next() && rows.getInt(1) == target.count)
                                    rows.getInt(2) == target.count
                                }
                                if (done) break
                                Thread.sleep(100)
                            }
                        }
                    } finally {
                        processor.shutdown().get(10, TimeUnit.SECONDS)
                    }
                    failure.get()?.let { throw it }
                    migration.tokens(db, name, target.count, boundary)
                    println("axon-drain RELEASED processor=$name position=${boundary.position}")
                }
            } finally {
                executor.shutdownNow()
                check(executor.awaitTermination(10, TimeUnit.SECONDS)) { "Drain executors did not stop" }
            }
        }
    }
}
