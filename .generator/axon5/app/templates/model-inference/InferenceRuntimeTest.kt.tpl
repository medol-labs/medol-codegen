package <%= rootPackage %>.modelinference.runtime

import <%= rootPackage %>.modelinference.events.*
import <%= rootPackage %>.modelinference.createinferencetask.*
import <%= rootPackage %>.modelinference.domain.types.InferenceExecutionMode
<% if (serviceClasses) { -%>
import <%= rootPackage %>.shared.infrastructure.configuration.RuntimeObservations
import org.axonframework.messaging.commandhandling.gateway.CommandGateway
import org.springframework.context.annotation.AnnotationConfigApplicationContext
import org.springframework.test.context.support.TestPropertySourceUtils
import <%= rootPackage %>.modelinference.domain.types.InferenceServiceClass
import <%= rootPackage %>.modelinference.domain.states.InferenceTaskStateEnum
import <%= rootPackage %>.modelinference.inferencetask.InferenceTaskState
import <%= rootPackage %>.modelinference.startinferenceattempt.*
import <%= rootPackage %>.modelinference.retryinference.*
import <%= rootPackage %>.modelinference.dispatchinference.*
<% } -%>
import com.fasterxml.jackson.databind.ObjectMapper
import com.sun.net.httpserver.HttpServer
import <%= rootPackage %>.shared.infrastructure.execution.WorkAvailable
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.Assertions.*
import org.springframework.core.io.ClassPathResource
import org.springframework.jdbc.core.JdbcTemplate
import org.springframework.jdbc.datasource.DriverManagerDataSource
import org.springframework.jdbc.datasource.init.ResourceDatabasePopulator
import org.springframework.mock.env.MockEnvironment
import java.net.InetSocketAddress
import java.util.UUID
import tech.medo.ai.runtime.core.inference.*
import tech.medo.ai.runtime.api.InferenceServiceClass as Tier

class InferenceRuntimeTest {
    private val task = UUID.randomUUID()
    private val attempt = UUID.randomUUID()

    @Test fun contracts() {
        val schema = """{"type":"object","required":["x"]}"""
        InferenceJson.validate(schema, """{"x":42}""")
        assertThrows(IllegalArgumentException::class.java) { InferenceJson.validate(schema, "{}") }
        assertThrows(IllegalArgumentException::class.java) { InferenceJson.contract("""{"type":"bad"}""", schema) }
        assertThrows(IllegalArgumentException::class.java) {
            InferenceJson.contract("{\"\$ref\":\"https://invalid.example/schema\"}", schema)
        }
        assertEquals(InferenceJson.digest("""{"x":1,"y":2}"""), InferenceJson.digest("""{"y":2,"x":1}"""))
    }

