package <%= rootPackage %>.modelinference.runtime

import <%= rootPackage %>.modelinference.definecapability.DefineCapabilityCommand
import <%= rootPackage %>.modelinference.enablecapability.EnableCapabilityCommand
import <%= rootPackage %>.modelinference.inferencecapabilitycatalog.InferenceCapabilityCatalogReadModelRepository
import <%= rootPackage %>.modelinference.definebinding.DefineBindingCommand
import <%= rootPackage %>.modelinference.activatebinding.ActivateBindingCommand
import <%= rootPackage %>.modelinference.createinferencetask.CreateInferenceTaskCommand
import <%= rootPackage %>.modelinference.domain.types.InferenceExecutionMode
import <%= rootPackage %>.modelinference.inferenceresult.InferenceResultReadModelRepository
import org.axonframework.messaging.commandhandling.gateway.CommandGateway
import org.axonframework.messaging.core.Metadata
import org.junit.jupiter.api.Assertions.*
import org.junit.jupiter.params.ParameterizedTest
import org.junit.jupiter.params.provider.EnumSource
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.boot.test.context.SpringBootTest
import org.springframework.boot.test.context.TestConfiguration
import org.springframework.context.annotation.Bean
import org.springframework.context.annotation.Import
import com.fasterxml.jackson.databind.JsonNode
import java.util.UUID
<% if (integrated) { -%>
import <%= rootPackage %>.modelintegration.runtime.*
import <%= rootPackage %>.modelintegration.domain.types.*
import <%= rootPackage %>.modelintegration.definemodelservicerevision.DefineModelServiceRevisionCommand
import <%= rootPackage %>.modelintegration.publishmodelservicerevision.PublishModelServiceRevisionCommand
import <%= rootPackage %>.modelintegration.defineremotemodelrevision.DefineRemoteModelRevisionCommand
import <%= rootPackage %>.modelintegration.publishremotemodelrevision.PublishRemoteModelRevisionCommand
import <%= rootPackage %>.modelintegration.retiremodelservicerevision.RetireModelServiceRevisionCommand
<% } -%>
import java.util.concurrent.atomic.AtomicInteger

