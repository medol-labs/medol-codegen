package <%= rootPackage %>.shared.infrastructure.configuration

import org.axonframework.messaging.eventhandling.processing.streaming.segmenting.Segment
import org.axonframework.messaging.eventhandling.processing.streaming.token.store.TokenStore
import org.junit.jupiter.api.Assertions.*
import org.junit.jupiter.api.Test
import org.mockito.Mockito.*
import org.springframework.context.ApplicationContext
import java.time.Duration

class AxonNodeLifecycleTest {
    @Test
    fun invalidIdentityAndUnsafeIntervalsFailBeforeRegistration() {
        assertFalse(AxonNodeSettings().enabled)
        val valid = AxonNodeSettings(true, "test", "app", "node")
        for (name in listOf("", " x", "x y", "a".repeat(129))) {
            assertThrows(IllegalArgumentException::class.java) { valid.copy(nodeId = name) }
        }
        assertThrows(IllegalArgumentException::class.java) { valid.copy(weight = 0) }
        assertThrows(IllegalArgumentException::class.java) { valid.copy(roles = setOf("a,b")) }
        assertThrows(IllegalArgumentException::class.java) { valid.copy(membershipTimeout = Duration.ofSeconds(14)) }
        assertThrows(IllegalArgumentException::class.java) { valid.copy(heartbeatInterval = Duration.ZERO) }
    }

    @Test
    fun startingNodesCannotClaimOrRenewButCanRelease() {
        val settings = AxonNodeSettings(true, "test", "app", "node")
        val registry = AxonNodeRegistry(mock(javax.sql.DataSource::class.java), settings)
        val app = mock(ApplicationContext::class.java)
        val node = AxonNodeLifecycle(settings, registry, app)
        val store = mock(TokenStore::class.java)
        val gate = RegisteredTokenStore(store, node)
        try {
            assertNotEquals(node.incarnationId, AxonNodeLifecycle(settings, registry, app).incarnationId)
            assertThrows(IllegalStateException::class.java) { node.markReady() }
            assertTrue(gate.fetchAvailableSegments("p", null).join().isEmpty())
            assertTrue(gate.fetchToken("p", 0, null).isCompletedExceptionally)
            assertTrue(gate.fetchToken("p", Segment.ROOT_SEGMENT, null).isCompletedExceptionally)
            assertTrue(gate.extendClaim("p", 0, null).isCompletedExceptionally)
            assertTrue(gate.storeToken(null, "p", 0, null).isCompletedExceptionally)
            verifyNoInteractions(store)
            `when`(store.releaseClaim("p", 0, null)).thenReturn(java.util.concurrent.CompletableFuture.completedFuture(null))
            gate.releaseClaim("p", 0, null).join()
            verify(store).releaseClaim("p", 0, null)
        } finally {
            node.destroy()
        }
    }
}
