package <%= rootPackage %>.modelstreaminginference.runtime

import <%= rootPackage %>.modelstreaminginference.domain.states.StreamAllocationStateEnum.Active
import <%= rootPackage %>.modelstreaminginference.recordstreamcheckpoint.RecordStreamCheckpointCommand
import <%= rootPackage %>.modelstreaminginference.recordstreamingmetrics.RecordStreamingMetricsCommand
import <%= rootPackage %>.modelstreaminginference.renewstreamlease.RenewStreamLeaseCommand
import <%= rootPackage %>.modelstreaminginference.streamallocation.StreamAllocationState
import <%= rootPackage %>.modelstreaminginference.streaminginferencesession.StreamingInferenceSessionState
import org.axonframework.eventsourcing.eventstore.AppendEventsTransactionRejectedException
import org.axonframework.messaging.commandhandling.annotation.Command
import org.axonframework.messaging.commandhandling.annotation.CommandHandler
import org.axonframework.modelling.annotation.InjectEntity
import org.springframework.stereotype.Component
import java.util.UUID
import java.util.concurrent.CompletableFuture
import java.time.ZoneOffset
import tech.medo.ai.runtime.api.StreamOutcome
import tech.medo.ai.runtime.core.streaming.ProgressProof
import tech.medo.ai.runtime.core.streaming.StreamProgressCoordinator

// Read both streams in a fresh unit of work. A projection or a cached delivery window
// cannot confirm an append, especially while another worker is taking ownership.
@Command internal data class ReadStreamProgress(val allocationId: UUID, val sessionId: UUID,
    val workerId: UUID, val allocationEpoch: Long, val streamEpoch: Long?) {
    val catalogKey = "catalog"
}

@Component
internal class StreamProgressReader(private val rules: StreamSupervision) {
    @CommandHandler fun read(c: ReadStreamProgress,
        @InjectEntity(idProperty = "allocationId") a: StreamAllocationState,
        @InjectEntity(idProperty = "sessionId") s: StreamingInferenceSessionState,
        @InjectEntity(idProperty = "sessionId") lease: SessionLease,
        @InjectEntity(idProperty = "catalogKey") catalog: StreamingCatalog): StreamAllocationState {
        require(s.sessionId == c.sessionId && s.allocationId == c.allocationId && s.callerScope == a.callerScope)
        if (c.streamEpoch != null) {
            require(s.streamEpoch == c.streamEpoch && s.execution?.workerId == c.workerId &&
                s.execution?.allocationEpoch == c.allocationEpoch)
            lease.verify(c.allocationId, c.streamEpoch, requireNotNull(s.execution))
        }
        lease.requireActive(c.allocationId)
        catalog.requireAllowed(s.bindingId)
        rules.requireCurrent(s, lease)
        return a
    }
}

// Serialize coarse writes per allocation in this JVM. Cross-node correctness still
// comes from conditional event appends and a fresh command decision on every retry.
internal class StreamProgress(private val send: (Any) -> CompletableFuture<*>,
                              private val read: (ReadStreamProgress) -> StreamAllocationState) {
    private val coordinator = StreamProgressCoordinator { it is AppendEventsTransactionRejectedException }

    fun publish(command: Any): CompletableFuture<*> {
        val query = when (command) {
            is RecordStreamCheckpointCommand -> ReadStreamProgress(command.allocationId, command.sessionId,
                command.workerId, command.allocationEpoch, command.checkpoint.streamEpoch)
            is RecordStreamingMetricsCommand -> ReadStreamProgress(command.allocationId, command.sessionId,
                command.workerId, command.allocationEpoch, command.metrics.streamEpoch)
            is RenewStreamLeaseCommand -> ReadStreamProgress(command.allocationId, command.sessionId,
                command.workerId, command.allocationEpoch, null)
            else -> return send(command)
        }
        val intent = when (command) {
            is RecordStreamCheckpointCommand -> StreamOutcome.Checkpoint(command.checkpoint.runtime())
            is RecordStreamingMetricsCommand -> StreamOutcome.Metrics(command.metrics.runtime())
            is RenewStreamLeaseCommand -> StreamOutcome.Renew(command.expectedLeaseRevision, command.leaseExpiresAt.toInstant(ZoneOffset.UTC))
            else -> error("Unknown progress command")
        }
        return coordinator.publish(query.allocationId, intent, { send(command) }) {
            val state = read(query)
            require(state.currentState == Active && state.allocationId == query.allocationId &&
                state.sessionId == query.sessionId && state.workerId == query.workerId &&
                state.allocationEpoch == query.allocationEpoch)
            StreamLeaseRules.live(state)
            ProgressProof(state.checkpoint?.runtime(), state.metrics?.runtime(), state.leaseRevision,
                state.leaseExpiresAt?.toInstant(ZoneOffset.UTC))
        }
    }
}
