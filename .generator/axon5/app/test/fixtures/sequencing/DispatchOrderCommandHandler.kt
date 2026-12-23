package tech.medo.orders.dispatchorder

import org.axonframework.messaging.commandhandling.annotation.CommandHandler
import org.springframework.jdbc.core.JdbcTemplate
import org.springframework.stereotype.Component

// Count actual command deliveries without appending other event types at the cutover boundary.
// No uniqueness constraint or idempotency filter may hide a second dispatch.
@Component
class DispatchOrderCommandHandler(private val db: JdbcTemplate) {
    @CommandHandler
    fun handle(command: DispatchOrderCommand) {
        db.update("""insert into c4_writes(projection,worker,order_id,label)
            values ('dispatch_order',current_setting('application_name'),?,?)""",
            command.orderId, command.correlation)
    }
}
