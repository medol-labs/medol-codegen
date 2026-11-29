package <%= rootPackage %>.iam.infrastructure.security

import jakarta.servlet.http.HttpServletRequest
import java.util.UUID
import java.util.concurrent.CompletableFuture
import org.axonframework.messaging.commandhandling.gateway.CommandGateway
import org.springframework.http.CacheControl
import org.springframework.http.HttpStatus
import org.springframework.http.ResponseEntity
import org.springframework.security.core.Authentication
import org.springframework.security.crypto.password.PasswordEncoder
import org.springframework.web.bind.annotation.GetMapping
import org.springframework.web.bind.annotation.PutMapping
import org.springframework.web.bind.annotation.RequestBody
import org.springframework.web.bind.annotation.RequestMapping
import org.springframework.web.bind.annotation.ResponseStatus
import org.springframework.web.bind.annotation.RestController
import org.springframework.web.server.ResponseStatusException
import <%= rootPackage %>.shared.application.metadata.MetadataFactory
import <%= rootPackage %>.shared.security.CurrentUser
import <%= rootPackage %>.shared.security.MedolJwtAuthentication
import <%= rootPackage %>.shared.security.MedolSecurityProperties

@RestController
@RequestMapping("/api/auth/profile")
class IamProfileResource(
    private val properties: MedolSecurityProperties,
    private val identities: AuthIdentityRepository,
    private val commandGateway: CommandGateway,
    private val passwordEncoder: PasswordEncoder,
) {
    @GetMapping
    fun get(authentication: Authentication?): ResponseEntity<IamProfile> {
        val (identity, passwordProvider) = ownAccount(authentication)
        return ResponseEntity.ok().cacheControl(CacheControl.noStore())
            .body(identity.toProfile(passwordProvider))
    }

    @PutMapping
    fun update(
        @RequestBody request: UpdateIamProfileRequest,
        authentication: Authentication?,
        servletRequest: HttpServletRequest,
    ): CompletableFuture<IamProfile> {
        val (identity, passwordProvider) = ownAccount(authentication)
        val displayName = request.displayName?.trim()?.takeIf(String::isNotEmpty)
        val contactEmail = request.contactEmail?.trim()?.takeIf(String::isNotEmpty)
        if (displayName != null && displayName.length > 120) {
            throw ResponseStatusException(HttpStatus.BAD_REQUEST, "Display name must be at most 120 characters.")
        }
        if (contactEmail != null && (contactEmail.length > 254 || !CONTACT_EMAIL.matches(contactEmail))) {
            throw ResponseStatusException(HttpStatus.BAD_REQUEST, "Enter a valid contact email address.")
        }
        val command = UpdateOwnIamProfileCommand(identity.id, displayName, contactEmail)
        return commandGateway.send(command, MetadataFactory.from(servletRequest)).resultMessage.thenApply {
            identity.copy(displayName = displayName, contactEmail = contactEmail).toProfile(passwordProvider)
        }
    }

    @PutMapping("/password")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    fun changePassword(
        @RequestBody request: ChangeIamPasswordRequest,
        authentication: Authentication?,
        servletRequest: HttpServletRequest,
    ): CompletableFuture<Void> {
        val (identity, passwordProvider) = ownAccount(authentication)
        val hash = identity.passwordHash
        if (passwordProvider != "local" || hash == null) {
            throw ResponseStatusException(HttpStatus.FORBIDDEN, "This account does not use a local password.")
        }
        if (request.newPassword.isBlank() || request.newPassword.length < 8 || request.newPassword.toByteArray().size > 72) {
            throw ResponseStatusException(HttpStatus.BAD_REQUEST, "Use at least 8 characters and at most 72 UTF-8 bytes.")
        }
        if (request.currentPassword.toByteArray().size > 72 || !passwordEncoder.matches(request.currentPassword, hash)) {
            throw ResponseStatusException(HttpStatus.BAD_REQUEST, "The current password is incorrect.")
        }
        if (passwordEncoder.matches(request.newPassword, hash)) {
            throw ResponseStatusException(HttpStatus.BAD_REQUEST, "Choose a new password.")
        }
        val command = ChangeOwnIamPasswordCommand(identity.id, hash, passwordEncoder.encode(request.newPassword))
        return commandGateway.send(command, MetadataFactory.from(servletRequest)).resultMessage.thenAccept {}
    }

    private fun ownAccount(authentication: Authentication?): Pair<AuthIdentity, String> {
        val authenticated = authentication as? MedolJwtAuthentication
            ?: throw ResponseStatusException(HttpStatus.UNAUTHORIZED, "Sign in to access your account.")
        val principal = authenticated.principal as CurrentUser
        val provider = authenticated.jwt.getClaimAsString("provider")
        if (provider == "service-account") {
            throw ResponseStatusException(HttpStatus.FORBIDDEN, "A personal user session is required.")
        }
        val identity = identities.findById(principal.id)?.takeIf { it.active }
            ?: throw ResponseStatusException(HttpStatus.FORBIDDEN, "An active personal account is required.")
        val passwordProvider = when {
            provider == "local" && identity.passwordHash != null -> "local"
            provider == null && properties.provider.equals("supabase", ignoreCase = true) -> "supabase"
            else -> "external"
        }
        return identity to passwordProvider
    }

    private fun AuthIdentity.toProfile(passwordProvider: String) =
        IamProfile(id, username, displayName, contactEmail, roles, passwordProvider)

    private companion object {
        val CONTACT_EMAIL = Regex("""[^\s@]+@[^\s@]+\.[^\s@]+""")
    }
}

data class IamProfile(
    val id: UUID,
    val username: String,
    val displayName: String?,
    val contactEmail: String?,
    val roles: Set<String>,
    val passwordProvider: String,
)

data class UpdateIamProfileRequest(val displayName: String? = null, val contactEmail: String? = null)

class ChangeIamPasswordRequest(val currentPassword: String = "", val newPassword: String = "")
