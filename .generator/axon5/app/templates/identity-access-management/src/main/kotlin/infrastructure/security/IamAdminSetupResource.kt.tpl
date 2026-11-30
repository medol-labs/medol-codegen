package <%= rootPackage %>.iam.infrastructure.security

import jakarta.servlet.http.HttpServletRequest
import java.nio.charset.StandardCharsets
import java.sql.SQLException
import java.util.UUID
import java.util.concurrent.CompletionException
import org.axonframework.messaging.commandhandling.gateway.CommandGateway
import org.axonframework.messaging.core.Metadata
import org.slf4j.LoggerFactory
import org.springframework.beans.factory.ObjectProvider
import org.springframework.dao.DataAccessException
import org.springframework.http.CacheControl
import org.springframework.http.HttpHeaders
import org.springframework.http.HttpStatus
import org.springframework.http.ProblemDetail
import org.springframework.http.ResponseEntity
import org.springframework.security.crypto.password.PasswordEncoder
import org.springframework.security.oauth2.jwt.Jwt
import org.springframework.web.bind.annotation.ExceptionHandler
import org.springframework.web.bind.annotation.GetMapping
import org.springframework.web.bind.annotation.PostMapping
import org.springframework.web.bind.annotation.RequestBody
import org.springframework.web.bind.annotation.RequestMapping
import org.springframework.web.bind.annotation.ResponseStatus
import org.springframework.web.bind.annotation.RestController
import org.springframework.web.server.ResponseStatusException
import <%= rootPackage %>.shared.application.metadata.MetadataFactory
import <%= rootPackage %>.shared.security.MedolSecurityProperties
import <%= rootPackage %>.shared.security.SupabaseJwtVerifier

