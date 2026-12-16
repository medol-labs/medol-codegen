package <%= rootPackage %>.modelstreaminginference.runtime

import <%= rootPackage %>.modelstreaminginference.definestreamingbinding.*
import <%= rootPackage %>.modelstreaminginference.definestreamingcapability.*
import <%= rootPackage %>.modelstreaminginference.domain.types.*
import <%= rootPackage %>.modelstreaminginference.events.*
import <%= rootPackage %>.modelstreaminginference.streamingbinding.StreamingBindingState
import org.junit.jupiter.api.Assertions.*
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.assertThrows
import java.util.UUID

class StreamingCatalogTest {
    private val id = UUID.randomUUID()
    private val input = DefineStreamingCapabilityInput(id,"test.stream.v1","{}","{}","a","b",
        StreamProcessingMode.STATELESS, StreamCorrelationMode.PER_FRAME, true<% if (managed) { %>,StreamContinuityRequirement.INDEPENDENT<% } %><% if (supervised) { %>,true,false<% } %>)
    private val policy = StreamPolicy(15,1,80,150,StreamBackpressurePolicy.LATEST_ONLY,<% if (supervised) { %>StreamRecoveryMode.RESTART,StreamTimeoutPolicy(30,30,30,30,30,30,10)<% if (managed) { %>,StreamResourceRequirement("gpu","test",2),0,10,5<% } %><% } else { %>30,10<% } %>)
    private val request = DefineStreamingBindingCommand(UUID.randomUUID(),id,1,"provider","1",
        StreamingExecutionMode.REPEATED_UNARY,2,1,false,policy)
    private val catalog = StreamingCatalog()
    private fun digest(i: DefineStreamingCapabilityInput) =
        (StreamingSchemaService().execute(i) as DefineStreamingCapabilityResult.Succeeded).schemaDigest

    @Test fun immutableContract() {
        val schema = input.copy(inputSchema = """{"type":"object","title":"x"}""")
        assertEquals(digest(schema), digest(schema.copy(inputSchema = """{"title":"x", "type":"object"}""")))
        assertNotEquals(digest(input), digest(input.copy(inputFormat = "different")))
        assertNotEquals(digest(input), digest(input.copy(allowsFrameSkipping = false)))
        assertThrows<IllegalArgumentException> { digest(input.copy(operation = "unversioned")) }
        assertThrows<IllegalArgumentException> { digest(input.copy(inputSchema = """{"type":"unknown"}""")) }
    }

