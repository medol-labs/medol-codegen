package tech.medo.sequencing

import com.fasterxml.jackson.databind.ObjectMapper
import org.axonframework.conversion.jackson2.Jackson2Converter
import org.axonframework.eventsourcing.eventstore.*
import org.axonframework.eventsourcing.eventstore.inmemory.InMemoryEventStorageEngine
import org.axonframework.messaging.core.*
import org.axonframework.messaging.core.annotation.ClasspathParameterResolverFactory
import org.axonframework.messaging.core.unitofwork.SimpleUnitOfWorkFactory
import org.axonframework.messaging.eventhandling.*
import org.axonframework.messaging.eventhandling.annotation.AnnotatedEventHandlingComponent
import org.axonframework.messaging.eventhandling.configuration.EventProcessorConfiguration
import org.axonframework.messaging.eventhandling.conversion.DelegatingEventConverter
import org.axonframework.messaging.eventhandling.processing.errorhandling.PropagatingErrorHandler
import org.axonframework.messaging.eventhandling.processing.streaming.pooled.PooledStreamingEventProcessor
import org.axonframework.messaging.eventhandling.processing.streaming.pooled.PooledStreamingEventProcessorConfiguration
import org.axonframework.messaging.eventhandling.processing.streaming.segmenting.Segment
import org.axonframework.messaging.core.unitofwork.transaction.jpa.JpaTransactionalExecutorProvider
import org.axonframework.messaging.eventhandling.processing.streaming.token.store.jpa.*
import org.hibernate.cfg.Configuration
import org.springframework.orm.jpa.JpaTransactionManager
import org.springframework.orm.jpa.SharedEntityManagerCreator
import org.axonframework.extension.spring.messaging.unitofwork.SpringTransactionManager
import org.axonframework.messaging.core.unitofwork.TransactionalUnitOfWorkFactory
import org.junit.jupiter.api.Test
import tech.medo.infra.umadb.*
import tech.medo.orders.events.OrderRecordedEvent
import tech.medo.orders.progress.OrderProgressReadModelProjectionUpdater
import tech.medo.orders.progress.OrderProgressReadModelProjector
import tech.medo.orders.progress.SerialProgressReadModelProjectionUpdater
import tech.medo.orders.progress.SerialProgressReadModelProjector
import org.axonframework.extension.spring.config.annotation.HandlerDefinitionFactoryBean
import tech.medo.shared.infrastructure.configuration.AxonSequencingGuard
import tech.medo.shared.infrastructure.configuration.AxonSequencingSettings
import java.time.Duration
import java.util.UUID
import java.util.concurrent.*

class SequencingRuntimeTest {
    private val calls = CopyOnWriteArrayList<OrderRecordedEvent>()
    private val errors = CopyOnWriteArrayList<Throwable>()
    private val resolver = org.axonframework.messaging.core.annotation.AnnotationMessageTypeResolver()
    private val type = resolver.resolve(OrderRecordedEvent::class.java).orElseThrow()
    private val handler = OrderProgressReadModelProjector(object : OrderProgressReadModelProjectionUpdater {
        override fun update(event: OrderRecordedEvent, message: EventMessage) {
            check(event.correlation != "reject") { "Rejected by projection updater" }
            calls.add(event)
        }
    })
    private val name = "readmodel-order-progress"
    private val guard = AxonSequencingGuard(
        AxonSequencingSettings(AxonSequencingSettings.Mode.BOUND, mapOf(name to "a".repeat(64))), true)
    private val definition = HandlerDefinitionFactoryBean(emptyList(), listOf(guard.bindings)).apply {
        setBeanClassLoader(handler.javaClass.classLoader)
    }.getObject()
    private val component = AnnotatedEventHandlingComponent(handler,
        ClasspathParameterResolverFactory.forClass(handler.javaClass),
        definition, resolver,
        DelegatingEventConverter(Jackson2Converter(ObjectMapper().findAndRegisterModules())))

    private fun message(payload: Any, metadata: Map<String,String> = emptyMap()) =
        GenericEventMessage(type, payload, metadata)

    @Test fun serialPolicyUsesAConstantAcrossKeys() {
        val serial = "readmodel-serial-progress"
        val binding = AxonSequencingGuard(
            AxonSequencingSettings(AxonSequencingSettings.Mode.BOUND, mapOf(serial to "b".repeat(64))), true)
        val projector = SerialProgressReadModelProjector(object : SerialProgressReadModelProjectionUpdater {
            override fun update(event: OrderRecordedEvent, message: EventMessage) = Unit
        })
        val definitions = HandlerDefinitionFactoryBean(emptyList(), listOf(binding.bindings)).apply {
            setBeanClassLoader(projector.javaClass.classLoader)
        }.getObject()
        val serialComponent = AnnotatedEventHandlingComponent(projector,
            ClasspathParameterResolverFactory.forClass(projector.javaClass), definitions, resolver,
            DelegatingEventConverter(Jackson2Converter(ObjectMapper().findAndRegisterModules())))
        val ctx = PooledStreamingEventProcessorConfiguration(EventProcessorConfiguration("probe", null))
            .schedulingProcessingContextProvider().get()
        for (id in listOf(UUID(0,2), UUID(0,3))) {
            val event = message(OrderRecordedEvent(id, "serial"))
            check(serialComponent.sequenceIdentifierFor(event, ctx) == "medol:serial:v1")
            check(component.sequenceIdentifierFor(event, ctx) == id)
        }
        check(binding.bindings.complete(binding.expected.getValue(serial)))
        check(!binding.bindings.complete(binding.expected.getValue(name)))
    }

