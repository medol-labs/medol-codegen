package <%= rootPackage %>.iam.infrastructure.security

import java.util.UUID
import org.axonframework.messaging.commandhandling.annotation.Command
import org.axonframework.messaging.commandhandling.annotation.CommandHandler
import org.axonframework.messaging.eventhandling.gateway.EventAppender
import org.axonframework.modelling.annotation.InjectEntity
import org.axonframework.modelling.annotation.TargetEntityId
import org.springframework.stereotype.Component
import <%= rootPackage %>.identityaccessmanagement.domain.states.UserAccountStateEnum
import <%= rootPackage %>.identityaccessmanagement.events.UserAccountPasswordChangedEvent
import <%= rootPackage %>.identityaccessmanagement.events.UserAccountProfileUpdatedEvent
import <%= rootPackage %>.identityaccessmanagement.useraccount.UserAccountSelection
import <%= rootPackage %>.identityaccessmanagement.useraccount.UserAccountState
import <%= rootPackage %>.shared.domain.CommandRejectedException
<% if (tenancyEnabled) { -%>
import com.fasterxml.jackson.annotation.JsonIgnore
import <%= rootPackage %>.shared.application.tenancy.TenantCommand
import <%= rootPackage %>.shared.application.tenancy.TenantScope
<% } -%>

@Command
data class UpdateOwnIamProfileCommand(
    val userAccountId: UUID,
    val displayName: String?,
    val contactEmail: String?,
) <%= tenancyEnabled ? ': IamProfileTenantCommand() ' : '' %>{
    @<%= iamTenantScoped ? 'get:' : '' %>TargetEntityId
<% if (iamTenantScoped) { -%>
    @get:JsonIgnore
    val selection get() = UserAccountSelection(userAccountId, medolTenantScope = requireNotNull(medolTenantScope))
<% } else { -%>
    val selection = UserAccountSelection(userAccountId = userAccountId)
<% } -%>
}

@Command
class ChangeOwnIamPasswordCommand(
    val userAccountId: UUID,
    val expectedPasswordHash: String,
    val passwordHash: String,
) <%= tenancyEnabled ? ': IamProfileTenantCommand() ' : '' %>{
    @<%= iamTenantScoped ? 'get:' : '' %>TargetEntityId
<% if (iamTenantScoped) { -%>
    @get:JsonIgnore
    val selection get() = UserAccountSelection(userAccountId, medolTenantScope = requireNotNull(medolTenantScope))
<% } else { -%>
    val selection = UserAccountSelection(userAccountId = userAccountId)
<% } -%>
}
<% if (tenancyEnabled) { %>
abstract class IamProfileTenantCommand : TenantCommand {
    @get:JsonIgnore
    override val medolTenantScoped = <%= iamTenantScoped %>
    @get:JsonIgnore
    @set:JsonIgnore
    override var medolTenantScope: String? = <%= iamTenantScoped ? 'TenantScope.current()?.tenantId' : 'null' %>
    @get:JsonIgnore
    @set:JsonIgnore
    override var medolTenantUser: String? = <%= iamTenantScoped ? 'TenantScope.current()?.userId' : 'null' %>
}
<% } -%>

@Component
class MaintainIamAccountCommandHandler {
    @CommandHandler
    fun update(
        command: UpdateOwnIamProfileCommand,
        @InjectEntity(idProperty = "<%= iamTenantScoped ? 'selection' : 'userAccountId' %>") state: UserAccountState,
        events: EventAppender,
    ) {
        requireActive(state)
        events.append(listOf(UserAccountProfileUpdatedEvent(command.userAccountId, command.displayName, command.contactEmail<%= iamTenantScoped ? ', medolTenantScope = command.selection.medolTenantScope' : '' %>)))
    }

    @CommandHandler
    fun changePassword(
        command: ChangeOwnIamPasswordCommand,
        @InjectEntity(idProperty = "<%= iamTenantScoped ? 'selection' : 'userAccountId' %>") state: UserAccountState,
        events: EventAppender,
    ) {
        requireActive(state)
        if (state.passwordHash != command.expectedPasswordHash) {
            throw CommandRejectedException(
                "IAM_PASSWORD_CHANGED", "account.profile.passwordRejected",
                message = "The current password has changed. Try again.",
            )
        }
        events.append(listOf(UserAccountPasswordChangedEvent(command.userAccountId, command.passwordHash, false<%= iamTenantScoped ? ', medolTenantScope = command.selection.medolTenantScope' : '' %>)))
    }

    private fun requireActive(state: UserAccountState) {
        if (state.currentState != UserAccountStateEnum.Active) {
            throw CommandRejectedException(
                "IAM_ACCOUNT_INACTIVE", "account.profile.loadError", message = "The account is not active.",
            )
        }
    }
}
