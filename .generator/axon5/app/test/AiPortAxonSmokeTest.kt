package tech.medo

import com.fasterxml.jackson.databind.ObjectMapper
import com.sun.net.httpserver.HttpServer
import org.axonframework.common.configuration.ComponentBuilder
import org.axonframework.common.configuration.ComponentRegistry
import org.axonframework.common.configuration.ConfigurationEnhancer
import org.axonframework.common.configuration.SearchScope
import org.axonframework.eventsourcing.eventstore.EventStorageEngine
import org.axonframework.eventsourcing.eventstore.SourcingCondition
import org.axonframework.eventsourcing.eventstore.inmemory.InMemoryEventStorageEngine
import org.axonframework.messaging.commandhandling.gateway.CommandGateway
import org.axonframework.messaging.eventstreaming.EventCriteria
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertInstanceOf
import org.junit.jupiter.api.Test
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.boot.test.context.SpringBootTest
import org.springframework.boot.test.context.TestConfiguration
import org.springframework.context.annotation.Bean
import org.springframework.context.annotation.Import
import org.springframework.jdbc.core.JdbcTemplate
import org.springframework.test.context.DynamicPropertyRegistry
import org.springframework.test.context.DynamicPropertySource
import tech.medo.documents.domain.types.ExtractionRequest
import tech.medo.documents.events.ExtractedEvent
import tech.medo.documents.extract.ExtractCommand
import tech.medo.documents.extract.ExtractResult
import tech.medo.shared.infrastructure.ai.AiInvocationApplied
import java.net.InetSocketAddress
import java.util.UUID
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger

@SpringBootTest(properties = [
    "spring.docker.compose.enabled=false",
    "spring.datasource.url=jdbc:h2:mem:ai-smoke;MODE=PostgreSQL;DB_CLOSE_DELAY=-1",
    "spring.datasource.driver-class-name=org.h2.Driver",
    "spring.datasource.username=sa",
    "spring.datasource.password=",
    "spring.jpa.hibernate.ddl-auto=create-drop",
    "spring.flyway.enabled=false",
    "axon.axonserver.enabled=false",
    "axon.axonserver.event-store.enabled=false",
    "medol.axon.event-storage=inmemory",
])
@Import(AiPortAxonSmokeTest.StoreConfig::class)
class AiPortAxonSmokeTest(
    @Autowired private val gateway: CommandGateway,
    @Autowired private val jdbc: JdbcTemplate,
    @Autowired private val store: InMemoryEventStorageEngine,
) {
    @Test
    fun acceptedCommandReturnsNormallyAndResultIsAppliedOnlyOnce() {
        val migration = javaClass.getResourceAsStream("/db/migration/V20261130_01__ai_invocations.sql")!!
        jdbc.execute(migration.bufferedReader().use { it.readText() })
        val command = ExtractCommand(UUID.randomUUID(), ExtractionRequest("document"))
        try {
            assertEquals("pending", assertInstanceOf(ExtractResult.Deferred::class.java, dispatch(command)).status)
            assertEquals(0, appliedEvents(command.taskId).size)

            val first = gateway.send(command).resultAs(ExtractResult::class.java)
            val second = gateway.send(command).resultAs(ExtractResult::class.java)
            val results = listOf(first, second).map { runCatching { it.get(15, TimeUnit.SECONDS) }.getOrNull() }
            assertEquals(1, results.count { it is ExtractResult.Succeeded })
            assertInstanceOf(ExtractResult.AlreadyApplied::class.java, dispatch(command))
            assertEquals(1, appliedEvents(command.taskId).count { it is ExtractedEvent })
            assertEquals(1, appliedEvents(command.taskId).count { it is AiInvocationApplied })
            assertEquals(1, submissions.get())
        } finally {
            server.stop(0)
        }
    }

    private fun dispatch(command: ExtractCommand): ExtractResult =
        gateway.send(command).resultAs(ExtractResult::class.java).get(15, TimeUnit.SECONDS)

    private fun appliedEvents(taskId: UUID): List<Any> {
        val stream = store.source(SourcingCondition.conditionFor(EventCriteria.havingAnyTag()))
        return try {
            generateSequence { stream.next().orElse(null) }
                .mapNotNull { it.message()?.payload() }
                .filter { it is ExtractedEvent && it.taskId == taskId ||
                    it is AiInvocationApplied && it.invocationId == "Documents.Extract:$taskId" }
                .toList()
        } finally {
            stream.close()
        }
    }

    @TestConfiguration
    class StoreConfig {
        @Bean
        fun smokeStore() = InMemoryEventStorageEngine()

        @Bean
        fun smokeStoreEnhancer(store: InMemoryEventStorageEngine): ConfigurationEnhancer = object : ConfigurationEnhancer {
            override fun order() = -100
            override fun enhance(registry: ComponentRegistry) {
                registry.registerIfNotPresent(EventStorageEngine::class.java, ComponentBuilder { store }, SearchScope.ALL)
            }
        }
    }

    companion object {
        private val mapper = ObjectMapper()
        private val submissions = AtomicInteger()
        private val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0).apply {
            createContext("/executions") { exchange ->
                val body = if (exchange.requestMethod == "POST") {
                    submissions.incrementAndGet()
                    val input = mapper.readTree(exchange.requestBody)
                    mapOf("invocationId" to input.path("invocationId").asText(), "executionId" to "task-1", "status" to "accepted")
                } else {
                    mapOf("executionId" to "task-1", "status" to "completed", "output" to mapOf("documentNumber" to "A-1"))
                }
                val bytes = mapper.writeValueAsBytes(body)
                exchange.sendResponseHeaders(200, bytes.size.toLong())
                exchange.responseBody.use { it.write(bytes) }
            }
            start()
        }

        @JvmStatic
        @DynamicPropertySource
        fun properties(registry: DynamicPropertyRegistry) {
            registry.add("test.ai.token") { "fixture-token" }
            registry.add("medol.ai.operations") {
                """{"ExtractDocumentFields@v1":{"kind":"externalAgent","endpoint":"http://127.0.0.1:${server.address.port}","tokenEnv":"test.ai.token"}}"""
            }
        }
    }
}
