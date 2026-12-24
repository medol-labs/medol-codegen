package <%= rootPackage %>.modelinference.runtime

import <%= rootPackage %>.modelinference.inferencetask.InferenceTaskState
import <%= rootPackage %>.modelinference.completeinference.CompleteInferenceCommand
import <%= rootPackage %>.modelinference.failinference.FailInferenceCommand
import <%= rootPackage %>.modelinference.marksubmissionunknown.MarkSubmissionUnknownCommand
import <%= rootPackage %>.modelinference.markcancellationunknown.MarkCancellationUnknownCommand
import <%= rootPackage %>.modelinference.recordacceptance.RecordAcceptanceCommand
import <%= rootPackage %>.modelinference.recordinferenceprogress.RecordInferenceProgressCommand
import <%= rootPackage %>.modelinference.confirmcancellation.ConfirmCancellationCommand
import <%= rootPackage %>.modelinference.recordcancellationdenied.RecordCancellationDeniedCommand
import tech.medo.ai.runtime.api.InferenceAttempt
import tech.medo.ai.runtime.api.InferenceExecutionMode
import tech.medo.ai.runtime.api.InferenceExecutionRequest
import tech.medo.ai.runtime.api.InferenceOutcome
import tech.medo.ai.runtime.api.InferencePhase
import tech.medo.ai.runtime.api.InferenceServiceClass
import tech.medo.ai.runtime.api.Payload
import tech.medo.ai.runtime.api.ResolvedModel
import tech.medo.ai.runtime.api.InferenceSnapshot as AttemptSnapshot
import tech.medo.ai.runtime.core.inference.*
import org.axonframework.messaging.commandhandling.annotation.Command
import org.axonframework.messaging.commandhandling.annotation.CommandHandler
import org.axonframework.messaging.commandhandling.gateway.CommandGateway
import org.axonframework.modelling.annotation.InjectEntity
import org.axonframework.modelling.annotation.TargetEntityId
import org.slf4j.LoggerFactory
import <%= rootPackage %>.shared.infrastructure.execution.ExecutionLane
import <%= rootPackage %>.shared.infrastructure.execution.ExecutionSource
import org.springframework.beans.factory.annotation.Value
import org.springframework.stereotype.Component
import <%= rootPackage %>.shared.infrastructure.configuration.RuntimeObservations
import java.time.ZoneOffset
import java.util.UUID
<% if (integrated) { -%>
import <%= rootPackage %>.modelintegration.runtime.IntegratedInferenceProvider
import <%= rootPackage %>.modelintegration.runtime.ModelDirectory
<% } -%>

@Command
data class InspectInference(@get:TargetEntityId val taskId: UUID) {
    <% if (integrated) { -%>
    val directoryKey get() = "directory"
<% } -%>
    val inferenceCatalogKey: String get() = "catalog"
}

data class InferenceSnapshot(val state: InferenceTaskState, val outputSchema: String?<% if (integrated) { %>, val directory: ModelDirectory<% } %>)

@Component
class InferenceGate {
    @CommandHandler
    fun inspect(command: InspectInference, @InjectEntity(idProperty="taskId") state: InferenceTaskState,
<% if (integrated) { -%>
                @InjectEntity(idProperty="directoryKey") directory: ModelDirectory,
<% } -%>
                @InjectEntity(idProperty="inferenceCatalogKey") catalog: InferenceCatalog) =
        InferenceSnapshot(state, state.taskId?.let { catalog.outputSchema(state) }<% if (integrated) { %>, directory<% } %>)
}

private fun InferenceTaskState.attempt(): AttemptSnapshot? {
    val phase = when (currentState?.name) {
        "Submitting" -> InferencePhase.SUBMITTING
        "SubmitUnknown" -> InferencePhase.SUBMIT_UNKNOWN
        "Running" -> InferencePhase.RUNNING
        "Cancelling" -> InferencePhase.CANCELLING
        "CancelUnknown" -> InferencePhase.CANCEL_UNKNOWN
        else -> return null
    }
    val identity = InferenceAttempt(requireNotNull(callerScope), requireNotNull(taskId), requireNotNull(attemptId))
    val model = ResolvedModel(requireNotNull(bindingId), requireNotNull(providerKey), requireNotNull(operation),
        requireNotNull(modelVersion), requireNotNull(schemaDigest)<% if (integrated) { %>, modelRoute?.routeDigest<% } %>)
    val request = InferenceExecutionRequest(identity, model, InferenceExecutionMode.valueOf(requireNotNull(executionMode).name),
        Payload(requireNotNull(inputJson).toByteArray()), requireNotNull(deadline).toInstant(ZoneOffset.UTC), executionId)
    val tier = <%- serviceClasses ? "InferenceServiceClass.valueOf(requireNotNull(serviceClass).name)" : "InferenceServiceClass.BATCH" %>
    return AttemptSnapshot(request, phase, tier, progressPercent)
}

