package tech.medo.shared.infrastructure.configuration

import java.nio.file.Files
import java.nio.file.Path
import java.time.Duration
import java.util.UUID
import java.util.concurrent.TimeUnit
import org.axonframework.eventsourcing.eventstore.*
import org.axonframework.messaging.core.annotation.AnnotationMessageTypeResolver
import org.axonframework.messaging.eventhandling.*
import org.axonframework.messaging.eventhandling.processing.streaming.segmenting.Segment
import org.junit.jupiter.api.Assertions.*
import org.junit.jupiter.api.Test
import org.springframework.jdbc.core.JdbcTemplate
import org.springframework.jdbc.datasource.DriverManagerDataSource
import tech.medo.infra.umadb.*
import tech.medo.orders.events.OrderRecordedEvent
import tech.medo.orders.events.OrderDispatchedEvent
import tech.medo.orders.events.OrderAmendedEvent

/** Only the generated application JVMs write projections, processor leases and Tokens. */
class SequencingMultiNodeTest {
    private val url = requireNotNull(System.getProperty("c1.database"))
    private val target = requireNotNull(System.getProperty("b3.target"))
    private val source = DriverManagerDataSource(url, "postgres", "sequencing-test")
    private val db = JdbcTemplate(source)
    private val props = UmaDbEventStorageProperties(target, true, "", 16, Duration.ofSeconds(5))
    private val client = GrpcUmaDbClient(props)
    private val engine = UmaDbEventStorageEngine(props, client)
    private val resolver = AnnotationMessageTypeResolver()
    private val payloads = mutableListOf<Any>()
    private val groups = linkedMapOf("readmodel-order-progress" to "KEYED", "readmodel-serial-progress" to "SERIAL",
        "automation-orders-dispatch-order" to "KEYED")
    private val settings = AxonNodeSettings(true, "test", "orders", "maintenance")
    private val registry = AxonNodeRegistry(source, settings)
    private val workers = mutableMapOf<String, Process>()
    private val events = mutableListOf<OrderRecordedEvent>()
    private var sequence = 0
    private val plans = mutableMapOf<String, String>()
    private var epoch = 1L

    private fun await(description: String, seconds: Long = 30, done: () -> Boolean) {
        val until = System.nanoTime() + TimeUnit.SECONDS.toNanos(seconds)
        while (true) {
            workers.forEach { (id,p) -> check(p.isAlive) { "Worker $id exited, see c4-*.log" } }
            if (done()) return
            check(System.nanoTime() < until) {
                "$description timed out, workers=${registry.members()} tokens=${tokens()} events=${events.size}"
            }
            Thread.sleep(100)
        }
    }

    private fun start(id: String, rejectedPlans: Map<String, String>? = null) {
        val requested = rejectedPlans ?: plans
        val requestedEpoch = if (rejectedPlans == null) epoch else 2L
        val args = mutableListOf("--spring.datasource.url=$url?ApplicationName=$id", "--spring.datasource.username=postgres",
            "--spring.datasource.password=sequencing-test", "--spring.docker.compose.enabled=false", "--server.address=127.0.0.1",
            "--server.port=0", "--medol.axon.umadb.target=$target", "--axon.update-check.disabled=true",
            "--medol.axon.cluster.enabled=true", "--medol.axon.cluster.cluster-id=test",
            "--medol.axon.cluster.application-id=orders", "--medol.axon.cluster.node-id=$id",
            "--medol.axon.cluster.heartbeat-interval=PT0.5S", "--medol.axon.cluster.membership-timeout=PT4S",
            "--medol.axon.cluster.join-delay=PT0.5S", "--medol.axon.cluster.handover-interval=PT0.5S",
            "--medol.axon.cluster.allocation-enabled=true", "--medol.axon.segments.claim-interval=PT0.5S",
            "--medol.axon.segments.renewal-threshold=PT0.4S", "--axon.eventhandling.tokenstore.claim-timeout=PT5S")
        if (requested.isNotEmpty()) args.add("--medol.axon.sequencing.mode=BOUND")
        for (name in groups.keys) {
            args.add("--medol.axon.cluster.sequencing-epochs.$name=$requestedEpoch")
            requested[name]?.let { args.add("--medol.axon.sequencing.plans.$name=$it") }
        }
        val log = Path.of("c4-${++sequence}-$id.log")
        val process = ProcessBuilder(listOf(System.getProperty("java.home") + "/bin/java", "-Xmx384m", "-cp",
            System.getProperty("surefire.test.class.path"), "tech.medo.ApplicationKt") + args)
            .redirectErrorStream(true).redirectOutput(log.toFile()).start()
        workers[id] = process
        if (rejectedPlans != null) {
            check(process.waitFor(45, TimeUnit.SECONDS) && process.exitValue() != 0 &&
                Files.readString(log).contains("Axon readiness rejected")) { "Stale consumer admission check failed, see $log" }
            workers.remove(id)
            val rejected = registry.members().single { it.nodeId == id }
            assertNotEquals(AxonNodeState.READY, rejected.state)
            assertTrue(tokens().none { it["owner"] == "axon-${rejected.incarnationId}" })
            println("C4 rejected stale epoch $requestedEpoch after rollback")
            return
        }
        await("startup $id", 60) {
            db.queryForObject("select to_regclass('medol_axon_sequencing_history') is not null", Boolean::class.java) == true &&
                registry.readyMembers().any { it.nodeId == id }
        }
    }