@RestController
@RequestMapping("/api/auth")
class IamAdminSetupResource(
    private val properties: MedolSecurityProperties,
    private val setupStore: IamAdminSetupStore,
    private val authorizationBootstrap: IamAuthorizationBootstrap,
    private val commandGateway: CommandGateway,
    private val passwordEncoder: PasswordEncoder,
    private val supabase: SupabaseJwtVerifier,
    private val setupInitializers: ObjectProvider<IamAdminSetupInitializer>,
) {
    private val logger = LoggerFactory.getLogger(javaClass)

    @ExceptionHandler(DataAccessException::class, SQLException::class, CompletionException::class)
    fun setupUnavailable(failure: Exception): ProblemDetail {
        logger.error("Administrator setup could not be completed", failure)
        return ProblemDetail.forStatusAndDetail(
            HttpStatus.SERVICE_UNAVAILABLE, "Administrator setup is temporarily unavailable.",
        )
    }

    @GetMapping("/admin-setup-status")
    fun status(): ResponseEntity<AdminSetupStatus> {
        val supported = properties.provider.equals("local", ignoreCase = true) ||
            properties.provider.equals("supabase", ignoreCase = true)
        val available = supported && properties.adminBootstrap.enabled &&
            properties.adminBootstrap.setupToken.isNotBlank() && !setupStore.isCompleted()
        return ResponseEntity.ok().cacheControl(CacheControl.noStore()).body(AdminSetupStatus(available))
    }

    @PostMapping("/setup-admin")
    @ResponseStatus(HttpStatus.OK)
    fun setupLocalAdmin(
        @RequestBody request: LocalAdminSetupRequest,
        servletRequest: HttpServletRequest,
    ): AdminSetupResponse {
        requireProvider("local", "Local admin setup is only available when local auth is enabled.")
        validateSetupToken(request.setupToken)

        val userId = UUID.randomUUID()
        val username = request.username.trim().ifBlank {
            throw ResponseStatusException(HttpStatus.BAD_REQUEST, "Username is required.")
        }
        val password = request.password.ifBlank {
            throw ResponseStatusException(HttpStatus.BAD_REQUEST, "Password is required.")
        }

        return initializeAdmin(
            requestedAdmin = InitialAdmin(userId, username, userId.toString(), "LOCAL"),
            passwordHash = { passwordEncoder.encode(password) },
            servletRequest = servletRequest,
        )
    }

    @PostMapping("/setup-supabase-admin")
    @ResponseStatus(HttpStatus.OK)
    fun setupSupabaseAdmin(
        @RequestBody request: SupabaseAdminSetupRequest,
        servletRequest: HttpServletRequest,
    ): AdminSetupResponse {
        requireProvider("supabase", "Supabase admin setup is only available when Supabase auth is enabled.")
        validateSetupToken(request.setupToken)

        val jwt = decodeBearerJwt(servletRequest)
        val subject = jwt.subject?.trim().orEmpty().ifBlank {
            throw ResponseStatusException(HttpStatus.UNAUTHORIZED, "Supabase subject is required.")
        }
        val username = jwt.getClaimAsString("email")
            ?: jwt.getClaimAsString("username")
            ?: subject

        return initializeAdmin(
            requestedAdmin = InitialAdmin(subject.toStableUserId(), username, subject, "SUPABASE"),
            passwordHash = { null },
            servletRequest = servletRequest,
        )
    }

    private fun initializeAdmin(
        requestedAdmin: InitialAdmin,
        passwordHash: () -> String?,
        servletRequest: HttpServletRequest,
    ): AdminSetupResponse {
        val admin = setupStore.claim(requestedAdmin)
        val metadata = MetadataFactory.from(servletRequest)
        setupStore.seedAuthorization(admin) { authorizationBootstrap.initialize(metadata).join() }
        setupStore.complete(admin) {
            try {
                setupInitializers.orderedStream().forEach { it.initialize(metadata) }
            } catch (failure: Exception) {
                throw CompletionException(failure)
            }
            commandGateway.send(
                InitializeIamAdminCommand(
                    admin.userAccountId, admin.username, admin.providerSubject, admin.userSource, passwordHash(),
                ),
                metadata,
            ).resultMessage.join()
        }
        return AdminSetupResponse(admin.userAccountId, admin.username, ADMIN_ROLE)
    }

    private fun validateSetupToken(actual: String) {
        if (!properties.adminBootstrap.enabled) {
            throw ResponseStatusException(HttpStatus.NOT_FOUND, "Admin setup is disabled.")
        }
        val expected = properties.adminBootstrap.setupToken.trim()
        if (expected.isBlank()) {
            throw ResponseStatusException(HttpStatus.INTERNAL_SERVER_ERROR, "Admin setup token is not configured.")
        }
        if (actual.trim() != expected) {
            throw ResponseStatusException(HttpStatus.UNAUTHORIZED, "Invalid admin setup token.")
        }
    }

    private fun requireProvider(expected: String, message: String) {
        if (!properties.provider.equals(expected, ignoreCase = true)) {
            throw ResponseStatusException(HttpStatus.BAD_REQUEST, message)
        }
    }

    private fun decodeBearerJwt(request: HttpServletRequest): Jwt {
        val header = request.getHeader(HttpHeaders.AUTHORIZATION).orEmpty()
        val token = header.removePrefix("Bearer").trim()
        if (!header.startsWith("Bearer ", ignoreCase = true) || token.isBlank()) {
            throw ResponseStatusException(HttpStatus.UNAUTHORIZED, "Bearer token is required.")
        }
        return runCatching { supabase.decode(token) }
            .getOrElse { throw ResponseStatusException(HttpStatus.UNAUTHORIZED, "Invalid bearer token.", it) }
    }

    private fun String.toStableUserId(): UUID =
        runCatching { UUID.fromString(this) }
            .getOrElse { UUID.nameUUIDFromBytes(toByteArray(StandardCharsets.UTF_8)) }
}

fun interface IamAdminSetupInitializer {
    fun initialize(metadata: Metadata)
}

data class AdminSetupStatus(val available: Boolean)

data class LocalAdminSetupRequest(
    val setupToken: String = "",
    val username: String = "",
    val password: String = "",
)

data class SupabaseAdminSetupRequest(
    val setupToken: String = "",
)

data class AdminSetupResponse(
    val userAccountId: UUID,
    val username: String,
    val roleCode: String,
)
