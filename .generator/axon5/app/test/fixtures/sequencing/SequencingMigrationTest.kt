package tech.medo.shared.infrastructure.configuration

import com.fasterxml.jackson.databind.ObjectMapper
import java.time.Duration
import org.axonframework.eventsourcing.eventstore.*
import org.axonframework.messaging.eventhandling.*
import java.time.Instant
import java.util.UUID
import org.axonframework.conversion.jackson2.Jackson2Converter
import org.axonframework.messaging.eventhandling.processing.streaming.token.GlobalSequenceTrackingToken
import org.junit.jupiter.api.*
import org.junit.jupiter.api.Assertions.*
import org.springframework.jdbc.core.JdbcTemplate
import org.springframework.jdbc.datasource.DriverManagerDataSource
import tech.medo.infra.umadb.*

@TestInstance(TestInstance.Lifecycle.PER_CLASS)
class SequencingMigrationTest {
    private val url = requireNotNull(System.getProperty("c1.database"))
    private val source = DriverManagerDataSource("$url?currentSchema=c2", "postgres", "sequencing-test")
    private val db = JdbcTemplate(source)
    private val endpoint = System.getProperty("b3.target")
    private val client = GrpcUmaDbClient(UmaDbEventStorageProperties(endpoint, true, "", 8, Duration.ofSeconds(5)))
    private val cluster = AxonNodeSettings(true, "lab", "orders", "maintenance")
    private val name = "readmodel-order-progress"
    private val registry = AxonNodeRegistry(source, cluster)
    private val methods = AxonSequencingGuard(AxonSequencingSettings()).expected.getValue(name)
    private val digest = AxonConsumptionContracts.legacyDigest(name, methods)
    private val converter = Jackson2Converter(ObjectMapper().findAndRegisterModules())
    private val migration = AxonSequencingMigration
    private val history = "medol_axon_sequencing_history"

    @BeforeAll fun install() {
        JdbcTemplate(DriverManagerDataSource(url, "postgres", "sequencing-test")).execute("create schema c2")
        for ((i, suffix) in listOf("node", "processor_catalog", "allocation_ready", "sequencing", "sequencing_history").withIndex()) {
            val resource = "/db/migration/V202612220${i+1}__axon_$suffix.sql"
            db.execute(checkNotNull(javaClass.getResourceAsStream(resource)).bufferedReader().use { it.readText() })
        }
        db.execute(checkNotNull(javaClass.getResourceAsStream("/db/migration/V1__baseline.sql")).bufferedReader().use { it.readText() })
    }

    @AfterAll fun close() = client.close()

    private fun append() {
        val event = StoredEvent(UUID.randomUUID().toString(), "TestBoundary", Instant.now(), emptyMap(), mapOf("n" to 1), emptyList())
        client.append(UmaDbClient.AppendRequest(listOf(event), null)).join()
    }

    private fun boundary(at: Long? = null) = migration.boundary(client, endpoint, at)
    private fun payload(position: Long) = converter.convert(GlobalSequenceTrackingToken(position), ByteArray::class.java)
    private fun snapshot() = db.queryForList("select segment,mask,token::text,encode(lo_get(token),'hex'),xmin::text from token_entry order by segment")
    private fun change(approval: String? = null, rollback: String? = null,
                       read: (Long?) -> AxonSequencingMigration.Boundary = ::boundary) = source.connection.use {
        migration.execute(it, cluster, name, 2, if (rollback == null) "KEYED" else null, rollback, approval, read)
    }

    @BeforeEach fun prepare() {
        db.execute("truncate medol_axon_node,medol_axon_sequencing,token_entry,$history")
        db.update("insert into medol_axon_sequencing values ('lab','orders',?,'LEGACY',?,1,false)", name, digest)
        append()
        val position = boundary().position
        for (id in 0..1) db.update("insert into token_entry(processor_name,segment,mask,owner,token_type,token,timestamp) values (?,?,1,null,?,lo_from_bytea(0,?),'2026-01-01T00:00:00.000Z')",
            name, id, GlobalSequenceTrackingToken::class.java.name, payload(position))
    }

