package <%= rootPackage %>.shared.infrastructure.configuration

import com.fasterxml.jackson.databind.ObjectMapper
import java.security.MessageDigest
import java.util.Optional
import org.axonframework.messaging.core.annotation.HandlerEnhancerDefinition
import org.axonframework.messaging.core.annotation.MessageHandlingMember
import org.axonframework.messaging.core.annotation.WrappedMessageHandlingMember
import org.axonframework.messaging.eventhandling.EventHandlingComponent
import org.axonframework.messaging.eventhandling.processing.streaming.pooled.PooledStreamingEventProcessorConfiguration
import org.axonframework.messaging.eventhandling.processing.streaming.segmenting.SequenceOverridingEventHandlingComponent
import org.axonframework.messaging.eventhandling.EventMessage
import org.axonframework.messaging.eventhandling.annotation.MethodSequencingPolicyEventHandlerDefinition
import java.util.HexFormat
import java.util.IdentityHashMap
import java.util.concurrent.ConcurrentHashMap
import org.axonframework.common.annotation.AnnotationUtils
import org.axonframework.extension.spring.BeanDefinitionUtils
import org.axonframework.extension.spring.config.DefaultProcessorModuleFactory
import org.axonframework.extension.spring.config.EventProcessorDefinition
import org.axonframework.extension.spring.config.EventProcessorDefinition.EventHandlerDescriptor
import org.axonframework.extension.spring.config.EventProcessorSettings
import org.axonframework.extension.spring.config.ProcessorModuleFactory
import org.axonframework.messaging.core.annotation.Namespace
import org.axonframework.messaging.core.annotation.SequencingPolicy
import org.axonframework.messaging.eventhandling.annotation.EventHandler
import org.axonframework.messaging.eventhandling.processing.errorhandling.PropagatingErrorHandler
import org.axonframework.messaging.eventhandling.processing.streaming.pooled.PooledStreamingEventProcessorModule
import org.slf4j.LoggerFactory
import org.springframework.beans.factory.ListableBeanFactory
import org.springframework.boot.context.properties.ConfigurationProperties
import org.springframework.boot.context.properties.EnableConfigurationProperties
import org.springframework.context.annotation.Bean
import org.springframework.context.annotation.Configuration
import org.springframework.context.annotation.Primary
import org.springframework.util.ClassUtils
import org.springframework.util.ReflectionUtils
import <%= rootPackage %>.shared.infrastructure.sequencing.EventSequencing

@ConfigurationProperties(prefix = "medol.axon.sequencing", ignoreUnknownFields = false)
data class AxonSequencingSettings(
    val mode: Mode = Mode.LEGACY, val plans: Map<String, String> = emptyMap()
) {
    enum class Mode { LEGACY, VERIFY, BOUND }

    init {
        require((mode == Mode.BOUND) == plans.isNotEmpty()) { "BOUND requires explicit per-group sequencing plans" }
    }
}

/** Supply exactly the attributes consumed by Axon's native method enhancer.
 * No process-global policy or per-event configuration lookup. */
