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

data class InferenceWork(val task: UUID, val attempt: UUID, val action: String, val lease: UUID, val receipt: String?)

internal const val SUBMIT_SIGNAL = "model-inference.submit"
internal const val CONTROL_SIGNAL = "model-inference.control"

enum class InferenceLane(val filter: String) {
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
        val inserted = jdbc.update("""insert into medol_inference_work(task_id,attempt_id,action,due_ms)
            values (?,?,'submit',0) on conflict do nothing""", e.taskId, e.attemptId)
        if (inserted == 1) events.publishEvent(WorkAvailable(SUBMIT_SIGNAL))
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
        if (jdbc.update("update medol_inference_work set due_ms=0 where action='observe' and lease_until=0") > 0)
            events.publishEvent(WorkAvailable(CONTROL_SIGNAL))
    }

    fun claim(now: Long = System.currentTimeMillis(), lane: InferenceLane = InferenceLane.ALL): InferenceWork? {
        // A concurrent winner must not strand other ready work behind the first row.
        val candidates = jdbc.query("""select task_id,attempt_id,action from medol_inference_work
            where due_ms<=? and lease_until<=? and action <> 'done' ${lane.filter}
            order by due_ms,task_id,attempt_id limit 16""",
            { rs, _ -> InferenceWork(rs.getObject(1, UUID::class.java), rs.getObject(2, UUID::class.java),
                rs.getString(3), UUID.randomUUID(), null) }, now, now)
        for (w in candidates) {
            val count = jdbc.update("""update medol_inference_work set lease_id=?,lease_until=?
                where task_id=? and attempt_id=? and action=? and due_ms<=? and lease_until<=?""",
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

    // Persist intent before network I/O. A lost lease must reconcile, never submit again.
    fun begin(w: InferenceWork, timeout: Long): Boolean =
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
        jdbc.update("""update medol_inference_work set action=?,due_ms=?,lease_id=null,lease_until=0,
            receipt=null where task_id=? and attempt_id=? and lease_id=?""",
            action, if (action == "done") Long.MAX_VALUE else System.currentTimeMillis() + delay,
            w.task, w.attempt, w.lease)
    }
}