    // Run a second JVM on the legacy path with the same epoch: mode and digest must still fence it.
    private fun rejectLegacyConsumer(args: Array<String>) {
        val legacy = args.filterNot { it.startsWith("--medol.axon.sequencing.") || it.startsWith("--medol.axon.cluster.node-id=") }
        val log = java.nio.file.Files.createTempFile("axon-legacy-", ".log")
        val classpath = System.getProperty("surefire.test.class.path").split(java.io.File.pathSeparator)
        val old = System.getenv("C3_LEGACY_CLASSES")
        val childClasspath = if (old.isNullOrBlank()) classpath else {
            check(java.io.File(old, "tech/medo/ApplicationKt.class").isFile)
            listOf(old) + classpath.filter { it.endsWith(".jar") }
        }
        val process = ProcessBuilder(listOf(System.getProperty("java.home") + "/bin/java", "-cp",
            childClasspath.joinToString(java.io.File.pathSeparator), "tech.medo.ApplicationKt") +
            legacy + listOf("--medol.axon.cluster.node-id=old", "--medol.axon.sequencing.mode=LEGACY",
                "--spring.jpa.hibernate.ddl-auto=none")).redirectErrorStream(true).redirectOutput(log.toFile()).start()
        try {
            check(process.waitFor(45, java.util.concurrent.TimeUnit.SECONDS)) { "Legacy JVM continued running. See $log" }
            check(process.exitValue() != 0 && java.nio.file.Files.readString(log).contains("Axon readiness rejected")) {
                "Expected legacy admission rejection. See $log"
            }
            val old = registry.members().single { it.nodeId == "old" }
            assertNotEquals(AxonNodeState.READY, old.state)
            assertEquals(0, db.queryForObject("select count(*) from token_entry where owner=?", Int::class.java,
                "axon-${old.incarnationId}"))
            java.nio.file.Files.delete(log)
        } finally {
            if (process.isAlive) process.destroyForcibly().waitFor()
        }
    }

    @Test fun rejectsWrongPlanEpochAndRewoundTokens() {
        val plan = change()
        change(plan)
        assertThrows(IllegalStateException::class.java) { registry.cutover(name, plan, 1) }
        assertThrows(IllegalStateException::class.java) { registry.cutover(name, "1".repeat(64), 2) }
        val proof = registry.cutover(name, plan, 2)
        db.update("update token_entry set token=lo_from_bytea(0,?) where segment=1", payload(proof.position - 1))
        source.connection.use { db ->
            db.autoCommit = false
            assertThrows(IllegalStateException::class.java) { migration.verifyResume(db, name, proof, 3) }
            db.rollback()
        }
    }

    @Test fun boundApplicationConsumesOnlyAfterCutover() {
        val plan = change()
        change(plan)
        val serial = "readmodel-serial-progress"
        db.update("insert into token_entry select ?,segment,mask,owner,timestamp,token_type,token from token_entry", serial)
        val args = arrayOf("--spring.datasource.url=$url?currentSchema=c2", "--spring.datasource.username=postgres",
            "--spring.datasource.password=sequencing-test", "--spring.flyway.enabled=false",
            "--spring.docker.compose.enabled=false", "--server.port=0", "--medol.axon.umadb.target=$endpoint",
            "--medol.axon.cluster.enabled=true", "--medol.axon.cluster.cluster-id=lab",
            "--medol.axon.cluster.application-id=orders", "--medol.axon.cluster.node-id=worker",
            "--medol.axon.cluster.sequencing-epochs.$name=2", "--medol.axon.sequencing.mode=BOUND",
            "--medol.axon.sequencing.plans.$name=$plan", "--medol.axon.segments.claim-interval=PT0.2S",
            "--axon.update-check.disabled=true")
        org.springframework.boot.SpringApplication.run(tech.medo.MedolApplicationApplication::class.java, *args).use { ctx ->
            val node = ctx.getBean(AxonNodeLifecycle::class.java)
            assertTrue(node.eligible())
            assertEquals("LEGACY", node.effectivePolicies().getValue(serial).mode)
            assertEquals(plan, node.effectivePolicies().getValue(name).cutover?.plan)
            assertTrue(ctx.getBean(AxonSequencingGuard::class.java).snapshot().single { it.namespace == name }.bound)
            val store = ctx.getBean(org.axonframework.messaging.eventhandling.processing.streaming.token.store.TokenStore::class.java)
            assertTrue(store.initializeTokenSegments(name, 2, null, null).isCompletedExceptionally)
            assertTrue(store.deleteToken(name, 0, null).isCompletedExceptionally)
            rejectLegacyConsumer(args)
            assertTrue(node.eligible())
            val repo = ctx.getBean(tech.medo.orders.progress.OrderProgressReadModelRepository::class.java)
            val id = UUID.randomUUID()
            val event = tech.medo.orders.events.OrderRecordedEvent(id, "after-switch")
            val type = org.axonframework.messaging.core.annotation.AnnotationMessageTypeResolver()
                .resolve(event.javaClass).orElseThrow()
            val message = org.axonframework.messaging.eventhandling.GenericEventMessage(type, event)
            val engine = UmaDbEventStorageEngine(UmaDbEventStorageProperties(endpoint, true, "", 8, Duration.ofSeconds(5)), client)
            @Suppress("UNCHECKED_CAST")
            val tx = engine.appendEvents(AppendCondition.none(), null, listOf(GenericTaggedEventMessage(message, emptySet())))
                .join() as EventStorageEngine.AppendTransaction<Any>
            tx.afterCommit(tx.commit().join()).join()
            val deadline = System.nanoTime() + Duration.ofSeconds(12).toNanos()
            while (repo.findProjectionById(id) == null) {
                check(System.nanoTime() < deadline) { "No post-cutover projection" }
                Thread.sleep(100)
            }
            node.heartbeat()
            assertTrue(node.eligible())
            db.update("update $history set catalog_hash=? where plan_id=?", "b".repeat(64), plan)
            node.heartbeat()
            assertFalse(node.eligible())
        }
    }