<% if (serviceClasses) { -%>
// Only an authenticated provider adapter should call this port. A hint never
// carries output or determines a terminal state. Always query the pinned provider.
@Component
class InferenceObservationHints(private val gateway: CommandGateway, private val queue: InferenceQueue) {
    fun request(providerKey: String, taskId: UUID, attemptId: UUID, executionId: String?, sequence: Long): Boolean {
        if (providerKey.isBlank() || sequence < 0) return false
        val s = (gateway.send(InspectInference(taskId)).resultMessage.join().payload() as InferenceSnapshot).state
        if (s.attempt()?.acceptsHint(providerKey, taskId, attemptId, executionId) != true) return false
        return queue.requestObservation(taskId, attemptId, sequence)
    }
}
<% } -%>

@Component
@org.springframework.boot.autoconfigure.condition.ConditionalOnProperty(prefix = "medol.inference", name = ["worker-enabled"], havingValue = "true", matchIfMissing = false)
class InferenceWorker(private val queue: InferenceQueue, private val gateway: CommandGateway,
                      private val providers: List<InferenceProvider>,
                      private val timings: RuntimeObservations,
                      @Value("\${medol.inference.poll-ms:1000}") private val pollMs: Long,
                      @Value("\${medol.inference.execution.submit:default}") private val submit: String,
                      @Value("\${medol.inference.execution.control:default}") private val control: String,
<% if (serviceClasses) { -%>
                      @Value("\${medol.inference.execution.batch:}") batch: String,
                      @Value("\${medol.inference.execution.interactive:}") interactive: String,
                      @Value("\${medol.inference.execution.interactive-batch-size:${ExecutionLane.DEFAULT_BATCH_SIZE}}")
                      private val interactiveBatchSize: Int,
                      @Value("\${medol.inference.limits.batch.per-second:0}") batchRate: Int,
                      @Value("\${medol.inference.limits.batch.max-in-flight:0}") batchCapacity: Int,
                      @Value("\${medol.inference.limits.interactive.per-second:0}") interactiveRate: Int,
                      @Value("\${medol.inference.limits.interactive.max-in-flight:0}") interactiveCapacity: Int,
                      @Value("\${medol.inference.observation.batch.initial-ms:1000}") batchInitial: Long,
                      @Value("\${medol.inference.observation.batch.max-ms:5000}") batchMax: Long,
                      @Value("\${medol.inference.observation.interactive.initial-ms:100}") interactiveInitial: Long,
                      @Value("\${medol.inference.observation.interactive.max-ms:1000}") interactiveMax: Long,
<% } -%>
) : ExecutionSource {
    private val log = LoggerFactory.getLogger(javaClass)

<% if (serviceClasses) { -%>
    init {
        require(interactiveBatchSize > 0) { "medol.inference.execution.interactive-batch-size must be positive" }
        log.info("ModelInference worker enabled interactiveBatchSize={}", interactiveBatchSize)
    }
<% } else { -%>
    init { log.info("ModelInference worker enabled") }
<% } -%>

    private val schedule = InferenceSchedule(submit, control<% if (serviceClasses) { %>,
        InferencePool(batch, InferenceLimits(batchRate, batchCapacity), ObservationCadence(batchInitial, batchMax)),
        InferencePool(interactive, InferenceLimits(interactiveRate, interactiveCapacity), ObservationCadence(interactiveInitial, interactiveMax))<% } %>)
    private fun <T> timed(w: InferenceWork, stage: String, block: () -> T) =
        timings.stage(stage, w.serviceClass.name, w.attempt, block)

    private val observedQueue = object : AttemptQueue by queue {
        override fun begin(w: InferenceWork, timeout: Long, limits: InferenceLimits) =
            timed(w, "admit") { queue.begin(w, timeout, limits) }
        override fun save(w: InferenceWork, receipt: String) =
            timed(w, "receipt") { queue.save(w, receipt) }
        override fun release(w: InferenceWork, action: String, delay: Long) =
            timed(w, "release") { queue.release(w, action, delay) }
        override fun defer(w: InferenceWork) = timed(w, "defer") { queue.defer(w) }
        override fun reroute(w: InferenceWork, tier: InferenceServiceClass) =
            timed(w, "reroute") { queue.reroute(w, tier) }
        override fun observeLater(w: InferenceWork, delayMs: Long) =
            timed(w, "reschedule") { queue.observeLater(w, delayMs) }
    }

    private val engine = InferenceEngine(observedQueue, schedule) { action, attempt, ex ->
        log.warn("Inference {} unresolved attempt={} error={}", action, attempt, ex.javaClass.simpleName)
    }

    override fun lanes() = schedule.lanes().map { spec ->
        ExecutionLane(spec.signals, spec.profile, pollMs,
            { trigger -> timings.claim(spec.lane.name, trigger.name, InferenceWork::attempt) {
                var decision = "ERROR"
                var lockNanos = 0L
                var claimed: InferenceWork? = null
                try {
                    claimed = queue.claim(lane = spec.lane, limits = spec.limits) { outcome, elapsed ->
                        decision = outcome.name
                        lockNanos = elapsed
                    }
                    claimed
                } finally {
                    timings.competition(spec.lane.name, decision, lockNanos, claimed?.attempt,
                        <%= rootPackage %>.shared.infrastructure.execution.ExecutionScan.current())
                }
            } },
            { work ->
                val claimedAt = System.currentTimeMillis()
                timed(work, "process") {
                    val adapter = timed(work, "inspect") { inspect(work, claimedAt) }
                    engine.process(work, spec.limits, adapter)
                }
            },
            { work, ex ->
                log.warn("Inference work deferred task={} attempt={} lane={} error={}",
                    work.task, work.attempt, spec.lane, ex.javaClass.simpleName)
                observedQueue.defer(work)
            }<% if (serviceClasses) { %>,
            batchSize = if (spec.lane == InferenceLane.INTERACTIVE) interactiveBatchSize else ExecutionLane.DEFAULT_BATCH_SIZE,
            nextDueMs = if (spec.lane == InferenceLane.CONTROL) queue::nextObservationMs else null<% } %>)
    }

    private fun inspect(work: InferenceWork, claimedAt: Long): AttemptAdapter? {
        val inspected = gateway.send(InspectInference(work.task)).resultMessage.join().payload() as InferenceSnapshot
        val state = inspected.state.attempt() ?: return null
        if (work.action == "submit" && state.phase == InferencePhase.SUBMITTING &&
            state.request.attempt.attemptId == work.attempt) {
            inspected.state.queuedAt?.let {
                timings.queued(work.serviceClass.name, it.toInstant(ZoneOffset.UTC), claimedAt, work.attempt)
            }
        }
        return object : AttemptAdapter {
            override val snapshot = state
            override val outputSchema = requireNotNull(inspected.outputSchema)
            override fun prepare(action: AttemptAction, timeoutSeconds: Long) =
                timed(work, "prepare") { prepareCall(inspected, snapshot.request, action, timeoutSeconds) }
                    ?.let { call -> PreparedInference { timed(work, "provider." + action.name.lowercase()) { call.invoke() } } }
            override fun record(outcome: InferenceOutcome) =
                timed(work, "record") { recordOutcome(work, snapshot.phase, outcome) }
        }
    }

    private fun prepareCall(inspected: InferenceSnapshot, request: InferenceExecutionRequest,
                            action: AttemptAction, timeout: Long): PreparedInference? {
        val s = inspected.state
        val key = request.model.providerKey
        val provider = <% if (integrated) { %>if (s.modelRoute != null) providers.filterIsInstance<IntegratedInferenceProvider>().singleOrNull()
            else <% } %>providers.singleOrNull { it.supports(key) }
        if (provider == null) return null
        val call = InferenceCall(request.attempt.taskId, request.attempt.attemptId, key,
            request.model.operation, request.model.modelVersion, request.mode.name, request.executionId,
            timeout, InferenceJson.parse(request.input.bytes().decodeToString())<% if (integrated) { %>, s.modelRoute, inspected.directory<% } %>)
<% if (integrated) { -%>
        if (action == AttemptAction.SUBMIT && provider is IntegratedInferenceProvider) {
            try { provider.verify(call) } catch (ex: Exception) { throw InvalidInferenceRoute(ex) }
        }
<% } -%>
        return PreparedInference {
            when (action) {
                AttemptAction.SUBMIT -> provider.submit(call)
                AttemptAction.CANCEL -> provider.cancel(call)
                AttemptAction.OBSERVE -> provider.observe(call)
            }
        }
    }

    private fun recordOutcome(w: InferenceWork, phase: InferencePhase, outcome: InferenceOutcome) {
        val command: Any = when (outcome) {
            is InferenceOutcome.Completed -> {
                val json = outcome.output.bytes().decodeToString()
                CompleteInferenceCommand(w.task, w.attempt, json, InferenceJson.digest(json), outcome.actualVersion, inferenceNow())
            }
            is InferenceOutcome.Failed -> FailInferenceCommand(w.task, w.attempt, outcome.failure.reasonCode,
                outcome.failure.retryable, inferenceNow())
            is InferenceOutcome.Accepted -> RecordAcceptanceCommand(w.task, w.attempt, outcome.executionId)
            is InferenceOutcome.Running -> RecordInferenceProgressCommand(w.task, w.attempt,
                requireNotNull(outcome.progressPercent), inferenceNow())
            InferenceOutcome.Cancelled -> ConfirmCancellationCommand(w.task, w.attempt, inferenceNow())
            InferenceOutcome.CancellationDenied -> RecordCancellationDeniedCommand(w.task, w.attempt, "CANCELLATION_DENIED")
            is InferenceOutcome.Unknown -> when (phase) {
                InferencePhase.SUBMITTING -> MarkSubmissionUnknownCommand(w.task, w.attempt, outcome.failure.reasonCode)
                InferencePhase.CANCELLING -> MarkCancellationUnknownCommand(w.task, w.attempt, outcome.failure.reasonCode)
                else -> error("Unexpected unresolved inference phase")
            }
        }
        gateway.send(command).resultMessage.join()
    }
}
