package tech.medo.shared.infrastructure.configuration

import java.sql.SQLException
import java.time.Duration
import java.util.concurrent.CompletableFuture
import java.util.concurrent.CyclicBarrier
import org.axonframework.messaging.eventhandling.processing.streaming.segmenting.Segment
import org.axonframework.messaging.eventhandling.processing.streaming.token.store.TokenStore
import org.junit.jupiter.api.*
import org.junit.jupiter.api.Assertions.*
import org.mockito.Mockito.*
import org.springframework.boot.SpringApplication
import org.springframework.boot.context.event.ApplicationReadyEvent
import org.springframework.context.ConfigurableApplicationContext
import org.springframework.jdbc.core.JdbcTemplate
import org.springframework.jdbc.datasource.DriverManagerDataSource

@TestInstance(TestInstance.Lifecycle.PER_CLASS)
class SequencingClusterTest {
    private val source = DriverManagerDataSource(requireNotNull(System.getProperty("c1.database")), "postgres", "sequencing-test")
    private val db = JdbcTemplate(source)
    private val nodes = mutableListOf<AxonNodeLifecycle>()
    private val app = mock(ConfigurableApplicationContext::class.java)
    private val ready = ApplicationReadyEvent(SpringApplication(), emptyArray(), app, Duration.ZERO)
    private val group = "readmodel-order-progress"
    private val settings = AxonNodeSettings(true, "cluster", "orders", "a", autoReady = false,
        heartbeatInterval = Duration.ofSeconds(30), membershipTimeout = Duration.ofSeconds(100))
    private val table = "medol_axon_sequencing"

    @BeforeAll fun install() {
        for ((i, suffix) in listOf("node", "processor_catalog", "allocation_ready", "sequencing").withIndex()) {
            val resource = "/db/migration/V202612220${i+1}__axon_$suffix.sql"
            db.execute(checkNotNull(javaClass.getResourceAsStream(resource)).bufferedReader().use { it.readText() })
        }
    }

    @AfterEach fun cleanup() {
        nodes.forEach { it.destroy() }
        nodes.clear()
        db.execute("truncate medol_axon_node, $table")
    }

    private fun node(config: AxonNodeSettings = settings, groups: List<String> = listOf(group),
                     handler: String = "Projector", candidate: String = "candidate"): AxonNodeLifecycle {
        val guard = mock(AxonSequencingGuard::class.java)
        doReturn(groups.map {
            val methods = listOf("$handler#on(Event)")
            AxonSequencingGuard.Registration(it, AxonSequencingGuard.Status.VERIFIED, methods, methods, true,
                candidateDigest = candidate)
        }).`when`(guard).snapshot()
        return AxonNodeLifecycle(config, AxonNodeRegistry(source, config), app, guard = guard).also {
            nodes.add(it)
            it.afterPropertiesSet()
            groups.forEach(it::processor)
            it.applicationReady(ready)
        }
    }

    @Test fun registrationAndLeaseRenewalDoNotWaitForBusinessOrDiscoveryConnections() {
        val config = com.zaxxer.hikari.HikariConfig().apply {
            jdbcUrl = source.url
            username = source.username
            password = source.password
            maximumPoolSize = 1
            connectionTimeout = 500
        }
        com.zaxxer.hikari.HikariDataSource(config).use { main ->
            val leases = AxonLeaseConnections(main, settings)
            leases.use {
                val registry = AxonNodeRegistry(main, settings, leases.pool)
                val id = java.util.UUID.randomUUID()
                main.connection.use {
                    val generation = registry.register(id)
                    assertThrows(SQLException::class.java) { registry.members() }
                    assertTrue(registry.renew(id, generation, AxonNodeState.READY, "catalog", null,
                        AxonConsumptionContracts.empty, true))
                    assertTrue(registry.renew(id, generation, AxonNodeState.READY, "catalog", null,
                        AxonConsumptionContracts.empty, false))
                    assertEquals(1, main.hikariPoolMXBean.activeConnections)
                    assertEquals(0, leases.pool.hikariPoolMXBean.activeConnections)
                }
                assertEquals(id, registry.readyMembers().single().incarnationId)
            }
            assertTrue(leases.pool.isClosed)
            assertFalse(main.isClosed)
        }
    }

    @Test fun concurrentBootstrapAndPartialConflictRollback() {
        val a = node()
        val b = node(settings.copy(nodeId = "b"), candidate = "different")
        val barrier = CyclicBarrier(2)
        listOf(a,b).map { consumer -> CompletableFuture.runAsync {
            barrier.await()
            consumer.markReady()
        } }.forEach { it.join() }
        assertEquals(a.effectivePolicies(), b.effectivePolicies())
        assertEquals(1L, a.effectivePolicies().getValue(group).epoch)
        assertEquals(a.effectivePolicies().getValue(group).digest, db.queryForObject("select effective_digest from $table", String::class.java))
        val bad = node(settings.copy(nodeId = "c"), listOf(group, "new"), "Other")
        assertThrows(IllegalStateException::class.java) { bad.markReady() }
        assertEquals(AxonNodeState.EXPIRED, bad.state())
        assertEquals(1, db.queryForObject("select count(*) from $table", Int::class.java))
        a.heartbeat()
        b.heartbeat()
        assertTrue(a.eligible() && b.eligible())
    }

