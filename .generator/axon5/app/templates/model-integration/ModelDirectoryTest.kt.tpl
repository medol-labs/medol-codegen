package <%= rootPackage %>.modelintegration.runtime

import <%= rootPackage %>.modelintegration.events.*
import <%= rootPackage %>.modelintegration.domain.types.*
import <%= rootPackage %>.modelintegration.domain.types.ModelAction.*
import <%= rootPackage %>.modelintegration.definemodelservicerevision.*
import <%= rootPackage %>.modelintegration.defineremotemodelrevision.*
import <%= rootPackage %>.modelintegration.checkmodelservicehealth.*
<% if (ai) { -%>
import <%= rootPackage %>.shared.infrastructure.ai.*
import org.springframework.jdbc.datasource.DriverManagerDataSource
import org.springframework.jdbc.datasource.init.ResourceDatabasePopulator
import org.springframework.core.io.ClassPathResource
<% } -%>
<% if (inference) { -%>
import <%= rootPackage %>.modelinference.runtime.InferenceCall
import <%= rootPackage %>.modelinference.domain.types.InferenceExecutionMode
<% } -%>
import com.fasterxml.jackson.module.kotlin.jacksonObjectMapper
import com.sun.net.httpserver.HttpServer
import org.junit.jupiter.api.*
import org.junit.jupiter.api.Assertions.*
import org.springframework.mock.env.MockEnvironment
import java.net.InetSocketAddress
import java.util.UUID

class ModelDirectoryTest {
    private val mapper = jacksonObjectMapper()
    private val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
    private val base = "http://127.0.0.1:" + server.address.port
    private val env = MockEnvironment().withProperty("medol.model-integration.targets.test.urls", base)
        .withProperty("medol.model-integration.targets.test.token", "initial")
    private val transport = ModelTransport(env, mapper)
    private val resolver = ModelRouteResolver(listOf(MedolHttpAdapter(transport, mapper)), transport)
    private val directory = ModelDirectory()
    private val sid = UUID.randomUUID()
    private val mid = UUID.randomUUID()
    private val endpoints = ModelAction.entries<% if (streamTypes) { %>.filterNot { it == STREAM || it == WARMUP }<% } %>.map { ModelEndpoint(it, ModelHttpMethod.POST, "/" + it.name, 2) }
    private val service = DefineModelServiceRevisionInput(sid, "fixture", 1, "Fixture", "medol-http-v1", base, "test", endpoints,<% if (streamTypes) { %> null,<% } %> directory)
    private val model = DefineRemoteModelRevisionInput(mid, "score", 1, sid, "remote", "v1",
        listOf(INVOKE, SUBMIT, OBSERVE, CANCEL), true, true, true,
        listOf(ModelEndpoint(INVOKE, ModelHttpMethod.POST, "/override", 2)),<% if (streamTypes) { %> null,<% } %> directory)
    private val calls = java.util.concurrent.CopyOnWriteArrayList<String>()
    private lateinit var hash: String

    @BeforeEach fun start() {
        server.createContext("/") { exchange ->
            val path = exchange.requestURI.path
            calls.add(path + ":" + exchange.requestHeaders.getFirst("Authorization"))
            val body = mapper.readTree(exchange.requestBody)
            val reply = mapper.createObjectNode().put("status", "completed").put("actualVersion", "v1")
            if (body.has("attemptId")) reply.put("attemptId", body["attemptId"].asText())
            if (body.has("invocationId")) reply.put("invocationId", body["invocationId"].asText())
            if (path == "/SUBMIT") reply.put("status", "accepted").put("executionId", "xyz")
            if (path == "/OBSERVE") reply.put("executionId", "xyz")
            if (path == "/CANCEL") reply.put("status", "cancelled")
            reply.putObject("output").put("score", 7)
            if (path == "/chat" && body.path("model").asText() == "remote" &&
                body.path("messages").path(0).path("content").asText() == "Score") {
                reply.putArray("choices").addObject().put("finish_reason", "stop")
                    .putObject("message").put("content", """{"score":7}""")
            }
            val bytes = reply.toString().toByteArray()
            exchange.sendResponseHeaders(200, bytes.size.toLong())
            exchange.responseBody.use { it.write(bytes) }
        }
        server.start()
        hash = (resolver.execute(service) as DefineModelServiceRevisionResult.Succeeded).configDigest
        with(service) {
            directory.evolve(ModelServiceRevisionDefinedEvent(sid, serviceKey, 1, serviceName, adapterKey, base, "test", endpoints,<% if (streamTypes) { %> null,<% } %> hash))
            directory.evolve(ModelServiceRevisionPublishedEvent(sid, serviceKey, 1, serviceName, adapterKey, base, "test", endpoints,<% if (streamTypes) { %> null,<% } %> hash))
        }
        val result = resolver.execute(model) as DefineRemoteModelRevisionResult.Succeeded
        with(model) {
            directory.evolve(RemoteModelRevisionDefinedEvent(mid, modelKey, 1, sid, remoteModelName, modelVersion,
                supportedActions, true, true, true, endpointOverrides,<% if (streamTypes) { %> null,<% } %> result.serviceKey, 1, result.adapterKey, hash, result.routeDigest))
            assertThrows(IllegalArgumentException::class.java) { resolver.resolve(directory, mid) }
            directory.evolve(RemoteModelRevisionPublishedEvent(mid, modelKey, 1, sid, remoteModelName, modelVersion,
                supportedActions, true, true, true, endpointOverrides,<% if (streamTypes) { %> null,<% } %> result.serviceKey, 1, result.adapterKey, hash, result.routeDigest))
        }
    }