    @Test fun switchAndRollbackAtFreshBoundary() {
        val original = snapshot()
        val plan = change()
        assertEquals(1L, registry.sequencingPolicies().getValue(name).epoch)
        assertEquals(plan, change(plan))
        val active = registry.sequencingPolicies().getValue(name)
        assertEquals(2L, active.epoch)
        assertEquals("KEYED", active.mode)
        assertEquals(original, snapshot())
        assertThrows(IllegalStateException::class.java) { change(plan) }
        assertThrows(IllegalStateException::class.java) { change(rollback = "0".repeat(64)) }
        assertThrows(IllegalStateException::class.java) {
            change(rollback = plan) { at ->
                if (at == null) boundary() else boundary(at).copy(source = "different")
            }
        }
        val staleRollback = change(rollback = plan)
        append()
        assertThrows(IllegalStateException::class.java) { change(staleRollback, plan) }
        db.update("update token_entry set token=lo_from_bytea(0,?)", payload(boundary().position))
        val caughtUp = snapshot()
        assertThrows(IllegalStateException::class.java) { change(staleRollback, plan) }
        change(change(rollback = plan), plan)
        assertEquals(AxonEffectivePolicy("LEGACY", digest, 3), registry.sequencingPolicies().getValue(name))
        assertEquals(caughtUp, snapshot())
        assertEquals(2, db.queryForObject("select count(*) from $history", Int::class.java))
        assertThrows(IllegalStateException::class.java) { change(rollback = plan) }
    }

    @Test fun rejectsUnsafeTokens() {
        for (delta in listOf(-1L, 1L)) {
            db.update("update token_entry set token=lo_from_bytea(0,?) where segment=1", payload(boundary().position + delta))
            assertThrows(IllegalStateException::class.java) { change() }
        }
        for (assignment in listOf("owner='old'", "mask=3", "token=null", "token_type='ReplayToken'",
            """token=lo_from_bytea(0,convert_to('{"globalIndex":1,"gaps":[]}', 'UTF8'))""")) {
            prepare()
            db.execute("update token_entry set $assignment where segment=1")
            assertThrows(IllegalStateException::class.java) { change() }
            assertThrows(IllegalStateException::class.java) { drain() }
        }
        db.execute("delete from token_entry where segment=1")
        assertThrows(IllegalStateException::class.java) { change() }
    }

    @Test fun staleOrConcurrentPlanCannotCommit() {
        val plan = change()
        db.execute("update token_entry set timestamp='renewed'")
        assertThrows(IllegalStateException::class.java) { change(plan) }
        val refreshed = change()
        source.connection.use { lock ->
            lock.autoCommit = false
            lock.createStatement().execute("lock table token_entry in row exclusive mode")
            assertThrows(java.sql.SQLException::class.java) { change(refreshed) }
            lock.rollback()
        }
        var reads = 0
        assertThrows(IllegalStateException::class.java) {
            change(refreshed) {
                if (++reads == 2) append()
                boundary()
            }
        }
        assertEquals(2, reads)
        assertEquals(0, db.queryForObject("select count(*) from $history", Int::class.java))
        assertEquals(AxonEffectivePolicy("LEGACY", digest, 1), registry.sequencingPolicies().getValue(name))
    }

    @Test fun applicationCommandUsesBoundConfigurationAndReviewedPlan() {
        val config = mapOf(
            "spring.datasource.url" to "$url?currentSchema=c2", "spring.datasource.username" to "postgres",
            "spring.datasource.password" to "sequencing-test", "medol.axon.cluster.enabled" to "true",
            "medol.axon.cluster.cluster-id" to "lab", "medol.axon.cluster.application-id" to "orders",
            "medol.axon.cluster.node-id" to "maintenance", "medol.axon.umadb.target" to endpoint,
            "medol.axon.event-storage" to "umadb"
        )
        val saved = config.keys.associateWith(System::getProperty)
        val args = arrayOf("axon-sequencing", "--processor=$name", "--target=KEYED")
        try {
            config.forEach { (key, value) -> System.setProperty(key, value) }
            assertThrows(IllegalArgumentException::class.java) { tech.medo.main(args + "--offline") }
            assertThrows(IllegalArgumentException::class.java) { tech.medo.main(args + ("--apply=" + "0".repeat(64))) }
            tech.medo.main(args)
            val plan = change()
            tech.medo.main(args + arrayOf("--offline", "--apply=$plan"))
            assertEquals("KEYED", registry.sequencingPolicies().getValue(name).mode)
        } finally {
            saved.forEach { (k,v) -> if (v == null) System.clearProperty(k) else System.setProperty(k,v) }
        }
    }

