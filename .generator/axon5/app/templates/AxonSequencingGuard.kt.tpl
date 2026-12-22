package <%= rootPackage %>.shared.infrastructure.configuration

import com.fasterxml.jackson.databind.ObjectMapper
import java.security.MessageDigest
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
data class AxonSequencingSettings(val mode: Mode = Mode.LEGACY) {
    // Activation requires a durable cluster migration decision. Neither mode changes routing.
    enum class Mode { LEGACY, VERIFY }
}

class AxonSequencingGuard(
    private val settings: AxonSequencingSettings, private val clustered: Boolean = false
) {
    enum class Status { VERIFIED, MISSING, MISMATCH, RESERVED, UNMAPPED, UNKNOWN }
    data class Registration(
        val namespace: String, val status: Status, val expected: List<String>, val actual: List<String>,
        val propagating: Boolean,
        val candidate: EventSequencing.Mode? = EventSequencing.groups[namespace]?.candidate,
        val candidateDigest: String? = EventSequencing.groups[namespace]?.digest,
        val effective: EventSequencing.Mode = EventSequencing.Mode.LEGACY
    )

    private val log = LoggerFactory.getLogger(javaClass)
    private val checked = ConcurrentHashMap.newKeySet<String>()
    @Volatile private var registrations = emptyList<Registration>()
    fun snapshot() = registrations.map { it.copy(propagating = it.namespace in checked) }

    internal val expected = run {
        val bytes = checkNotNull(javaClass.getResourceAsStream("/medol/axon-sequencing.json")) {
            "Missing Axon sequencing catalog"
        }.use { it.readBytes() }
        check(HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(bytes)) == EventSequencing.catalogHash) {
            "Axon sequencing catalog does not match compiled deployment ${EventSequencing.deployment}"
        }
        ObjectMapper().readTree(bytes)["groups"].associate { group ->
            group["namespace"].asText() to group["methods"].map {
                it["handlerClass"].asText() + "#" + it["method"].asText() + "(" + it["eventClass"].asText() + ")"
            }.sorted()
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
                group == null -> Status.UNKNOWN
                planned.isEmpty() && methods.isEmpty() -> Status.RESERVED
                group.policy == null -> Status.UNMAPPED
                methods.isEmpty() -> Status.MISSING
                methods != planned -> Status.MISMATCH
                else -> Status.VERIFIED
            }
            Registration(name, status, planned, methods, false)
        }
        log.info("Axon sequencing deployment={} mode={} effective=LEGACY registrations={}",
            EventSequencing.deployment, settings.mode, registrations.groupingBy { it.status }.eachCount())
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
    fun axonSequencingGuard(settings: AxonSequencingSettings, environment: org.springframework.core.env.Environment) =
        AxonSequencingGuard(settings, environment.getProperty("medol.axon.cluster.enabled", Boolean::class.java, false))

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
            modules
        }
    }
}
