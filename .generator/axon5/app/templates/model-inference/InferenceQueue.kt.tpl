package <%= rootPackage %>.modelinference.runtime

import <%= rootPackage %>.modelinference.events.*
import <%= rootPackage %>.shared.infrastructure.execution.WorkAvailable
import org.springframework.context.ApplicationEventPublisher
import org.axonframework.messaging.core.annotation.Namespace
import org.axonframework.messaging.eventhandling.annotation.EventHandler
import org.axonframework.messaging.eventhandling.replay.annotation.DisallowReplay
import org.springframework.jdbc.core.JdbcTemplate
import org.springframework.stereotype.Component
import java.util.UUID
<% if (serviceClasses) { -%>
import <%= rootPackage %>.modelinference.domain.types.InferenceServiceClass
import org.springframework.jdbc.support.JdbcTransactionManager
import org.springframework.transaction.support.TransactionTemplate

data class InferenceLimits(val perSecond: Int = 0, val maxInFlight: Int = 0) {
    init { require(perSecond >= 0 && maxInFlight >= 0) { "Inference limits cannot be negative" } }
    val enabled get() = perSecond > 0 || maxInFlight > 0
}

internal const val INTERACTIVE_SIGNAL = "model-inference.submit.interactive"
internal const val BATCH_SIGNAL = "model-inference.submit.batch"
private fun signal(tier: InferenceServiceClass) = when (tier) {
    InferenceServiceClass.BATCH -> BATCH_SIGNAL
    InferenceServiceClass.INTERACTIVE -> INTERACTIVE_SIGNAL
}
<% } -%>

data class InferenceWork(val task: UUID, val attempt: UUID, val action: String, val lease: UUID, val receipt: String?<% if (serviceClasses) { %>,
    val serviceClass: InferenceServiceClass, val observationStep: Int, val hintSequence: Long<% } %>)

<% if (!serviceClasses) { -%>
internal const val SUBMIT_SIGNAL = "model-inference.submit"
<% } -%>
internal const val CONTROL_SIGNAL = "model-inference.control"

enum class InferenceLane(val filter: String) {
<% if (serviceClasses) { -%>
    BATCH("and action = 'submit' and service_class = 'BATCH'"),
    INTERACTIVE("and action = 'submit' and service_class = 'INTERACTIVE'"),
<% } -%>
    ALL(""),
    SUBMIT("and action = 'submit'"),
    CONTROL("and action <> 'submit'")
}

@Component
@Namespace("model-inference-queue")
@DisallowReplay
class InferenceQueue(private val jdbc: JdbcTemplate, private val events: ApplicationEventPublisher) {
    @EventHandler
    fun on(e: InferenceDispatchQueuedEvent) {
<% if (serviceClasses) { -%>
        val inserted = jdbc.update("""insert into medol_inference_work(task_id,attempt_id,action,due_ms,service_class)
            values (?,?,'submit',?,?) on conflict do nothing""",
            e.taskId, e.attemptId, System.currentTimeMillis(), e.serviceClass.name)
        if (inserted == 1) events.publishEvent(WorkAvailable(signal(e.serviceClass)))
        else {
            // A cancellation can reserve this key first. Fill its class without resurrecting work.
            jdbc.update("""update medol_inference_work set service_class=? where task_id=? and attempt_id=?
                and cancel_at is not null and admitted_ms is null and service_class<>?""",
                e.serviceClass.name, e.taskId, e.attemptId, e.serviceClass.name)
        }
<% } else { -%>
        val inserted = jdbc.update("""insert into medol_inference_work(task_id,attempt_id,action,due_ms)
            values (?,?,'submit',0) on conflict do nothing""", e.taskId, e.attemptId)
        if (inserted == 1) events.publishEvent(WorkAvailable(SUBMIT_SIGNAL))
<% } -%>
    }

    @EventHandler
    fun on(e: InferenceCancellationQueuedEvent) {
        // A cancellation can arrive before dispatch. Reserve the same attempt key
        // and fence any running lease without erasing a saved terminal receipt.
        val at = e.queuedAt.toString()
        val inserted = jdbc.update("""insert into medol_inference_work(task_id,attempt_id,action,due_ms,cancel_at)
            values (?,?,'cancel',0,?) on conflict do nothing""", e.taskId, e.attemptId, at)
        if (inserted == 1 || jdbc.update("""update medol_inference_work set action='cancel', due_ms=0,
            lease_id=null, lease_until=0, cancel_at=? where task_id=? and attempt_id=?
            and action <> 'done' and (cancel_at is null or cancel_at < ?)""", at, e.taskId, e.attemptId, at) == 1)
            events.publishEvent(WorkAvailable(CONTROL_SIGNAL))
    }

