package <%= rootPackage %>.modelintegration.runtime

import <%= rootPackage %>.modelintegration.events.*
import <%= rootPackage %>.modelintegration.domain.types.*
import <%= rootPackage %>.modelintegration.domain.types.ModelAction.*
import <%= rootPackage %>.modelintegration.definemodelservicerevision.*
import <%= rootPackage %>.modelintegration.defineremotemodelrevision.*
<% if (streaming) { -%>
import <%= rootPackage %>.modelstreaminginference.definestreamingbinding.*
import <%= rootPackage %>.modelstreaminginference.domain.types.*
import <%= rootPackage %>.modelstreaminginference.events.StreamingBindingDefinedEvent
import <%= rootPackage %>.modelstreaminginference.streamingbinding.*
import org.axonframework.messaging.eventhandling.gateway.EventAppender
import org.mockito.Mockito
<% if (streamingCatalog) { -%>
import <%= rootPackage %>.modelstreaminginference.runtime.StreamingCatalog
import <%= rootPackage %>.modelstreaminginference.events.StreamingCapabilityDefinedEvent
import <%= rootPackage %>.modelstreaminginference.events.StreamingCapabilityEnabledEvent
<% } -%>
<% } -%>
import com.fasterxml.jackson.module.kotlin.jacksonObjectMapper
import org.junit.jupiter.api.Assertions.*
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.assertThrows
import org.springframework.mock.env.MockEnvironment
import java.util.UUID

class ModelStreamingRoutesTest {
    private val base = "https://models.example.org"
    private val env = MockEnvironment().withProperty("medol.model-integration.targets.anonymous.urls", base)
    private val mapper = jacksonObjectMapper()
    private val transport = ModelTransport(env, mapper)
    private val adapter = object : ModelServiceAdapter {
        override val key = "native-test"
        override val actions = setOf(STREAM, WARMUP)
        override val streaming = StreamingAdapterSupport(setOf(ModelTransportProtocol.GRPC),
            setOf("a", "b"), setOf("mask"), resume = true)
        override fun execute(route: ModelRoute, call: ModelCall) = error("No external calls during validation")
    }
    private val routes = ModelRouteResolver(listOf(adapter, MedolHttpAdapter(transport, mapper)), transport)
    private val directory = ModelDirectory()
    private val sid = UUID.randomUUID()
    private val mid = UUID.randomUUID()
    private val t = ModelStreamingTransport(ModelTransportProtocol.GRPC, "/demo/Stream", "/demo/Warmup", 5, 3)
    private val c = ModelStreamingCapabilities(false, true, false, true, false, 2, 1, listOf("b","a"), listOf("mask"), true)
    private val service = DefineModelServiceRevisionInput(sid,"demo",1,"Demo",adapter.key,base,null,emptyList(),t,directory)
    private val model = DefineRemoteModelRevisionInput(mid,"model",1,sid,"remote","v1",listOf(STREAM,WARMUP),
        false,false,true,emptyList(),c,directory)

    private fun config(input: DefineModelServiceRevisionInput) =
        (routes.execute(input) as DefineModelServiceRevisionResult.Succeeded).configDigest
    private fun digest(input: DefineRemoteModelRevisionInput) =
        (routes.execute(input) as DefineRemoteModelRevisionResult.Succeeded).routeDigest

