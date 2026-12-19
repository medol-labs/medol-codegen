package <%= rootPackage %>.modelstreaminginference.runtime

import <%= rootPackage %>.modelstreaminginference.domain.types.*
import <%= rootPackage %>.modelstreaminginference.domain.states.StreamingInferenceSessionStateEnum.*
import <%= rootPackage %>.modelstreaminginference.events.*
import <%= rootPackage %>.modelstreaminginference.streaminginferencesession.StreamingInferenceSessionState
import org.junit.jupiter.api.Assertions.*
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.assertThrows
import java.time.LocalDateTime
import java.time.ZoneOffset
import java.util.UUID

class StreamSupervisionTest {
    private val now = LocalDateTime.now(ZoneOffset.UTC)
    private val caller = UUID.randomUUID()
    private val id = UUID.randomUUID()
    private val grant = UUID.randomUUID()
    private val worker = UUID.randomUUID()
    private val identity = StreamExecutionIdentity(grant,worker,7,2)
    private val proof = StreamExecutionEvidence("v1","schema","route",true,null)
    private var source = StreamSourceIdentity(UUID.randomUUID(),1,UUID.randomUUID())
    private val sources = listOf(StreamingSourceAuthorizer { _,_,_,_ -> source })
    private val rules = StreamSupervision(sources,emptyList())
    private val policy = StreamPolicy(15,1,80,150,StreamBackpressurePolicy.BLOCK,
        StreamRecoveryMode.RESTART,StreamTimeoutPolicy(11,12,13,14,15,16,17)<% if (managed) { %>,StreamResourceRequirement("gpu","test",2),0,10,5<% } %>)
    private val session = StreamingInferenceSessionState().apply {
        sessionId = id
        bindingId = id
        callerScope = caller
        capabilityId = UUID.randomUUID()
        streamId = source.streamId
        sourceIdentity = source
        inputFormat = "image"
        allocationId = grant
        streamEpoch = 2
        controlRevision = 5
        streamPolicy = policy
        currentState = Running
        stateEnteredAt = now
        modelVersion = "v1"
        schemaDigest = "schema"
        routeDigest = "route"
        warmupRequired = true
    }
    private val lease = SessionLease()
        .evolve(StreamAllocationRequestedEvent(grant,<% if (managed) { %>id,policy.resources,<% } %>id,caller))
        .evolve(StreamAllocationGrantedEvent(grant,id,caller,worker,7,"pool",<% if (managed) { %>StreamResourceGrant(id,id,"gpu",2),<% } %>now.plusMinutes(2),1))
        .evolve(StreamAllocationActivatedEvent(grant,id,caller,worker,7))

    @Test fun deadlinesAreInclusiveAndStateSpecific() {
        for ((state,seconds) in mapOf(Created to 11L, Allocating to 11L, Ready to 12L, Starting to 13L,
            Pausing to 13L, Resuming to 13L, Stopping to 13L, Paused to 14L, Running to 16L, Reconnecting to 17L)) {
            session.currentState = state
            val deadline = now.plusSeconds(seconds)
            assertNull(rules.timeout(session,lease,deadline.minusNanos(1)))
            assertNotNull(rules.timeout(session,lease,deadline))
        }
        session.currentState = Stopped
        assertNull(rules.timeout(session,lease,now.plusDays(1)))
    }

    @Test fun checkOwnershipAndSourceOnEveryDelivery() {
        rules.requireDelivery(session,lease,identity,caller<% if (managed) { %>,StreamingCatalog()<% } %>)
        for (bad in listOf(identity.copy(workerId = id),identity.copy(allocationEpoch = 6),
                identity.copy(allocationId = id),identity.copy(streamEpoch = 1))) {
            assertThrows<IllegalArgumentException> { rules.requireDelivery(session,lease,bad,caller<% if (managed) { %>,StreamingCatalog()<% } %>) }
        }
        assertThrows<IllegalArgumentException> { rules.requireDelivery(session,lease,identity,id<% if (managed) { %>,StreamingCatalog()<% } %>) }
        source = source.copy(sourceRevision = 2)
        assertThrows<IllegalArgumentException> { rules.requireDelivery(session,lease,identity,caller<% if (managed) { %>,StreamingCatalog()<% } %>) }
        assertThrows<IllegalArgumentException> { rules.check(session,lease,identity,null,"BeginStreamReconnection") }
        rules.check(session,lease,identity,null,"ConfirmStreamingSessionStopped")
    }

