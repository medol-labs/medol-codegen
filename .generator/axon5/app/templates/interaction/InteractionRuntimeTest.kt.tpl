package <%= rootPackage %>.shared.infrastructure.interaction

import org.junit.jupiter.api.Assertions.*
import org.junit.jupiter.api.Test
import org.springframework.jdbc.datasource.DataSourceTransactionManager
import org.springframework.jdbc.datasource.DriverManagerDataSource
import org.springframework.transaction.support.TransactionTemplate
import org.springframework.web.server.ResponseStatusException
import org.springframework.context.annotation.Profile
import org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get
import org.springframework.test.web.servlet.setup.MockMvcBuilders
import org.springframework.web.bind.annotation.GetMapping
import org.springframework.web.bind.annotation.RestController

class InteractionRuntimeTest {
    @Test fun onlyCommittedWritesAdvanceRevision() {
        val tx = TransactionTemplate(DataSourceTransactionManager(DriverManagerDataSource("jdbc:h2:mem:hints", "sa", "")))
        val topic = InteractionTopic()
        tx.executeWithoutResult { topic.changed(); it.setRollbackOnly() }
        assertEquals(0L, topic.revision())
        tx.executeWithoutResult { topic.changed(); assertEquals(0L, topic.revision()) }
        assertEquals(1L, topic.revision())
        topic.changed()
        assertEquals(2L, topic.revision())
    }

    @RestController
    @Profile("interaction-test-fixture")
    class Streams(private val runtime: InteractionRuntime) {
        @GetMapping("/updates", produces = ["text/event-stream"])
        fun updates() = runtime.subscribe("A")
    }

    @Test fun mvcDeliversOnlyMatchingInvalidations() {
        val runtime = InteractionRuntime(true, 1)
        try {
            val mvc = MockMvcBuilders.standaloneSetup(Streams(runtime)).build()
            val response = mvc.perform(get("/updates")).andReturn().response
            assertEquals("event:ready\ndata:1\n\n", response.contentAsString)
            runtime.changed("B")
            runtime.changed("A")
            val until = System.nanoTime() + 3000000000L
            while (!response.contentAsString.contains("event:refresh") && System.nanoTime() < until) {
                Thread.sleep(20)
            }
            assertEquals("event:ready\ndata:1\n\nevent:refresh\ndata:1\n\n", response.contentAsString)
        } finally { runtime.shutdown() }
    }

    @Test fun streamLimitsAndOptOut() {
        assertEquals(204, InteractionRuntime(false, 1).subscribe("A").statusCode.value())
        val runtime = InteractionRuntime(true, 1)
        try {
            val result = runtime.subscribe("A")
            assertEquals("no-store", result.headers.cacheControl)
            assertEquals(60000L, result.body!!.timeout)
            assertEquals(503, assertThrows(ResponseStatusException::class.java) {
                runtime.subscribe("B")
            }.statusCode.value())
        } finally { runtime.shutdown() }
    }
}