class AxonMethodBindings internal constructor(
    plans: Map<String, String>, expected: Map<String, List<String>>
) : HandlerEnhancerDefinition {
    private val native = MethodSequencingPolicyEventHandlerDefinition()
    private val installed = ConcurrentHashMap.newKeySet<String>()
    private val selected = buildMap {
        for ((name, plan) in plans) {
            require(plan.matches(Regex("[0-9a-f]{64}"))) { "Invalid sequencing plan for $name" }
            val group = requireNotNull(EventSequencing.groups[name]) { "Unknown sequencing group $name" }
            val policy = requireNotNull(group.policy) { "No mapped policy for $name" }
            val methods = expected.getValue(name)
            require(methods.isNotEmpty() && group.digest != null && group.candidate != EventSequencing.Mode.LEGACY)
            for (method in methods) require(put(method, policy) == null) { "Ambiguous sequencing method $method" }
        }
    }

    internal fun selected(method: String) = method in selected
    internal fun complete(methods: List<String>) = methods.isNotEmpty() && installed.containsAll(methods)

    override fun <T : Any> wrapHandler(original: MessageHandlingMember<T>): MessageHandlingMember<T> {
        if (selected.isEmpty() || !original.canHandleMessageType(EventMessage::class.java)) return original
        val method = original.unwrap(java.lang.reflect.Method::class.java).orElse(null) ?: return original
        val key = "${method.declaringClass.name}#${method.name}(${method.parameterTypes.firstOrNull()?.name})"
        val policy = selected[key] ?: return original
        check(original.attribute<Any>("SequencingPolicy.type").isEmpty &&
            original.attribute<Any>("SequencingPolicy.parameters").isEmpty) { "Conflicting sequencing policy for $key" }
        val attributes = object : WrappedMessageHandlingMember<T>(original) {
            @Suppress("UNCHECKED_CAST")
            override fun <R : Any> attribute(name: String): Optional<R> = when (name) {
                "SequencingPolicy.type" -> Optional.of(policy) as Optional<R>
                "SequencingPolicy.parameters" -> Optional.of(emptyArray<String>()) as Optional<R>
                else -> super.attribute(name)
            }
        }
        val bound = native.wrapHandler(attributes)
        check(bound !== attributes) { "Axon did not bind $key" }
        installed.add(key)
        return bound
    }
}

/** Declare the complete signatures of a hand-written LEGACY processor.
 * Keep declarations independent from discovery so missing handlers are detectable. */
class AxonLegacyGroup(val namespace: String, vararg handlers: Handler) {
    data class Handler(val type: Class<*>, val method: String, val payload: Class<*>)
    val methods = handlers.map { "${it.type.name}#${it.method}(${it.payload.name})" }.sorted()

    init {
        require(namespace.isNotBlank() && namespace == namespace.trim() && handlers.isNotEmpty() &&
            handlers.all { it.method.isNotBlank() } && methods.distinct().size == methods.size) {
            "Invalid LEGACY handler declarations for $namespace"
        }
    }
}

