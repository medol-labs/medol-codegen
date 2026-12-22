package tech.medo.shared.infrastructure.configuration

import com.fasterxml.jackson.databind.ObjectMapper
import java.time.Duration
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
        db.execute("""create table token_entry(processor_name text,segment integer,mask integer,owner text,
            token_type text, token oid,timestamp text, primary key(processor_name,segment))""")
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
        for (id in 0..1) db.update("insert into token_entry values (?,?,1,null,?,lo_from_bytea(0,?),'t')",
            name, id, GlobalSequenceTrackingToken::class.java.name, payload(position))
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
        db.execute("truncate medol_axon_node,medol_axon_sequencing")
        db.update("insert into medol_axon_sequencing values ('lab','orders',?,'LEGACY',?,1,false)", name, "a".repeat(64))
        assertThrows(IllegalStateException::class.java) { change() }
    }
}
