package <%= rootPackage %>.modelintegration.runtime

import <%= rootPackage %>.modelintegration.events.*
import <%= rootPackage %>.modelintegration.domain.types.*
import <%= rootPackage %>.modelintegration.definemodelservicerevision.*
import <%= rootPackage %>.modelintegration.defineremotemodelrevision.*
import <%= rootPackage %>.modelintegration.checkmodelservicehealth.*
import tech.medo.ai.runtime.core.integration.ExecutionRoutes
import org.axonframework.eventsourcing.annotation.EventSourcingHandler
import org.axonframework.eventsourcing.annotation.reflection.EntityCreator
import org.axonframework.extension.spring.stereotype.EventSourced
import org.springframework.stereotype.Component
import java.time.LocalDateTime
import java.time.ZoneOffset
import java.util.UUID

// Resolve from the same consistency boundary as publication and retirement, never from a projection.
@EventSourced(idType = String::class, tagKey = "modelDirectory")
class ModelDirectory @EntityCreator constructor() {
    private val services = mutableMapOf<UUID, ModelServiceRevisionDefinedEvent>()
    private val models = mutableMapOf<UUID, RemoteModelRevisionDefinedEvent>()
    private val publishedServices = mutableSetOf<UUID>()
    private val publishedModels = mutableSetOf<UUID>()

    @EventSourcingHandler fun evolve(e: ModelServiceRevisionDefinedEvent) = apply { services[e.serviceRevisionId] = e }
    @EventSourcingHandler fun evolve(e: ModelServiceRevisionPublishedEvent) = apply { publishedServices.add(e.serviceRevisionId) }
    @EventSourcingHandler fun evolve(e: ModelServiceRevisionRetiredEvent) = apply { publishedServices.remove(e.serviceRevisionId) }
    @EventSourcingHandler fun evolve(e: RemoteModelRevisionDefinedEvent) = apply { models[e.modelRevisionId] = e }
    @EventSourcingHandler fun evolve(e: RemoteModelRevisionPublishedEvent) = apply { publishedModels.add(e.modelRevisionId) }
    @EventSourcingHandler fun evolve(e: RemoteModelRevisionRetiredEvent) = apply { publishedModels.remove(e.modelRevisionId) }

<% if (streaming) { -%>
    internal fun streamSnapshot(route: ModelStreamingRouteSnapshot) = ModelDirectory().also {
        val model = model(route.modelRevisionId, false)
        require(model.serviceRevisionId == route.serviceRevisionId)
        it.services[route.serviceRevisionId] = service(route.serviceRevisionId, false)
        it.models[route.modelRevisionId] = model
        if (route.serviceRevisionId in publishedServices) it.publishedServices.add(route.serviceRevisionId)
        if (route.modelRevisionId in publishedModels) it.publishedModels.add(route.modelRevisionId)
    }

<% } -%>
    fun publishedIds() = publishedModels.toList()
    fun newService(id: UUID) = require(id !in services) { "Service revision ID already used" }
    fun newModel(id: UUID) = require(id !in models) { "Model revision ID already used" }
    fun service(id: UUID, published: Boolean = true): ModelServiceRevisionDefinedEvent {
        require(!published || id in publishedServices) { "Service revision is not published" }
        return requireNotNull(services[id])
    }
    fun model(id: UUID, published: Boolean): RemoteModelRevisionDefinedEvent {
        require(!published || id in publishedModels) { "Model revision is not published" }
        return requireNotNull(models[id])
    }
}

data class ModelRoute(
    val service: ModelServiceRevisionDefinedEvent, val model: RemoteModelRevisionDefinedEvent,
    val adapter: ModelServiceAdapter
) {
    internal val execution = ExecutionRoutes.resolve(service.runtime(), model.runtime(), adapter.runtime())
    val endpoints = execution.endpoints.values.associate { it.action.domain() to it.domain() }

    fun freeze(action: ModelAction): ModelRouteSnapshot = with(model) {
<% if (streamTypes) { -%>
        require(action != ModelAction.STREAM && action != ModelAction.WARMUP)
<% } -%>
        require(action in supportedActions)
        ModelRouteSnapshot(serviceRevisionId, modelRevisionId, routeDigest, modelVersion, adapterKey,
            supportedActions, supportsLookupByCallId, idempotentSubmit, reportsActualVersion, action)
    }
}

