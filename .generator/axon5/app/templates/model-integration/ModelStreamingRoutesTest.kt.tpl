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
<% if (managed) { -%>
import <%= rootPackage %>.modelstreaminginference.runtime.*
import <%= rootPackage %>.modelstreaminginference.streaminginferencesession.StreamingInferenceSessionState
import <%= rootPackage %>.modelstreaminginference.domain.states.StreamingInferenceSessionStateEnum
import <%= rootPackage %>.modelstreaminginference.events.StreamAllocationRequestedEvent
import <%= rootPackage %>.modelstreaminginference.events.StreamAllocationGrantedEvent
import <%= rootPackage %>.modelstreaminginference.events.StreamAllocationActivatedEvent
<% } -%>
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
            directory.evolve(ModelServiceRevisionDefinedEvent(sid,serviceKey,1,serviceName,adapterKey,baseUrl,null,endpoints,streamingTransport,hash))
            directory.evolve(ModelServiceRevisionPublishedEvent(sid,serviceKey,1,serviceName,adapterKey,baseUrl,null,endpoints,streamingTransport,hash))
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
<% if (managed && streaming) { -%>
    @Test fun liveHttpPreviewUsesPinnedRouteAndEchoedFrame() {
        val server = com.sun.net.httpserver.HttpServer.create(java.net.InetSocketAddress("127.0.0.1",0),0)
        val url = "http://127.0.0.1:" + server.address.port
        env.setProperty("medol.model-integration.targets.anonymous.urls",url)
        val calls = java.util.concurrent.atomic.AtomicInteger()
        server.createContext("/frame") { exchange ->
            val request = mapper.readTree(exchange.requestBody)
            val reply = mapper.createObjectNode()
            if (request.path("model").asText() == "remote" && request.path("modelVersion").asText() == "v1"
                && request.path("input").path("intensity").asInt() == 73) {
                calls.incrementAndGet()
                reply.put("callId",request.path("callId").asText()).put("actualModelVersion","v1")
                reply.putObject("geometry").put("width",16).put("height",16)
                    .put("xx",2).put("xy",0).put("dx",0).put("yx",0).put("yy",2).put("dy",0)
                reply.putObject("output").put("score",7)
            }
            val bytes = mapper.writeValueAsBytes(reply)
            exchange.sendResponseHeaders(200,bytes.size.toLong())
            exchange.responseBody.use { it.write(bytes) }
        }
        server.start()
        try {
            val json = "application/json"
            val s = service.copy(baseUrl=url,adapterKey="medol-http-v1",
                endpoints=listOf(ModelEndpoint(INVOKE,ModelHttpMethod.POST,"/frame",3)),
                streamingTransport=ModelStreamingTransport(ModelTransportProtocol.HTTP,null,null,3,1))
            val m = model.copy(supportedActions=listOf(INVOKE),streamingCapabilities=
                ModelStreamingCapabilities(true,false,false,false,false,1,1,listOf(json),listOf(json),false))
            val snapshot = publish(s,m).freezeStreaming(INVOKE)
            val id = UUID.randomUUID()
            val caller = UUID.randomUUID()
            val source = StreamSourceIdentity(UUID.randomUUID(),1,UUID.randomUUID())
            val who = StreamExecutionIdentity(UUID.randomUUID(),UUID.randomUUID(),1,1)
            val now = java.time.LocalDateTime.now(java.time.ZoneOffset.UTC)
            val pool = StreamResourceRequirement("gpu","pool",1)
            val state = StreamingInferenceSessionState().apply {
                sessionId = id
                callerScope = caller
                streamId = source.streamId
                sourceIdentity = source
                capabilityId = UUID.randomUUID()
                bindingId = UUID.randomUUID()
                modelRoute = snapshot
                routeDigest = snapshot.routeDigest
                modelVersion = snapshot.modelVersion
                operation = "demo.v1"
                schemaDigest = "contract"
                execution = who
                allocationId = who.allocationId
                streamEpoch = 1
                controlRevision = 5
                executionMode = StreamingExecutionMode.REPEATED_UNARY
                correlationMode = StreamCorrelationMode.PER_FRAME
                currentState = StreamingInferenceSessionStateEnum.Running
                stateEnteredAt = now
                providerKey = "mi_stream_" + mid.toString().replace("-","")
                maxInFlightFrames = 1
                continuity = StreamContinuityRequirement.INDEPENDENT
                allowsFrameSkipping = true
                inputFormat = json
                outputFormat = json
                streamPolicy = StreamPolicy(30,1,3000,5000,StreamBackpressurePolicy.LATEST_ONLY,StreamRecoveryMode.RESTART,
                    StreamTimeoutPolicy(30,30,30,30,30,60,5),pool,0,20,10)
            }
            val lease = SessionLease()
                .evolve(StreamAllocationRequestedEvent(who.allocationId,sid,pool,id,caller))
                .evolve(StreamAllocationGrantedEvent(who.allocationId,id,caller,who.workerId,1,"pool",
                    StreamResourceGrant(sid,UUID.randomUUID(),"gpu",1),now.plusMinutes(1),1))
                .evolve(StreamAllocationActivatedEvent(who.allocationId,id,caller,who.workerId,1))
            val current = StreamControlSource { StreamControl(state,lease,StreamingCatalog(),directory=directory) }
            val supervisor = StreamSupervision(listOf(StreamingSourceAuthorizer { _,_,_,_ -> source }),emptyList())
            val probe = object : ModelStreamReadiness {
                override fun supports(route: ModelRoute) = route.model.modelRevisionId == mid
                override fun prepare(route: ModelRoute, control: StreamControl, execution: StreamExecutionIdentity,
                                     channel: StreamFrameChannel): StreamExecutionEvidence {
                    assertEquals(who, execution)
                    assertEquals(0, calls.get())
                    return StreamExecutionEvidence(route.model.modelVersion,"contract",snapshot.routeDigest,true,null)
                }
            }
            val provider = IntegratedStreamFrames(routes,mapper,listOf(probe))
            val gateway = Mockito.mock(org.axonframework.messaging.commandhandling.gateway.CommandGateway::class.java)
            val plane = StreamDataPlane(supervisor,StreamTelemetry(emptyList()),listOf(provider),gateway)
            val key = StreamFrameKey(id,source,who,1,"sample",java.time.Instant.now(),32,32)
            state.currentState = StreamingInferenceSessionStateEnum.Starting
            state.controlRevision = 4
            state.execution = null
            state.warmupRequired = true
            assertThrows<NoSuchElementException> {
                IntegratedStreamFrames(routes,mapper).prepare(requireNotNull(current.current(id)),who,StreamBufferLimits())
            }
            var registered: StreamExecutionHandle? = null
            val ready = plane.prepare(id,who,caller,current, registerExecution = { registered = it })
            assertEquals(who.allocationEpoch, requireNotNull(registered).reference.allocationEpoch)
            state.currentState = StreamingInferenceSessionStateEnum.Running
            state.controlRevision = 5
            state.execution = who
            state.evidence = ready.evidence
            plane.open(ready).use { preview ->
                assertThrows<IllegalStateException> { plane.open(id,who,caller,current) }
                assertEquals(FrameAdmission.ACCEPTED,preview.offer(StreamFrameEnvelope(key,json,"""{"intensity":73}""".toByteArray())))
                val deadline = System.nanoTime() + 4_000_000_000L
                while (!preview.closed && preview.available(caller) == null && System.nanoTime() < deadline) Thread.sleep(5)
                val result = requireNotNull(preview.take(caller,key))
                assertEquals(7,mapper.readTree(result.reply.payload).path("score").asInt())
                assertEquals(snapshot.routeDigest,result.routeDigest)
                assertEquals(1,calls.get())
                Mockito.verifyNoInteractions(gateway)
            }
            assertEquals(StreamTerminationStatus.DRAINED, requireNotNull(registered).inspectTermination())
            plane.shutdown()
            assertThrows<IllegalArgumentException> { provider.decode(key,"expected",mapper.readTree("""{"callId":"wrong"}""")) }
        } finally { server.stop(0) }
    }
<% } -%>
}
