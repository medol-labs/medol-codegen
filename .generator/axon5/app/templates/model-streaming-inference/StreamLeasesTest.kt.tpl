package <%= rootPackage %>.modelstreaminginference.runtime

import <%= rootPackage %>.modelstreaminginference.domain.states.StreamingInferenceSessionStateEnum
import <%= rootPackage %>.modelstreaminginference.domain.types.*
import <%= rootPackage %>.modelstreaminginference.streamallocation.StreamAllocationState
import <%= rootPackage %>.modelstreaminginference.streaminginferencesession.StreamingInferenceSessionState
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.assertThrows
import java.time.LocalDateTime
import java.time.ZoneOffset

class StreamLeasesTest {
    private val time = LocalDateTime.now(ZoneOffset.UTC).minusSeconds(10)
    private val session = StreamingInferenceSessionState().apply {
        currentState = StreamingInferenceSessionStateEnum.Running
        createdAt = time.minusSeconds(60)
        streamEpoch = 1
        maxInFlightFrames = 2
        streamPolicy = StreamPolicy(15,1,80,150,StreamBackpressurePolicy.LATEST_ONLY,<% if (supervised) { %>StreamRecoveryMode.RESTART,StreamTimeoutPolicy(30,30,30,30,30,30,10)<% if (managed) { %>,StreamResourceRequirement("gpu","test",2),0,10,5<% } %><% } else { %>30,10<% } %>)
    }
    private val lease = StreamAllocationState().apply { leaseExpiresAt = time.plusMinutes(2) }

    @Test fun expiredLeasesCannotBeRevived() {
        assertThrows<IllegalArgumentException> { StreamLeaseRules.renew(session,lease,time) }
        lease.leaseExpiresAt = time
        StreamLeaseRules.expired(lease)
        assertThrows<IllegalArgumentException> { StreamLeaseRules.renew(session,lease,time.plusMinutes(1)) }
        assertThrows<IllegalArgumentException> { StreamLeaseRules.live(lease) }
    }

    @Test fun checkpointOrderIsScopedToInputEpoch() {
        val cp = StreamCheckpoint(1,30,25,20,time<% if (supervised) { %>,null<% } %>)
        StreamLeaseRules.checkpoint(session,lease,cp)
        lease.checkpoint = cp
        val later = cp.copy(checkpointAt = time.plusSeconds(1))
        for (bad in listOf(cp,later.copy(lastAcceptedSequence = 24),later.copy(lastDeliveredSequence = 19),
                later.copy(lastDeliveredSequence = 26),later.copy(streamEpoch = 2))) {
            assertThrows<IllegalArgumentException> { StreamLeaseRules.checkpoint(session,lease,bad) }
        }
        session.streamEpoch = 2
        StreamLeaseRules.checkpoint(session,lease,StreamCheckpoint(2,3,2,1,time.plusSeconds(2)<% if (supervised) { %>,null<% } %>))
    }

    @Test fun monitoringRequiresOrderedBoundedWindows() {
        val window = StreamMetricsWindow(1,time.minusSeconds(5),time,100,90,80,10,2,1,1,2,5,10,null,0,time,null<% if (managed) { %>,0<% } %>)
        StreamLeaseRules.metrics(session,lease,window)
        for (bad in listOf(window.copy(windowStartedAt = time),window.copy(rejectedResults = -1),
                window.copy(inferenceP50Ms = 11),window.copy(queueDepth = 2),window.copy(inFlightFrames = 3),
                window.copy(streamEpoch = 2),window.copy(lastFrameAt = time.plusSeconds(1)))) {
            assertThrows<IllegalArgumentException> { StreamLeaseRules.metrics(session,lease,bad) }
        }
        lease.metrics = window
        assertThrows<IllegalArgumentException> { StreamLeaseRules.metrics(session,lease,window) }
        StreamLeaseRules.metrics(session,lease,window.copy(windowStartedAt = time,windowEndedAt = time.plusSeconds(5)))
    }
}