@SpringBootTest(properties = [
<% if (integrated) { -%>
    "medol.model-integration.targets.anonymous.urls=https://fixture.example",
<% } -%>
    "spring.docker.compose.enabled=false", "spring.flyway.enabled=false",
    "spring.datasource.url=jdbc:h2:mem:inferenceflow;MODE=PostgreSQL;DB_CLOSE_DELAY=-1;INIT=CREATE DOMAIN IF NOT EXISTS BLOB AS BINARY LARGE OBJECT",
    "spring.datasource.driver-class-name=org.h2.Driver", "spring.datasource.username=sa", "spring.datasource.password=",
    "spring.sql.init.schema-locations=classpath:db/migration/V2026121501__inference_queue.sql<% if (serviceClasses) { %>,classpath:db/migration/V2026121602__inference_admission.sql,classpath:db/migration/V2026121603__inference_observation.sql<% } %>",
    "spring.jpa.hibernate.ddl-auto=create-drop", "axon.axonserver.enabled=false",
    "axon.axonserver.event-store.enabled=false", "medol.axon.event-storage=inmemory",
    "medol.execution.profiles.fast.dispatch=IMMEDIATE", "medol.execution.profiles.fast.concurrency=2",
    // Longer than the assertion timeout: submissions must wake after commit.
    // The separate control lane continues to observe asynchronous attempts.
    "medol.execution.profiles.fast.poll-ms=60000", "medol.inference.execution.submit=fast",
<% if (serviceClasses) { -%>
    "medol.inference.execution.control=fast", "medol.inference.observation.batch.initial-ms=120",
    "medol.inference.observation.batch.max-ms=1000",
<% } -%>
    "axon.update-check.disabled=true", "medol.inference.poll-ms=100", "medol.inference.worker-enabled=true"
])
@Import(InferenceFlowTest.Fixture::class)
class InferenceFlowTest @Autowired constructor(
<% if (serviceClasses) { -%>
    private val hints: InferenceObservationHints,
<% } -%>
    private val gateway: CommandGateway, private val catalog: InferenceCapabilityCatalogReadModelRepository,
    private val results: InferenceResultReadModelRepository, private val provider: TestProvider
) {
    @TestConfiguration
    class Fixture {
<% if (integrated) { -%>
        @Bean fun directoryFixture() = object : ModelServiceAdapter {
            override val key = "fixture-v1"
            override val actions = setOf(ModelAction.INVOKE)
            override val inferenceJson = true
            override fun execute(route: ModelRoute, call: ModelCall): JsonNode =
                InferenceJson.parse("""{"attemptId":"${call.callId}","status":"completed","output":{"score":7},"actualVersion":"v1"}""")
        }
<% } -%>
        @Bean fun testInferenceProvider() = TestProvider()
    }

    class TestProvider : InferenceProvider {
        val calls = AtomicInteger()
<% if (serviceClasses) { -%>
        val observations = AtomicInteger()
        val unresolved = java.util.concurrent.atomic.AtomicReference<UUID>()
        val observing = java.util.concurrent.CompletableFuture<InferenceCall>()
        val ready = java.util.concurrent.CountDownLatch(1)
<% } -%>
        override fun supports(providerKey: String) = providerKey == "fixture"
        override fun submit(call: InferenceCall): JsonNode {
            calls.incrementAndGet()
<% if (serviceClasses) { -%>
            if (call.input.path("lost").asBoolean(false)) {
                unresolved.set(call.attemptId)
                error("Lost submission response")
            }
<% } -%>
            return if (call.executionMode == "ASYNC")
                InferenceJson.parse("""{"status":"accepted","executionId":"remote"}""")
            else completed()
        }
        override fun cancel(call: InferenceCall): JsonNode = error("Unexpected cancel")
        override fun observe(call: InferenceCall): JsonNode {
<% if (serviceClasses) { -%>
            if (call.attemptId == unresolved.get()) {
                check(call.executionId == null)
                return completed()
            }
<% } -%>
            check(call.executionId == "remote")
<% if (serviceClasses) { -%>
            when (observations.incrementAndGet()) {
                1 -> return InferenceJson.parse("""{"status":"running","executionId":"remote","progressPercent":50}""")
                2 -> {
                    observing.complete(call)
                    check(ready.await(5, java.util.concurrent.TimeUnit.SECONDS))
                    return InferenceJson.parse("""{"status":"failed","attemptId":"stale"}""")
                }
            }
<% } -%>
            return completed()
        }
        private fun completed() = InferenceJson.parse("""{"status":"completed","output":{"score":7},"actualVersion":"v1"}""")
    }

    private fun awaitProjection(check: () -> Boolean) {
        repeat(150) {
            if (check()) return
            Thread.sleep(100)
        }
        error("Projection not updated")
    }

    @ParameterizedTest
    @EnumSource(InferenceExecutionMode::class)
    fun inferenceFromRegistrationToResult(mode: InferenceExecutionMode) {
        val previous = provider.calls.get()
        val schema = """{"type":"object"}"""
        val d = DefineCapabilityCommand(operation = "Score" + mode.name + "@v1", inputSchema = schema, outputSchema = schema)
        gateway.send(d).resultMessage.join()
        gateway.send(EnableCapabilityCommand(d.capabilityId)).resultMessage.join()
        awaitProjection { catalog.findById(d.capabilityId)?.state?.name == "Enabled" }
        val b = DefineBindingCommand(capabilityId = d.capabilityId, operation = d.operation,
            schemaDigest = InferenceJson.contract(schema, schema), revision = 1, providerKey = "fixture",
            modelVersion = "v1", executionMode = mode, timeoutSeconds = 60,
            maxAttempts = 2, supportsCancellation = false)
        gateway.send(b).resultMessage.join()
        gateway.send(ActivateBindingCommand(b.bindingId)).resultMessage.join()
        val metadata = Metadata.from(mapOf("userId" to UUID.randomUUID().toString()))
        val c = CreateInferenceTaskCommand(requestId = UUID.randomUUID(), operation = d.operation, inputJson = "{}")
        gateway.send(c, metadata).resultMessage.join()
        val duplicate = gateway.send(c.copy(taskId = UUID.randomUUID()), metadata).resultMessage.join().payload()
        assertEquals(c.taskId, (duplicate as CreateInferenceTaskCommand).taskId)
<% if (serviceClasses) { -%>
        if (mode == InferenceExecutionMode.ASYNC) {
            // Two timed observations without hints, then a callback racing a stale reply.
            val call = provider.observing.get(5, java.util.concurrent.TimeUnit.SECONDS)
            try {
                assertFalse(hints.request("other", c.taskId, call.attemptId, "remote", 1))
                assertFalse(hints.request("fixture", c.taskId, UUID.randomUUID(), "remote", 1))
                assertFalse(hints.request("fixture", c.taskId, call.attemptId, "wrong", 1))
                assertTrue(hints.request("fixture", c.taskId, call.attemptId, "remote", 1))
                assertFalse(hints.request("fixture", c.taskId, call.attemptId, "remote", 1))
            } finally { provider.ready.countDown() }
        }
<% } -%>
        awaitProjection { results.findById(c.taskId)?.outputJson == """{"score":7}""" }
<% if (serviceClasses) { -%>
        assertEquals("BATCH", results.findById(c.taskId)?.serviceClass?.name)
        if (mode == InferenceExecutionMode.ASYNC) {
            assertEquals(3, provider.observations.get())
            assertFalse(hints.request("fixture", c.taskId, provider.observing.join().attemptId, "remote", 2))
        }
<% } -%>
        assertEquals(previous + 1, provider.calls.get())
<% if (serviceClasses) { -%>
        if (mode == InferenceExecutionMode.ASYNC) {
            val lost = CreateInferenceTaskCommand(requestId = UUID.randomUUID(), operation = d.operation,
                inputJson = """{"lost":true}""")
            gateway.send(lost, metadata).resultMessage.join()
            awaitProjection { results.findById(lost.taskId)?.outputJson == """{"score":7}""" }
            assertEquals(previous + 2, provider.calls.get())
            assertEquals(provider.unresolved.get(), results.findById(lost.taskId)?.attemptId)
        }
<% } -%>
    }
<% if (integrated) { -%>
    @org.junit.jupiter.api.Test
    fun directoryBindingAndRetirement() {
        fun send(c: Any) = gateway.send(c).resultMessage.join()
        val s = DefineModelServiceRevisionCommand(serviceKey = "sample", serviceRevision = 1,
            serviceName = "Sample", adapterKey = "fixture-v1", baseUrl = "https://fixture.example",
            credentialRef = null, endpoints = listOf(ModelEndpoint(ModelAction.INVOKE, ModelHttpMethod.POST, "/score", 5))<% if (streamTypes) { %>, streamingTransport = null<% } %>)
        send(s)
        send(PublishModelServiceRevisionCommand(s.serviceRevisionId))
        val m = DefineRemoteModelRevisionCommand(modelKey = "score", revision = 1, serviceRevisionId = s.serviceRevisionId,
            remoteModelName = "score", modelVersion = "v1", supportedActions = listOf(ModelAction.INVOKE),
            supportsLookupByCallId = false, idempotentSubmit = false, reportsActualVersion = true, endpointOverrides = emptyList()<% if (streamTypes) { %>, streamingCapabilities = null<% } %>)
        send(m)
        send(PublishRemoteModelRevisionCommand(m.modelRevisionId))
        val d = DefineCapabilityCommand(operation = "Directory@v1", inputSchema = "{}", outputSchema = "{}")
        send(d)
        send(EnableCapabilityCommand(d.capabilityId))
        val b = DefineIntegratedBinding(d.capabilityId, m.modelRevisionId, 1, InferenceExecutionMode.SYNC, 60, 1)
        fun options(mode: InferenceExecutionMode) = (send(ListBindingModels(mode)).payload() as BindingModelOptions).items
        assertEquals(m.modelRevisionId, options(InferenceExecutionMode.SYNC).single().id)
        assertTrue(options(InferenceExecutionMode.ASYNC).isEmpty())
        send(b)
        send(ActivateBindingCommand(b.bindingId))
        val metadata = Metadata.from(mapOf("userId" to UUID.randomUUID().toString()))
        val c = CreateInferenceTaskCommand(requestId = UUID.randomUUID(), operation = d.operation, inputJson = "{}")
        gateway.send(c, metadata).resultMessage.join()
        send(RetireModelServiceRevisionCommand(s.serviceRevisionId))
        assertTrue(options(InferenceExecutionMode.SYNC).isEmpty())
        val duplicate = gateway.send(c.copy(taskId = UUID.randomUUID()), metadata).resultMessage.join().payload()
        assertEquals(c.taskId, (duplicate as CreateInferenceTaskCommand).taskId)
        assertThrows(Exception::class.java) {
            gateway.send(c.copy(taskId = UUID.randomUUID(), requestId = UUID.randomUUID()), metadata).resultMessage.join()
        }
        awaitProjection { results.findById(c.taskId)?.outputJson == """{"score":7}""" }
    }
<% } -%>
}
