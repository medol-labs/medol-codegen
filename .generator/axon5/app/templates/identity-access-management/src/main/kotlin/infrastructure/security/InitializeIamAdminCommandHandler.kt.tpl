package <%= rootPackage %>.iam.infrastructure.security

import java.util.UUID
import org.axonframework.messaging.commandhandling.annotation.Command
import org.axonframework.messaging.commandhandling.annotation.CommandHandler
import org.axonframework.messaging.eventhandling.gateway.EventAppender
import org.axonframework.modelling.annotation.InjectEntity
import org.axonframework.modelling.annotation.TargetEntityId
import org.springframework.stereotype.Component
import <%= rootPackage %>.identityaccessmanagement.events.RoleAssignedToUserEvent
import <%= rootPackage %>.identityaccessmanagement.events.UserAccountRegisteredEvent
import <%= rootPackage %>.identityaccessmanagement.useraccount.UserAccountSelection
import <%= rootPackage %>.identityaccessmanagement.useraccount.UserAccountState

@Command
data class InitializeIamAdminCommand(
    val userAccountId: UUID,
    val username: String,
    val providerSubject: String,
    val userSource: String,
    val passwordHash: String?,
) {
    @TargetEntityId
    val selection = UserAccountSelection(userAccountId = userAccountId)
}

@Component
class InitializeIamAdminCommandHandler {
    @CommandHandler
    fun handle(
        command: InitializeIamAdminCommand,
        @InjectEntity(idProperty = "userAccountId") state: UserAccountState,
        events: EventAppender,
    ) {
        if (state.username == null) {
            events.append(listOf(
                UserAccountRegisteredEvent(
                    userAccountId = command.userAccountId,
                    username = command.username,
                    providerSubject = command.providerSubject,
                    userSource = command.userSource,
                    passwordHash = command.passwordHash,
                ),
                RoleAssignedToUserEvent(userAccountId = command.userAccountId, roleCode = ADMIN_ROLE),
            ))
            return
        }

        check(state.providerSubject == command.providerSubject && state.userSource == command.userSource) {
            "The administrator account ID belongs to a different identity."
        }

        // A retry after the events were committed must leave the existing credentials intact.
        if (state.roleCode != ADMIN_ROLE) {
            events.append(listOf(RoleAssignedToUserEvent(userAccountId = command.userAccountId, roleCode = ADMIN_ROLE)))
        }
    }
}