    @Test fun scopedRequestIdentity() {
        val c = CreateInferenceTaskCommand(requestId = UUID.randomUUID(), operation = "Score", inputJson = "{}")
        val owner = UUID.randomUUID()
        val requests = InferenceRequests().evolve(InferenceTaskCreatedEvent(task, c.requestId, c.operation, "{}",
            owner, InferenceJson.digest("{}"), UUID.randomUUID(), UUID.randomUUID(), "hash", 1, "key", "v1",
            InferenceExecutionMode.SYNC, 60, 2, false, inferenceNow()))
        assertEquals(task, requests.previous(owner, c)?.taskId)
        assertNull(requests.previous(UUID.randomUUID(), c))
        assertThrows(IllegalArgumentException::class.java) { requests.previous(owner, c.copy(inputJson = "[]")) }
    }

<% if (serviceClasses) { -%>
    @Test fun frozenServiceClass() {
        val now = inferenceNow()
        val created = InferenceTaskCreatedEvent(task, UUID.randomUUID(), "Score", "{}",
            UUID.randomUUID(), InferenceJson.digest("{}"), UUID.randomUUID(), UUID.randomUUID(), "hash",
            1, "key", "v1", InferenceExecutionMode.ASYNC, 60, 2, false, now,
            serviceClass = InferenceServiceClass.INTERACTIVE)
        val mapper = com.fasterxml.jackson.module.kotlin.jacksonObjectMapper().findAndRegisterModules()
        val legacy = mapper.valueToTree<com.fasterxml.jackson.databind.node.ObjectNode>(created)
        legacy.remove("serviceClass")
        assertEquals(InferenceServiceClass.BATCH, mapper.treeToValue(legacy, InferenceTaskCreatedEvent::class.java).serviceClass)
        for (tier in InferenceServiceClass.entries) {
            val state = InferenceTaskState().evolve(created.copy(serviceClass = tier))
            val first = (object : StartInferenceAttemptDecision {}).decide(
                StartInferenceAttemptCommand(task, attempt), state,
                StartInferenceAttemptResult.Succeeded(now, now.plusSeconds(60))).single() as InferenceAttemptStartedEvent
            assertEquals(tier, first.serviceClass)
            state.evolve(first)
            state.currentState = InferenceTaskStateEnum.Failed
            state.retryable = true
            val retry = (object : RetryInferenceDecision {}).decide(
                RetryInferenceCommand(task, attempt), state,
                RetryInferenceResult.Succeeded(now, now.plusSeconds(60))).single() as InferenceRetryStartedEvent
            assertEquals(tier, retry.serviceClass)
            state.evolve(retry)
            val dispatch = (object : DispatchInferenceDecision {}).decide(
                DispatchInferenceCommand(task, retry.attemptId), state,
                DispatchInferenceResult.Succeeded(now)).single() as InferenceDispatchQueuedEvent
            assertEquals(tier, dispatch.serviceClass)
        }
    }

    private fun queueDatabase() = DriverManagerDataSource(
        "jdbc:h2:mem:" + task + ";MODE=PostgreSQL;DB_CLOSE_DELAY=-1", "sa", ""
    ).also {
        ResourceDatabasePopulator(ClassPathResource("db/migration/V2026121501__inference_queue.sql")).execute(it)
    }

    private fun migrate(ds: DriverManagerDataSource) =
        ResourceDatabasePopulator(ClassPathResource("db/migration/V2026121602__inference_admission.sql"),
            ClassPathResource("db/migration/V2026121603__inference_observation.sql")).execute(ds)

    @Test fun interactiveBatchSizeOnlyChangesInteractiveEvenWithSharedProfile() {
        val ds = queueDatabase()
        fun sizes(value: String? = null) = AnnotationConfigApplicationContext().use { context ->
            val properties = mutableListOf("medol.inference.worker-enabled=true")
            if (value != null) properties.add("medol.inference.execution.interactive-batch-size=$value")
            TestPropertySourceUtils.addInlinedPropertiesToEnvironment(context, *properties.toTypedArray())
            context.beanFactory.registerSingleton("queue", InferenceQueue(JdbcTemplate(ds)) {})
            context.beanFactory.registerSingleton("gateway", org.mockito.Mockito.mock(CommandGateway::class.java))
            context.beanFactory.registerSingleton("timings", RuntimeObservations(null, "test"))
            context.register(InferenceWorker::class.java)
            context.refresh()
            context.getBean(InferenceWorker::class.java).lanes().associate { it.signals.single() to it.batchSize }
        }
        val defaults = mapOf(INTERACTIVE_SIGNAL to 16, BATCH_SIGNAL to 16, CONTROL_SIGNAL to 16)
        assertEquals(defaults, sizes())
        for (size in listOf(1, 4, 32)) assertEquals(defaults + (INTERACTIVE_SIGNAL to size), sizes(size.toString()))
        for (invalid in listOf("0", "-1", "bad"))
            assertThrows(org.springframework.beans.BeansException::class.java) { sizes(invalid) }
    }

    @Test fun observationCadence() {
        val fast = ObservationCadence(100, 1000)
        val batch = ObservationCadence(1000, 5000)
        assertEquals(listOf(100L, 200L, 400L, 800L, 1000L, 1000L), (0..5).map { fast.delay(it, 60000, false) })
        assertEquals(listOf(1000L, 2000L, 4000L, 5000L), (0..3).map { batch.delay(it, 60000, false) })
        assertEquals(1000L, fast.delay(0, 60000, true))
        assertEquals(45L, batch.delay(30, 45, true))
        assertEquals(30000L, fast.delay(30, 0, false))
        assertThrows(IllegalArgumentException::class.java) { ObservationCadence(0, 100) }
        assertThrows(IllegalArgumentException::class.java) { ObservationCadence(1000, 100) }
    }

    @Test fun durableObservationHints() {
        val ds = queueDatabase()
        migrate(ds)
        val q = InferenceQueue(JdbcTemplate(ds)) {}
        q.on(InferenceDispatchQueuedEvent(task, attempt, inferenceNow(), InferenceServiceClass.INTERACTIVE))
        assertFalse(q.requestObservation(task, attempt, 1))
        val first = requireNotNull(q.claim())
        assertTrue(q.begin(first, 30))
        assertTrue(q.requestObservation(task, attempt, 1))
        assertNull(q.claim())
        q.observeLater(first, 60000)
        assertEquals(0L, q.nextObservationMs())
        val observing = requireNotNull(q.claim(lane = InferenceLane.CONTROL))
        assertEquals(1, observing.observationStep)
        assertTrue(q.begin(observing, 5))
        assertTrue(q.requestObservation(task, attempt, 3))
        assertFalse(q.requestObservation(task, attempt, 3))
        assertFalse(q.requestObservation(task, attempt, 2))
        assertFalse(q.requestObservation(task, UUID.randomUUID(), 4))
        q.observeLater(observing, 60000)
        val restart = InferenceQueue(JdbcTemplate(ds)) {}
        val followUp = requireNotNull(restart.claim())
        assertEquals(2, followUp.observationStep)
        assertEquals(3L, followUp.hintSequence)
        assertTrue(restart.begin(followUp, 5))
        restart.observeLater(followUp, 60000)
        val due = requireNotNull(restart.nextObservationMs())
        restart.on(InferenceScanQueuedEvent(UUID.randomUUID(), inferenceNow()))
        assertNull(restart.claim(due - 1))
        val last = requireNotNull(restart.claim(due))
        assertTrue(restart.begin(last, 5))
        restart.on(InferenceCancellationQueuedEvent(task, attempt, inferenceNow()))
        assertFalse(restart.requestObservation(task, attempt, 4))
        restart.observeLater(last, 0)
        val cancellation = requireNotNull(restart.claim())
        assertEquals("cancel", cancellation.action)
        restart.release(cancellation, "done")
        assertFalse(restart.requestObservation(task, attempt, 5))
        assertNull(restart.nextObservationMs())
    }

    @Test fun admissionMigrationPreservesWork() {
        val ds = queueDatabase()
        val jdbc = JdbcTemplate(ds)
        jdbc.update("""insert into medol_inference_work(task_id,attempt_id,action,due_ms,receipt)
            values (?,?,'observe',0,'saved')""", task, attempt)
        migrate(ds)
        val q = InferenceQueue(jdbc) {}
        q.on(InferenceDispatchQueuedEvent(task, UUID.randomUUID(), inferenceNow()))
        val limits = InferenceLimits(maxInFlight = 1)
        assertNull(q.claim(lane = InferenceLane.BATCH, limits = limits))
        val old = requireNotNull(q.claim(lane = InferenceLane.CONTROL))
        assertEquals("saved", old.receipt)
        assertEquals(Tier.BATCH, old.serviceClass)
        q.release(old, "done")
        val pending = requireNotNull(q.claim(lane = InferenceLane.BATCH, limits = limits))
        q.reroute(pending, Tier.INTERACTIVE)
        assertNull(q.claim(lane = InferenceLane.BATCH))
        assertEquals(pending.attempt, q.claim(lane = InferenceLane.INTERACTIVE)?.attempt)
    }

    @Test fun classLimitsAndOrdering() {
        val ds = queueDatabase()
        migrate(ds)
        val jdbc = JdbcTemplate(ds)
        val signals = mutableListOf<String>()
        val q = InferenceQueue(jdbc) { signals.add((it as WorkAvailable).key) }
        val batch = InferenceDispatchQueuedEvent(UUID.fromString("70000000-0000-0000-0000-000000000001"), attempt, inferenceNow())
        val next = batch.copy(taskId = UUID(0, 1))
        val interactive = batch.copy(taskId = task, serviceClass = InferenceServiceClass.INTERACTIVE)
        q.on(batch)
        q.on(next)
        q.on(interactive)
        q.on(interactive)
        assertEquals(listOf(BATCH_SIGNAL, BATCH_SIGNAL, INTERACTIVE_SIGNAL), signals)
        jdbc.update("update medol_inference_work set due_ms=0")
        val limits = InferenceLimits(perSecond = 1)
        val first = requireNotNull(q.claim(lane = InferenceLane.BATCH, limits = limits))
        assertEquals(batch.taskId, first.task)
        assertNull(q.claim(lane = InferenceLane.BATCH, limits = limits))
        assertTrue(q.begin(first, 30, limits))
        q.release(first, "done")
        assertNull(q.claim(lane = InferenceLane.BATCH, limits = limits))
        val urgent = requireNotNull(q.claim(lane = InferenceLane.INTERACTIVE, limits = limits))
        assertEquals(task, urgent.task)
        assertTrue(q.begin(urgent, 30, limits))
        q.on(InferenceCancellationQueuedEvent(task, attempt, inferenceNow()))
        assertFalse(q.save(urgent, "{}"))
        val cancel = requireNotNull(q.claim(lane = InferenceLane.CONTROL))
        assertEquals(Tier.INTERACTIVE, cancel.serviceClass)
        assertTrue(q.begin(cancel, 30))
        jdbc.update("update medol_inference_work set admitted_ms=0 where action='done'")
        assertEquals(next.taskId, q.claim(lane = InferenceLane.BATCH, limits = limits)?.task)
        assertThrows(IllegalArgumentException::class.java) { InferenceLimits(perSecond = -1) }
    }

    @Test fun replicasShareAsyncCapacity() {
        val ds = queueDatabase()
        migrate(ds)
        val limits = InferenceLimits(maxInFlight = 1)
        val workers = List(2) { InferenceQueue(JdbcTemplate(ds)) {} }
        val jobs = workers.map { q ->
            UUID.randomUUID().also { q.on(InferenceDispatchQueuedEvent(task, it, inferenceNow())) }
        }
        val gate = java.util.concurrent.CyclicBarrier(2)
        val pool = java.util.concurrent.Executors.newFixedThreadPool(2)
        try {
            val claims = workers.map { q ->
                pool.submit<InferenceWork?> {
                    gate.await(5, java.util.concurrent.TimeUnit.SECONDS)
                    q.claim(lane = InferenceLane.BATCH, limits = limits)
                }
            }.map { it.get(10, java.util.concurrent.TimeUnit.SECONDS) }
            val winner = claims.indices.single { claims[it] != null }
            val pending = requireNotNull(claims[winner])
            val q = workers[winner]
            val peer = workers[1 - winner]
            assertNull(peer.claim(lane = InferenceLane.BATCH, limits = limits))
            assertTrue(q.begin(pending, 30, limits))
            q.release(pending, "observe")
            assertNull(peer.claim(lane = InferenceLane.BATCH, limits = limits))
            val active = requireNotNull(peer.claim(lane = InferenceLane.CONTROL))
            assertEquals(pending.attempt, active.attempt)
            peer.release(active, "done")
            assertEquals(jobs.single { it != pending.attempt }, peer.claim(lane = InferenceLane.BATCH, limits = limits)?.attempt)
        } finally { pool.shutdownNow() }
    }

    @Test fun closingWorkerContextHandsOffPendingSubmit() {
        val ds = queueDatabase()
        migrate(ds)
        val limits = InferenceLimits(maxInFlight = 1)
        val peer = InferenceQueue(JdbcTemplate(ds)) {}
        val old = org.springframework.context.support.GenericApplicationContext().use { context ->
            context.registerBean(InferenceQueue::class.java, java.util.function.Supplier { InferenceQueue(JdbcTemplate(ds)) {} })
            context.refresh()
            val worker = context.getBean(InferenceQueue::class.java)
            worker.on(InferenceDispatchQueuedEvent(task, attempt, inferenceNow()))
            requireNotNull(worker.claim(lane = InferenceLane.BATCH, limits = limits))
        }
        val next = requireNotNull(peer.claim(lane = InferenceLane.BATCH, limits = limits))
        assertEquals(old.attempt, next.attempt)
        assertNotEquals(old.lease, next.lease)
        assertFalse(peer.begin(old, 30, limits))
        assertTrue(peer.begin(next, 30, limits))
    }

    @Test fun historicalProjectionsDefaultToBatch() {
        val ds = DriverManagerDataSource("jdbc:h2:mem:" + task + ";MODE=PostgreSQL;DB_CLOSE_DELAY=-1", "sa", "")
        val jdbc = JdbcTemplate(ds)
        jdbc.execute("create table inference_task_list(task_id uuid primary key)")
        jdbc.update("insert into inference_task_list values (?)", task)
        ResourceDatabasePopulator(ClassPathResource("db/migration/V2026121601__inference_service_class.sql")).execute(ds)
        assertEquals("BATCH", jdbc.queryForObject("select service_class from inference_task_list", String::class.java))
    }

<% } -%>
    @Test fun durableLeaseAndRecovery() {
        val ds = DriverManagerDataSource("jdbc:h2:mem:" + task + ";MODE=PostgreSQL;DB_CLOSE_DELAY=-1", "sa", "")
        ResourceDatabasePopulator(ClassPathResource("db/migration/V2026121501__inference_queue.sql")).execute(ds)
<% if (serviceClasses) { -%>
        ResourceDatabasePopulator(ClassPathResource("db/migration/V2026121602__inference_admission.sql"),
            ClassPathResource("db/migration/V2026121603__inference_observation.sql")).execute(ds)
<% } -%>
        val signals = mutableListOf<String>()
        val q = InferenceQueue(JdbcTemplate(ds)) { signals.add((it as WorkAvailable).key) }
        val e = InferenceDispatchQueuedEvent(task, attempt, inferenceNow())
        q.on(e)
        q.on(e)
        assertEquals(listOf(<%= serviceClasses ? "BATCH_SIGNAL" : "SUBMIT_SIGNAL" %>), signals)
        assertNull(q.claim(lane = InferenceLane.CONTROL))
        val first = requireNotNull(q.claim(lane = InferenceLane.SUBMIT))
        assertNull(q.claim())
        assertTrue(q.begin(first, 1))
        val later = System.currentTimeMillis() + 90000
        assertNull(q.claim(later, InferenceLane.SUBMIT))
        val recovered = requireNotNull(q.claim(later, InferenceLane.CONTROL))
        assertEquals("submitting", recovered.action)
        assertFalse(q.save(first, "{}"))
        assertTrue(q.save(recovered, """{"status":"accepted"}"""))
        q.defer(recovered)
        val next = requireNotNull(q.claim(System.currentTimeMillis() + 12000))
        assertNotNull(next.receipt)
        val cancel = InferenceCancellationQueuedEvent(task, attempt, inferenceNow())
        q.on(cancel)
        q.release(next, "done")
        assertNull(q.claim(lane = InferenceLane.SUBMIT))
        val work = requireNotNull(q.claim(lane = InferenceLane.CONTROL))
        assertEquals("cancel", work.action)
        assertEquals(next.receipt, work.receipt)
        assertTrue(q.begin(work, 1))
        q.release(work, "done")
        q.on(e)
        q.on(cancel)
        assertNull(q.claim())
        assertEquals(listOf(<%= serviceClasses ? "BATCH_SIGNAL, CONTROL_SIGNAL, BATCH_SIGNAL" : "SUBMIT_SIGNAL, CONTROL_SIGNAL" %>), signals)

        val other = UUID.randomUUID()
        q.on(InferenceCancellationQueuedEvent(task, other, inferenceNow()))
        q.on(InferenceDispatchQueuedEvent(task, other, inferenceNow()<% if (serviceClasses) { %>, InferenceServiceClass.INTERACTIVE<% } %>))
        assertNull(q.claim(lane = InferenceLane.SUBMIT))
        val cancelled = requireNotNull(q.claim(lane = InferenceLane.CONTROL))
        assertEquals("cancel", cancelled.action)
<% if (serviceClasses) { -%>
        assertEquals(Tier.INTERACTIVE, cancelled.serviceClass)
        assertEquals(listOf(BATCH_SIGNAL, CONTROL_SIGNAL, BATCH_SIGNAL, CONTROL_SIGNAL), signals)
<% } else { -%>
        assertEquals(listOf(SUBMIT_SIGNAL, CONTROL_SIGNAL, CONTROL_SIGNAL), signals)
<% } -%>
    }

