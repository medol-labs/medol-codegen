package tech.medo.sequencing

import org.axonframework.common.configuration.ComponentBuilder
import org.axonframework.common.configuration.Configuration
import org.axonframework.extension.spring.config.EventProcessorDefinition
import org.axonframework.extension.spring.config.EventProcessorDefinition.EventHandlerDescriptor
import org.axonframework.extension.spring.config.ProcessorModuleFactory
import org.axonframework.extension.springboot.autoconfig.EventProcessingAutoConfiguration
import org.axonframework.messaging.eventhandling.processing.streaming.pooled.PooledStreamingEventProcessorModule
import org.axonframework.messaging.eventhandling.processing.streaming.token.store.TokenStore
import org.junit.jupiter.api.Assertions.*
import org.junit.jupiter.api.Test
import org.mockito.Mockito.*
import org.springframework.boot.autoconfigure.AutoConfigurations
import org.springframework.boot.test.context.runner.ApplicationContextRunner
import org.springframework.test.util.ReflectionTestUtils
import tech.medo.orders.progress.OrderProgressReadModelProjector
import tech.medo.orders.progress.ProbeProjector
import tech.medo.orders.progress.SerialProgressReadModelProjector
import tech.medo.shared.infrastructure.configuration.*
import tech.medo.shared.infrastructure.configuration.AxonSequencingGuard.Status
import tech.medo.shared.infrastructure.sequencing.EventSequencing

class SequencingGuardTest {
    private val name = "readmodel-order-progress"
    private val base = ApplicationContextRunner()
        .withConfiguration(AutoConfigurations.of(EventProcessingAutoConfiguration::class.java))
        .withUserConfiguration(AxonSequencingConfiguration::class.java)
    private val runner = base.withBean(EventProcessorDefinition::class.java, {
        EventProcessorDefinition.pooledStreamingMatching(name).notCustomized()
    })

    private fun bean(type: Class<*> = OrderProgressReadModelProjector::class.java): EventHandlerDescriptor {
        val descriptor = mock(EventHandlerDescriptor::class.java)
        doReturn(type).`when`(descriptor).beanType()
        doReturn(type.name).`when`(descriptor).beanName()
        doReturn(ComponentBuilder<Any> { error("unexpected resolution") }).`when`(descriptor).component()
        return descriptor
    }

    // Exercise the actual Axon 5.1.1 builder including Spring and ordered extensions without starting consumers.
    private fun configure(factory: ProcessorModuleFactory) {
        val modules = factory.buildProcessorModules(setOf(bean(), bean(SerialProgressReadModelProjector::class.java)))
        for (module in modules) {
            val builder = ReflectionTestUtils.getField(module, "customizedProcessorConfigurationBuilder") as ComponentBuilder<*>
            val config = mock(Configuration::class.java) { invocation ->
                val type = invocation.arguments.firstOrNull() as? Class<*>
                if (invocation.method.name == "getOptionalComponent" && type != null &&
                    type.simpleName in setOf("StreamableEventSource", "TokenStore", "UnitOfWorkFactory")) {
                    java.util.Optional.of(mock(type))
                } else RETURNS_DEFAULTS.answer(invocation)
            }
            builder.build(config)
        }
    }

    @Test fun strictRegistrationAndPropagation() {
        runner.withPropertyValues("medol.axon.sequencing.mode=VERIFY").run { ctx ->
            configure(ctx.getBean(ProcessorModuleFactory::class.java))
            val entry = ctx.getBean(AxonSequencingGuard::class.java).snapshot().single { it.namespace == name }
            assertEquals(Status.VERIFIED, entry.status)
            assertEquals(EventSequencing.Mode.LEGACY, entry.effective)
            assertTrue(entry.propagating)
            assertEquals(entry.expected, entry.actual)
        }
    }