    private fun stop(id: String, crash: Boolean = false) {
        val process = workers.getValue(id)
        if (crash) process.destroyForcibly() else process.destroy()
        check(process.waitFor(30, TimeUnit.SECONDS)) { "Worker $id failed to stop" }
        workers.remove(id)
    }

    private fun tokens() = db.queryForList("""select processor_name,segment,mask,owner,token_type,token::text as oid,
        convert_from(lo_get(token),'UTF8')::jsonb->>'globalIndex' as pos from token_entry order by processor_name,segment""")

    private fun balanced() {
        await("two owners per group") {
            val members = registry.readyMembers()
            val owners = members.map { "axon-${it.incarnationId}" }.toSet()
            val rows = tokens()
            members.size == 2 && rows.size == groups.size * 2 && groups.keys.all { group ->
                rows.filter { it["processor_name"] == group }.map { it["owner"] }.toSet() == owners
            }
        }
        val expected = groups.mapValues { (_,mode) -> if (epoch == 2L) mode else "LEGACY" }
        val actual = registry.sequencingPolicies()
        assertEquals(expected, actual.mapValues { it.value.mode })
        for ((group, mode) in expected) {
            val policy = actual.getValue(group)
            assertEquals(epoch, policy.epoch)
            assertEquals(2, db.queryForObject("""select count(*) from medol_axon_node
                where state='READY' and sequencing_incarnation_id=incarnation_id
                  and sequencing_contracts->?->>'mode'=? and sequencing_contracts->?->>'digest'=?
                  and sequencing_contracts->?->>'epoch'=?""", Int::class.java, group, mode, group, policy.digest,
                group, epoch.toString()))
        }
        println("C4 epoch=$epoch two owners per group modes=$expected")
    }

    private fun append(key: Long, label: String) {
        val order = OrderRecordedEvent(UUID(0, key), label)
        // Each trigger type exercises both hash segments.
        val payload = if (events.size % 4 < 2) order else OrderAmendedEvent(order.orderId, label)
        store(payload)
        events.add(order)
    }

    private fun store(payload: Any) {
        val message = GenericEventMessage(resolver.resolve(payload.javaClass).orElseThrow(), payload)
        @Suppress("UNCHECKED_CAST")
        val tx = engine.appendEvents(AppendCondition.none(), null, listOf(GenericTaggedEventMessage(message, emptySet())))
            .join() as EventStorageEngine.AppendTransaction<Any>
        tx.afterCommit(tx.commit().join()).join()
        payloads.add(payload)
    }

    private fun installAudit() {
        db.execute("""create table c4_writes (seq bigserial, projection text, worker text, order_id uuid, label text);
            create function c4_record() returns trigger language plpgsql as $$
            begin
              if tg_table_name='order_progress' and new.correlation='crash' then
                perform pg_advisory_xact_lock(420004);
              end if;
              insert into c4_writes(projection,worker,order_id,label)
              values (tg_table_name,current_setting('application_name'),new.order_id,new.correlation);
              return new;
            end
            $$""")
        for (table in listOf("order_progress","serial_progress")) {
            db.execute("create trigger c4_commit after insert or update on $table for each row execute function c4_record()")
        }
    }

