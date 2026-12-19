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

fun ModelRoute.freezeStreaming(action: ModelAction): ModelStreamingRouteSnapshot = with(model) {
    val t = requireNotNull(service.streamingTransport)
    val c = requireNotNull(streamingCapabilities)
    tech.medo.ai.runtime.core.integration.ExecutionRoutes.streamingAction(model.runtime(), action.runtime())
    ModelStreamingRouteSnapshot(serviceRevisionId, modelRevisionId, routeDigest, modelVersion,
        adapterKey, t.transportProtocol, t.maxConcurrentStreams, c.canonical(), reportsActualVersion, action)
}

// Recovery only. Revalidate current deployment authorization even for retired revisions.
fun ModelRouteResolver.frozen(directory: ModelDirectory, snapshot: ModelStreamingRouteSnapshot): ModelRoute {
    val model = directory.model(snapshot.modelRevisionId, false)
    val route = checked(directory.service(model.serviceRevisionId, false), model)
    require(route.freezeStreaming(snapshot.submissionAction) == snapshot) { "Frozen streaming route mismatch" }
    return route
}