    @Test fun clusterAcceptsGuardedStoreForActualRegisteredProcessor() {
        val guarded = RegisteredTokenStore(mock(TokenStore::class.java), mock(AxonNodeLifecycle::class.java))
        runner.withPropertyValues("medol.axon.cluster.enabled=true").withBean(
            PooledStreamingEventProcessorModule.Customization::class.java, {
                PooledStreamingEventProcessorModule.Customization { _, config -> config.tokenStore(guarded) }
            }
        ).run { ctx ->
            configure(ctx.getBean(ProcessorModuleFactory::class.java))
            val settings = AxonNodeSettings(true, "test", "orders", "node")
            val contracts = AxonConsumptionContracts.freeze(settings, setOf(name),
                ctx.getBean(AxonSequencingGuard::class.java).snapshot())
            assertEquals("LEGACY", contracts.policies.getValue(name).mode)
            assertNotEquals(EventSequencing.groups.getValue(name).digest, contracts.policies.getValue(name).digest)
        }
    }

    @Test fun clusterRejectsUnguardedStore() {
        runner.withPropertyValues("medol.axon.cluster.enabled=true").run { ctx ->
            val factory = ctx.getBean(ProcessorModuleFactory::class.java)
            val failure = assertThrows(IllegalStateException::class.java) { configure(factory) }
            assertTrue(failure.message.orEmpty().contains("RegisteredTokenStore"))
        }
    }

    @Test fun swallowingExtensionFailsLastCheck() {
        runner.withBean(PooledStreamingEventProcessorModule.Customization::class.java, {
            PooledStreamingEventProcessorModule.Customization { _, config -> config.errorHandler { } }
        }).run { ctx ->
            val factory = ctx.getBean(ProcessorModuleFactory::class.java)
            val failure = assertThrows(IllegalStateException::class.java) { configure(factory) }
            assertTrue(failure.message.orEmpty().contains("PropagatingErrorHandler"), failure.message)
        }
    }

    @Test fun noActivationByFlagOrAnnotation() {
        for (key in listOf("mode=KEYED", "enabled=true", "mode=SERIAL", "mode=ACTIVE")) {
            runner.withPropertyValues("medol.axon.sequencing.$key").run { assertNotNull(it.startupFailure) }
        }
        runner.run { ctx ->
            val factory = ctx.getBean(ProcessorModuleFactory::class.java)
            val failure = assertThrows(IllegalStateException::class.java) {
                factory.buildProcessorModules(setOf(bean(ProbeProjector::class.java)))
            }
            assertTrue(failure.message.orEmpty().contains("activation blocked"))
        }
    }

    @Test fun selectorOverridesNamespaceAndRunsOnce() {
        var calls = 0
        base.withBean(EventProcessorDefinition::class.java, {
            EventProcessorDefinition.pooledStreaming("redirected").assigningHandlers {
                calls++
                true
            }.notCustomized()
        }).withPropertyValues("medol.axon.sequencing.mode=VERIFY").run { ctx ->
            val factory = ctx.getBean(ProcessorModuleFactory::class.java)
            val failure = assertThrows(IllegalStateException::class.java) { factory.buildProcessorModules(setOf(bean())) }
            assertTrue(failure.message.orEmpty().contains("redirected=UNKNOWN"))
            assertEquals(1, calls)
        }
    }

    @Test fun fallbackNamespaceAndDuplicateFactory() {
        base.run { ctx ->
            configure(ctx.getBean(ProcessorModuleFactory::class.java))
            assertEquals(Status.VERIFIED, ctx.getBean(AxonSequencingGuard::class.java).snapshot().single { it.namespace == name }.status)
        }
        base.withBean("otherFactory", ProcessorModuleFactory::class.java, { ProcessorModuleFactory { emptySet() } })
            .run { ctx ->
                assertTrue(ctx.startupFailure?.message.orEmpty().contains("single guarded"))
            }
    }