    @Test fun methodPolicy() {
        val id = UUID(3, 27)
        val ctx = PooledStreamingEventProcessorConfiguration(EventProcessorConfiguration("probe", null)).schedulingProcessingContextProvider().get()
        val event = message(OrderRecordedEvent(id, "ok"))
        val key = component.sequenceIdentifierFor(event, ctx)
        check(guard.bindings.complete(guard.expected.getValue(name)))
        check(key == id) { "wrong sequence identifier: ${key.javaClass}" }
        check((0..3).count { Segment(it, 3).matches(key) } == 1)
        val future = GenericEventMessage(MessageType(type.qualifiedName(), "99.0.0"), event.payload())
        check(runCatching { component.sequenceIdentifierFor(future, ctx) }.exceptionOrNull() is IllegalArgumentException)
        val map = mapOf("orderId" to id.toString(), "correlation" to "ok")
        check(ObjectMapper().findAndRegisterModules().convertValue(map, OrderRecordedEvent::class.java).orderId == id)
        val failure = runCatching { component.sequenceIdentifierFor(message(map), ctx) }.exceptionOrNull()
        check(failure is IllegalStateException && failure.message!!.contains("Unexpected event payload"))
    }

    private fun append(engine: EventStorageEngine, event: EventMessage) {
        @Suppress("UNCHECKED_CAST")
        val tx = engine.appendEvents(AppendCondition.none(), null, listOf(GenericTaggedEventMessage(event, emptySet())))
            .join() as EventStorageEngine.AppendTransaction<Any>
        tx.afterCommit(tx.commit().join()).join()
    }

    private enum class Fault { NONE, MISSING_KEY, MAP_FALLBACK, UNKNOWN_VERSION, UPDATER }

