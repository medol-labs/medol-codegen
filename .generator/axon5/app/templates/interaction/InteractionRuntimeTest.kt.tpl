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
    @RestController
    @Profile("interaction-test-fixture")
    class Streams(private val runtime: InteractionRuntime) {
        @GetMapping("/updates", produces = ["text/event-stream"])
        fun updates() = runtime.subscribe("A")
        @GetMapping("/scoped", produces = ["text/event-stream"])
        fun scoped() = runtime.subscribe(key)
        val key = InteractionKey("A", "tenant", java.util.UUID.randomUUID(), "id")
    }

    @Test fun onlyCommittedMatchingChangesWakeResource() {
        val tx = TransactionTemplate(DataSourceTransactionManager(DriverManagerDataSource("jdbc:h2:mem:hints", "sa", "")))
        val runtime = InteractionRuntime(true, 1)
        try {
            val fixture = Streams(runtime)
            val key = fixture.key
            val result = MockMvcBuilders.standaloneSetup(fixture).build().perform(get("/scoped")).andReturn()
            fun events() = result.response.contentAsString
            val ready = "event:ready\ndata:1\n\n"
            val refresh = "event:refresh\ndata:1\n\n"
            runtime.changed(null, key.copy(tenant = "other"))
            runtime.changed(null, key.copy(scope = java.util.UUID.randomUUID()))
            runtime.changed(null, key.copy(resource = "other"))
            tx.executeWithoutResult { runtime.changed(null, key); it.setRollbackOnly() }
            tx.executeWithoutResult {
                runtime.changed(null, key)
                Thread.sleep(300)
                assertEquals(ready, events())
            }
            fun awaitRefresh(count: Int) {
                val until = System.nanoTime() + 3000000000L
                while (events() != ready + refresh.repeat(count) && System.nanoTime() < until) Thread.sleep(10)
                assertEquals(ready + refresh.repeat(count), events())
            }
            awaitRefresh(1)
            runtime.changed(key, key.copy(scope = java.util.UUID.randomUUID()))
            awaitRefresh(2)
            runtime.changed(key, null)
            awaitRefresh(3)
            result.request.asyncContext.complete()
            assertEquals(200, runtime.subscribe("next").statusCode.value())
        } finally { runtime.shutdown() }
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