    private fun verify() {
        val persisted = client.read(UmaDbClient.ReadRequest(0, null, 64, emptyList())).join().events()
        assertEquals(payloads, persisted.map { it.event().payload() })
        assertEquals(payloads.indices.map { it + 1L }, persisted.map { it.position() })
        for (table in listOf("order_progress", "serial_progress")) {
            val writes = db.query("select order_id,label from c4_writes where projection=? order by seq",
                { row,_ -> OrderRecordedEvent(row.getObject(1, UUID::class.java), row.getString(2)) }, table)
            assertEquals(events.groupBy { it.orderId }, writes.groupBy { it.orderId }, table)
            if (table == "serial_progress") {
                // The SERIAL contract covers the whole epoch, including ownership changes.
                val active = events.drop(8).take(18)
                assertEquals(active, writes.drop(8).take(18))
            }
            val projection = db.query("select order_id,correlation from $table",
                { row,_ -> OrderRecordedEvent(row.getObject(1, UUID::class.java), row.getString(2)) })
            assertEquals(events.associateBy { it.orderId }, projection.associateBy { it.orderId })
        }
    }

    private fun checkpoint(label: String) {
        await("projection $label") { db.queryForObject("select count(*) from c4_writes", Int::class.java)!! >= groups.size * events.size }
        val head = AxonSequencingMigration.boundary(client, target)
        await("durable boundary $label at $head", 12) {
            val rows = tokens()
            rows.size == groups.size * 2 && rows.all { it["pos"] == head.position.toString() }
        }
        verify()
        // Crash recovery may redeliver an in-flight command. Check exact counts in stable phases.
        val expected = events.filterNot { it.correlation in setOf("crash", "after-crash") }
        val dispatched = db.query("""select order_id,label from c4_writes where projection='dispatch_order' order by seq""",
            { row,_ -> OrderRecordedEvent(row.getObject(1, UUID::class.java), row.getString(2)) })
        assertEquals(events.toSet(), dispatched.toSet(), "missing or unexpected commands")
        val stable = dispatched.filterNot { it.correlation in setOf("crash", "after-crash") }
        assertEquals(expected.groupBy { it.orderId }, stable.groupBy { it.orderId }, "command deliveries")
        println("C4 $label events=${events.size} position=${head.position}")
    }

    private fun phase(label: String) {
        for (i in 0..7) append(2L + i%2, "$label-$i")
        checkpoint(label)
        if (epoch == 2L) verifyRouting(label)
    }

    private fun verifyRouting(label: String) {
        val owners = registry.readyMembers().associate { "axon-${it.incarnationId}" to it.nodeId }
        val rows = tokens()
        for ((group, mode) in groups) {
            val projection = group.removePrefix("readmodel-").removePrefix("automation-orders-").replace('-', '_')
            val commits = db.queryForList("""select worker,label from c4_writes
                where projection=? and label like ? order by seq""", projection, "$label-%")
            val phaseEvents = events.filter { it.correlation.startsWith("$label-") }
            assertEquals(phaseEvents.size, commits.size)
            if (mode == "SERIAL") assertEquals(phaseEvents.map { it.correlation }, commits.map { it["label"] })
            for (event in phaseEvents) {
                val key: Any = if (mode == "KEYED") event.orderId else "medol:serial:v1"
                val segment = (0..1).single { Segment(it, 1).matches(key) }
                val row = rows.single { it["processor_name"] == group && it["segment"] == segment }
                val worker = owners.getValue(row["owner"].toString())
                assertEquals(worker, commits.single { it["label"] == event.correlation }["worker"])
            }
            val distribution = commits.groupingBy { it["worker"] }.eachCount()
            assertEquals(if (mode == "KEYED") 2 else 1, distribution.size)
            println("C4 $label $group $mode committed=$distribution")
        }
    }

    // Fail after the policy updates, at the point where the transaction records the plan.
    private fun rejectHistoryWrite(apply: () -> Unit) {
        val before = registry.sequencingPolicies()
        val history = db.queryForList("select plan_id from medol_axon_sequencing_history order by plan_id")
        val positions = tokens()
        db.execute("""create function c4_fail() returns trigger language plpgsql as $$
            begin raise exception 'C4 history failure'; end $$;
            create trigger c4_fail before insert on medol_axon_sequencing_history
            for each row execute function c4_fail()""")
        try {
            val error = assertThrows(java.sql.SQLException::class.java) { apply() }
            check(error.message.orEmpty().contains("C4 history failure"))
        } finally {
            db.execute("drop trigger c4_fail on medol_axon_sequencing_history; drop function c4_fail()")
        }
        assertEquals(before, registry.sequencingPolicies())
        assertEquals(history, db.queryForList("select plan_id from medol_axon_sequencing_history order by plan_id"))
        assertEquals(positions, tokens())
        println("C4 epoch=$epoch injected history failure rolled back")
    }

    private fun drain() {
        workers.keys.toList().forEach { stop(it) }
        await("drain") { registry.readyMembers().isEmpty() && tokens().all { it["owner"] == null } }
        verify()
    }

