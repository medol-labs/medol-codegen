package tech.medo.management.infrastructure

import com.fasterxml.jackson.databind.ObjectMapper
import org.junit.jupiter.api.Assertions.*
import org.junit.jupiter.api.Test
import org.springframework.jdbc.core.JdbcTemplate
import org.springframework.jdbc.datasource.DataSourceTransactionManager
import org.springframework.jdbc.datasource.DriverManagerDataSource
import java.util.UUID

class AssistantManagementTest {
    @Test
    fun modeledDefinitionsSynchronizeWithoutGrantingOrResettingRights() {
        val ds = DriverManagerDataSource("jdbc:h2:mem:assistant;MODE=PostgreSQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE", "sa", "")
        val jdbc = JdbcTemplate(ds)
        for (migration in listOf("V2026110804__management.sql", "V2026113001__assistant.sql")) {
            javaClass.getResource("/db/migration/" + migration)!!.readText().split(';').filter { it.isNotBlank() }.forEach { jdbc.execute(it) }
        }
        val mapper = ObjectMapper()
        val service = AssistantManagementService(ManagementStore(jdbc, mapper, DataSourceTransactionManager(ds)), mapper)
        fun input(name:String, revision:Int) = mapper.createObjectNode()
            .put("assistantId", UUID.nameUUIDFromBytes(("medol:assistant:" + name).toByteArray()).toString())
            .put("expectedRevision", revision)
        service.synchronize()
        assertTrue(service.effective().isEmpty())
        val custom = "SalesOperationsAssistant"
        service.execute("EnableAssistant", input(custom, 1), "admin")
        service.execute("GrantAssistantCapability", input(custom, 2).put("capability","command:Sales.PlaceOrder"), "admin")
        service.synchronize()
        assertEquals("command:Sales.PlaceOrder", service.effective().single().path("grantedCapabilities")[0].asText())
        assertThrows(IllegalArgumentException::class.java) {
            service.execute("GrantAssistantCapability", input("BusinessModelAssistant",1).put("capability","command:Sales.PlaceOrder"), "admin")
        }
        assertThrows(IllegalArgumentException::class.java) { service.execute("DisableAssistant", input(custom,2), "admin") }
        val query = input(custom,3).put("capability","query:Sales.OrderCatalog")
        query.putArray("analysisFields").add("unknown")
        assertThrows(IllegalArgumentException::class.java) { service.execute("GrantAssistantCapability",query,"admin") }
        query.putArray("analysisFields").add("orderId")
        service.execute("GrantAssistantCapability",query,"admin")
        assertTrue(service.effective().single().path("grantedCapabilities").any { it.asText()=="query:Sales.OrderCatalog#orderId" })
        service.execute("DisableAssistant", input(custom,4), "admin")
        assertTrue(service.effective().isEmpty())
    }
}
