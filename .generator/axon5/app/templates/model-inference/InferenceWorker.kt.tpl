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
import com.fasterxml.jackson.databind.JsonNode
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
import java.time.Duration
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

<% if (serviceClasses) { -%>
internal data class ObservationCadence(val initialMs: Long, val maxMs: Long) {
    init { require(initialMs in 1..maxMs && maxMs <= 86400000L) { "Invalid inference observation interval" } }

    fun delay(step: Int, remainingMs: Long, uncertain: Boolean): Long {
        if (remainingMs <= 0) return 30000L
        val interval = (initialMs shl step.coerceIn(0, 30)).coerceAtMost(maxMs)
        val target = if (uncertain) maxMs else interval
        return minOf(target, remainingMs)
    }
}

// Only an authenticated provider adapter should call this port. A hint never
// carries output or determines a terminal state. Always query the pinned provider.
@Component
class InferenceObservationHints(private val gateway: CommandGateway, private val queue: InferenceQueue) {
    fun request(providerKey: String, taskId: UUID, attemptId: UUID, executionId: String?, sequence: Long): Boolean {
        if (providerKey.isBlank() || sequence < 0) return false
        val s = (gateway.send(InspectInference(taskId)).resultMessage.join().payload() as InferenceSnapshot).state
        if (s.taskId != taskId || s.attemptId != attemptId || s.providerKey != providerKey ||
            s.executionMode?.name != "ASYNC" || s.currentState?.name !in setOf("Submitting", "SubmitUnknown", "Running") ||
            (s.executionId != null && s.executionId != executionId)) return false
        return queue.requestObservation(taskId, attemptId, sequence)
    }
}
<% } -%>