    @Test fun liveRegistrationOrWrongCatalogBlocksPlan() {
        registry.register(UUID.randomUUID())
        assertThrows(IllegalStateException::class.java) { change() }
        assertThrows(IllegalStateException::class.java) { drain() }
        db.execute("truncate medol_axon_node,medol_axon_sequencing")
        db.update("insert into medol_axon_sequencing values ('lab','orders',?,'LEGACY',?,1,false)", name, "a".repeat(64))
        assertThrows(IllegalStateException::class.java) { change() }
    }

    private fun drain(approval: String? = null, names: List<String> = listOf(name),
                      reader: UmaDbClient = client, timeout: Int = 20) = source.connection.use {
        AxonSequencingDrain.execute(source, it, cluster, AxonSegmentPolicy(), reader,
            UmaDbEventStorageProperties(endpoint, true, "", 16, Duration.ofSeconds(5)), names, timeout, approval)
    }

    @Test fun rejectsUnresponsiveSourceWithoutClaims() {
        val before = snapshot()
        val stalled = object : UmaDbClient by client {
            override fun read(request: UmaDbClient.ReadRequest) =
                java.util.concurrent.CompletableFuture<UmaDbClient.ReadResult>()
        }
        assertThrows(java.util.concurrent.TimeoutException::class.java) { drain(reader = stalled, timeout = 1) }
        assertEquals(before, snapshot())
    }

    @Test fun drainsOnlyUnrelatedTailAndReleasesClaimsBeforeSwitch() {
        val tail = List(130) { StoredEvent(UUID.randomUUID().toString(), "TestBoundary", Instant.now(),
            emptyMap(), mapOf("n" to it), emptyList()) }
        client.append(UmaDbClient.AppendRequest(tail, null)).join()
        val before = snapshot()
        assertThrows(IllegalStateException::class.java) { change() }
        val plan = drain()
        assertEquals(before, snapshot())
        append()
        assertThrows(IllegalStateException::class.java) { drain(plan) }
        assertEquals(before, snapshot())
        val approved = drain()
        assertEquals(approved, drain(approved))
        val after = snapshot()
        assertNotEquals(before, after)
        assertEquals(0, db.queryForObject("select count(*) from token_entry where owner is not null", Int::class.java))
        assertEquals(0, db.queryForObject("select count(*) from $history", Int::class.java))
        drain(drain())
        assertEquals(after, snapshot())
        change(change())
    }

    @Test fun refusesPendingBusinessEventsAndMissingHistory() {
        val before = snapshot()
        val payload = tech.medo.orders.events.OrderRecordedEvent(UUID.randomUUID(), "pending")
        val type = org.axonframework.messaging.core.annotation.AnnotationMessageTypeResolver()
            .resolve(payload.javaClass).orElseThrow()
        val event = StoredEvent(UUID.randomUUID().toString(), type.name(), Instant.now(),
            mapOf("axon_payload_type" to payload.javaClass.name), payload, emptyList())
        client.append(UmaDbClient.AppendRequest(listOf(event), null)).join()
        append()
        val pending = assertThrows(IllegalStateException::class.java) { drain() }
        assertTrue(pending.message.orEmpty().contains("Pending business event"))
        val hole = object : UmaDbClient by client {
            override fun read(request: UmaDbClient.ReadRequest) = client.read(request).thenApply {
                if (request.limit() == 1) it else UmaDbClient.ReadResult(it.events().drop(1))
            }
        }
        assertThrows(IllegalStateException::class.java) { drain(reader = hole) }
        assertEquals(before, snapshot())
    }

    @Test fun rejectsCompetingMaintenanceAndStaleSnapshots() {
        append()
        val plan = drain()
        source.connection.use { lock ->
            lock.autoCommit = false
            lock.createStatement().execute("lock table medol_axon_node in share row exclusive mode")
            assertThrows(java.sql.SQLException::class.java) { drain(plan) }
            lock.rollback()
        }
        db.update("update token_entry set timestamp='renewed'")
        assertThrows(IllegalStateException::class.java) { drain(plan) }
        assertThrows(IllegalArgumentException::class.java) { drain(names = listOf(name, name)) }
        assertThrows(IllegalArgumentException::class.java) { drain(names = listOf(name, "unknown")) }
        db.update("update token_entry set token=lo_from_bytea(0,?) where segment=0", payload(boundary().position + 1))
        assertThrows(IllegalStateException::class.java) { drain() }
    }
}
