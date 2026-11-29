package <%= rootPackage %>.iam.infrastructure.security

import java.util.UUID
import javax.sql.DataSource
import org.springframework.http.HttpStatus
import org.springframework.jdbc.core.JdbcTemplate
import org.springframework.jdbc.datasource.SingleConnectionDataSource
import org.springframework.stereotype.Component
import org.springframework.web.server.ResponseStatusException

internal const val ADMIN_ROLE = "ADMIN"

@Component
class IamAdminSetupStore(
    private val dataSource: DataSource,
    private val identities: AuthIdentityRepository,
) {
    private val jdbc = JdbcTemplate(dataSource)

    fun isCompleted(): Boolean {
        val current = read(jdbc)
        if (current.completed || current.admin != null || !identities.hasUserWithRole(ADMIN_ROLE)) {
            return current.completed
        }

        return locked { connection, state -> reconcile(connection, state).completed }
    }

    fun claim(admin: InitialAdmin): InitialAdmin {
        val result = locked { connection, current ->
            val state = reconcile(connection, current)
            if (state.completed) return@locked null

            state.admin?.let { existing ->
                if (existing.userSource != admin.userSource ||
                    (admin.userSource == "LOCAL" && existing.username != admin.username) ||
                    (admin.userSource != "LOCAL" && existing.providerSubject != admin.providerSubject)
                ) {
                    throw ResponseStatusException(HttpStatus.BAD_REQUEST, "Retry setup with the original administrator account.")
                }
                return@locked existing
            }

            connection.update(
                """update iam_admin_setup set user_account_id = ?, username = ?, provider_subject = ?, user_source = ?
                    where id = 1""",
                admin.userAccountId, admin.username, admin.providerSubject, admin.userSource,
            )
            admin
        }
        return result ?: alreadyInitialized()
    }

    fun seedAuthorization(admin: InitialAdmin, initialize: () -> Unit) = locked { connection, state ->
        requireClaim(state, admin)
        if (!state.authorizationSeeded) {
            initialize()
            connection.update("update iam_admin_setup set authorization_seeded_at = current_timestamp where id = 1")
        }
    }

    fun complete(admin: InitialAdmin, initialize: () -> Unit) = locked { connection, state ->
        requireClaim(state, admin)
        check(state.authorizationSeeded) { "The administrator authorization seed is incomplete." }
        initialize()
        markCompleted(connection)
    }

    private fun requireClaim(state: SetupState, admin: InitialAdmin) {
        if (state.completed) alreadyInitialized()
        check(state.admin == admin) { "The administrator setup claim changed." }
    }

    private fun reconcile(connection: JdbcTemplate, state: SetupState): SetupState {
        if (state.completed || state.admin != null || !identities.hasUserWithRole(ADMIN_ROLE)) return state
        markCompleted(connection)
        return state.copy(completed = true)
    }

    private fun markCompleted(connection: JdbcTemplate) {
        connection.update("update iam_admin_setup set completed_at = current_timestamp where id = 1")
    }

    private fun read(connection: JdbcTemplate, lock: Boolean = false): SetupState {
        val suffix = if (lock) " for update" else ""
        return checkNotNull(connection.queryForObject(
            "select user_account_id, username, provider_subject, user_source, authorization_seeded_at, completed_at from iam_admin_setup where id = 1" + suffix,
        ) { rs, _ ->
            val admin = rs.getObject("user_account_id", UUID::class.java)?.let { id ->
                InitialAdmin(id, rs.getString("username"), rs.getString("provider_subject"), rs.getString("user_source"))
            }
            SetupState(
                admin, rs.getObject("authorization_seeded_at") != null, rs.getObject("completed_at") != null,
            )
        })
    }

    // Keep the row lock on its own connection while Axon commits on another resource.
    private fun <T> locked(action: (JdbcTemplate, SetupState) -> T): T = dataSource.connection.use { connection ->
        connection.autoCommit = false
        val lockedJdbc = JdbcTemplate(SingleConnectionDataSource(connection, true))
        try {
            val result = action(lockedJdbc, read(lockedJdbc, lock = true))
            connection.commit()
            result
        } catch (failure: Throwable) {
            connection.rollback()
            throw failure
        }
    }

    private fun alreadyInitialized(): Nothing =
        throw ResponseStatusException(HttpStatus.CONFLICT, "Admin account is already initialized.")

    private data class SetupState(
        val admin: InitialAdmin?,
        val authorizationSeeded: Boolean,
        val completed: Boolean,
    )
}

data class InitialAdmin(
    val userAccountId: UUID,
    val username: String,
    val providerSubject: String,
    val userSource: String,
)
