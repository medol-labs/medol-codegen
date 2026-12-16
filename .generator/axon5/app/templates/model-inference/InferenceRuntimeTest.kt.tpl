package <%= rootPackage %>.modelinference.runtime

import <%= rootPackage %>.modelinference.events.*
import <%= rootPackage %>.modelinference.createinferencetask.*
import <%= rootPackage %>.modelinference.domain.types.InferenceExecutionMode
<% if (serviceClasses) { -%>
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
        val signals = mutableListOf<String>()
        val q = InferenceQueue(JdbcTemplate(ds)) { signals.add((it as WorkAvailable).key) }
        val e = InferenceDispatchQueuedEvent(task, attempt, inferenceNow())
        q.on(e)
        q.on(e)
        assertEquals(listOf(SUBMIT_SIGNAL), signals)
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
        assertEquals(listOf(SUBMIT_SIGNAL, CONTROL_SIGNAL), signals)

        val other = UUID.randomUUID()
        q.on(InferenceCancellationQueuedEvent(task, other, inferenceNow()))
        q.on(InferenceDispatchQueuedEvent(task, other, inferenceNow()))
        assertNull(q.claim(lane = InferenceLane.SUBMIT))
        assertEquals("cancel", q.claim(lane = InferenceLane.CONTROL)?.action)
        assertEquals(listOf(SUBMIT_SIGNAL, CONTROL_SIGNAL, CONTROL_SIGNAL), signals)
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