    private fun publish(s: DefineModelServiceRevisionInput = service, m: DefineRemoteModelRevisionInput = model): ModelRoute {
        val hash = config(s)
        with(s) {
            directory.evolve(ModelServiceRevisionDefinedEvent(sid,serviceKey,1,serviceName,adapterKey,base,null,endpoints,streamingTransport,hash))
            directory.evolve(ModelServiceRevisionPublishedEvent(sid,serviceKey,1,serviceName,adapterKey,base,null,endpoints,streamingTransport,hash))
        }
        val route = digest(m)
        with(m) {
            directory.evolve(RemoteModelRevisionDefinedEvent(mid,modelKey,1,sid,remoteModelName,modelVersion,
                supportedActions,false,false,reportsActualVersion,endpointOverrides,streamingCapabilities,s.serviceKey,1,s.adapterKey,hash,route))
            directory.evolve(RemoteModelRevisionPublishedEvent(mid,modelKey,1,sid,remoteModelName,modelVersion,
                supportedActions,false,false,reportsActualVersion,endpointOverrides,streamingCapabilities,s.serviceKey,1,s.adapterKey,hash,route))
        }
        return routes.resolve(directory,mid)
    }

    @Test fun nativeRouteIntegrity() {
        val snapshot = publish().freezeStreaming(STREAM)
        assertEquals(listOf("a","b"), snapshot.streamingCapabilities.inputFormats)
        assertEquals(snapshot.routeDigest, digest(model.copy(streamingCapabilities = c.canonical())))
        assertNotEquals(snapshot.routeDigest, digest(model.copy(streamingCapabilities = c.copy(maxBatchSize = 2))))
        assertNotEquals(config(service), config(service.copy(streamingTransport = t.copy(maxConcurrentStreams = 4))))
        routes.active(directory,snapshot)
        assertThrows<IllegalArgumentException> { routes.frozen(directory,snapshot.copy(maxConcurrentStreams = 4)) }
        assertThrows<IllegalArgumentException> { routes.frozen(directory,snapshot.copy(routeDigest = "changed")) }
        with(service) {
            directory.evolve(ModelServiceRevisionRetiredEvent(sid,serviceKey,1,serviceName,adapterKey,base,null,endpoints,t,config(service)))
        }
        assertThrows<IllegalArgumentException> { routes.active(directory,snapshot) }
        assertEquals(snapshot, routes.frozen(directory,snapshot).freezeStreaming(STREAM))
        env.setProperty("medol.model-integration.targets.anonymous.urls", "")
        assertThrows<IllegalArgumentException> { routes.frozen(directory,snapshot) }
    }

    @Test fun rejectInvalidClaims() {
        for (invalid in listOf(t.copy(nativeStreamPath = "/../x"), t.copy(warmupPath = "//host"),
                t.copy(connectionTimeoutSeconds = 0), t.copy(maxConcurrentStreams = 0), t.copy(transportProtocol = ModelTransportProtocol.HTTP))) {
            assertThrows<IllegalArgumentException> { config(service.copy(streamingTransport = invalid)) }
        }
        publish()
        for (invalid in listOf(null, c.copy(maxBatchSize = 0), c.copy(supportsCancellation = true),
                c.copy(inputFormats = listOf("a","a")), c.copy(outputFormats = listOf("invalid")),
                c.copy(supportsNativeStreaming = false), c.copy(supportsStatefulInference = true))) {
            assertThrows<IllegalArgumentException> { digest(model.copy(streamingCapabilities = invalid)) }
        }
        assertThrows<IllegalArgumentException> { digest(model.copy(supportedActions = listOf(STREAM))) }
        assertThrows<IllegalArgumentException> { digest(model.copy(endpointOverrides = listOf(ModelEndpoint(STREAM,ModelHttpMethod.POST,"/x",1)))) }
    }

