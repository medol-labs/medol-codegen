package <%= rootPackage %>.modelintegration.runtime

import <%= rootPackage %>.modelintegration.domain.types.*
import <%= rootPackage %>.modelintegration.domain.types.ModelAction.*
import <%= rootPackage %>.modelintegration.events.*

// Only versioned adapters can opt in. Model declarations may narrow these capabilities.
data class StreamingAdapterSupport(
    val protocols: Set<ModelTransportProtocol>,
    val inputFormats: Set<String>,
    val outputFormats: Set<String>,
    val repeatedUnary: Boolean = false,
    val cancellation: Boolean = false,
    val resume: Boolean = false,
    val stateful: Boolean = false
)

internal fun ModelStreamingCapabilities.canonical() =
    copy(inputFormats = inputFormats.sorted(), outputFormats = outputFormats.sorted())

internal fun validateStreamingModel(service: ModelServiceRevisionDefinedEvent, model: RemoteModelRevisionDefinedEvent,
                                    endpoints: Map<ModelAction, ModelEndpoint>, adapter: ModelServiceAdapter) {
    val actions = model.supportedActions.toSet()
    require(actions.size == model.supportedActions.size && adapter.actions.containsAll(actions))
    require(endpoints.keys.containsAll(actions - STREAM - WARMUP))
    require(INVOKE in actions || SUBMIT in actions || STREAM in actions)
    val c = model.streamingCapabilities
    if (c == null) {
        require(STREAM !in actions && WARMUP !in actions)
        return
    }
    val t = requireNotNull(service.streamingTransport)
    val support = requireNotNull(adapter.streaming)
    require(c.supportsRepeatedUnary || c.supportsNativeStreaming)
    require(!c.supportsRepeatedUnary || (support.repeatedUnary && INVOKE in actions))
    require(c.supportsNativeStreaming == (STREAM in actions))
    require(STREAM !in actions || t.nativeStreamPath != null)
    require(c.warmupRequired == (WARMUP in actions))
    require(WARMUP !in actions || t.warmupPath != null)
    require(!c.supportsResume || (c.supportsNativeStreaming && support.resume))
    require(!c.supportsCancellation || support.cancellation)
    require(!c.supportsStatefulInference || support.stateful)
    require(c.maxInFlightFrames > 0 && c.maxBatchSize > 0)
    fun formats(values: List<String>, allowed: Set<String>) {
        require(values.isNotEmpty() && values.distinct().size == values.size)
        require(values.all { it.isNotBlank() && it == it.trim() && it in allowed })
    }
    formats(c.inputFormats, support.inputFormats)
    formats(c.outputFormats, support.outputFormats)
}

fun ModelRoute.freezeStreaming(action: ModelAction): ModelStreamingRouteSnapshot = with(model) {
    val t = requireNotNull(service.streamingTransport)
    val c = requireNotNull(streamingCapabilities)
    require(reportsActualVersion && action in supportedActions)
    require((action == INVOKE && c.supportsRepeatedUnary) || (action == STREAM && c.supportsNativeStreaming))
    ModelStreamingRouteSnapshot(serviceRevisionId, modelRevisionId, routeDigest, modelVersion,
        adapterKey, t.transportProtocol, t.maxConcurrentStreams, c.canonical(), reportsActualVersion, action)
}

fun ModelRouteResolver.active(directory: ModelDirectory, snapshot: ModelStreamingRouteSnapshot) {
    require(resolve(directory, snapshot.modelRevisionId).freezeStreaming(snapshot.submissionAction) == snapshot)
}

// Recovery only. Revalidate current deployment authorization even for retired revisions.
fun ModelRouteResolver.frozen(directory: ModelDirectory, snapshot: ModelStreamingRouteSnapshot): ModelRoute {
    val model = directory.model(snapshot.modelRevisionId, false)
    val route = checked(directory.service(model.serviceRevisionId, false), model)
    require(route.freezeStreaming(snapshot.submissionAction) == snapshot) { "Frozen streaming route mismatch" }
    return route
}
