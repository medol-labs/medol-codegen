package <%= rootPackage %>.modelinference.runtime

import <%= rootPackage %>.modelinference.events.*
import org.axonframework.messaging.core.annotation.Namespace
import org.axonframework.messaging.eventhandling.annotation.EventHandler
import org.axonframework.messaging.eventhandling.replay.annotation.DisallowReplay
import org.springframework.jdbc.core.JdbcTemplate
import org.springframework.stereotype.Component
import java.util.UUID

data class InferenceWork(val task: UUID, val attempt: UUID, val action: String, val lease: UUID, val receipt: String?)

@Component
@Namespace("model-inference-queue")
@DisallowReplay
class InferenceQueue(private val jdbc: JdbcTemplate) {
    @EventHandler
    fun on(e: InferenceDispatchQueuedEvent) {
        jdbc.update("""insert into medol_inference_work(task_id,attempt_id,action,due_ms)
            values (?,?,'submit',0) on conflict do nothing""", e.taskId, e.attemptId)
    }

    @EventHandler
    fun on(e: InferenceCancellationQueuedEvent) {
        // Supersede an in-flight poll. Its lease can no longer overwrite this cancellation.
        val at = e.queuedAt.toString()
        jdbc.update("""update medol_inference_work set action='cancel', due_ms=0, lease_id=null,
            lease_until=0, cancel_at=?, receipt=null where task_id=? and attempt_id=?
            and action <> 'done' and (cancel_at is null or cancel_at < ?)""", at, e.taskId, e.attemptId, at)
    }

    @EventHandler
    fun on(e: InferenceScanQueuedEvent) {
        jdbc.update("update medol_inference_work set due_ms=0 where action='observe' and lease_until=0")
    }

    fun claim(now: Long = System.currentTimeMillis()): InferenceWork? {
        val lease = UUID.randomUUID()
        val w = jdbc.query("""select task_id,attempt_id,action,receipt from medol_inference_work
            where due_ms<=? and lease_until<=? and action <> 'done' order by due_ms,task_id limit 1""",
            { rs, _ -> InferenceWork(rs.getObject(1, UUID::class.java), rs.getObject(2, UUID::class.java),
                rs.getString(3), lease, rs.getString(4)) }, now, now).firstOrNull() ?: return null
        val count = jdbc.update("""update medol_inference_work set lease_id=?,lease_until=?
            where task_id=? and attempt_id=? and action=? and due_ms<=? and lease_until<=?""",
            lease, now + 60000, w.task, w.attempt, w.action, now, now)
        return w.takeIf { count == 1 }
    }

    // Persist intent before network I/O. A lost lease must reconcile, never submit again.
    fun begin(w: InferenceWork, timeout: Long): Boolean =
        jdbc.update("""update medol_inference_work set action=?,lease_until=?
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