    private fun offline(rollback: Boolean) {
        drain()
        // This event belongs to none of the three subscriptions. No handler may run to bridge it.
        store(OrderDispatchedEvent(UUID.randomUUID()))
        val stale = tokens()
        val writes = db.queryForList("select * from c4_writes order by seq")
        val names = groups.keys.toList()
        fun bridge(approval: String?) = source.connection.use {
            AxonSequencingDrain.execute(source, it, settings, AxonSegmentPolicy(), client, props, names, 30, approval)
        }
        val plan = bridge(null)
        assertEquals(stale, tokens())
        assertEquals(plan, bridge(plan))
        assertEquals(writes, db.queryForList("select * from c4_writes order by seq"))
        val before = tokens()
        check(before.all { it["pos"] == (payloads.size + 1).toString() && it["owner"] == null })
        // Plan IDs include physical Token row identity as well as application progress.
        val physical = db.queryForList("select xmin::text, timestamp from token_entry order by processor_name, segment")
        for ((name, mode) in groups) {
            fun execute(approval: String?) = source.connection.use {
                AxonSequencingMigration.execute(it, settings, name, 2, if (rollback) null else mode,
                    plans[name], approval) { at -> AxonSequencingMigration.boundary(client, target, at) }
            }
            if (name == groups.keys.first()) {
                val rejected = execute(null)
                rejectHistoryWrite { execute(rejected) }
            }
            val plan = execute(null)
            assertEquals(plan, execute(plan))
            if (rollback) plans.remove(name) else plans[name] = plan
        }
        epoch++
        assertEquals(before, tokens())
        assertEquals(physical, db.queryForList("select xmin::text, timestamp from token_entry order by processor_name, segment"))
        assertTrue(registry.sequencingPolicies().values.all { it.epoch == epoch && !it.blocked })
    }

    private fun crashInFlight() {
        source.connection.use { lock ->
            lock.createStatement().execute("select pg_advisory_lock(420004)")
            append(2, "crash")
            var victim = ""
            await("transaction before commit") {
                victim = db.queryForList("""select application_name from pg_locks join pg_stat_activity using(pid)
                    where locktype='advisory' and objid=420004 and not granted""", String::class.java).singleOrNull() ?: ""
                victim in workers
            }
            stop(victim, true)
            println("C4 killed $victim while writing order_progress")
        }
        append(2,"after-crash")
        checkpoint("failover")
        val survivor = workers.keys.single()
        val owner = registry.readyMembers().single { it.nodeId == survivor }
        await("all orphaned segments reclaimed") { tokens().all { it["owner"] == "axon-${owner.incarnationId}" } }
        assertEquals(survivor, db.queryForObject("select worker from c4_writes where projection='order_progress' and label='crash'", String::class.java))
        val victim = if (survivor == "a") "b" else "a"
        val previous = registry.members().single { it.nodeId == victim }
        start(victim)
        val next = registry.readyMembers().single { it.nodeId == victim }
        assertEquals(previous.generation + 1, next.generation)
        assertNotEquals(previous.incarnationId, next.incarnationId)
        balanced()
    }

    @Test fun cutoverCrashAndRollback() {
        try {
            start("a")
            installAudit()
            start("b")
            balanced()
            phase("legacy")
            offline(false)
            start("a")
            start("b")
            balanced()
            phase("bound")
            crashInFlight()
            phase("rejoined")
            val oldPlans = plans.toMap()
            offline(true)
            start("a")
            start("b")
            balanced()
            start("stale", oldPlans)
            phase("rollback")
            drain()
            assertEquals(listOf(10L,10L,10L,29L,29L,29L), db.queryForList(
                "select token_position from medol_axon_sequencing_history order by next_epoch", Long::class.java))
            assertEquals(groups.size, db.queryForObject("""select count(*) from medol_axon_sequencing_history r
                join medol_axon_sequencing_history f on f.plan_id=r.rollback_of
                where f.processor_name=r.processor_name and r.previous_digest=f.next_digest
                and r.next_digest=f.previous_digest and r.next_epoch=3""", Int::class.java))
            println("C4 verified ${events.size} events, ${2 * events.size} projection commits and three rollback links")
            assertEquals(2 * groups.size, db.queryForObject("select count(*) from medol_axon_sequencing_history", Int::class.java))
        } finally {
            workers.values.forEach { it.destroyForcibly() }
            workers.values.forEach { it.waitFor(10, TimeUnit.SECONDS) }
            client.close()
        }
    }
}