    @Test fun exclusiveActivationAndDisable() {
        val defined = StreamingCapabilityDefinedEvent(id,input.operation,"{}","{}","a","b",
            input.processingMode,input.correlationMode,true<% if (managed) { %>,StreamContinuityRequirement.INDEPENDENT<% } %><% if (supervised) { %>,true,false<% } %>,"digest")
        catalog.evolve(defined)
        assertThrows<IllegalArgumentException> { catalog.checkDefinition(request) }
        val enabled = StreamingCapabilityEnabledEvent(id,input.operation,"{}","{}","a","b",
            input.processingMode,input.correlationMode,true<% if (managed) { %>,StreamContinuityRequirement.INDEPENDENT<% } %><% if (supervised) { %>,true,false<% } %>,"digest")
        catalog.evolve(enabled)
        assertEquals(defined,catalog.checkDefinition(request))
        val event = StreamingBindingDefinedEvent(request.bindingId,id,input.operation,"digest"<% if (supervised) { %>,"route"<% } %>,1,"provider","1",
            request.executionMode,2,1,false,policy)
        assertThrows<IllegalArgumentException> { catalog.checkManual(event.copy(schemaDigest = "wrong")) }
        catalog.checkManual(event)
        catalog.evolve(event)
        assertThrows<IllegalArgumentException> { catalog.checkDefinition(request) }
        val state = StreamingBindingState().evolve(event)
        catalog.checkActivation(state)
        catalog.evolve(StreamingBindingActivatedEvent(request.bindingId,id,input.operation,"digest"<% if (supervised) { %>,"route"<% } %>,1,"provider","1",
            request.executionMode,2,1,false,policy))
        assertEquals(request.bindingId,catalog.resolve(id).bindingId)
        val other = StreamingBindingState().evolve(event.copy(bindingId = UUID.randomUUID(),revision = 2))
        assertThrows<IllegalArgumentException> { catalog.checkActivation(other) }
        catalog.evolve(StreamingCapabilityDisabledEvent(id,input.operation,"{}","{}","a","b",
            input.processingMode,input.correlationMode,true<% if (managed) { %>,StreamContinuityRequirement.INDEPENDENT<% } %><% if (supervised) { %>,true,false<% } %>,"digest"))
        assertThrows<IllegalArgumentException> { catalog.resolve(id) }
        catalog.checkDeactivation(state)
        catalog.evolve(StreamingBindingDisabledEvent(request.bindingId,id,input.operation,"digest"<% if (supervised) { %>,"route"<% } %>,1,"provider","1",
            request.executionMode,2,1,false,policy))
        assertThrows<IllegalArgumentException> { catalog.checkActivation(other) }
        catalog.evolve(enabled)
        catalog.checkActivation(other)
    }

<% if (managed) { -%>
    @Test fun continuityAndSamplingArePartOfTheContract() {
        assertNotEquals(digest(input),digest(input.copy(continuity = StreamContinuityRequirement.GAP_TOLERANT)))
        assertThrows<IllegalArgumentException> { digest(input.copy(continuity = StreamContinuityRequirement.CONTIGUOUS)) }
        catalog.evolve(StreamingCapabilityDefinedEvent(id,input.operation,"{}","{}","a","b",
            input.processingMode,input.correlationMode,true,StreamContinuityRequirement.GAP_TOLERANT,true,false,"digest"))
        catalog.evolve(StreamingCapabilityEnabledEvent(id,input.operation,"{}","{}","a","b",
            input.processingMode,input.correlationMode,true,StreamContinuityRequirement.GAP_TOLERANT,true,false,"digest"))
        val bounded = policy.copy(maxGapFrames = 2)
        catalog.checkDefinition(request.copy(defaultPolicy = bounded))
        for (bad in listOf(policy,bounded.copy(metricsIntervalSeconds = 30),bounded.copy(checkpointIntervalSeconds = 0),
                bounded.copy(resources = bounded.resources.copy(capacityUnits = 0)))) {
            assertThrows<IllegalArgumentException> { catalog.checkDefinition(request.copy(defaultPolicy = bad)) }
        }
    }
<% } -%>
    @Test fun enforceOrderedProcessing() {
        catalog.evolve(StreamingCapabilityDefinedEvent(id,input.operation,"{}","{}","a","b",
            StreamProcessingMode.STATEFUL,StreamCorrelationMode.WINDOW,false<% if (managed) { %>,StreamContinuityRequirement.INDEPENDENT<% } %><% if (supervised) { %>,true,false<% } %>,"digest"))
        catalog.evolve(StreamingCapabilityEnabledEvent(id,input.operation,"{}","{}","a","b",
            StreamProcessingMode.STATEFUL,StreamCorrelationMode.WINDOW,false<% if (managed) { %>,StreamContinuityRequirement.INDEPENDENT<% } %><% if (supervised) { %>,true,false<% } %>,"digest"))
        val ordered = request.copy(executionMode = StreamingExecutionMode.NATIVE_STREAM,maxInFlightFrames = 1,
            defaultPolicy = policy.copy(backpressurePolicy = StreamBackpressurePolicy.BLOCK))
        catalog.checkDefinition(ordered)
<% if (supervised) { -%>
        assertThrows<IllegalArgumentException> { catalog.checkDefinition(ordered.copy(defaultPolicy =
            ordered.defaultPolicy.copy(recoveryMode = StreamRecoveryMode.RESUME))) }
        assertThrows<IllegalArgumentException> { catalog.checkDefinition(ordered.copy(defaultPolicy =
            ordered.defaultPolicy.copy(timeouts = policy.timeouts.copy(controlTimeoutSeconds = 0)))) }
<% } -%>
        assertThrows<IllegalArgumentException> { catalog.checkDefinition(ordered.copy(maxInFlightFrames = 2)) }
        assertThrows<IllegalArgumentException> { catalog.checkDefinition(ordered.copy(defaultPolicy = policy)) }
        assertThrows<IllegalArgumentException> { catalog.checkDefinition(ordered.copy(executionMode = request.executionMode)) }
    }
}