    @AfterEach fun stop() = server.stop(0)

    private fun retire() {
        with(service) {
            directory.evolve(ModelServiceRevisionRetiredEvent(sid, serviceKey, 1, serviceName, adapterKey, base, "test", endpoints,<% if (streamTypes) { %> null,<% } %> hash))
        }
    }

    @Test fun chatCompletion() {
        val original = resolver.resolve(directory, mid)
        val adapter = ChatAdapter(transport, mapper)
        val service = original.service.copy(adapterKey = adapter.key,
            endpoints = listOf(ModelEndpoint(INVOKE, ModelHttpMethod.POST, "/chat", 2)))
        val hash = tech.medo.ai.runtime.core.integration.ExecutionRoutes.config(service.runtime())
        val model = original.model.copy(adapterKey = adapter.key, configDigest = hash, supportedActions = listOf(INVOKE),
            supportsLookupByCallId = false, idempotentSubmit = false, endpointOverrides = emptyList())
        val digest = tech.medo.ai.runtime.core.integration.ExecutionRoutes.routeDigest(model.runtime())
        val route = ModelRoute(service.copy(configDigest = hash), model.copy(routeDigest = digest), adapter)
        val body = mapper.createObjectNode().put("instructions", "Score")
        body.putObject("input").put("x", 1)
        val reply = adapter.execute(route, ModelCall(INVOKE, "id", payload = body))
        assertEquals(7, reply.path("output").path("score").intValue())
    }

    @Test fun policyAndFrozenRoutes() {
        assertThrows(IllegalArgumentException::class.java) { resolver.execute(service.copy(baseUrl = base + "/other")) }
        assertThrows(IllegalArgumentException::class.java) { resolver.execute(service.copy(endpoints = endpoints + endpoints.first())) }
        assertThrows(IllegalArgumentException::class.java) {
            resolver.execute(model.copy(endpointOverrides = listOf(ModelEndpoint(INVOKE, ModelHttpMethod.POST, "/../other", 1))))
        }
        val snapshot = resolver.resolve(directory, mid).freeze(INVOKE)
        assertFalse(mapper.writeValueAsString(snapshot).contains(base))
        assertThrows(IllegalArgumentException::class.java) { resolver.frozen(directory, snapshot.copy(routeDigest = "changed")) }
        env.setProperty("medol.model-integration.targets.test.token", "rotated")
        val health = resolver.execute(CheckModelServiceHealthInput(sid, directory)) as CheckModelServiceHealthResult.Succeeded
        assertEquals(ModelHealthStatus.HEALTHY, health.status)
        assertEquals(listOf("/HEALTH:Bearer rotated"), calls.toList())
        retire()
        assertThrows(IllegalArgumentException::class.java) { resolver.active(directory, snapshot) }
        assertEquals(mid, resolver.frozen(directory, snapshot).model.modelRevisionId)
        env.setProperty("medol.model-integration.targets.test.urls", "")
        assertThrows(IllegalArgumentException::class.java) { resolver.frozen(directory, snapshot) }
    }
<% if (ai) { -%>
    data class Output(val score: Int)

    @Test fun aiClaimAndRecovery() {
        val db = DriverManagerDataSource("jdbc:h2:mem:" + mid + ";MODE=PostgreSQL;DB_CLOSE_DELAY=-1", "sa", "")
        ResourceDatabasePopulator(ClassPathResource("db/migration/V20261130_01__ai_invocations.sql")).execute(db)
        val config = """{"score":{"kind":"model","modelRevisionId":"$mid","instructions":"Score"},
            "agent":{"kind":"externalAgent","modelRevisionId":"$mid"}}"""
        val ai = AiIntegrationAdapter(mapper, db, config, env)
        val bridge = IntegratedAiExecutor(resolver, mapper).bind(directory)
        fun invoke(op: String, adapter: AiIntegrationAdapter = ai) =
            adapter.execute(op, "fixture:" + op, mapOf("x" to 1), Output::class.java, bridge)
        assertEquals(7, invoke("score").score)
        assertThrows(AiExecutionUnresolved::class.java) { invoke("agent") }
        retire()
        val changed = AiIntegrationAdapter(mapper, db, config.replace(mid.toString(), UUID.randomUUID().toString()), env)
        assertEquals(7, invoke("score", changed).score)
        assertEquals(7, invoke("agent", changed).score)
        assertEquals(listOf("/override", "/SUBMIT", "/OBSERVE"), calls.map { it.substringBefore(":") })
    }
<% } -%>
<% if (inference) { -%>
    @Test fun inferenceRecovery() {
        val provider = IntegratedInferenceProvider(resolver, mapper)
        val route = resolver.resolve(directory, mid)
        assertThrows(IllegalArgumentException::class.java) {
            bindingRoute(route.copy(model = route.model.copy(supportsLookupByCallId = false)), InferenceExecutionMode.ASYNC)
        }
        val snapshot = bindingRoute(route, InferenceExecutionMode.ASYNC)
        val call = InferenceCall(UUID.randomUUID(), UUID.randomUUID(), "fixture", "Score", "v1", "ASYNC",
            null, 5, mapper.createObjectNode(), snapshot, directory)
        assertEquals("accepted", provider.submit(call).path("status").asText())
        retire()
        assertEquals("v1", provider.observe(call).path("actualVersion").asText())
        assertEquals("cancelled", provider.cancel(call.copy(executionId = "xyz")).path("status").asText())
        assertEquals(3, calls.size)
    }
<% } -%>
}
