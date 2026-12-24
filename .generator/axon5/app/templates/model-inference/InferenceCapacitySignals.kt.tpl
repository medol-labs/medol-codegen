package <%= rootPackage %>.modelinference.runtime

import com.zaxxer.hikari.HikariConfig
import com.zaxxer.hikari.HikariDataSource
import org.slf4j.LoggerFactory
import org.springframework.beans.factory.annotation.Value
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty
import org.springframework.stereotype.Component
import org.springframework.transaction.support.TransactionSynchronization
import org.springframework.transaction.support.TransactionSynchronizationManager
import tech.medo.ai.runtime.core.inference.PostgresCapacityChannel
import javax.sql.DataSource

@Component
@ConditionalOnProperty(prefix = "medol.inference", name = ["worker-enabled"], havingValue = "true")
class InferenceCapacitySignals(
    queue: InferenceQueue,
    source: DataSource,
    @Value("\${medol.inference.capacity-notifications-enabled:false}") enabled: Boolean
) : AutoCloseable {
    private val log = LoggerFactory.getLogger(javaClass)
    private val pool: HikariDataSource?
    private var channel: PostgresCapacityChannel? = null
    private val gate = queue.enableCapacitySignals(afterCommit = ::afterCommit, observer = queue.observer,
        hint = queue::capacityHint, notifyPeer = { tier, attempt -> channel?.publish(tier, attempt) })

    init {
        val main = if (enabled && source.isWrapperFor(HikariDataSource::class.java))
            source.unwrap(HikariDataSource::class.java) else null
        pool = if (main != null && main.jdbcUrl?.startsWith("jdbc:postgresql:") == true) {
            val config = HikariConfig()
            main.copyStateTo(config)
            config.poolName = main.poolName + "-inference-capacity"
            config.maximumPoolSize = 1
            config.minimumIdle = 0
            config.connectionTimeout = 1000
            config.validationTimeout = 500
            config.initializationFailTimeout = -1
            config.isAutoCommit = true
            HikariDataSource(config)
        } else null
        if (enabled && pool == null) log.warn("Inference notifications require PostgreSQL and a Hikari JDBC URL. Using local wakeups and polling.")
        pool?.let { dedicated ->
            channel = PostgresCapacityChannel({ dedicated.connection }, gate::received) {
                log.warn("Inference notification session unavailable ({}), retrying with polling active", it.javaClass.simpleName)
            }.also { listener ->
                queue.observer?.let { listener.observe(it, gate::received, queue.tracing) }
                listener.start()
            }
        }
    }

    internal val listening get() = channel?.listening == true

    private fun afterCommit(callback: () -> Unit) {
        if (!TransactionSynchronizationManager.isActualTransactionActive()) return callback()
        if (!TransactionSynchronizationManager.isSynchronizationActive()) return
        TransactionSynchronizationManager.registerSynchronization(object : TransactionSynchronization {
            override fun afterCompletion(status: Int) {
                if (status == TransactionSynchronization.STATUS_COMMITTED) callback()
            }
        })
    }

    override fun close() {
        channel?.close()
        pool?.close()
    }
}
