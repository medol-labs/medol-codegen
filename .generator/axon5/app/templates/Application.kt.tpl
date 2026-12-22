package <%= rootPackage %>

import <%= rootPackage %>.shared.infrastructure.configuration.AxonSegmentMigration
import <%= rootPackage %>.shared.infrastructure.configuration.AxonSequencingMigration
import org.axonframework.extension.springboot.autoconfig.JpaEventStoreAutoConfiguration
import org.springframework.boot.autoconfigure.SpringBootApplication
import org.springframework.boot.context.properties.ConfigurationPropertiesScan
import org.springframework.boot.runApplication
import org.springframework.cloud.openfeign.EnableFeignClients
import org.springframework.data.web.config.EnableSpringDataWebSupport
import org.springframework.scheduling.annotation.EnableScheduling

@SpringBootApplication(exclude = [JpaEventStoreAutoConfiguration::class])
@ConfigurationPropertiesScan
@EnableFeignClients
@EnableScheduling
@EnableSpringDataWebSupport(pageSerializationMode = EnableSpringDataWebSupport.PageSerializationMode.VIA_DTO)
class <%= applicationClass %>

fun main(args: Array<String>) {
    if (args.firstOrNull() == "axon-sequencing") {
        AxonSequencingMigration.run(args.drop(1))
        return
    }
    if (args.firstOrNull() == "axon-segments") {
        AxonSegmentMigration.run(args.drop(1))
        return
    }
    runApplication<<%= applicationClass %>>(*args)
}
