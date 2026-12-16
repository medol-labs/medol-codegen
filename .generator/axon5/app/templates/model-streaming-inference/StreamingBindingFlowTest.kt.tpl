package <%= rootPackage %>.modelstreaminginference.runtime

import <%= rootPackage %>.modelintegration.runtime.*
import <%= rootPackage %>.modelintegration.domain.types.*
import <%= rootPackage %>.modelintegration.definemodelservicerevision.DefineModelServiceRevisionCommand
import <%= rootPackage %>.modelintegration.publishmodelservicerevision.PublishModelServiceRevisionCommand
import <%= rootPackage %>.modelintegration.defineremotemodelrevision.DefineRemoteModelRevisionCommand
import <%= rootPackage %>.modelintegration.publishremotemodelrevision.PublishRemoteModelRevisionCommand
import <%= rootPackage %>.modelintegration.retiremodelservicerevision.RetireModelServiceRevisionCommand
import <%= rootPackage %>.modelstreaminginference.definestreamingcapability.DefineStreamingCapabilityCommand
import <%= rootPackage %>.modelstreaminginference.enablestreamingcapability.EnableStreamingCapabilityCommand
import <%= rootPackage %>.modelstreaminginference.disablestreamingcapability.DisableStreamingCapabilityCommand
import <%= rootPackage %>.modelstreaminginference.activatestreamingbinding.ActivateStreamingBindingCommand
import <%= rootPackage %>.modelstreaminginference.disablestreamingbinding.DisableStreamingBindingCommand
import <%= rootPackage %>.modelstreaminginference.streamingbindingcatalog.StreamingBindingCatalogReadModelRepository
import <%= rootPackage %>.modelstreaminginference.streamingcapabilitycatalog.StreamingCapabilityCatalogReadModelRepository
import <%= rootPackage %>.modelstreaminginference.domain.types.*
import org.axonframework.messaging.commandhandling.gateway.CommandGateway
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.assertThrows
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.boot.test.context.SpringBootTest
import java.util.concurrent.CompletionException

