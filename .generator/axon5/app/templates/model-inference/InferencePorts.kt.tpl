package <%= rootPackage %>.modelinference.runtime

import <%= rootPackage %>.modelinference.createinferencetask.*
import <%= rootPackage %>.modelinference.definecapability.*
import <%= rootPackage %>.modelinference.dispatchcancellation.*
import <%= rootPackage %>.modelinference.dispatchinference.*
import <%= rootPackage %>.modelinference.observedueinferences.*
import <%= rootPackage %>.modelinference.retryinference.*
import <%= rootPackage %>.modelinference.startinferenceattempt.*
<% if (serviceClasses) { -%>
import <%= rootPackage %>.modelinference.domain.types.InferenceServiceClass
import <%= rootPackage %>.modelinference.events.BindingActivatedEvent
<% } -%>
import org.springframework.stereotype.Component
import java.time.LocalDateTime
import java.time.ZoneOffset

internal fun inferenceNow(): LocalDateTime = LocalDateTime.now(ZoneOffset.UTC)

<% if (serviceClasses) { -%>
// Called only for a new, validated request. Implementations must verify business
// eligibility on the server, never trust a class supplied in the input document.
fun interface InferenceServiceClassPolicy {
    fun resolve(input: CreateInferenceTaskInput, binding: BindingActivatedEvent): InferenceServiceClass
}

<% } -%>
@Component
class InferencePorts<% if (serviceClasses) { %>(private val policy: InferenceServiceClassPolicy?)<% } %> : DefineCapabilityService, CreateInferenceTaskService,
    StartInferenceAttemptService, RetryInferenceService, DispatchInferenceService,
    DispatchCancellationService, ObserveDueInferencesService {

    override fun execute(input: DefineCapabilityInput): DefineCapabilityResult {
        require(input.operation.isNotBlank() && input.operation == input.operation.trim())
        return DefineCapabilityResult.Succeeded(InferenceJson.contract(input.inputSchema, input.outputSchema))
    }

    override fun execute(input: CreateInferenceTaskInput): CreateInferenceTaskResult {
        val b = input.catalog.resolve(input)
        return CreateInferenceTaskResult.Succeeded(input.caller, InferenceJson.digest(input.inputJson),
            b.bindingId, b.capabilityId, b.schemaDigest, b.revision, b.providerKey, b.modelVersion,
            b.executionMode, b.timeoutSeconds, b.maxAttempts, b.supportsCancellation, inferenceNow()<% if (serviceClasses) { %>,
            serviceClass = policy?.resolve(input, b) ?: InferenceServiceClass.BATCH<% } %>)
    }

    override fun execute(input: StartInferenceAttemptInput): StartInferenceAttemptResult =
        inferenceNow().let { StartInferenceAttemptResult.Succeeded(it, it.plusSeconds(input.timeoutSeconds)) }

    override fun execute(input: RetryInferenceInput): RetryInferenceResult =
        inferenceNow().let { RetryInferenceResult.Succeeded(it, it.plusSeconds(input.timeoutSeconds)) }

    override fun execute(input: DispatchInferenceInput): DispatchInferenceResult =
        DispatchInferenceResult.Succeeded(inferenceNow())

    override fun execute(input: DispatchCancellationInput): DispatchCancellationResult =
        DispatchCancellationResult.Succeeded(inferenceNow())

    override fun execute(input: ObserveDueInferencesInput): ObserveDueInferencesResult =
        ObserveDueInferencesResult.Succeeded(inferenceNow())
}
