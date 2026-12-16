package <%= rootPackage %>.modelstreaminginference.runtime

import <%= rootPackage %>.modelintegration.runtime.*
import <%= rootPackage %>.modelintegration.domain.types.*
import <%= rootPackage %>.modelintegration.definemodelservicerevision.DefineModelServiceRevisionCommand
import <%= rootPackage %>.modelintegration.publishmodelservicerevision.PublishModelServiceRevisionCommand
import <%= rootPackage %>.modelintegration.defineremotemodelrevision.DefineRemoteModelRevisionCommand
import <%= rootPackage %>.modelintegration.publishremotemodelrevision.PublishRemoteModelRevisionCommand
import <%= rootPackage %>.modelintegration.retiremodelservicerevision.RetireModelServiceRevisionCommand
import <%= rootPackage %>.modelstreaminginference.definestreamingcapability.DefineStreamingCapabilityCommand
import <%= rootPackage %>.modelstreaminginference.enablestreamingcapability.EnableStreamingCapabilityCommand
import <%= rootPackage %>.modelstreaminginference.disablestreamingcapability.DisableStreamingCapabilityCommand
import <%= rootPackage %>.modelstreaminginference.activatestreamingbinding.ActivateStreamingBindingCommand
import <%= rootPackage %>.modelstreaminginference.disablestreamingbinding.DisableStreamingBindingCommand
import <%= rootPackage %>.modelstreaminginference.streamingbindingcatalog.StreamingBindingCatalogReadModelRepository
import <%= rootPackage %>.modelstreaminginference.streamingcapabilitycatalog.StreamingCapabilityCatalogReadModelRepository
import <%= rootPackage %>.modelstreaminginference.domain.types.*
import org.axonframework.messaging.commandhandling.gateway.CommandGateway
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.assertThrows
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.boot.test.context.SpringBootTest
import java.util.concurrent.CompletionException

@SpringBootTest(properties = [
    "medol.model-integration.targets.anonymous.urls=https://fixture.example",
    "spring.docker.compose.enabled=false", "spring.flyway.enabled=false",
    "spring.datasource.url=jdbc:h2:mem:streamflow;MODE=PostgreSQL;DB_CLOSE_DELAY=-1;INIT=CREATE DOMAIN IF NOT EXISTS BLOB AS BINARY LARGE OBJECT",
    "spring.datasource.driver-class-name=org.h2.Driver", "spring.datasource.username=sa", "spring.datasource.password=",
    "spring.jpa.hibernate.ddl-auto=create-drop", "axon.axonserver.enabled=false", "axon.update-check.disabled=true",
    "axon.axonserver.event-store.enabled=false", "medol.axon.event-storage=inmemory"
])
class StreamingBindingFlowTest @Autowired constructor(
    private val gateway: CommandGateway,
    private val bindings: StreamingBindingCatalogReadModelRepository,
    private val capabilities: StreamingCapabilityCatalogReadModelRepository
) {
    private fun awaitProjection(check: () -> Boolean) {
        repeat(150) {
            if (check()) return
            Thread.sleep(100)
        }
        error("Projection not updated")
    }

    @Test fun switchRevisions() {
        fun send(c: Any) = gateway.send(c).resultMessage.join()
        val json = "application/json"
        val s = DefineModelServiceRevisionCommand(serviceKey = "demo", serviceRevision = 1,
            serviceName = "Demo", adapterKey = "medol-http-v1", baseUrl = "https://fixture.example",
            credentialRef = null, endpoints = listOf(ModelEndpoint(ModelAction.INVOKE, ModelHttpMethod.POST, "/score", 5)),
            streamingTransport = ModelStreamingTransport(ModelTransportProtocol.HTTP,null,null,5,1))
        send(s)
        send(PublishModelServiceRevisionCommand(s.serviceRevisionId))
        val m = DefineRemoteModelRevisionCommand(modelKey = "score", revision = 1, serviceRevisionId = s.serviceRevisionId,
            remoteModelName = "score", modelVersion = "v1", supportedActions = listOf(ModelAction.INVOKE),
            supportsLookupByCallId = false, idempotentSubmit = false, reportsActualVersion = true, endpointOverrides = emptyList(),
            streamingCapabilities = ModelStreamingCapabilities(true,false,false,false,false,1,1,listOf(json),listOf(json),false))
        send(m)
        send(PublishRemoteModelRevisionCommand(m.modelRevisionId))
        val d = DefineStreamingCapabilityCommand(operation = "score.v1", inputSchema = "{}", outputSchema = "{}",
            inputFormat = json, outputFormat = json, processingMode = StreamProcessingMode.STATELESS,
            correlationMode = StreamCorrelationMode.PER_FRAME, allowsFrameSkipping = true)
        send(d)
        fun revision(n: Long) = DefineIntegratedStreamingBinding(d.capabilityId,m.modelRevisionId,n,
            StreamingExecutionMode.REPEATED_UNARY,1,1,StreamPolicy(15,1,80,150,StreamBackpressurePolicy.LATEST_ONLY,30,10))
        val one = revision(1)
        val two = revision(2)
        assertThrows<CompletionException> { send(one) }
        send(EnableStreamingCapabilityCommand(d.capabilityId))
        awaitProjection { capabilities.findById(d.capabilityId)?.state?.name == "Enabled" }
        send(one)
        send(two)
        assertThrows<CompletionException> { send(revision(1)) }
        fun awaitState(b: DefineIntegratedStreamingBinding, state: String) = awaitProjection {
            val item = bindings.findById(b.bindingId)
            item?.state?.name == state && item.defaultPolicy == b.defaultPolicy && item.modelVersion == "v1"
        }
        awaitState(one,"Draft")
        awaitState(two,"Draft")
        send(ActivateStreamingBindingCommand(one.bindingId))
        awaitState(one,"Active")
        assertThrows<CompletionException> { send(ActivateStreamingBindingCommand(two.bindingId)) }
        send(DisableStreamingCapabilityCommand(d.capabilityId))
        assertThrows<CompletionException> { send(revision(3)) }
        send(DisableStreamingBindingCommand(one.bindingId))
        awaitState(one,"Disabled")
        assertThrows<CompletionException> { send(ActivateStreamingBindingCommand(two.bindingId)) }
        send(EnableStreamingCapabilityCommand(d.capabilityId))
        send(ActivateStreamingBindingCommand(two.bindingId))
        awaitState(two,"Active")
        val three = revision(3)
        send(three)
        awaitState(three,"Draft")
        send(RetireModelServiceRevisionCommand(s.serviceRevisionId))
        send(DisableStreamingBindingCommand(two.bindingId))
        assertThrows<CompletionException> { send(ActivateStreamingBindingCommand(three.bindingId)) }
    }
}