    @EventHandler
    fun on(e: InferenceScanQueuedEvent) {
<% if (serviceClasses) { -%>
        // Periodic scanner hints must not undo per-attempt backoff.
        events.publishEvent(WorkAvailable(CONTROL_SIGNAL))
    }

    fun nextObservationMs(): Long? =
        jdbc.queryForObject("select min(due_ms) from medol_inference_work where action='observe' and lease_until=0", Long::class.java)

    internal fun requestObservation(task: UUID, attempt: UUID, sequence: Long): Boolean {
        val accepted = jdbc.update("""update medol_inference_work set hint_sequence=?,due_ms=0
            where task_id=? and attempt_id=? and action in ('submitting','observe')
            and hint_sequence<?""", sequence, task, attempt, sequence) == 1
        if (accepted) events.publishEvent(WorkAvailable(CONTROL_SIGNAL))
        return accepted
    }

    // A hint arriving while submit/observe is in flight must survive release.
    fun observeLater(w: InferenceWork, delayMs: Long) {
        val released = jdbc.update("""update medol_inference_work set action='observe',
            due_ms=case when hint_sequence>? then 0 else cast(? as bigint) end,
            observation_step=least(observation_step+1,30),lease_id=null,lease_until=0,receipt=null
            where task_id=? and attempt_id=? and lease_id=?""",
            w.hintSequence, System.currentTimeMillis() + delayMs, w.task, w.attempt, w.lease)
        if (released == 1 && w.action == "submit") events.publishEvent(WorkAvailable(CONTROL_SIGNAL))
    }
<% } else { -%>
        if (jdbc.update("update medol_inference_work set due_ms=0 where action='observe' and lease_until=0") > 0)
            events.publishEvent(WorkAvailable(CONTROL_SIGNAL))
    }
<% } -%>

    fun claim(now: Long = System.currentTimeMillis(), lane: InferenceLane = InferenceLane.ALL<% if (serviceClasses) { %>,
              limits: InferenceLimits = InferenceLimits()<% } %>): InferenceWork? {
        // A concurrent winner must not strand other ready work behind the first row.
        val candidates = jdbc.query("""select task_id,attempt_id,action<% if (serviceClasses) { %>,service_class,observation_step,hint_sequence<% } %> from medol_inference_work
            where due_ms<=? and lease_until<=? and action <> 'done' ${lane.filter}
            order by due_ms,<% if (serviceClasses) { %>enqueue_seq,<% } %>task_id,attempt_id limit 16""",
            { rs, _ -> InferenceWork(rs.getObject(1, UUID::class.java), rs.getObject(2, UUID::class.java),
                rs.getString(3), UUID.randomUUID(), null<% if (serviceClasses) { %>, InferenceServiceClass.valueOf(rs.getString(4)), rs.getInt(5), rs.getLong(6)<% } %>) }, now, now)
<% if (serviceClasses) { -%>
        // Advisory only. Competing replicas must check again inside begin().
        if (limits.enabled && candidates.isNotEmpty() && !available(candidates.first().serviceClass, limits, databaseTime())) return null
<% } -%>
        for (w in candidates) {
            val count = jdbc.update("""update medol_inference_work set lease_id=?,lease_until=?
                where task_id=? and attempt_id=? and action=?<% if (serviceClasses) { %> ${lane.filter}<% } %> and due_ms<=? and lease_until<=?""",
                w.lease, now + 60000, w.task, w.attempt, w.action, now, now)
            if (count == 1) {
                // Read the receipt under the winning lease, not from a stale candidate snapshot.
                return jdbc.query("""select receipt from medol_inference_work
                    where task_id=? and attempt_id=? and lease_id=?""",
                    { rs, _ -> w.copy(receipt = rs.getString(1)) }, w.task, w.attempt, w.lease).singleOrNull()
            }
        }
        return null
    }

