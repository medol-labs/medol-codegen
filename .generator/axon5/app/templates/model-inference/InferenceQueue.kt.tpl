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
import org.springframework.transaction.event.TransactionalEventListener
import tech.medo.ai.runtime.core.inference.BATCH_SIGNAL
import tech.medo.ai.runtime.core.inference.INTERACTIVE_SIGNAL
import tech.medo.ai.runtime.core.inference.SUBMIT_SIGNAL
import tech.medo.ai.runtime.core.inference.CONTROL_SIGNAL
import tech.medo.ai.runtime.core.inference.InferenceQueueStore
import tech.medo.ai.runtime.core.inference.InferenceSql
import <%= rootPackage %>.shared.infrastructure.configuration.RuntimeObservations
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
class InferenceQueue(jdbc: JdbcTemplate, private val timings: RuntimeObservations = RuntimeObservations(null, "local"),
                     private val events: ApplicationEventPublisher) :
    InferenceQueueStore(SpringInferenceSql(jdbc), { events.publishEvent(WorkAvailable(it)) }, tiered = <%= serviceClasses %>) {
    internal val tracing get() = timings.tracing
    internal val observer = if (!timings.observing) null else tech.medo.ai.runtime.core.inference.CapacityObserver {
        timings.capacity(it.stage.name, it.tier.name, it.notification, it.attempt, it.nanos, it.count, it.wallMs, it.tick)
    }

    internal fun capacityHint(tier: Tier, source: tech.medo.ai.runtime.core.inference.CapacityWake, id: java.util.UUID?) {
        events.publishEvent(WorkAvailable(tech.medo.ai.runtime.core.inference.signal(tier),
            <%= rootPackage %>.shared.infrastructure.execution.WakeOrigin.valueOf(source.name), id))
    }

    // The execution runtime receives the same local hint after commit, or immediately without a transaction.
    @TransactionalEventListener(fallbackExecution = true)
    fun observeSignal(event: WorkAvailable) {
        val lane = when (event.key) {
            BATCH_SIGNAL -> "BATCH"
            INTERACTIVE_SIGNAL -> "INTERACTIVE"
            SUBMIT_SIGNAL -> "SUBMIT"
            CONTROL_SIGNAL -> "CONTROL"
            else -> return
        }
        timings.signal(lane, event.publishedAtNanos)
    }

    @EventHandler
    fun on(e: InferenceDispatchQueuedEvent) =
        timings.stage("enqueue", <% if (serviceClasses) { %>e.serviceClass.name<% } else { %>"BATCH"<% } %>, e.attemptId) {
            dispatch(e.taskId, e.attemptId<% if (serviceClasses) { %>, Tier.valueOf(e.serviceClass.name)<% } %>)
        }

    @EventHandler
    fun on(e: InferenceCancellationQueuedEvent) = cancel(e.taskId, e.attemptId, e.queuedAt.toString())

    @EventHandler
    fun on(e: InferenceScanQueuedEvent) = scan()
}
