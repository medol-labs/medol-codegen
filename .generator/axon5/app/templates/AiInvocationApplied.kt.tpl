package <%= rootPackage %>.shared.infrastructure.ai

import org.axonframework.eventsourcing.annotation.EventSourcingHandler
import org.axonframework.eventsourcing.annotation.EventTag
import org.axonframework.eventsourcing.annotation.reflection.EntityCreator
import org.axonframework.extension.spring.stereotype.EventSourced
import org.axonframework.messaging.eventhandling.annotation.Event

private const val APPLIED_TAG = "__medol_ai_invocation_applied"

@Event
data class AiInvocationApplied(
    @EventTag(key = APPLIED_TAG) val invocationId: String,
)

@EventSourced(idType = String::class, tagKey = APPLIED_TAG)
class AiInvocationApplicationState @EntityCreator constructor() {
    private var recorded: Boolean = false
    val applied: Boolean
        get() = recorded

    @EventSourcingHandler
    fun evolve(event: AiInvocationApplied): AiInvocationApplicationState = apply { recorded = true }
}