    @Test fun oldProcessCannotReuseProofAndHeartbeatCannotRecreatePolicy() {
        val first = node()
        first.markReady()
        val registry = AxonNodeRegistry(source, settings)
        assertEquals(first.effectivePolicies(), registry.sequencingPolicies())
        first.destroy()
        db.execute("update medol_axon_node set state='STARTING',incarnation_id=gen_random_uuid()")
        assertThrows(SQLException::class.java) {
            source.connection.use { it.createStatement().execute("update medol_axon_node set state='READY'") }
        }
        val current = node(settings.copy(nodeId = "current"))
        current.markReady()
        db.execute("truncate $table")
        current.heartbeat()
        assertFalse(current.eligible())
        assertTrue(registry.sequencingPolicies().isEmpty())
        val invalid = node(settings.copy(nodeId = "future", sequencingEpochs = mapOf(group to 2L)))
        assertThrows(IllegalStateException::class.java) { invalid.markReady() }
        assertTrue(registry.sequencingPolicies().isEmpty())
    }

    @Test fun missingEpochAndInvalidTransitionsFailClosed() {
        assertThrows(IllegalArgumentException::class.java) { settings.copy(sequencingEpochs = mapOf(group to 0L)) }
        val n = node()
        n.markReady()
        n.destroy()
        db.execute("update $table set blocked=true")
        for (statement in listOf("delete from $table", "update $table set blocked=false",
            "update $table set epoch=3,blocked=false", "update $table set processor_name='other'")) {
            assertThrows(SQLException::class.java) { source.connection.use { it.createStatement().execute(statement) } }
        }
        assertTrue(AxonNodeRegistry(source, settings).sequencingPolicies().getValue(group).blocked)
        assertThrows(IllegalStateException::class.java) { node().markReady() }
    }

    @Test fun rolesAndScopes() {
        val a = node(settings.copy(automationRole = "writer"), listOf(group, "automation-writer"))
        a.markReady()
        assertEquals(setOf(group), a.effectivePolicies().keys)
        assertEquals(0, a.ceiling("automation-writer", 1))
        assertEquals(0, a.ceiling("unknown", 1))
        val store = mock(TokenStore::class.java)
        val gate = RegisteredTokenStore(store, a)
        assertTrue(gate.fetchToken("automation-writer", 0, null).isCompletedExceptionally)
        assertTrue(gate.storeToken(null, "unknown", 0, null).isCompletedExceptionally)
        verifyNoInteractions(store)
        node(settings.copy(applicationId = "other"), handler = "Other").markReady()
        node(settings.copy(clusterId = "other"), handler = "Other").markReady()
        assertEquals(3, db.queryForObject("select count(*) from $table", Int::class.java))
    }

    @Test fun blockRevokesReadyAndDrainingAndPreventsStaleRestart() {
        val a = node()
        val b = node(settings.copy(nodeId = "b"))
        a.markReady()
        b.markReady()
        b.drain()
        assertEquals(AxonNodeState.DRAINING, b.state())
        val reopen = "update $table set epoch=epoch+1, blocked=false"
        assertThrows(SQLException::class.java) { source.connection.use { it.createStatement().execute(reopen) } }
        db.execute("update $table set blocked=true")
        assertThrows(SQLException::class.java) { source.connection.use { it.createStatement().execute(reopen) } }
        for (n in listOf(a,b)) {
            n.heartbeat()
            assertEquals(AxonNodeState.EXPIRED, n.state())
            val store = mock(TokenStore::class.java)
            val gate = RegisteredTokenStore(store,n)
            assertTrue(gate.fetchToken(group, Segment.ROOT_SEGMENT, null).isCompletedExceptionally)
            assertTrue(gate.extendClaim(group,0,null).isCompletedExceptionally)
            assertTrue(gate.storeToken(null,group,0,null).isCompletedExceptionally)
            verifyNoInteractions(store)
        }
        db.execute("update medol_axon_node set expires_at=clock_timestamp()")
        db.execute(reopen)
        assertThrows(IllegalStateException::class.java) { node().markReady() }
        val next = node(settings.copy(nodeId="next", sequencingEpochs=mapOf(group to 2L)))
        next.markReady()
        assertEquals(2L, next.effectivePolicies().getValue(group).epoch)
        next.destroy()
        db.execute("update $table set blocked=true")
        db.execute("update $table set epoch=3, effective_mode='KEYED', blocked=false")
        val unsupported = node(settings.copy(nodeId="future", sequencingEpochs=mapOf(group to 3L)))
        assertThrows(IllegalStateException::class.java) { unsupported.markReady() }
    }
}