    @Test fun verifyWarmupSchemaAndRestoredState() {
        fun confirm(p: StreamExecutionEvidence, supervisor: StreamSupervision = rules) =
            supervisor.check(session,lease,identity,p,"ConfirmStreamReconnected")
        session.currentState = Reconnecting
        confirm(proof)
        assertThrows<IllegalArgumentException> { confirm(proof.copy(warmupCompleted = false)) }
        assertThrows<IllegalArgumentException> { confirm(proof.copy(actualSchemaDigest = "wrong")) }
        session.streamPolicy = policy.copy(recoveryMode = StreamRecoveryMode.RESUME)
        val restored = proof.copy(restoredStateDigest = "digest")
        assertThrows<IllegalArgumentException> { confirm(restored) }
        val cp = StreamRecoveryCheckpoint("key","digest","v1",1,10)
        lease.evolve(StreamCheckpointRecordedEvent(grant,id,caller,worker,7,StreamCheckpoint(1,10,10,9,now,cp)<% if (managed) { %>,now<% } %>))
        assertThrows<IllegalArgumentException> { confirm(restored) }
        val verified = StreamSupervision(sources,listOf(StreamRestorationVerifier { sid, who, saved ->
            sid == id && who == identity && saved == cp
        }))
        assertThrows<IllegalArgumentException> { confirm(proof,verified) }
        confirm(restored,verified)
        verified.check(session,lease,identity,restored,"ConfirmStreamingSessionResumed")
        assertThrows<IllegalArgumentException> {
            verified.check(session,lease,identity,proof,"ConfirmStreamingSessionResumed")
        }
    }

<% if (managed) { -%>
    @Test fun reservationsAreExclusiveUntilConfirmedCleanup() {
        val capacity = StreamCapacity()
        val ticket = StreamResourceGrant(id,UUID.randomUUID(),"gpu",2)
        val next = ticket.copy(reservationId = UUID.randomUUID())
        capacity.evolve(StreamAllocationGrantedEvent(grant,id,caller,worker,7,"test",ticket,now.minusSeconds(1),1))
        assertThrows<IllegalArgumentException> { capacity.check(ticket,2) }
        assertThrows<IllegalArgumentException> { capacity.check(next,1) }
        capacity.check(next.copy(capacityScope = UUID.randomUUID()),1)
        capacity.evolve(StreamAllocationReclaimedEvent(grant,id,caller,worker,7))
        capacity.check(next,1)
    }

    @Test fun transientTelemetryDoesNotAdvanceDurableProgress() {
        val samples = mutableListOf<Long>()
        val telemetry = StreamTelemetry(listOf(StreamTelemetrySink { _,_,latency,_ -> samples.add(latency) }))
        telemetry.sample(session,lease,StreamingCatalog(),identity,12,0)
        assertThrows<IllegalArgumentException> {
            telemetry.sample(session,lease,StreamingCatalog(),identity.copy(streamEpoch = 1),14,0)
        }
        assertEquals(listOf(12L),samples)
        assertNull(lease.activity)
        assertNull(lease.recovery)
    }

    @Test fun tolerateOnlyDeclaredGaps() {
        session.allowsFrameSkipping = true
        session.continuity = StreamContinuityRequirement.GAP_TOLERANT
        session.streamPolicy = policy.copy(maxGapFrames = 2)
        assertTrue(StreamContinuity.accepts(session,2))
        assertFalse(StreamContinuity.accepts(session,3))
        session.continuity = StreamContinuityRequirement.INDEPENDENT
        assertTrue(StreamContinuity.accepts(session,100))
        session.continuity = StreamContinuityRequirement.CONTIGUOUS
        assertTrue(StreamContinuity.accepts(session,0))
        assertFalse(StreamContinuity.accepts(session,1))
        val resources = StreamResources(rules,emptyList(),object : <%= rootPackage %>.modelstreaminginference.failstreamingsession.FailStreamingSessionDecision {})
        val window = StreamMetricsWindow(2,now.minusSeconds(1),now,10,9,9,1,0,0,0,0,null,null,null,0,now,now,1)
        val failed = resources.checkContinuity(session,window).single() as StreamingSessionFailedEvent
        assertEquals(StreamingFailureReason.CONTINUITY_LOST,failed.failureReason)
    }
<% } -%>
    @Test fun disconnectCannotSilentlyRestart() {
        fun outcome(mode: StreamRecoveryMode): StreamingFailureReason {
            session.streamPolicy = policy.copy(recoveryMode = mode)
            return (rules.reconnect(session,lease,emptyList()).single() as StreamingSessionFailedEvent).failureReason
        }
        assertEquals(StreamingFailureReason.SOURCE_DISCONNECTED,outcome(StreamRecoveryMode.FAIL))
        assertEquals(StreamingFailureReason.RECOVERY_FAILED,outcome(StreamRecoveryMode.RESUME))
    }
}