@Component
@org.springframework.boot.autoconfigure.condition.ConditionalOnExpression("\${medol.inference.worker-enabled:\${spring.flyway.enabled:true}}")
class InferenceWorker(private val queue: InferenceQueue, private val gateway: CommandGateway,
                      private val providers: List<InferenceProvider>,
                      @Value("\${medol.inference.poll-ms:1000}") private val pollMs: Long,
                      @Value("\${medol.inference.execution.submit:default}") private val submit: String,
                      @Value("\${medol.inference.execution.control:default}") private val control: String,
<% if (serviceClasses) { -%>
                      @Value("\${medol.inference.execution.batch:}") batch: String,
                      @Value("\${medol.inference.execution.interactive:}") interactive: String,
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
    private val batchCadence = ObservationCadence(batchInitial, batchMax)
    private val interactiveCadence = ObservationCadence(interactiveInitial, interactiveMax)
    private val batchProfile = batch.ifBlank { submit }
    private val interactiveProfile = interactive.ifBlank { submit }
    private val batchLimits = InferenceLimits(batchRate, batchCapacity)
    private val interactiveLimits = InferenceLimits(interactiveRate, interactiveCapacity)

    override fun lanes() = listOf(
        lane(interactiveProfile, InferenceLane.INTERACTIVE, INTERACTIVE_SIGNAL, interactiveLimits),
        lane(batchProfile, InferenceLane.BATCH, BATCH_SIGNAL, batchLimits),
        lane(control, InferenceLane.CONTROL, CONTROL_SIGNAL, InferenceLimits())
    )

    private fun lane(profile: String, group: InferenceLane, signal: String, limits: InferenceLimits) =
        ExecutionLane(setOf(signal), profile, pollMs, { queue.claim(lane = group, limits = limits) },
            { process(it, limits) }, { w, ex ->
                log.warn("Inference work deferred task={} attempt={} lane={} error={}", w.task, w.attempt, group, ex.javaClass.simpleName)
                queue.defer(w)
            }, nextDueMs = if (group == InferenceLane.CONTROL) queue::nextObservationMs else null)

    private fun observeLater(w: InferenceWork, s: InferenceTaskState, uncertain: Boolean = false) {
        val cadence = if (s.serviceClass?.name == "INTERACTIVE") interactiveCadence else batchCadence
        val remaining = Duration.between(inferenceNow(), requireNotNull(s.deadline)).toMillis()
        val delay = if (s.executionMode?.name == "ASYNC") cadence.delay(w.observationStep, remaining, uncertain)
            else if (remaining <= 0) 30000L else if (uncertain) 10000L else 5000L
        queue.observeLater(w, delay)
    }

<% } else { -%>
    override fun lanes() = if (submit == control) {
        listOf(lane(submit, InferenceLane.ALL, SUBMIT_SIGNAL, CONTROL_SIGNAL))
    } else {
        listOf(lane(submit, InferenceLane.SUBMIT, SUBMIT_SIGNAL),
               lane(control, InferenceLane.CONTROL, CONTROL_SIGNAL))
    }

    private fun lane(profile: String, group: InferenceLane, vararg signals: String) =
        ExecutionLane(signals.toSet(), profile, pollMs, { queue.claim(lane = group) }, ::process, { w, ex ->
            log.warn("Inference work deferred task={} attempt={} error={}", w.task, w.attempt, ex.javaClass.simpleName)
            queue.defer(w)
        })

<% } -%>
    private fun send(c: Any) { gateway.send(c).resultMessage.join() }

    private fun process(w: InferenceWork<% if (serviceClasses) { %>, limits: InferenceLimits<% } %>) {
        val snapshot = gateway.send(InspectInference(w.task)).resultMessage.join().payload() as InferenceSnapshot
        val s = snapshot.state
        val phase = s.currentState?.name
        if (s.attemptId != w.attempt || phase !in setOf("Submitting","SubmitUnknown","Running","Cancelling","CancelUnknown"))
            return queue.release(w, "done")

        val action = when {
            w.action == "submit" && phase == "Submitting" -> "submit"
            w.action == "cancel" && phase == "Cancelling" -> "cancel"
            else -> "observe"
        }
<% if (serviceClasses) { -%>
        if (action == "submit" && w.serviceClass != s.serviceClass)
            return queue.reroute(w, requireNotNull(s.serviceClass))
<% } -%>
        if (phase == "Cancelling" && w.action !in setOf("cancel", "cancelling")) {
            // Wait for the cancellation queue event before changing phase.
            return queue.defer(w)
        }
        if (action == "observe" && w.receipt == null && phase in setOf("Submitting", "Cancelling")) {
            unknown(w, phase)
            return <% if (serviceClasses) { %>observeLater(w, s, uncertain = true)<% } else { %>queue.release(w, "observe", 5000)<% } %>
        }
        // A saved completion wins over a later cancellation. A prior progress
        // acknowledgement must not consume the cancellation request.
        val saved = w.receipt?.let { InferenceJson.parse(it) }
        val receipt = if (saved != null && (action != "cancel" ||
                saved.path("status").asText() in setOf("completed", "failed"))) saved else {
            val key = requireNotNull(s.providerKey)
            val provider = <% if (integrated) { %>if (s.modelRoute != null) providers.filterIsInstance<IntegratedInferenceProvider>().singleOrNull() else <% } %>providers.singleOrNull { it.supports(key) }
            val remaining = Duration.between(inferenceNow(), requireNotNull(s.deadline)).seconds
            if (action == "submit" && (provider == null || remaining < 0)) {
                send(FailInferenceCommand(w.task, w.attempt, if (provider == null) "PROVIDER_CONFIGURATION" else "DEADLINE", true, inferenceNow()))
                return queue.release(w, "done")
            }
            requireNotNull(provider)
            val timeout = minOf(remaining.coerceAtLeast(1).takeIf { action == "submit" } ?: 30L, 3600L)
            val call = InferenceCall(w.task, w.attempt, key, requireNotNull(s.operation), requireNotNull(s.modelVersion),
                requireNotNull(s.executionMode).name, s.executionId, timeout, InferenceJson.parse(requireNotNull(s.inputJson))<% if (integrated) { %>, s.modelRoute, snapshot.directory<% } %>)
<% if (integrated) { -%>
            // Detect unavailable configuration before recording a potentially sent submission.
            if (action == "submit" && provider is IntegratedInferenceProvider) {
                try {
                    provider.verify(call)
                } catch (_: Exception) {
                    send(FailInferenceCommand(w.task, w.attempt, "MODEL_ROUTE_CONFIGURATION", true, inferenceNow()))
                    return queue.release(w, "done")
                }
            }
<% } -%>
            if (!queue.begin(w, timeout<% if (serviceClasses) { %>, limits<% } %>)) return
            val reply = try {
                when (action) {
                    "submit" -> provider.submit(call)
                    "cancel" -> provider.cancel(call)
                    else -> provider.observe(call)
                }
            } catch (ex: Exception) {
                log.warn("Inference {} unresolved attempt={} error={}", action, w.attempt, ex.javaClass.simpleName)
                unknown(w, phase)
                return <% if (serviceClasses) { %>observeLater(w, s, uncertain = true)<% } else { %>queue.release(w, "observe", 10000)<% } %>
            }
            if (!queue.save(w, reply.toString())) return
            reply
        }
<% if (serviceClasses) { -%>
        val execution = receipt.path("executionId").asText("")
        if ((receipt.has("taskId") && receipt.path("taskId").asText() != w.task.toString()) ||
            (receipt.has("attemptId") && receipt.path("attemptId").asText() != w.attempt.toString()) ||
            (s.executionId != null && execution.isNotBlank() && execution != s.executionId)) {
            unknown(w, phase)
            return observeLater(w, s, uncertain = true)
        }
        if (applyReceipt(w, snapshot, receipt)) queue.release(w, "done")
        else observeLater(w, s, uncertain = receipt.path("status").asText() !in setOf("accepted", "running"))
<% } else { -%>
        val done = applyReceipt(w, snapshot, receipt)
        queue.release(w, if (done) "done" else "observe", if (inferenceNow().isAfter(s.deadline)) 30000 else 5000)
<% } -%>
    }

    private fun unknown(w: InferenceWork, phase: String?) {
        when (phase) {
            "Submitting" -> send(MarkSubmissionUnknownCommand(w.task, w.attempt, "UNRESOLVED"))
            "Cancelling" -> send(MarkCancellationUnknownCommand(w.task, w.attempt, "UNRESOLVED"))
        }
    }

    private fun applyReceipt(w: InferenceWork, snapshot: InferenceSnapshot, r: JsonNode): Boolean {
        val s = snapshot.state
        val phase = s.currentState?.name
        val id = r.path("executionId").asText("")
<% if (!serviceClasses) { -%>
        if (s.executionId != null && id.isNotBlank() && id != s.executionId) return false
<% } -%>
        when (r.path("status").asText()) {
            "completed" -> {
                val valid = r.has("output") && r.path("actualVersion").asText() == s.modelVersion &&
                    InferenceJson.matches(requireNotNull(snapshot.outputSchema), r["output"])
                if (!valid) {
                    send(FailInferenceCommand(w.task, w.attempt, "INVALID_RESULT", false, inferenceNow()))
                } else {
                    val json = r["output"].toString()
                    send(CompleteInferenceCommand(w.task, w.attempt, json, InferenceJson.digest(json),
                        requireNotNull(s.modelVersion), inferenceNow()))
                }
                return true
            }
            "failed" -> {
                send(FailInferenceCommand(w.task, w.attempt, r.path("reasonCode").asText("PROVIDER_FAILED").take(100),
                    r.path("retryable").asBoolean(false), inferenceNow()))
                return true
            }
            "cancelled" -> if (phase in setOf("Cancelling","CancelUnknown")) {
                send(ConfirmCancellationCommand(w.task, w.attempt, inferenceNow()))
                return true
            }
            "denied" -> if (phase in setOf("Cancelling","CancelUnknown"))
                send(RecordCancellationDeniedCommand(w.task, w.attempt, "CANCELLATION_DENIED"))
            "accepted", "running" -> {
                if (phase in setOf("Submitting","SubmitUnknown") && id.isNotBlank())
                    send(RecordAcceptanceCommand(w.task, w.attempt, id))
                else if (phase == "Running") {
                    val p = r.path("progressPercent")
                    if (p.isInt && p.intValue() in 0..100 && p.intValue() > (s.progressPercent ?: -1))
                        send(RecordInferenceProgressCommand(w.task, w.attempt, p.intValue(), inferenceNow()))
                } else unknown(w, phase)
            }
            else -> unknown(w, phase)
        }
        return false
    }
}
