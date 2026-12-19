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
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.TimeUnit
import java.util.concurrent.TimeoutException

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
    private val tails = ConcurrentHashMap<UUID, CompletableFuture<Unit>>()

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
        val done = CompletableFuture<Unit>()
        val previous = tails.put(query.allocationId, done)
        // Never block the frame loop or execute a nested command in an Axon commit callback.
        Thread.startVirtualThread {
            try {
                previous?.handle { _, _ -> Unit }?.join()
                commit(command, query)
                done.complete(Unit)
            } catch (failure: Throwable) {
                done.completeExceptionally(failure)
            } finally {
                tails.remove(query.allocationId, done)
            }
        }
        return done
    }

    private fun Throwable.causes() = generateSequence(this) { it.cause }.take(12)

    // An unavailable read is never a negative acknowledgement. Retry only the read,
    // and allow a delayed commit to become visible after a transport timeout.
    private fun inspect(query: ReadStreamProgress, command: Any, failure: Exception?): StreamAllocationState {
        val uncertain = failure?.causes()?.any { it is TimeoutException || it is java.io.IOException } == true
        for (attempt in 0..2) {
            if (attempt > 0) Thread.sleep(25L * attempt)
            val state = try { read(query) } catch (e: Exception) {
                if (attempt == 2 || e.causes().none { it is TimeoutException || it is java.io.IOException }) throw e
                continue
            }
            require(state.currentState == Active && state.allocationId == query.allocationId &&
                state.sessionId == query.sessionId && state.workerId == query.workerId &&
                state.allocationEpoch == query.allocationEpoch)
            StreamLeaseRules.live(state)
            if (!uncertain || attempt == 2 || command !is RecordStreamCheckpointCommand ||
                state.checkpoint == command.checkpoint) return state
        }
        error("Progress unavailable")
    }

    private fun commit(command: Any, query: ReadStreamProgress) {
        repeat(3) { attempt ->
            val failure = try {
                send(command).get(5, TimeUnit.SECONDS)
                null
            } catch (e: InterruptedException) {
                Thread.currentThread().interrupt()
                throw e
            } catch (e: Exception) { e }
            if (failure == null && command !is RecordStreamCheckpointCommand) return
            val state = inspect(query, command, failure)
            when (command) {
                is RecordStreamCheckpointCommand -> {
                    val prior = state.checkpoint
                    val next = command.checkpoint
                    if (prior == next) return
                    if (prior != null) StreamLeaseRules.progress(prior, next)
                }
                is RecordStreamingMetricsCommand -> {
                    if (state.metrics == command.metrics) return
                    state.metrics?.let { require(command.metrics.windowStartedAt >= it.windowEndedAt) }
                }
                is RenewStreamLeaseCommand -> {
                    if (state.leaseRevision == command.expectedLeaseRevision + 1 &&
                        state.leaseExpiresAt == command.leaseExpiresAt) return
                    require(state.leaseRevision == command.expectedLeaseRevision)
                }
            }
            // A timeout or a lost reply is not proof of rejection. Never resubmit it.
            checkNotNull(failure) { "Checkpoint append not confirmed" }
            if (attempt == 2 || failure.causes().none { it is AppendEventsTransactionRejectedException }) throw failure
        }
    }
}
