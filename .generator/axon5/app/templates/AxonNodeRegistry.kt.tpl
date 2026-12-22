package <%= rootPackage %>.shared.infrastructure.configuration

import org.springframework.boot.context.properties.ConfigurationProperties
import java.time.Duration
import java.time.Instant
import java.util.UUID
import javax.sql.DataSource

@ConfigurationProperties("medol.axon.cluster")
data class AxonNodeSettings(
    val enabled: Boolean = false,
    val clusterId: String = "",
    val applicationId: String = "",
    val nodeId: String = "",
    val roles: Set<String> = setOf("consumer"),
    val weight: Int = 100,
    val heartbeatInterval: Duration = Duration.ofSeconds(5),
    val membershipTimeout: Duration = Duration.ofSeconds(20),
    val autoReady: Boolean = true
) {
    init {
        if (enabled) {
            val identifier = Regex("[A-Za-z0-9_.:-]{1,128}")
            require(listOf(clusterId, applicationId, nodeId).all(identifier::matches)) {
                "Axon cluster-id, application-id and node-id are required"
            }
            require(weight > 0 && roles.isNotEmpty() && roles.all(identifier::matches) &&
                roles.joinToString(",").length <= 1024) { "Invalid Axon consumer roles or weight" }
            require(heartbeatInterval.toMillis() >= 100 && membershipTimeout <= Duration.ofDays(1) &&
                membershipTimeout.toMillis() >= 3 * heartbeatInterval.toMillis()) {
                "Axon membership timeout must cover at least three heartbeats and be at most one day"
            }
        }
    }
}

enum class AxonNodeState { STARTING, READY, DRAINING, STOPPED, EXPIRED }

data class AxonMember(
    val nodeId: String, val generation: Long, val incarnationId: UUID, val state: AxonNodeState,
    val roles: Set<String>, val weight: Int, val processorCatalogDigest: String,
    val startedAt: Instant, val heartbeatAt: Instant, val expiresAt: Instant
)

/** Independent control transactions. Never join an event handler's transaction or use the Token table. */
class AxonNodeRegistry(private val dataSource: DataSource, private val settings: AxonNodeSettings) {
    private val scope = listOf(settings.clusterId, settings.applicationId)

    private fun <T> query(sql: String, args: List<Any>, read: (java.sql.ResultSet) -> T): List<T> =
        dataSource.connection.use { connection ->
            connection.autoCommit = true
            connection.prepareStatement(sql).use { statement ->
                statement.queryTimeout = settings.heartbeatInterval.seconds.coerceAtLeast(1).toInt()
                args.forEachIndexed { i, arg -> statement.setObject(i + 1, arg) }
                statement.executeQuery().use { rows -> buildList { while (rows.next()) add(read(rows)) } }
            }
        }

    internal fun register(id: UUID): Long {
        val sql = """
            insert into medol_axon_node as n
              (cluster_id,application_id,node_id,generation,incarnation_id,state,roles,weight,
               processor_catalog_digest,started_at,heartbeat_at,expires_at)
            values (?,?,?,1,?,'STARTING',?,?,'',clock_timestamp(),clock_timestamp(),
                    clock_timestamp()+? * interval '1 millisecond')
            on conflict (cluster_id,application_id,node_id) do update set
              generation=n.generation+1,incarnation_id=excluded.incarnation_id,state='STARTING',
              roles=excluded.roles,weight=excluded.weight,processor_catalog_digest='',
              started_at=clock_timestamp(),heartbeat_at=clock_timestamp(),
              expires_at=clock_timestamp()+? * interval '1 millisecond'
            where n.state='STOPPED' or n.expires_at<=clock_timestamp()
            returning generation
        """
        val ttl = settings.membershipTimeout.toMillis()
        return checkNotNull(query(sql, scope + listOf(settings.nodeId, id, settings.roles.sorted().joinToString(","),
            settings.weight, ttl, ttl)) { it.getLong(1) }.singleOrNull()) {
            "Axon node ${settings.nodeId} already has a live process"
        }
    }

    internal fun renew(id: UUID, generation: Long, state: AxonNodeState, catalog: String): Boolean {
        val sql = """
            update medol_axon_node set state=?,processor_catalog_digest=?,heartbeat_at=clock_timestamp(),
                expires_at=clock_timestamp()+? * interval '1 millisecond'
            where cluster_id=? and application_id=? and node_id=? and incarnation_id=? and generation=?
              and expires_at>clock_timestamp() and state<>'STOPPED'
              and (state=? or state='STARTING' or ? in ('DRAINING','STOPPED'))
            returning generation
        """
        require(state != AxonNodeState.EXPIRED)
        val ttl = if (state == AxonNodeState.STOPPED) 0L else settings.membershipTimeout.toMillis()
        return query(sql, listOf(state.name, catalog, ttl) + scope +
            listOf(settings.nodeId, id, generation, state.name, state.name)) { it.getLong(1) }.isNotEmpty()
    }

    /** EXPIRED is derived, so a crash needs no cleanup job and a stale process cannot revive the row. */
    fun members(): List<AxonMember> = query("""
        select *, case when state<>'STOPPED' and expires_at<=statement_timestamp() then 'EXPIRED'
                       else state end effective_state
        from medol_axon_node where cluster_id=? and application_id=? order by node_id
    """, scope) { row ->
        AxonMember(row.getString("node_id"), row.getLong("generation"), row.getObject("incarnation_id", UUID::class.java),
            AxonNodeState.valueOf(row.getString("effective_state")), row.getString("roles").split(',').toSet(),
            row.getInt("weight"), row.getString("processor_catalog_digest"),
            row.getTimestamp("started_at").toInstant(), row.getTimestamp("heartbeat_at").toInstant(),
            row.getTimestamp("expires_at").toInstant())
    }

    fun readyMembers(): List<AxonMember> = members().filter { it.state == AxonNodeState.READY }
}