class AxonSequencingGuard(
    private val settings: AxonSequencingSettings, private val clustered: Boolean = false,
    extensions: List<AxonLegacyGroup> = emptyList()
) {
    enum class Status { VERIFIED, MISSING, MISMATCH, RESERVED, UNMAPPED, UNKNOWN }
    data class Registration(
        val namespace: String, val status: Status, val expected: List<String>, val actual: List<String>,
        val propagating: Boolean,
        val candidate: EventSequencing.Mode? = EventSequencing.groups[namespace]?.candidate,
        val candidateDigest: String? = EventSequencing.groups[namespace]?.digest,
        val effective: EventSequencing.Mode = EventSequencing.Mode.LEGACY,
        val plan: String? = null, val bound: Boolean = false
    )

    private val log = LoggerFactory.getLogger(javaClass)
    private val checked = ConcurrentHashMap.newKeySet<String>()
    @Volatile private var registrations = emptyList<Registration>()
    internal val plans = settings.plans.toMap()
    init { require(plans.isEmpty() || clustered) { "Sequencing plans require cluster admission" } }
    private val routed = ConcurrentHashMap<String, MutableSet<String>>()

    internal val expected = run {
        val bytes = checkNotNull(javaClass.getResourceAsStream("/medol/axon-sequencing.json")) {
            "Missing Axon sequencing catalog"
        }.use { it.readBytes() }
        check(HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(bytes)) == EventSequencing.catalogHash) {
            "Axon sequencing catalog does not match compiled deployment ${EventSequencing.deployment}"
        }
        val generated = ObjectMapper().readTree(bytes)["groups"].associate { group ->
            group["namespace"].asText() to group["methods"].map {
                it["handlerClass"].asText() + "#" + it["method"].asText() + "(" + it["eventClass"].asText() + ")"
            }.sorted()
        }
        buildMap {
            putAll(generated)
            for (extension in extensions) {
                require(put(extension.namespace, extension.methods) == null) {
                    "Duplicate Axon namespace ${extension.namespace}"
                }
            }
        }
    }

    internal val bindings = AxonMethodBindings(plans, expected)

    private val multiComponent = plans.keys.associateWith { name ->
        expected.getValue(name).map { it.substringBefore('#') }.distinct().size
    }.filterValues { it > 1 }
    private val sharedPolicies = multiComponent.keys.associateWith { name ->
        requireNotNull(EventSequencing.groups.getValue(name).policy).getDeclaredConstructor().newInstance()
    }

    fun snapshot() = registrations.map { entry ->
        val count = multiComponent[entry.namespace]
        val complete = count == null || routed[entry.namespace]?.size == count
        entry.copy(propagating = entry.namespace in checked,
            bound = entry.plan != null && complete && bindings.complete(entry.actual))
    }

    // Axon 5.1 collects identifiers from every component, even those without a
    // matching method. A sibling's fallback key would also admit the default segment.
    // Use the same generated extractor on all components in the local processor module.
    internal fun bindComponents(module: PooledStreamingEventProcessorModule) {
        if (sharedPolicies.isEmpty()) return
        module.componentRegistry { registry ->
            registry.registerDecorator(EventHandlingComponent::class.java, Int.MAX_VALUE) { config, id, component ->
                val name = config.getComponent(PooledStreamingEventProcessorConfiguration::class.java).processorName()
                val policy = sharedPolicies[name] ?: return@registerDecorator component
                val wrapped = SequenceOverridingEventHandlingComponent(policy, component)
                val ids = routed.computeIfAbsent(name) { ConcurrentHashMap.newKeySet() }
                check(ids.add(requireNotNull(id))) { "Duplicate Axon component $id in $name" }
                wrapped
            }
        }
    }

    // Append privately after ALL Spring customizations, even those ordered LOWEST_PRECEDENCE.
    internal val finalCheck = PooledStreamingEventProcessorModule.Customization { _, processor ->
        val name = processor.processorName()
        check(processor.errorHandler() === PropagatingErrorHandler.INSTANCE) {
            "Axon processor $name requires PropagatingErrorHandler to prevent Token advancement on failure"
        }
        check(!clustered || processor.tokenStore() is RegisteredTokenStore) {
            "Axon processor $name requires RegisteredTokenStore for cluster admission"
        }
        checked.add(name)
        processor
    }

    internal fun verify(routes: Map<EventHandlerDescriptor, String>) {
        val actual = routes.entries.groupBy({ it.value }, { it.key }).mapValues { (name, beans) ->
            beans.flatMap { bean ->
                val type = bean.beanType()?.let { ClassUtils.getUserClass(it) }
                    ?: return@flatMap listOf("unresolved:" + bean.beanName())
                check(!AnnotationUtils.isAnnotationPresent(type, SequencingPolicy::class.java)) {
                    "Sequencing activation blocked for $name on ${type.name}"
                }
                ReflectionUtils.getUniqueDeclaredMethods(type).filter {
                    !it.isBridge && !it.isSynthetic && AnnotationUtils.isAnnotationPresent(it, EventHandler::class.java)
                }.map {
                    check(!AnnotationUtils.isAnnotationPresent(it, SequencingPolicy::class.java)) {
                        "Sequencing activation blocked for $name on ${type.name}#${it.name}"
                    }
                    "${type.name}#${it.name}(${it.parameterTypes.firstOrNull()?.name})"
                }.ifEmpty { listOf("unresolved:" + type.name) }
            }.sorted()
        }
        registrations = (expected.keys + actual.keys).sorted().map { name ->
            val group = EventSequencing.groups[name]
            val planned = expected[name].orEmpty()
            val methods = actual[name].orEmpty()
            val status = when {
                name !in expected -> Status.UNKNOWN
                planned.isEmpty() && methods.isEmpty() -> Status.RESERVED
                planned.isEmpty() -> Status.UNKNOWN
                methods.isEmpty() -> Status.MISSING
                methods != planned -> Status.MISMATCH
                else -> Status.VERIFIED
            }
            val plan = plans[name]
            check(plan != null || methods.none(bindings::selected)) { "Bound method rerouted to $name" }
            check(plan == null || status == Status.VERIFIED) { "Cannot bind $name with registration $status" }
            Registration(name, status, planned, methods, false,
                effective = if (plan == null) EventSequencing.Mode.LEGACY else requireNotNull(group).candidate,
                plan = plan)
        }
        log.info("Axon sequencing deployment={} mode={} plannedGroups={} registrations={}",
            EventSequencing.deployment, settings.mode, plans.size, registrations.groupingBy { it.status }.eachCount())
        val drift = registrations.filter { it.status in setOf(Status.MISSING, Status.MISMATCH, Status.UNKNOWN) }
        if (drift.isNotEmpty()) {
            val detail = drift.joinToString { "${it.namespace}=${it.status}" }
            check(settings.mode != AxonSequencingSettings.Mode.VERIFY) { "Axon registration drift $detail" }
            log.warn("Axon registration drift {}", detail)
        }
    }
}

