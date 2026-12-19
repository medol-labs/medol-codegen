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
<% if (managed) { -%>
import <%= rootPackage %>.modelstreaminginference.switchstreamingbinding.SwitchStreamingBindingCommand
import <%= rootPackage %>.modelstreaminginference.revokestreamingbinding.RevokeStreamingBindingCommand
import <%= rootPackage %>.modelstreaminginference.retirestreamingbinding.RetireStreamingBindingCommand
<% } -%>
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
    "medol.streaming.session-scan-ms=60000",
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
<% if (supervised) { -%>
    private val sessionTimeouts: StreamingSessionTimeouts,
<% } -%>
    private val timeouts: StreamLeaseTimeouts,
<% } -%>
    private val gateway: CommandGateway,
<% if (managed) { -%>
    private val inspection: StreamingInspection,
    private val registry: StreamControlRegistry,
<% } -%>
    private val bindings: StreamingBindingCatalogReadModelRepository,
    private val capabilities: StreamingCapabilityCatalogReadModelRepository
) {
<% if (sessions) { -%>
    @TestConfiguration
    class Sources {
<% if (supervised) { -%>
        companion object { val revoked = java.util.concurrent.ConcurrentHashMap.newKeySet<UUID>() }
<% } -%>
<% if (managed) { -%>
        @Bean fun releases() = StreamReleaseVerifier { _,_,_,_,reservation -> reservation != UUID(0,0) }
        @Bean fun reservations() = StreamReservationVerifier { _,_,_,_,grant,_ -> grant.reservationId != UUID(0,0) }
<% } -%>
        @Bean fun authorizer() = StreamingSourceAuthorizer { _, stream, _, format ->
<% if (supervised) { -%>
            if (stream !in revoked && stream != UUID(0,0) && format == "application/json") StreamSourceIdentity(stream,1,stream) else null
<% } else { -%>
            stream != UUID(0,0) && format == "application/json"
<% } -%>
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
            correlationMode = StreamCorrelationMode.PER_FRAME, allowsFrameSkipping = true<% if (managed) { %>, continuity = StreamContinuityRequirement.INDEPENDENT<% } %><% if (supervised) { %>, allowsRestart = true, allowsResume = false<% } %>)
        send(d)
        fun revision(n: Long) = DefineIntegratedStreamingBinding(d.capabilityId,m.modelRevisionId,n,
            StreamingExecutionMode.REPEATED_UNARY,1,1,StreamPolicy(15,1,80,150,StreamBackpressurePolicy.LATEST_ONLY,<% if (supervised) { %>StreamRecoveryMode.RESTART,StreamTimeoutPolicy(30,30,30,30,30,30,10)<% if (managed) { %>,StreamResourceRequirement("gpu","test",2),0,10,5<% } %><% } else { %>30,10<% } %>))
        val one = revision(1)
<% if (supervised) { -%>
        val two = revision(2).copy(defaultPolicy = one.defaultPolicy.copy(timeouts =
            one.defaultPolicy.timeouts.copy(allocationTimeoutSeconds = 2, cleanupTimeoutSeconds = 1)))
<% } else { -%>
        val two = revision(2)
<% } -%>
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
<% if (managed) { -%>
        owner(request.copy(sessionId = UUID.randomUUID()))
        val created = requireNotNull(inspection.request(caller,request.requestId))
        check(created.sessionId == id && created.bindingId == one.bindingId)
        val outsider = UUID.randomUUID()
        check(inspection.request(outsider,request.requestId) == null)
        check(inspection.request(caller,UUID.randomUUID()) == null)
        check(inspection.session(outsider,id) == null && inspection.session(caller,UUID.randomUUID()) == null)
        check(inspection.session(caller,id)?.latest?.controlRevision == 2L)
        check(inspection.revision(outsider,id,1) == null)
<% } -%>
        assertThrows<CompletionException> { owner(request.copy(streamId = UUID.randomUUID())) }
        val grant = requireNotNull(sessions.findById(id)?.allocationId)
<% if (supervised) { -%>
        val worker = UUID.randomUUID()
        fun identity(epoch: Long) = StreamExecutionIdentity(grant,worker,1,epoch)
        val detail = requireNotNull(sessions.findById(id))
        val evidence = StreamExecutionEvidence("v1",requireNotNull(detail.schemaDigest),requireNotNull(detail.routeDigest),true,null)
        assertThrows<CompletionException> { send(ConfirmSessionReadyCommand(id,2,UUID.randomUUID(),identity(1))) }
<% } else { -%>
        assertThrows<CompletionException> { send(ConfirmSessionReadyCommand(id,2,UUID.randomUUID())) }
<% } -%>
<% if (allocations) { -%>
        fun now() = LocalDateTime.now(ZoneOffset.UTC).withNano(0)
<% if (!supervised) { -%>
        val worker = UUID.randomUUID()
<% } -%>
        val until = now().plusMinutes(5)
        awaitProjection { grants.findById(grant)?.state?.name == "Requested" }
        assertThrows<CompletionException> { send(ConfirmSessionReadyCommand(id,2,grant<% if (supervised) { %>,identity(1)<% } %>)) }
<% if (managed) { -%>
        fun reservation() = StreamResourceGrant(s.serviceRevisionId,UUID.randomUUID(),"gpu",2)
        val offer = GrantStreamAllocationCommand(grant,id,worker,1,"test",reservation(),until)
        assertThrows<CompletionException> { send(offer.copy(resourcePoolKey = "other")) }
        assertThrows<CompletionException> { send(offer.copy(grant = reservation().copy(grantedCapacityUnits = 1))) }
        assertThrows<CompletionException> { send(offer.copy(grant = reservation().copy(reservationId = UUID(0,0)))) }
        check(grants.findById(grant)?.resources == one.defaultPolicy.resources)
        check(grants.findById(grant)?.capacityScope == s.serviceRevisionId)
        send(offer)
        val competing = request.copy(sessionId = UUID.randomUUID(),requestId = UUID.randomUUID())
        owner(competing)
        awaitProjection { sessions.findById(competing.sessionId)?.allocationId != null }
        val competingId = requireNotNull(sessions.findById(competing.sessionId)?.allocationId)
        awaitProjection { grants.findById(competingId)?.state?.name == "Requested" }
        assertThrows<CompletionException> {
            send(offer.copy(sessionId = competing.sessionId, allocationId = competingId, grant = reservation()))
        }
        send(RejectStreamAllocationCommand(competingId,competing.sessionId,AllocationRejectionReason.NO_CAPACITY))
<% } else { -%>
        send(GrantStreamAllocationCommand(grant,id,worker,1,"test",until))
<% } -%>
        assertThrows<CompletionException> { send(ActivateStreamAllocationCommand(grant,id,worker,2)) }
        send(ActivateStreamAllocationCommand(grant,id,worker,1))
        send(RenewStreamLeaseCommand(grant,id,worker,1,1,until.plusMinutes(1)))
        assertThrows<CompletionException> { send(RenewStreamLeaseCommand(grant,id,worker,1,1,until.plusMinutes(2))) }
        assertThrows<CompletionException> { send(ExpireStreamAllocationCommand(grant,id,worker,1,2)) }
<% } -%>
        send(ConfirmSessionReadyCommand(id,2,grant<% if (supervised) { %>,identity(1)<% } %>))
        val other = Metadata.from(mapOf("userId" to UUID.randomUUID().toString()))
        assertThrows<CompletionException> { gateway.send(StartStreamingSessionCommand(id,3),other).resultMessage.join() }
        owner(StartStreamingSessionCommand(id,3))
<% if (supervised) { -%>
        val start = ConfirmStreamingSessionStartedCommand(id,4,identity(1),evidence)
        assertThrows<CompletionException> { send(start.copy(execution = identity(1).copy(workerId = UUID.randomUUID()))) }
        assertThrows<CompletionException> { send(start.copy(execution = identity(1).copy(allocationEpoch = 2))) }
        assertThrows<CompletionException> { send(start.copy(evidence = evidence.copy(actualModelVersion = "old"))) }
        assertThrows<CompletionException> { send(start.copy(evidence = evidence.copy(routeDigest = "wrong"))) }
        assertThrows<CompletionException> {
            send(FailStreamingSessionCommand(id,4,StreamingFailureReason.PROVIDER_FAILURE,null))
        }
        assertThrows<CompletionException> {
            send(FailStreamingSessionCommand(id,4,StreamingFailureReason.PROVIDER_FAILURE,identity(1).copy(workerId = UUID.randomUUID())))
        }
<% if (managed) { -%>
        val view = registry.watch(caller,id)
        check(view.refresh() && view.current(id)?.session?.controlRevision == 4L)
<% } -%>
        send(start)
<% if (managed) { -%>
        check(view.refresh() && view.current(id)?.session?.execution == identity(1))
        check(inspection.revision(caller,id,3)?.transition == StreamTransition.StreamingSessionReady)
        check(requireNotNull(inspection.revision(caller,id,4)).evidence == null)
        val started = requireNotNull(inspection.revision(caller,id,5))
        check(started.execution == identity(1) && started.evidence == evidence)
        check(inspection.revision(caller,id,6) == null)
<% } -%>
<% } else { -%>
        send(ConfirmStreamingSessionStartedCommand(id,4))
<% } -%>
<% if (allocations) { -%>
        val end = LocalDateTime.now(ZoneOffset.UTC)
        val cp = StreamCheckpoint(1,12,10,9,end<% if (supervised) { %>,null<% } %>)
        send(RecordStreamCheckpointCommand(grant,id,worker,1,cp))
        val window = StreamMetricsWindow(1,requireNotNull(sessions.findById(id)?.createdAt),end,
            12,10,9,2,1,0,0,1,20,40,null,0,end,end<% if (managed) { %>,1<% } %>)
        send(RecordStreamingMetricsCommand(grant,id,worker,1,window))
<% if (managed) { -%>
        val later = LocalDateTime.now(ZoneOffset.UTC)
        assertThrows<CompletionException> {
            send(RecordStreamCheckpointCommand(grant,id,worker,1,cp.copy(checkpointAt = later)))
        }
        assertThrows<CompletionException> {
            send(RecordStreamingMetricsCommand(grant,id,worker,1,window.copy(windowStartedAt = end,windowEndedAt = later)))
        }
<% } -%>
        assertThrows<CompletionException> { send(RecordStreamingMetricsCommand(grant,id,worker,1,window)) }
        awaitProjection { grants.findById(grant)?.checkpoint?.lastDeliveredSequence == 9L &&
            grants.findById(grant)?.leaseRevision == 2L && metrics.findById(grant)?.metrics?.inputFrames == 12L }
<% } -%>
        owner(PauseStreamingSessionCommand(id,5))
        send(ConfirmStreamingSessionPausedCommand(id,6<% if (supervised) { %>,identity(1)<% } %>))
        owner(ResumeStreamingSessionCommand(id,7))
        send(ConfirmStreamingSessionResumedCommand(id,8<% if (supervised) { %>,identity(2),evidence<% } %>))
        awaitSession("Running",9,2)
<% if (managed) { -%>
        awaitProjection { view.current(id) == null }
        check(view.refresh() && view.current(id)?.session?.execution == identity(2))
        registry.invalidate(id)
        check(view.current(id) == null)
        view.close()
        check(!view.refresh())
        check(inspection.revision(caller,id,5) == started)
<% } -%>
<% if (allocations) { -%>
        assertThrows<CompletionException> { send(RecordStreamCheckpointCommand(grant,id,worker,1,cp.copy(checkpointAt = LocalDateTime.now(ZoneOffset.UTC)))) }
<% } -%>
        send(BeginStreamReconnectionCommand(id,9<% if (supervised) { %>,identity(2)<% } %>))
        send(ConfirmStreamReconnectedCommand(id,10<% if (supervised) { %>,identity(3),evidence<% } %>))
        send(BeginStreamReconnectionCommand(id,11<% if (supervised) { %>,identity(3)<% } %>))
        assertThrows<CompletionException> { send(ConfirmStreamReconnectedCommand(id,10<% if (supervised) { %>,identity(3),evidence<% } %>)) }
        owner(StopStreamingSessionCommand(id,12))
        assertThrows<CompletionException> { send(ConfirmStreamReconnectedCommand(id,12<% if (supervised) { %>,identity(4),evidence<% } %>)) }
        send(ConfirmStreamingSessionStoppedCommand(id,13<% if (supervised) { %>,identity(4)<% } %>))
<% if (allocations) { -%>
        assertThrows<CompletionException> { send(ConfirmSessionReleasedCommand(id,14)) }
        send(ReleaseStreamAllocationCommand(grant,id,worker,1))
        assertThrows<CompletionException> { send(ConfirmSessionReleasedCommand(id,14)) }
        send(ConfirmStreamAllocationReleasedCommand(grant,id,worker,1))
<% } -%>
        send(ConfirmSessionReleasedCommand(id,14))
        awaitSession("Released",15,4)
<% if (managed) { -%>
        val final = requireNotNull(inspection.session(caller,id))
        check(final.latest.transition == StreamTransition.StreamingSessionReleased && final.reconnectCount == 2L)
        check(final.latest.evidence == null && final.latest.execution == null)
        check(final.lastConfirmation?.execution == identity(3) && final.lastConfirmation.controlRevision == 11L)
        check(inspection.request(caller,request.requestId) == created)
<% } -%>
        assertThrows<CompletionException> { owner(StartStreamingSessionCommand(id,15)) }
        val failed = request.copy(sessionId = UUID.randomUUID(),requestId = UUID.randomUUID())
        owner(failed)
        awaitProjection { sessions.findById(failed.sessionId)?.state?.name == "Allocating" }
<% if (allocations) { -%>
        val rejected = requireNotNull(sessions.findById(failed.sessionId)?.allocationId)
        awaitProjection { grants.findById(rejected)?.state?.name == "Requested" }
        send(RejectStreamAllocationCommand(rejected,failed.sessionId,AllocationRejectionReason.NO_CAPACITY))
<% if (supervised) { -%>
        val revoked = request.copy(sessionId = UUID.randomUUID(), requestId = UUID.randomUUID(), streamId = UUID.randomUUID())
        owner(revoked)
        awaitProjection { sessions.findById(revoked.sessionId)?.state?.name == "Allocating" }
        Sources.revoked.add(revoked.streamId)
        sessionTimeouts.scan()
        awaitProjection { sessions.findById(revoked.sessionId)?.failureReason == StreamingFailureReason.AUTHORIZATION_REVOKED }
<% } -%>
        val lost = request.copy(sessionId = UUID.randomUUID(),requestId = UUID.randomUUID())
        owner(lost)
        awaitProjection { sessions.findById(lost.sessionId)?.allocationId != null }
        val orphan = requireNotNull(sessions.findById(lost.sessionId)?.allocationId)
        awaitProjection { grants.findById(orphan)?.state?.name == "Requested" }
        val deadline = LocalDateTime.now(ZoneOffset.UTC).plusNanos(500_000_000)
        send(GrantStreamAllocationCommand(orphan,lost.sessionId,worker,2,"test",<% if (managed) { %>reservation(),<% } %>deadline))
        awaitProjection { LocalDateTime.now(ZoneOffset.UTC) > deadline && grants.findById(orphan)?.leaseRevision == 1L }
        timeouts.scan()
        awaitProjection { sessions.findById(lost.sessionId)?.failureReason == StreamingFailureReason.LEASE_EXPIRED &&
            grants.findById(orphan)?.state?.name == "Expired" }
        assertThrows<CompletionException> { send(ConfirmSessionReleasedCommand(lost.sessionId,3)) }
        send(ReclaimStreamAllocationCommand(orphan,lost.sessionId,worker,2))
        assertThrows<CompletionException> { send(ReclaimStreamAllocationCommand(orphan,lost.sessionId,worker,2)) }
        send(ConfirmSessionReleasedCommand(lost.sessionId,3))
<% if (managed) { -%>
        val failure = requireNotNull(inspection.revision(caller,lost.sessionId,3))
        check(failure.transition == StreamTransition.StreamingSessionFailed)
        check(failure.failure == StreamingFailureReason.LEASE_EXPIRED && failure.evidence == null)
        val released = requireNotNull(inspection.session(caller,lost.sessionId))
        check(released.latest.failure == null && released.failureReason == failure.failure)
        check(released.lastConfirmation == null)
<% } -%>
<% } else { -%>
        send(FailStreamingSessionCommand(failed.sessionId,2,StreamingFailureReason.ALLOCATION_REJECTED))
<% } -%>
<% if (managed) { -%>
        sessionTimeouts.scan()
<% } else { -%>
        send(ConfirmSessionReleasedCommand(failed.sessionId,3))
<% } -%>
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
<% if (supervised) { -%>
        val pending = request.copy(sessionId = UUID.randomUUID(),requestId = UUID.randomUUID())
        owner(pending)
        awaitProjection { sessions.findById(pending.sessionId)?.allocationId != null }
        val waiting = requireNotNull(sessions.findById(pending.sessionId)?.allocationId)
        awaitProjection { grants.findById(waiting)?.state?.name == "Requested" }
        awaitProjection {
            sessionTimeouts.scan()
            sessions.findById(pending.sessionId)?.state?.name == "Released"
        }
        check(sessions.findById(pending.sessionId)?.failureReason == StreamingFailureReason.ALLOCATION_TIMEOUT)
        check(grants.findById(waiting)?.state?.name == "Rejected")
<% } -%>
        val three = revision(3)
        send(three)
        awaitState(three,"Draft")
<% if (managed) { -%>
        val pinned = request.copy(sessionId = UUID.randomUUID(),requestId = UUID.randomUUID())
        owner(pinned)
        awaitProjection { sessions.findById(pinned.sessionId)?.state?.name == "Allocating" }
        assertThrows<CompletionException> { send(SwitchStreamingBindingCommand(two.bindingId,one.bindingId)) }
        send(SwitchStreamingBindingCommand(two.bindingId,three.bindingId))
        awaitState(two,"Retired")
        awaitState(three,"Active")
        check(sessions.findById(pinned.sessionId)?.bindingId == two.bindingId)
        assertThrows<CompletionException> { send(SwitchStreamingBindingCommand(two.bindingId,three.bindingId)) }
        send(RevokeStreamingBindingCommand(two.bindingId))
        awaitState(two,"Revoked")
        sessionTimeouts.scan()
        awaitProjection { sessions.findById(pinned.sessionId)?.failureReason == StreamingFailureReason.BINDING_REVOKED }
        val fresh = request.copy(sessionId = UUID.randomUUID(),requestId = UUID.randomUUID())
        owner(fresh)
        awaitProjection { sessions.findById(fresh.sessionId)?.bindingId == three.bindingId }
        val four = revision(4)
        send(four)
        awaitState(four,"Draft")
        send(RetireModelServiceRevisionCommand(s.serviceRevisionId))
        assertThrows<CompletionException> { send(SwitchStreamingBindingCommand(three.bindingId,four.bindingId)) }
        send(RetireStreamingBindingCommand(three.bindingId))
        awaitState(three,"Retired")
        assertThrows<CompletionException> { send(ActivateStreamingBindingCommand(four.bindingId)) }
<% } else { -%>
        send(RetireModelServiceRevisionCommand(s.serviceRevisionId))
        send(DisableStreamingBindingCommand(two.bindingId))
        assertThrows<CompletionException> { send(ActivateStreamingBindingCommand(three.bindingId)) }
<% } -%>
    }
}
