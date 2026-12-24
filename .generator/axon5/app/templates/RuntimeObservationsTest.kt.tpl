package <%= rootPackage %>.shared.infrastructure.configuration

import io.micrometer.core.instrument.simple.SimpleMeterRegistry
import org.axonframework.messaging.commandhandling.CommandMessage
import org.axonframework.messaging.core.MessageStream
import org.axonframework.messaging.core.unitofwork.ProcessingContext
import org.axonframework.messaging.eventhandling.EventMessage
import org.axonframework.messaging.eventhandling.processing.streaming.segmenting.Segment
import org.junit.jupiter.api.Assertions.*
import org.junit.jupiter.api.Test
import org.mockito.Mockito
import java.time.Instant
import java.util.UUID
import <%= rootPackage %>.shared.infrastructure.execution.*
import java.util.concurrent.CompletableFuture
import java.util.concurrent.CompletionException

class RuntimeObservationsTest {
    private val meters = SimpleMeterRegistry()
    private val observation = RuntimeObservations(meters, "worker")
    private val attempt = UUID.randomUUID()

    @Test fun actualSegmentAndAsyncTermination() {
        val handler = observation.interceptor("probe")
        val message = Mockito.mock(EventMessage::class.java)
        Mockito.`when`(message.timestamp()).thenReturn(Instant.now().minusSeconds(1))
        val context = Mockito.mock(ProcessingContext::class.java)
        Mockito.`when`(context.getResource(Segment.RESOURCE_KEY)).thenReturn(Segment(3, 3))
        val future = CompletableFuture<EventMessage>()
        val result = handler.interceptOnHandle(message, context) { _, _ -> MessageStream.fromFuture(future) }
            .reduce(0) { n, _ -> requireNotNull(n) + 1 }
        assertNull(meters.find("medol.axon.event.handle").timer())
        future.complete(message)
        assertEquals(1, result.join())
        val error = IllegalStateException("failed")
        val failed = handler.interceptOnHandle(message, context) { _, _ -> MessageStream.failed<EventMessage>(error) }
        assertSame(error, assertThrows(CompletionException::class.java) { failed.reduce(0) { n, _ -> n }.join() }.cause)
        assertSame(error, assertThrows(IllegalStateException::class.java) {
            handler.interceptOnHandle(message, context) { _, _ -> throw error }
        })
        assertEquals(3.0, meters.get("medol.axon.event.hits").tags("node","worker","processor","probe","segment","3").counter().count())
        assertEquals(3L, meters.get("medol.axon.event.age").timer().count())
        assertEquals(1L, meters.get("medol.axon.event.handle").tag("result","success").timer().count())
        assertEquals(2L, meters.get("medol.axon.event.handle").tag("result","error").timer().count())
    }

    @Test fun meterFailureDoesNotRepeatOrFailBusinessWork() {
        val broken = Mockito.mock(io.micrometer.core.instrument.MeterRegistry::class.java)
        val timings = RuntimeObservations(broken, "worker")
        var calls = 0
        assertEquals(attempt, timings.stage("inspect", "BATCH", attempt) {
            calls++
            attempt
        })
        assertEquals(1, calls)
    }

    @Test fun boundedLabelsAndUnchangedOutcomes() {
        repeat(20) { assertFalse(observation.stage("admit", "BATCH", UUID.randomUUID()) { false }) }
        assertEquals(20L, meters.get("medol.inference.stage").tag("result","rejected").timer().count())
        assertNull(observation.claim<String>("CONTROL","POLL") { null })
        assertEquals(attempt, observation.claim("CONTROL","SIGNAL") { attempt })
        assertThrows(IllegalStateException::class.java) {
            observation.claim<String>("CONTROL","POLL") { error("failure") }
        }
        assertEquals(setOf("claimed","empty","error"), meters.get("medol.inference.claim").timers().map { it.id.getTag("result") }.toSet())
        observation.queued("BATCH", Instant.ofEpochMilli(200), 100, attempt)
        assertNull(meters.find("medol.inference.dispatch.to.claim").timer())
        assertEquals(4, meters.meters.size)
        val disabled = RuntimeObservations(meters, "worker", false)
        assertTrue(disabled.stage("inspect", "BATCH", attempt) { true })
        assertEquals(4, meters.meters.size)
    }

    @Test fun flowBoundariesPreserveAsyncAndBusinessFailures() {
        val key = FlowKey(attempt)
        val timings = RuntimeObservations(meters, "worker", resolver = FlowKeyResolver { key })
        val context = Mockito.mock(ProcessingContext::class.java)
        val command = Mockito.mock(CommandMessage::class.java)
        Mockito.`when`(command.payload()).thenReturn(attempt)
        val future = CompletableFuture<CommandMessage>()
        val result = timings.commandObservations().interceptOnHandle(command, context) { _, _ ->
            MessageStream.fromFuture(future)
        }.reduce(0) { n, _ -> n }
        val metric = "medol.flow.duration"
        assertNull(meters.find(metric).timer())
        val error = IllegalStateException("private")
        future.completeExceptionally(error)
        assertSame(error, assertThrows(CompletionException::class.java) { result.join() }.cause)
        assertEquals(1L, meters.get(metric).tags("stage", "command.handle", "result", "error").timer().count())
        val event = Mockito.mock(EventMessage::class.java)
        Mockito.`when`(event.payload()).thenReturn(attempt)
        Mockito.`when`(event.timestamp()).thenReturn(Instant.now().minusSeconds(1))
        timings.interceptor("projection").interceptOnHandle(event, context) { _, _ ->
            MessageStream.fromFuture(CompletableFuture.completedFuture(event))
        }.reduce(0) { n, _ -> n }.join()
        for (stage in listOf("event.wait", "event.handle"))
            assertEquals(1L, meters.get(metric).tags("stage", stage, "processor", "projection").timer().count())
        assertSame(error, assertThrows(IllegalStateException::class.java) {
            timings.timed(key, "file.read", "input") { throw error }
        })
        repeat(10) { assertEquals(it, timings.timed(FlowKey(UUID.randomUUID()), "file.read", "input") { it }) }
        assertEquals(5, meters.find(metric).timers().size)
        assertTrue(meters.meters.none { it.id.toString().contains(attempt.toString()) })
        val disabled = RuntimeObservations(meters, "worker", false)
        assertTrue(disabled.timed(key, "file.write", "mask") { true })
        assertNull(meters.find(metric).tag("stage", "file.write").timer())
    }

    @Test fun capacityAndCompetitionUseBoundedLabels() {
        val meters = SimpleMeterRegistry()
        val timing = RuntimeObservations(meters, "a", true, 1.0)
        val id = UUID.randomUUID()
        val hint = WorkAvailable("test", WakeOrigin.REMOTE, id)
        timing.capacity("SEND", "INTERACTIVE", id, id, 30, 2, 123, 456)
        for (index in 1..2) timing.competition("INTERACTIVE", "FULL", 42, null,
            ExecutionScan(91, index, ExecutionTrigger.SIGNAL, hint, System.nanoTime(), 123))
        assertEquals(1.0, meters.get("medol.inference.batch").counter().count())
        assertEquals(1L, meters.get("medol.inference.wake.delay").timer().count())
        assertEquals(2L, meters.get("medol.inference.admission.lock").timer().count())
        assertEquals(1L, meters.get("medol.inference.notification").timer().count())
        for (path in listOf("REMOTE", "INLINE"))
            assertEquals(1.0, meters.get("medol.inference.competition").tag("path", path).counter().count())
        assertTrue(meters.meters.flatMap { it.id.tags }.none { it.value == id.toString() || it.value == "91" })
    }
}