@Configuration(proxyBeanMethods = false)
@EnableConfigurationProperties(AxonSequencingSettings::class)
class AxonSequencingConfiguration {
    @Bean
    fun axonSequencingGuard(settings: AxonSequencingSettings, environment: org.springframework.core.env.Environment,
                            extensions: List<AxonLegacyGroup>) =
        AxonSequencingGuard(settings, environment.getProperty("medol.axon.cluster.enabled", Boolean::class.java, false), extensions)

    @Bean
    fun axonMethodBindings(guard: AxonSequencingGuard): AxonMethodBindings = guard.bindings

    @Bean
    @Primary
    fun guardedProcessorModuleFactory(
        beans: ListableBeanFactory,
        definitions: List<EventProcessorDefinition>, settings: EventProcessorSettings.MapWrapper,
        extensions: List<PooledStreamingEventProcessorModule.Customization>, guard: AxonSequencingGuard
    ): ProcessorModuleFactory {
        val factories = beans.getBeanNamesForType(ProcessorModuleFactory::class.java, true, false)
        check(factories.size == 1) { "Expected a single guarded Axon ProcessorModuleFactory, found ${factories.toList()}" }
        return ProcessorModuleFactory { descriptors ->
            // Observe Axon's selector decisions once. Do not instantiate handlers for inspection.
            val routes = IdentityHashMap<EventHandlerDescriptor, String>()
            val observed = definitions.map { definition ->
                object : EventProcessorDefinition by definition {
                    override fun matchesSelector(handler: EventHandlerDescriptor) =
                        definition.matchesSelector(handler).also { if (it) routes[handler] = definition.name() }
                }
            }
            val modules = DefaultProcessorModuleFactory(observed, settings.settings(), extensions + guard.finalCheck)
                .buildProcessorModules(descriptors)
            descriptors.forEach { handler ->
                routes.computeIfAbsent(handler) {
                    handler.beanType()?.let { type ->
                        AnnotationUtils.findAnnotationAttributesOnType(type, Namespace::class.java) {
                            !(it["namespace"] as? String).isNullOrEmpty()
                        }.map { it["namespace"] as String }.orElse(null)
                    } ?: BeanDefinitionUtils.extractPackageName(handler.beanDefinition())
                }
            }
            check(modules.size == routes.values.toSet().size && modules.all { it is PooledStreamingEventProcessorModule }) {
                "Expected one guarded pooled streaming processor per registered Axon namespace"
            }
            guard.verify(routes)
            modules.forEach { guard.bindComponents(it as PooledStreamingEventProcessorModule) }
            modules
        }
    }
}