    private fun exercise(engine: EventStorageEngine, fault: Fault, swallow: Boolean = false) {
        val source = StorageEngineBackedEventStore(engine, SimpleEventBus(), TagResolver { emptySet() })
        val initial = engine.latestToken().join()
        val name = "readmodel-order-progress"
        val a = UUID(0, 2)
        val b = UUID(0, 3)
        // Each segment must have an event both before and after the fault.
        check(Segment(0, 1).matches(a) && Segment(1, 1).matches(b))
        val executor = Executors.newScheduledThreadPool(4)
        val factory = Configuration().addAnnotatedClass(TokenEntry::class.java)
            .setProperty("hibernate.connection.url", "jdbc:h2:mem:${UUID.randomUUID()}")
            .setProperty("hibernate.hbm2ddl.auto", "create-drop")
            .buildSessionFactory()
        val shared = SharedEntityManagerCreator.createSharedEntityManager(factory)
        val transactions = SpringTransactionManager(JpaTransactionManager(factory), { shared }, null)
        val converter = Jackson2Converter(ObjectMapper().findAndRegisterModules())
        fun tokens(node: String) = JpaTokenStore(JpaTransactionalExecutorProvider(factory),
            converter, JpaTokenStoreConfiguration.DEFAULT.nodeId(node))

        // Inspect committed rows only after shutdown, using a different store and owner.
        fun positions(): List<Long> {
            val reader = tokens("inspector")
            return (0..1).map {
                val token = reader.fetchToken(name, it, null).join()
                reader.releaseClaim(name, it, null).join()
                requireNotNull(token).position().asLong
            }
        }

        fun process(node: String, verify: (PooledStreamingEventProcessor) -> Unit) {
            val config = PooledStreamingEventProcessorConfiguration(EventProcessorConfiguration(name, null))
                .eventSource(source).tokenStore(tokens(node)).initialSegmentCount(2)
                .initialToken { CompletableFuture.completedFuture(initial) }
                .coordinatorExecutor(executor).workerExecutor(executor)
                .unitOfWorkFactory(TransactionalUnitOfWorkFactory(transactions, SimpleUnitOfWorkFactory(EmptyApplicationContext.INSTANCE)))
                .batchSize(1).tokenClaimInterval(100)
            val original = config.errorHandler()
            check(original === PropagatingErrorHandler.INSTANCE)
            config.errorHandler { context ->
                errors.add(context.error())
                if (!swallow) original.handleError(context)
            }
            val processor = PooledStreamingEventProcessor(name, listOf(component), config)
            try {
                processor.start().get(10, TimeUnit.SECONDS)
                verify(processor)
            } finally {
                processor.shutdown().get(10, TimeUnit.SECONDS)
            }
        }

        fun await(condition: () -> Boolean) {
            val end = System.nanoTime() + TimeUnit.SECONDS.toNanos(10)
            while (!condition()) {
                check(System.nanoTime() < end) { "timeout: calls=${calls.size} errors=${errors.take(2)}" }
                Thread.sleep(20)
            }
        }

        fun pair(label: String) {
            append(engine, message(OrderRecordedEvent(a, label)))
            append(engine, message(OrderRecordedEvent(b, label)))
        }

        fun progress(processor: PooledStreamingEventProcessor, through: Long) = (0..1).all {
            (processor.processingStatus()[it]?.currentPosition?.orElse(-1) ?: -1) >= through
        }

        fun expected(label: String) = listOf(a, b).map { OrderRecordedEvent(it, label) }
        fun verifyBlocked(saved: List<Long>, before: Long) {
            val reason = when (fault) {
                Fault.UPDATER -> "Rejected by projection updater"
                Fault.UNKNOWN_VERSION -> "Unsupported sequencing event version"
                else -> "Unexpected event payload"
            }
            check(errors.isNotEmpty() && errors.all { error ->
                generateSequence(error) { it.cause }.any { it.message?.contains(reason) == true }
            }) { "unexpected errors: ${errors.take(2)}" }
            // Handler failures roll back only the owning segment. Key extraction
            // failures happen before assignment and must block both segments.
            val affected = if (fault == Fault.UPDATER) listOf(0) else listOf(0, 1)
            check(affected.all { saved[it] in (before - 1)..before }) { "advanced past fault: $saved" }
            check(calls.size == 2 && calls.containsAll(expected("before")))
        }

        try {
            // Read the first pair from storage, then inject live events.
            pair("before")
            val before = engine.latestToken().join().position().asLong
            var boundary = before
            process("first") { processor ->
                await { calls.size >= 2 && progress(processor, before - 1) }
                check(calls.size == 2 && calls.containsAll(expected("before")) && errors.isEmpty())
                val bad = when (fault) {
                    Fault.NONE -> null
                    Fault.UPDATER -> message(OrderRecordedEvent(a, "reject"))
                    Fault.MISSING_KEY -> message(mapOf("correlation" to "missing"),
                        mapOf("axon_payload_type" to OrderRecordedEvent::class.java.name))
                    Fault.MAP_FALLBACK -> message(OrderRecordedEvent(a, "historical"),
                        mapOf("axon_payload_type" to "retired.events.OrderRecordedEvent"))
                    Fault.UNKNOWN_VERSION -> GenericEventMessage(MessageType(type.qualifiedName(), "99.0.0"),
                        OrderRecordedEvent(a, "future"))
                }
                if (bad != null) {
                    append(engine, bad)
                    boundary = engine.latestToken().join().position().asLong
                    check(boundary > before)
                }
                if (fault == Fault.UPDATER) append(engine, message(OrderRecordedEvent(a, "after"))) else pair("after")
                if (bad != null && !swallow) {
                    await { errors.size >= (if (fault == Fault.UPDATER) 1 else 2) }
                } else {
                    val head = engine.latestToken().join().position().asLong
                    await { calls.size >= 4 && progress(processor, head - 1) }
                }
            }
            val saved = positions()
            println("B3 ${engine.javaClass.simpleName} fault=$fault swallow=$swallow boundary=$boundary tokens=$saved calls=${calls.size}")
            if (fault == Fault.NONE || swallow) {
                check(calls.size == 4 && calls.containsAll(expected("before") + expected("after")))
                check(errors.isNotEmpty() == swallow && saved.all { it > boundary })
            } else {
                verifyBlocked(saved, before)
                errors.clear()
                process("replacement") { await { errors.size >= (if (fault == Fault.UPDATER) 1 else 2) } }
                verifyBlocked(positions(), before)
            }
        } finally {
            executor.shutdownNow()
            factory.close()
        }
    }

    private fun uma(fault: Fault, swallow: Boolean = false) {
        val properties = UmaDbEventStorageProperties(System.getProperty("b3.target"), true, "", 16, Duration.ofSeconds(5))
        GrpcUmaDbClient(properties).use { client ->
            exercise(UmaDbEventStorageEngine(properties, client), fault, swallow)
        }
    }

    @Test fun memory() = exercise(InMemoryEventStorageEngine(), Fault.NONE)
    @Test fun memoryFailure() = exercise(InMemoryEventStorageEngine(), Fault.MISSING_KEY)
    @Test fun umaTyped() = uma(Fault.NONE)
    @Test fun umaMissingKey() = uma(Fault.MISSING_KEY)
    @Test fun umaHandlerFailure() = uma(Fault.UPDATER)
    @Test fun umaFallback() = uma(Fault.MAP_FALLBACK)
    @Test fun umaFutureVersion() = uma(Fault.UNKNOWN_VERSION)
    @Test fun returningErrorHandlerSkipsRejectedEvent() = uma(Fault.MISSING_KEY, swallow = true)
}