    @Test fun plansRequireClusterAndCompleteMethodCoverage() {
        val plan = "a".repeat(64)
        for (options in listOf(
            listOf("mode=BOUND"), listOf("plans.$name=$plan"), listOf("mode=BOUND","plans.$name=$plan")
        )) {
            runner.withPropertyValues(*options.map { "medol.axon.sequencing.$it" }.toTypedArray())
                .run { assertNotNull(it.startupFailure) }
        }
        val settings = AxonSequencingSettings(AxonSequencingSettings.Mode.BOUND, mapOf(name to plan))
        for (plans in listOf(mapOf("unknown" to plan), mapOf(name to "bad"))) {
            assertThrows(IllegalArgumentException::class.java) { AxonSequencingGuard(settings.copy(plans = plans), true) }
        }
        val guard = AxonSequencingGuard(settings, true)
        assertThrows(IllegalStateException::class.java) { guard.verify(emptyMap()) }
        assertThrows(IllegalStateException::class.java) { guard.verify(mapOf(bean() to name, bean() to "unexpected")) }
        guard.verify(mapOf(bean() to name))
        val registration = guard.snapshot().single { it.namespace == name }
        assertFalse(registration.bound)
        assertThrows(IllegalStateException::class.java) {
            AxonConsumptionContracts.freeze(AxonNodeSettings(true,"lab","orders","missing"), setOf(name),
                listOf(registration.copy(propagating = true)))
        }
    }

    class LocalHandler {
        @org.axonframework.messaging.eventhandling.annotation.EventHandler
        fun receive(event: String) = Unit
    }

    @Test fun legacyExtensionChecksExactSignatureAndCannotOverrideGeneratedGroups() {
        val handler = AxonLegacyGroup.Handler(LocalHandler::class.java, "receive", String::class.java)
        val group = AxonLegacyGroup("local", handler)
        val settings = AxonSequencingSettings(AxonSequencingSettings.Mode.VERIFY)
        val guard = AxonSequencingGuard(settings, extensions = listOf(group))
        val generated = mapOf(bean() to name, bean(SerialProgressReadModelProjector::class.java) to "readmodel-serial-progress")
        val local = bean(LocalHandler::class.java)
        guard.verify(generated + (local to "local"))
        val entry = guard.snapshot().single { it.namespace == "local" }
        assertEquals(Status.VERIFIED, entry.status)
        assertEquals(EventSequencing.Mode.LEGACY, entry.effective)
        assertThrows(IllegalStateException::class.java) { guard.verify(generated) }
        assertThrows(IllegalStateException::class.java) { guard.verify(generated + (local to "wrong")) }
        val wrong = AxonLegacyGroup("local", handler.copy(method = "changed"))
        assertThrows(IllegalStateException::class.java) {
            AxonSequencingGuard(settings, extensions = listOf(wrong)).verify(generated + (local to "local"))
        }
        assertThrows(IllegalArgumentException::class.java) { AxonLegacyGroup("local", handler, handler) }
        assertThrows(IllegalArgumentException::class.java) { AxonSequencingGuard(settings, extensions = listOf(group, group)) }
        assertThrows(IllegalArgumentException::class.java) {
            AxonSequencingGuard(settings, extensions = listOf(AxonLegacyGroup(name, handler)))
        }
    }

    @Test fun registrationDrift() {
        for (mode in listOf(AxonSequencingSettings.Mode.LEGACY, AxonSequencingSettings.Mode.VERIFY)) {
            val guard = AxonSequencingGuard(AxonSequencingSettings(mode))
            for ((routes, status) in listOf(
                emptyMap<EventHandlerDescriptor, String>() to Status.MISSING,
                mapOf(bean() to name, bean() to name) to Status.MISMATCH,
                mapOf(bean(String::class.java) to name) to Status.MISMATCH,
                mapOf(bean() to name, bean() to "unknown") to Status.UNKNOWN
            )) {
                if (mode == AxonSequencingSettings.Mode.VERIFY) {
                    assertThrows(IllegalStateException::class.java) { guard.verify(routes) }
                } else guard.verify(routes)
                assertTrue(guard.snapshot().any { it.status == status })
            }
        }
    }
}