@Component
class ModelRouteResolver(private val adapters: List<ModelServiceAdapter>, private val transport: ModelTransport) :
    DefineModelServiceRevisionService, DefineRemoteModelRevisionService, CheckModelServiceHealthService {
    fun validate(s: ModelServiceRevisionDefinedEvent): ModelServiceAdapter {
        val adapter = adapters.single { it.key == s.adapterKey }
        val service = s.runtime()
        ExecutionRoutes.validate(service, adapter.runtime())
        transport.http.authorize(service)
        return adapter
    }

    override fun execute(input: DefineModelServiceRevisionInput): DefineModelServiceRevisionResult = with(input) {
        val s = ModelServiceRevisionDefinedEvent(serviceRevisionId, serviceKey, serviceRevision, serviceName,
            adapterKey, baseUrl, credentialRef, endpoints,<% if (streamTypes) { %> streamingTransport,<% } %> "")
        val hash = ExecutionRoutes.config(s.runtime())
        validate(s.copy(configDigest = hash))
        DefineModelServiceRevisionResult.Succeeded(hash)
    }

    override fun execute(input: DefineRemoteModelRevisionInput): DefineRemoteModelRevisionResult = with(input) {
        val s = directory.service(serviceRevisionId)
        val m = RemoteModelRevisionDefinedEvent(modelRevisionId, modelKey, revision, serviceRevisionId,
            remoteModelName, modelVersion, supportedActions, supportsLookupByCallId, idempotentSubmit,
            reportsActualVersion, endpointOverrides,<% if (streamTypes) { %> streamingCapabilities,<% } %> s.serviceKey, s.serviceRevision, s.adapterKey, s.configDigest, "")
        val hash = ExecutionRoutes.routeDigest(m.runtime())
        checked(s, m.copy(routeDigest = hash))
        DefineRemoteModelRevisionResult.Succeeded(s.serviceKey, s.serviceRevision, s.adapterKey, s.configDigest, hash)
    }

    internal fun checked(s: ModelServiceRevisionDefinedEvent, m: RemoteModelRevisionDefinedEvent): ModelRoute {
        val adapter = adapters.single { it.key == s.adapterKey }
        val route = ModelRoute(s, m, adapter)
        transport.http.authorize(s.runtime())
        return route
    }

    fun resolve(directory: ModelDirectory, id: UUID, publishing: Boolean = false): ModelRoute {
        val m = directory.model(id, !publishing)
        return checked(directory.service(m.serviceRevisionId), m)
    }

<% if (streamTypes) { -%>
    fun active(directory: ModelDirectory, snapshot: ModelStreamingRouteSnapshot) {
        require(resolve(directory, snapshot.modelRevisionId).freezeStreaming(snapshot.submissionAction) == snapshot)
    }

<% } -%>
    fun active(directory: ModelDirectory, snapshot: ModelRouteSnapshot) {
        require(resolve(directory, snapshot.modelRevisionId).freeze(snapshot.submissionAction) == snapshot)
    }

    fun frozen(directory: ModelDirectory, snapshot: ModelRouteSnapshot): ModelRoute {
        val m = directory.model(snapshot.modelRevisionId, false)
        val route = checked(directory.service(m.serviceRevisionId, false), m)
        require(route.freeze(snapshot.submissionAction) == snapshot) { "Frozen model route mismatch" }
        return route
    }

    override fun execute(input: CheckModelServiceHealthInput): CheckModelServiceHealthResult {
        val s = input.directory.service(input.serviceRevisionId)
        val start = System.nanoTime()
        val endpoint = s.endpoints.singleOrNull { it.action == ModelAction.HEALTH }
        val status = if (endpoint == null) ModelHealthStatus.UNKNOWN else try {
            validate(s)
            transport.http.probe(s.runtime(), UUID.randomUUID().toString())
            ModelHealthStatus.HEALTHY
        } catch (_: Exception) { ModelHealthStatus.UNHEALTHY }
        return CheckModelServiceHealthResult.Succeeded(status, LocalDateTime.now(ZoneOffset.UTC),
            (System.nanoTime() - start) / 1000000, when (status) {
                ModelHealthStatus.UNKNOWN -> "NO_HEALTH_ENDPOINT"
                ModelHealthStatus.UNHEALTHY -> "PROBE_FAILED"
                else -> null
            })
    }
}
