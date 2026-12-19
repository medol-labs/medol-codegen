package <%= rootPackage %>.modelinference.runtime

import <%= rootPackage %>.modelinference.events.*
import <%= rootPackage %>.shared.infrastructure.execution.WorkAvailable
import org.springframework.context.ApplicationEventPublisher
import org.axonframework.messaging.core.annotation.Namespace
import org.axonframework.messaging.eventhandling.annotation.EventHandler
import org.axonframework.messaging.eventhandling.replay.annotation.DisallowReplay
import org.springframework.jdbc.core.JdbcTemplate
import org.springframework.stereotype.Component
import org.springframework.jdbc.core.ConnectionCallback
import org.springframework.jdbc.support.JdbcTransactionManager
import org.springframework.transaction.support.TransactionTemplate
import tech.medo.ai.runtime.api.InferenceServiceClass as Tier
import tech.medo.ai.runtime.core.inference.InferenceQueueStore
import tech.medo.ai.runtime.core.inference.InferenceSql
import java.sql.ResultSet

private class SpringInferenceSql(private val jdbc: JdbcTemplate) : InferenceSql {
    override fun update(sql: String, vararg args: Any) = jdbc.update(sql, *args)
    override fun <T> query(sql: String, map: (ResultSet) -> T, vararg args: Any): List<T> =
        jdbc.query(sql, { rs, _ -> map(rs) }, *args)

    override val postgres by lazy {
        jdbc.execute(ConnectionCallback { it.metaData.databaseProductName == "PostgreSQL" }) == true
    }

    private val transaction by lazy {
        TransactionTemplate(JdbcTransactionManager(requireNotNull(jdbc.dataSource))).apply {
            isolationLevel = org.springframework.transaction.TransactionDefinition.ISOLATION_READ_COMMITTED
        }
    }

    override fun admission(block: () -> Boolean) = transaction.execute { block() } == true
}

@Component
@Namespace("model-inference-queue")
@DisallowReplay
class InferenceQueue(jdbc: JdbcTemplate, events: ApplicationEventPublisher) :
    InferenceQueueStore(SpringInferenceSql(jdbc), { events.publishEvent(WorkAvailable(it)) }, tiered = <%= serviceClasses %>) {
    @EventHandler
    fun on(e: InferenceDispatchQueuedEvent) =
        dispatch(e.taskId, e.attemptId<% if (serviceClasses) { %>, Tier.valueOf(e.serviceClass.name)<% } %>)

    @EventHandler
    fun on(e: InferenceCancellationQueuedEvent) = cancel(e.taskId, e.attemptId, e.queuedAt.toString())

    @EventHandler
    fun on(e: InferenceScanQueuedEvent) = scan()
}