    @Test fun httpProtocol() {
        val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        server.createContext("/") { exchange ->
            val request = InferenceJson.parse(exchange.requestBody.bufferedReader().readText())
            val action = exchange.requestURI.path.drop(1)
            val ok = request.has("input") == (action == "submit") &&
                exchange.requestHeaders.getFirst("Idempotency-Key") == attempt.toString() + "-" + action &&
                exchange.requestHeaders.getFirst("Authorization") == "Bearer fixture"
            val reply = """{"attemptId":"$attempt","status":"$action"}""".toByteArray()
            exchange.sendResponseHeaders(if (ok) 200 else 400, reply.size.toLong())
            exchange.responseBody.use { it.write(reply) }
        }
        server.start()
        try {
            val env = MockEnvironment().withProperty("medol.inference.providers.demo.url", "http://127.0.0.1:" + server.address.port)
                .withProperty("medol.inference.providers.demo.token", "fixture")
            val p = HttpInferenceProvider(env, ObjectMapper())
            val call = InferenceCall(task, attempt, "demo", "Score", "v1", "ASYNC", null, 5, InferenceJson.parse("{}"))
            assertTrue(p.supports("demo"))
            assertFalse(p.supports("unknown"))
            assertEquals("submit", p.submit(call)["status"].asText())
            assertEquals("observe", p.observe(call)["status"].asText())
            assertEquals("cancel", p.cancel(call)["status"].asText())
            assertThrows(IllegalArgumentException::class.java) { p.observe(call.copy(attemptId = UUID.randomUUID())) }
        } finally {
            server.stop(0)
        }
    }
}
