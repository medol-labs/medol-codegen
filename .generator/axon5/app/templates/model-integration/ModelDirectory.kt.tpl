package <%= rootPackage %>.modelintegration.runtime

import <%= rootPackage %>.modelintegration.events.*
import <%= rootPackage %>.modelintegration.domain.types.*
import <%= rootPackage %>.modelintegration.definemodelservicerevision.*
import <%= rootPackage %>.modelintegration.defineremotemodelrevision.*
import <%= rootPackage %>.modelintegration.checkmodelservicehealth.*
import com.fasterxml.jackson.databind.MapperFeature
import com.fasterxml.jackson.databind.json.JsonMapper
import org.axonframework.eventsourcing.annotation.EventSourcingHandler
import org.axonframework.eventsourcing.annotation.reflection.EntityCreator
import org.axonframework.extension.spring.stereotype.EventSourced
import org.springframework.stereotype.Component
import java.security.MessageDigest
import java.time.LocalDateTime
import java.time.ZoneOffset
import java.util.HexFormat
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
    val endpoints: Map<ModelAction, ModelEndpoint>, val adapter: ModelServiceAdapter
) {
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
    private val canonical = JsonMapper.builder().enable(MapperFeature.SORT_PROPERTIES_ALPHABETICALLY).build()
    private fun digest(vararg values: Any?) = HexFormat.of().formatHex(
        MessageDigest.getInstance("SHA-256").digest(canonical.writeValueAsBytes(values)))

    private fun config(s: ModelServiceRevisionDefinedEvent) = with(s) {
        digest(serviceRevisionId, serviceKey, serviceRevision, serviceName, adapterKey, baseUrl,
            credentialRef, endpoints.sortedBy { it.action.name }<% if (streamTypes) { %>,
            *listOfNotNull(streamingTransport).toTypedArray()<% } %>)
    }

    private fun routeDigest(m: RemoteModelRevisionDefinedEvent) = with(m) {
        digest(configDigest, serviceRevisionId, serviceKey, serviceRevision, adapterKey, modelRevisionId,
            modelKey, revision, remoteModelName, modelVersion, supportedActions.sortedBy { it.name },
            supportsLookupByCallId, idempotentSubmit, reportsActualVersion, endpointOverrides.sortedBy { it.action.name }<% if (streamTypes) { %>,
            *listOfNotNull(streamingCapabilities?.canonical()).toTypedArray()<% } %>)
    }

    fun validate(s: ModelServiceRevisionDefinedEvent): ModelServiceAdapter {
        require(config(s) == s.configDigest && s.serviceKey.isNotBlank() && s.serviceName.isNotBlank())
        val adapter = adapters.single { it.key == s.adapterKey }
        transport.validate(s, s.endpoints, adapter)
<% if (streamTypes) { -%>
        transport.validateStreaming(s, adapter)
<% } -%>
        return adapter
    }

    override fun execute(input: DefineModelServiceRevisionInput): DefineModelServiceRevisionResult = with(input) {
        val s = ModelServiceRevisionDefinedEvent(serviceRevisionId, serviceKey, serviceRevision, serviceName,
            adapterKey, baseUrl, credentialRef, endpoints,<% if (streamTypes) { %> streamingTransport,<% } %> "")
        val hash = config(s)
        validate(s.copy(configDigest = hash))
        DefineModelServiceRevisionResult.Succeeded(hash)
    }

    override fun execute(input: DefineRemoteModelRevisionInput): DefineRemoteModelRevisionResult = with(input) {
        val s = directory.service(serviceRevisionId)
        val m = RemoteModelRevisionDefinedEvent(modelRevisionId, modelKey, revision, serviceRevisionId,
            remoteModelName, modelVersion, supportedActions, supportsLookupByCallId, idempotentSubmit,
            reportsActualVersion, endpointOverrides,<% if (streamTypes) { %> streamingCapabilities,<% } %> s.serviceKey, s.serviceRevision, s.adapterKey, s.configDigest, "")
        val hash = routeDigest(m)
        checked(s, m.copy(routeDigest = hash))
        DefineRemoteModelRevisionResult.Succeeded(s.serviceKey, s.serviceRevision, s.adapterKey, s.configDigest, hash)
    }

    internal fun checked(s: ModelServiceRevisionDefinedEvent, m: RemoteModelRevisionDefinedEvent): ModelRoute {
        val adapter = validate(s)
        require(s.configDigest == m.configDigest && s.adapterKey == m.adapterKey && s.serviceRevision == m.serviceRevision &&
            s.serviceKey == m.serviceKey && routeDigest(m) == m.routeDigest)
        require(m.modelKey.isNotBlank() && m.remoteModelName.isNotBlank() && m.modelVersion.isNotBlank())
        transport.validate(s, m.endpointOverrides, adapter)
        val endpoints = (s.endpoints + m.endpointOverrides).associateBy { it.action }
        val actions = m.supportedActions.toSet()
<% if (streamTypes) { -%>
        validateStreamingModel(s, m, endpoints, adapter)
<% } else { -%>
        require(actions.size == m.supportedActions.size && endpoints.keys.containsAll(actions))
        require(ModelAction.INVOKE in actions || ModelAction.SUBMIT in actions)
<% } -%>
        require(!m.idempotentSubmit || ModelAction.SUBMIT in actions)
        require(!m.supportsLookupByCallId || (ModelAction.OBSERVE in actions &&
            !endpoints.getValue(ModelAction.OBSERVE).path.contains("{executionId}")))
        return ModelRoute(s, m, endpoints, adapter)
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
            transport.send(s, endpoint, ModelCall(ModelAction.HEALTH, UUID.randomUUID().toString()), null)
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