<% if (sessions) { -%>
import java.util.UUID
import org.axonframework.messaging.core.Metadata
import org.springframework.boot.test.context.TestConfiguration
import org.springframework.context.annotation.Bean
import org.springframework.context.annotation.Import
import <%= rootPackage %>.modelstreaminginference.streamingsessiondetail.StreamingSessionDetailReadModelRepository
import <%= rootPackage %>.modelstreaminginference.beginstreamreconnection.BeginStreamReconnectionCommand
import <%= rootPackage %>.modelstreaminginference.confirmsessionready.ConfirmSessionReadyCommand
import <%= rootPackage %>.modelstreaminginference.confirmsessionreleased.ConfirmSessionReleasedCommand
import <%= rootPackage %>.modelstreaminginference.confirmstreamreconnected.ConfirmStreamReconnectedCommand
import <%= rootPackage %>.modelstreaminginference.confirmstreamingsessionpaused.ConfirmStreamingSessionPausedCommand
import <%= rootPackage %>.modelstreaminginference.confirmstreamingsessionresumed.ConfirmStreamingSessionResumedCommand
import <%= rootPackage %>.modelstreaminginference.confirmstreamingsessionstarted.ConfirmStreamingSessionStartedCommand
import <%= rootPackage %>.modelstreaminginference.confirmstreamingsessionstopped.ConfirmStreamingSessionStoppedCommand
import <%= rootPackage %>.modelstreaminginference.createstreaminginferencesession.CreateStreamingInferenceSessionCommand
import <%= rootPackage %>.modelstreaminginference.failstreamingsession.FailStreamingSessionCommand
import <%= rootPackage %>.modelstreaminginference.pausestreamingsession.PauseStreamingSessionCommand
import <%= rootPackage %>.modelstreaminginference.resumestreamingsession.ResumeStreamingSessionCommand
import <%= rootPackage %>.modelstreaminginference.startstreamingsession.StartStreamingSessionCommand
import <%= rootPackage %>.modelstreaminginference.stopstreamingsession.StopStreamingSessionCommand

<% if (allocations) { -%>
import java.time.LocalDateTime
import java.time.ZoneOffset
import <%= rootPackage %>.modelstreaminginference.streamallocationstatus.StreamAllocationStatusReadModelRepository
import <%= rootPackage %>.modelstreaminginference.streaminginferencemetrics.StreamingInferenceMetricsReadModelRepository
import <%= rootPackage %>.modelstreaminginference.activatestreamallocation.ActivateStreamAllocationCommand
import <%= rootPackage %>.modelstreaminginference.grantstreamallocation.GrantStreamAllocationCommand
import <%= rootPackage %>.modelstreaminginference.rejectstreamallocation.RejectStreamAllocationCommand
import <%= rootPackage %>.modelstreaminginference.renewstreamlease.RenewStreamLeaseCommand
import <%= rootPackage %>.modelstreaminginference.recordstreamcheckpoint.RecordStreamCheckpointCommand
import <%= rootPackage %>.modelstreaminginference.recordstreamingmetrics.RecordStreamingMetricsCommand
import <%= rootPackage %>.modelstreaminginference.releasestreamallocation.ReleaseStreamAllocationCommand
import <%= rootPackage %>.modelstreaminginference.confirmstreamallocationreleased.ConfirmStreamAllocationReleasedCommand
import <%= rootPackage %>.modelstreaminginference.expirestreamallocation.ExpireStreamAllocationCommand
import <%= rootPackage %>.modelstreaminginference.reclaimstreamallocation.ReclaimStreamAllocationCommand
<% } -%>
@Import(StreamingBindingFlowTest.Sources::class)
<% } -%>
@SpringBootTest(properties = [
    "medol.model-integration.targets.anonymous.urls=https://fixture.example",
    "spring.docker.compose.enabled=false", "spring.flyway.enabled=false",
    "spring.datasource.url=jdbc:h2:mem:streamflow;MODE=PostgreSQL;DB_CLOSE_DELAY=-1;INIT=CREATE DOMAIN IF NOT EXISTS BLOB AS BINARY LARGE OBJECT",
    "spring.datasource.driver-class-name=org.h2.Driver", "spring.datasource.username=sa", "spring.datasource.password=",
    "spring.jpa.hibernate.ddl-auto=create-drop", "axon.axonserver.enabled=false", "axon.update-check.disabled=true",
    "axon.axonserver.event-store.enabled=false", "medol.axon.event-storage=inmemory"
])
class StreamingBindingFlowTest @Autowired constructor(
<% if (sessions) { -%>
    private val sessions: StreamingSessionDetailReadModelRepository,
<% } -%>
<% if (allocations) { -%>
    private val grants: StreamAllocationStatusReadModelRepository,
    private val metrics: StreamingInferenceMetricsReadModelRepository,
    private val timeouts: StreamLeaseTimeouts,
<% } -%>
    private val gateway: CommandGateway,
    private val bindings: StreamingBindingCatalogReadModelRepository,
    private val capabilities: StreamingCapabilityCatalogReadModelRepository
) {
<% if (sessions) { -%>
    @TestConfiguration
    class Sources {
        @Bean fun authorizer() = StreamingSourceAuthorizer { _, stream, _, format ->
            stream != UUID(0,0) && format == "application/json"
        }
    }
<% } -%>
    private fun awaitProjection(check: () -> Boolean) {
        repeat(150) {
            if (check()) return
            Thread.sleep(100)
        }
        error("Projection not updated")
    }

    @Test fun switchRevisions() {
        fun send(c: Any) = gateway.send(c).resultMessage.join()
        val json = "application/json"
        val s = DefineModelServiceRevisionCommand(serviceKey = "demo", serviceRevision = 1,
            serviceName = "Demo", adapterKey = "medol-http-v1", baseUrl = "https://fixture.example",
            credentialRef = null, endpoints = listOf(ModelEndpoint(ModelAction.INVOKE, ModelHttpMethod.POST, "/score", 5)),
            streamingTransport = ModelStreamingTransport(ModelTransportProtocol.HTTP,null,null,5,1))
        send(s)
        send(PublishModelServiceRevisionCommand(s.serviceRevisionId))
        val m = DefineRemoteModelRevisionCommand(modelKey = "score", revision = 1, serviceRevisionId = s.serviceRevisionId,
            remoteModelName = "score", modelVersion = "v1", supportedActions = listOf(ModelAction.INVOKE),
            supportsLookupByCallId = false, idempotentSubmit = false, reportsActualVersion = true, endpointOverrides = emptyList(),
            streamingCapabilities = ModelStreamingCapabilities(true,false,false,false,false,1,1,listOf(json),listOf(json),false))
        send(m)
        send(PublishRemoteModelRevisionCommand(m.modelRevisionId))
        val d = DefineStreamingCapabilityCommand(operation = "score.v1", inputSchema = "{}", outputSchema = "{}",
            inputFormat = json, outputFormat = json, processingMode = StreamProcessingMode.STATELESS,
            correlationMode = StreamCorrelationMode.PER_FRAME, allowsFrameSkipping = true)
        send(d)
        fun revision(n: Long) = DefineIntegratedStreamingBinding(d.capabilityId,m.modelRevisionId,n,
            StreamingExecutionMode.REPEATED_UNARY,1,1,StreamPolicy(15,1,80,150,StreamBackpressurePolicy.LATEST_ONLY,30,10))
        val one = revision(1)
        val two = revision(2)
        assertThrows<CompletionException> { send(one) }
        send(EnableStreamingCapabilityCommand(d.capabilityId))
        awaitProjection { capabilities.findById(d.capabilityId)?.state?.name == "Enabled" }
        send(one)
        send(two)
        assertThrows<CompletionException> { send(revision(1)) }
        fun awaitState(b: DefineIntegratedStreamingBinding, state: String) = awaitProjection {
            val item = bindings.findById(b.bindingId)
            item?.state?.name == state && item.defaultPolicy == b.defaultPolicy && item.modelVersion == "v1"
        }
        awaitState(one,"Draft")
        awaitState(two,"Draft")
        send(ActivateStreamingBindingCommand(one.bindingId))
        awaitState(one,"Active")
<% if (sessions) { -%>
        val caller = UUID.randomUUID()
        val metadata = Metadata.from(mapOf("userId" to caller.toString()))
        val source = UUID.randomUUID()
        fun owner(cmd: Any) = gateway.send(cmd,metadata).resultMessage.join()
        val request = CreateStreamingInferenceSessionCommand(requestId = UUID.randomUUID(),streamId = source,capabilityId = d.capabilityId)
        val id = request.sessionId
        assertThrows<CompletionException> { owner(request.copy(streamId = UUID(0,0))) }
        owner(request)
        fun awaitSession(expected: String, revision: Long, epoch: Long) = awaitProjection {
            val item = sessions.findById(id)
            item?.state?.name == expected && item.controlRevision == revision && item.streamEpoch == epoch &&
                item.bindingId == one.bindingId && item.callerScope == caller && item.streamPolicy == one.defaultPolicy
        }
        awaitSession("Allocating",2,1)
        assertThrows<CompletionException> { owner(request.copy(streamId = UUID.randomUUID())) }
        val grant = requireNotNull(sessions.findById(id)?.allocationId)
        assertThrows<CompletionException> { send(ConfirmSessionReadyCommand(id,2,UUID.randomUUID())) }
<% if (allocations) { -%>
        fun now() = LocalDateTime.now(ZoneOffset.UTC).withNano(0)
        val worker = UUID.randomUUID()
        val until = now().plusMinutes(5)
        awaitProjection { grants.findById(grant)?.state?.name == "Requested" }
        assertThrows<CompletionException> { send(ConfirmSessionReadyCommand(id,2,grant)) }
        send(GrantStreamAllocationCommand(grant,id,worker,1,"test",until))
        assertThrows<CompletionException> { send(ActivateStreamAllocationCommand(grant,id,worker,2)) }
        send(ActivateStreamAllocationCommand(grant,id,worker,1))
        send(RenewStreamLeaseCommand(grant,id,worker,1,1,until.plusMinutes(1)))
        assertThrows<CompletionException> { send(RenewStreamLeaseCommand(grant,id,worker,1,1,until.plusMinutes(2))) }
        assertThrows<CompletionException> { send(ExpireStreamAllocationCommand(grant,id,worker,1,2)) }
<% } -%>
        send(ConfirmSessionReadyCommand(id,2,grant))
        val other = Metadata.from(mapOf("userId" to UUID.randomUUID().toString()))
        assertThrows<CompletionException> { gateway.send(StartStreamingSessionCommand(id,3),other).resultMessage.join() }
        owner(StartStreamingSessionCommand(id,3))
        send(ConfirmStreamingSessionStartedCommand(id,4))
<% if (allocations) { -%>
        val end = LocalDateTime.now(ZoneOffset.UTC)
        val cp = StreamCheckpoint(1,12,10,9,end)
        send(RecordStreamCheckpointCommand(grant,id,worker,1,cp))
        val window = StreamMetricsWindow(1,requireNotNull(sessions.findById(id)?.createdAt),end,
            12,10,9,2,1,0,0,1,20,40,null,0,end,end)
        send(RecordStreamingMetricsCommand(grant,id,worker,1,window))
        assertThrows<CompletionException> { send(RecordStreamingMetricsCommand(grant,id,worker,1,window)) }
        awaitProjection { grants.findById(grant)?.checkpoint?.lastDeliveredSequence == 9L &&
            grants.findById(grant)?.leaseRevision == 2L && metrics.findById(grant)?.metrics?.inputFrames == 12L }
<% } -%>
        owner(PauseStreamingSessionCommand(id,5))
        send(ConfirmStreamingSessionPausedCommand(id,6))
        owner(ResumeStreamingSessionCommand(id,7))
        send(ConfirmStreamingSessionResumedCommand(id,8))
        awaitSession("Running",9,2)
<% if (allocations) { -%>
        assertThrows<CompletionException> { send(RecordStreamCheckpointCommand(grant,id,worker,1,cp.copy(checkpointAt = LocalDateTime.now(ZoneOffset.UTC)))) }
<% } -%>
        send(BeginStreamReconnectionCommand(id,9))
        send(ConfirmStreamReconnectedCommand(id,10))
        send(BeginStreamReconnectionCommand(id,11))
        assertThrows<CompletionException> { send(ConfirmStreamReconnectedCommand(id,10)) }
        owner(StopStreamingSessionCommand(id,12))
        assertThrows<CompletionException> { send(ConfirmStreamReconnectedCommand(id,12)) }
        send(ConfirmStreamingSessionStoppedCommand(id,13))
<% if (allocations) { -%>
        assertThrows<CompletionException> { send(ConfirmSessionReleasedCommand(id,14)) }
        send(ReleaseStreamAllocationCommand(grant,id,worker,1))
        assertThrows<CompletionException> { send(ConfirmSessionReleasedCommand(id,14)) }
        send(ConfirmStreamAllocationReleasedCommand(grant,id,worker,1))
<% } -%>
        send(ConfirmSessionReleasedCommand(id,14))
        awaitSession("Released",15,4)
        assertThrows<CompletionException> { owner(StartStreamingSessionCommand(id,15)) }
        val failed = request.copy(sessionId = UUID.randomUUID(),requestId = UUID.randomUUID())
        owner(failed)
        awaitProjection { sessions.findById(failed.sessionId)?.state?.name == "Allocating" }
<% if (allocations) { -%>
        val rejected = requireNotNull(sessions.findById(failed.sessionId)?.allocationId)
        awaitProjection { grants.findById(rejected)?.state?.name == "Requested" }
        send(RejectStreamAllocationCommand(rejected,failed.sessionId,AllocationRejectionReason.NO_CAPACITY))
        val lost = request.copy(sessionId = UUID.randomUUID(),requestId = UUID.randomUUID())
        owner(lost)
        awaitProjection { sessions.findById(lost.sessionId)?.allocationId != null }
        val orphan = requireNotNull(sessions.findById(lost.sessionId)?.allocationId)
        awaitProjection { grants.findById(orphan)?.state?.name == "Requested" }
        val deadline = LocalDateTime.now(ZoneOffset.UTC).plusNanos(500_000_000)
        send(GrantStreamAllocationCommand(orphan,lost.sessionId,worker,2,"test",deadline))
        awaitProjection { LocalDateTime.now(ZoneOffset.UTC) > deadline && grants.findById(orphan)?.leaseRevision == 1L }
        timeouts.scan()
        awaitProjection { sessions.findById(lost.sessionId)?.failureReason == StreamingFailureReason.LEASE_EXPIRED &&
            grants.findById(orphan)?.state?.name == "Expired" }
        assertThrows<CompletionException> { send(ConfirmSessionReleasedCommand(lost.sessionId,3)) }
        send(ReclaimStreamAllocationCommand(orphan,lost.sessionId,worker,2))
        assertThrows<CompletionException> { send(ReclaimStreamAllocationCommand(orphan,lost.sessionId,worker,2)) }
        send(ConfirmSessionReleasedCommand(lost.sessionId,3))
<% } else { -%>
        send(FailStreamingSessionCommand(failed.sessionId,2,StreamingFailureReason.ALLOCATION_REJECTED))
<% } -%>
        send(ConfirmSessionReleasedCommand(failed.sessionId,3))
        awaitProjection {
            val item = sessions.findById(failed.sessionId)
            item?.state?.name == "Released" && item.failureReason == StreamingFailureReason.ALLOCATION_REJECTED
        }
<% } -%>
        assertThrows<CompletionException> { send(ActivateStreamingBindingCommand(two.bindingId)) }
        send(DisableStreamingCapabilityCommand(d.capabilityId))
<% if (sessions) { -%>
        val duplicate = owner(request.copy(sessionId = UUID.randomUUID())).payload() as CreateStreamingInferenceSessionCommand
        check(duplicate.sessionId == id)
<% } -%>
        assertThrows<CompletionException> { send(revision(3)) }
        send(DisableStreamingBindingCommand(one.bindingId))
        awaitState(one,"Disabled")
        assertThrows<CompletionException> { send(ActivateStreamingBindingCommand(two.bindingId)) }
        send(EnableStreamingCapabilityCommand(d.capabilityId))
        send(ActivateStreamingBindingCommand(two.bindingId))
        awaitState(two,"Active")
        val three = revision(3)
        send(three)
        awaitState(three,"Draft")
        send(RetireModelServiceRevisionCommand(s.serviceRevisionId))
        send(DisableStreamingBindingCommand(two.bindingId))
        assertThrows<CompletionException> { send(ActivateStreamingBindingCommand(three.bindingId)) }
    }
}