    @Test fun repeatedUnary() {
        val json = listOf("application/json")
        val s = service.copy(adapterKey = "medol-http-v1", endpoints = listOf(ModelEndpoint(INVOKE,ModelHttpMethod.POST,"/infer",2)),
            streamingTransport = ModelStreamingTransport(ModelTransportProtocol.HTTP,null,null,3,2))
        val m = model.copy(supportedActions = listOf(INVOKE), streamingCapabilities =
            ModelStreamingCapabilities(true,false,false,false,false,1,1,json,json,false))
        val route = publish(s,m)
        routes.active(directory,route.freezeStreaming(INVOKE))
        routes.active(directory,route.freeze(INVOKE))
        assertThrows<IllegalArgumentException> { route.freezeStreaming(STREAM) }
        assertThrows<IllegalArgumentException> { route.copy(model = route.model.copy(reportsActualVersion = false)).freezeStreaming(INVOKE) }
        assertThrows<IllegalArgumentException> { digest(m.copy(streamingCapabilities = m.streamingCapabilities!!.copy(supportsResume = true))) }
    }
<% if (streaming) { -%>
    @Test fun bindingUsesValidatedRouteAndOriginalDecision() {
        val snapshot = publish().freezeStreaming(STREAM)
        val id = UUID.randomUUID()
<% if (streamingCatalog) { -%>
        val catalog = StreamingCatalog()
        fun enable(format: String) {
            catalog.evolve(StreamingCapabilityDefinedEvent(id,"stream.v1","{}","{}",format,"mask",
                StreamProcessingMode.STATELESS,StreamCorrelationMode.PER_FRAME,true<% if (managed) { %>,StreamContinuityRequirement.INDEPENDENT<% } %><% if (supervised) { %>,true,false<% } %>,"schema"))
            catalog.evolve(StreamingCapabilityEnabledEvent(id,"stream.v1","{}","{}",format,"mask",
                StreamProcessingMode.STATELESS,StreamCorrelationMode.PER_FRAME,true<% if (managed) { %>,StreamContinuityRequirement.INDEPENDENT<% } %><% if (supervised) { %>,true,false<% } %>,"schema"))
        }
        val provider = IntegratedStreamingProvider(routes,object : DefineStreamingBindingDecision {})
<% } else { -%>
        val port = object : DefineStreamingBindingService {
            override fun execute(input: DefineStreamingBindingInput): DefineStreamingBindingResult {
                assertEquals(snapshot, input.modelRoute)
                return DefineStreamingBindingResult.Succeeded("stream.v1", "schema")
            }
        }
        val provider = IntegratedStreamingProvider(routes,port,object : DefineStreamingBindingDecision {})
<% } -%>
        val request = DefineIntegratedStreamingBinding(id,mid,1,StreamingExecutionMode.NATIVE_STREAM,2,1,
            StreamPolicy(15,1,80,150,StreamBackpressurePolicy.LATEST_ONLY,<% if (supervised) { %>StreamRecoveryMode.RESTART,StreamTimeoutPolicy(30,30,30,30,30,30,10)<% if (managed) { %>,StreamResourceRequirement("gpu","test",2),0,10,5<% } %><% } else { %>30,10<% } %>))
        val appender = Mockito.mock(EventAppender::class.java)
        val state = StreamingBindingState()
        fun bind(cmd: DefineIntegratedStreamingBinding) =
            provider.define(cmd,state,StreamingBindingCapabilityIdRevisionReservationState(),directory,<% if (streamingCatalog) { %>catalog,<% } %>appender)
<% if (streamingCatalog) { -%>
        assertThrows<IllegalArgumentException> { bind(request) }
        enable("unknown")
        assertThrows<IllegalArgumentException> { bind(request) }
        enable("a")
<% } -%>
        assertThrows<IllegalArgumentException> { bind(request.copy(maxInFlightFrames = 3)) }
        assertThrows<IllegalArgumentException> { bind(request.copy(maxBatchSize = 2)) }
        assertThrows<IllegalArgumentException> { bind(request.copy(executionMode = StreamingExecutionMode.REPEATED_UNARY)) }
        Mockito.verifyNoInteractions(appender)
        assertTrue(bind(request).warmupRequired)
        val events = Mockito.mockingDetails(appender).invocations.single().arguments.first() as List<*>
        val event = events.filterIsInstance<StreamingBindingDefinedEvent>().single()
        assertEquals(snapshot, state.evolve(event).modelRoute)
        assertThrows<IllegalArgumentException> { bind(request) }
    }
<% } -%>
}