<% if (serviceClasses) { -%>
    private val admission by lazy {
        TransactionTemplate(JdbcTransactionManager(requireNotNull(jdbc.dataSource))).apply {
            isolationLevel = org.springframework.transaction.TransactionDefinition.ISOLATION_READ_COMMITTED
        }
    }

    // PostgreSQL current_timestamp freezes at transaction start, before the row lock.
    private val clockQuery by lazy {
        val postgres = jdbc.execute(org.springframework.jdbc.core.ConnectionCallback {
            it.metaData.databaseProductName == "PostgreSQL"
        })
        if (postgres == true) "select clock_timestamp()" else "select current_timestamp"
    }
    private fun databaseTime() = requireNotNull(jdbc.queryForObject(clockQuery, java.sql.Timestamp::class.java)).time

    private fun available(tier: InferenceServiceClass, limits: InferenceLimits, now: Long): Boolean {
        if (limits.maxInFlight > 0) {
            val active = jdbc.queryForObject("""select count(*) from medol_inference_work
                where service_class=? and action in ('submitting','observe','cancel','cancelling')
                and admitted_ms is not null""", Long::class.java, tier.name)!!
            if (active >= limits.maxInFlight) return false
        }
        if (limits.perSecond == 0) return true
        val recent = jdbc.queryForObject("""select count(*) from medol_inference_work
            where service_class=? and admitted_ms>?""", Long::class.java, tier.name, now - 1000)!!
        return recent < limits.perSecond
    }

    // A pre-upgrade pending row may be backfilled as BATCH even though its task
    // already has a frozen service class. Re-route under the lease before any I/O.
    fun reroute(w: InferenceWork, tier: InferenceServiceClass) {
        if (jdbc.update("""update medol_inference_work set service_class=?,lease_id=null,lease_until=0
            where task_id=? and attempt_id=? and lease_id=? and action='submit'""",
            tier.name, w.task, w.attempt, w.lease) == 1) events.publishEvent(WorkAvailable(signal(tier)))
    }

    // Serialize only the admission check and the lease transition for one class.
    // Keep the database lock out of provider calls and the control path.
    fun begin(w: InferenceWork, timeout: Long, limits: InferenceLimits = InferenceLimits()): Boolean {
        if (w.action != "submit") return beginControl(w, timeout)
        fun admit(now: Long) = jdbc.update("""update medol_inference_work
            set action='submitting',lease_until=?,admitted_ms=?,receipt=null
            where task_id=? and attempt_id=? and lease_id=? and action='submit' and service_class=?""",
            System.currentTimeMillis() + (timeout + 30) * 1000, now, w.task, w.attempt, w.lease, w.serviceClass.name) == 1
        if (!limits.enabled) return admit(System.currentTimeMillis())
        return admission.execute {
            jdbc.queryForObject("select service_class from medol_inference_admission where service_class=? for update",
                String::class.java, w.serviceClass.name)
            val now = databaseTime()
            if (available(w.serviceClass, limits, now)) admit(now)
            else {
                jdbc.update("""update medol_inference_work set lease_id=null,lease_until=0
                    where task_id=? and attempt_id=? and lease_id=?""", w.task, w.attempt, w.lease)
                false
            }
        } == true
    }

    private fun beginControl(w: InferenceWork, timeout: Long): Boolean =
<% } else { -%>
    // Persist intent before network I/O. A lost lease must reconcile, never submit again.
    fun begin(w: InferenceWork, timeout: Long): Boolean =
<% } -%>
        jdbc.update("""update medol_inference_work set action=?,lease_until=?,receipt=null
            where task_id=? and attempt_id=? and lease_id=?""",
            when (w.action) { "submit" -> "submitting"; "cancel" -> "cancelling"; else -> "observe" },
            System.currentTimeMillis() + (timeout + 30) * 1000, w.task, w.attempt, w.lease) == 1

    fun save(w: InferenceWork, receipt: String): Boolean =
        jdbc.update("update medol_inference_work set receipt=? where task_id=? and attempt_id=? and lease_id=?",
            receipt, w.task, w.attempt, w.lease) == 1

    fun defer(w: InferenceWork) {
        jdbc.update("update medol_inference_work set due_ms=?,lease_id=null,lease_until=0 where task_id=? and attempt_id=? and lease_id=?",
            System.currentTimeMillis() + 10000, w.task, w.attempt, w.lease)
    }
    fun release(w: InferenceWork, action: String, delay: Long = 0) {
        <% if (serviceClasses) { %>val released = <% } %>jdbc.update("""update medol_inference_work set action=?,due_ms=?,lease_id=null,lease_until=0,
            receipt=null where task_id=? and attempt_id=? and lease_id=?""",
            action, if (action == "done") Long.MAX_VALUE else System.currentTimeMillis() + delay,
            w.task, w.attempt, w.lease)
<% if (serviceClasses) { -%>
        // A terminal observation or cancellation returns capacity to a different pool.
        if (released == 1 && action == "done" && w.action != "submit")
            events.publishEvent(WorkAvailable(signal(w.serviceClass)))
<% } -%>
    }
}
