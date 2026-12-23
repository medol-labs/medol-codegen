package <%= rootPackage %>.shared.infrastructure.configuration

import com.zaxxer.hikari.HikariConfig
import com.zaxxer.hikari.HikariDataSource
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
    val autoReady: Boolean = true,
    val allocationEnabled: Boolean = false,
    val projectionRole: String = "consumer",
    val automationRole: String = "consumer",
    val runtimeRole: String = "consumer",
    val requiredRoles: Map<String, String> = emptyMap(),
    val joinDelay: Duration = Duration.ofSeconds(10),
    val handoverInterval: Duration = Duration.ofSeconds(5),
    val handoverBatch: Int = 32,
    val maxPendingReleases: Int = 64,
    val sequencingEpochs: Map<String, Long> = emptyMap(),
    val restartOnExpiry: Boolean = false
) {
    fun role(name: String): String = requiredRoles[name] ?: when {
        name.startsWith("readmodel-") -> projectionRole
        name.startsWith("automation-") || name.startsWith("integration-") -> automationRole
        else -> runtimeRole
    }

    init {
        if (enabled) {
            require(sequencingEpochs.all { it.key.isNotBlank() && it.value > 0 }) { "Invalid Axon sequencing epoch" }
            require(!joinDelay.isNegative && joinDelay <= Duration.ofDays(1) &&
                handoverInterval in Duration.ofMillis(1)..Duration.ofDays(1) &&
                handoverBatch > 0 && maxPendingReleases > 0) { "Invalid Axon allocation timing or limits" }
            val identifier = Regex("[A-Za-z0-9_.:-]{1,128}")
            require(listOf(clusterId, applicationId, nodeId).all(identifier::matches)) {
                "Axon cluster-id, application-id and node-id are required"
            }
            require((listOf(projectionRole, automationRole, runtimeRole) + requiredRoles.values).all(identifier::matches)
                && requiredRoles.keys.none { it.isBlank() }) { "Invalid Axon processor role" }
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

/** One reserved physical connection. Never expose it as a Spring DataSource or use it for discovery. */
class AxonLeaseConnections(source: DataSource, settings: AxonNodeSettings) : AutoCloseable {
    internal val pool: HikariDataSource

    init {
        val main = source.unwrap(HikariDataSource::class.java)
        val config = HikariConfig()
        main.copyStateTo(config)
        config.poolName = main.poolName + "-axon-lease"
        config.maximumPoolSize = 1
        config.minimumIdle = 1
        config.connectionTimeout = (settings.heartbeatInterval.toMillis() / 2).coerceIn(250L, 1000L)
        config.validationTimeout = minOf(500L, config.connectionTimeout)
        config.isAutoCommit = true
        config.initializationFailTimeout = -1
        pool = HikariDataSource(config)
    }

    override fun close() = pool.close()
}

/** Independent control transactions. Never join an event handler's transaction or modify the Token table. */
class AxonNodeRegistry @JvmOverloads constructor(
    private val dataSource: DataSource, private val settings: AxonNodeSettings,
    private val leases: DataSource = dataSource
) {
    private val timeout = settings.heartbeatInterval.seconds.coerceAtLeast(1).toInt()
    private val scope = listOf(settings.clusterId, settings.applicationId)

    private fun <T> query(sql: String, args: List<Any?>, pool: DataSource = dataSource, read: (java.sql.ResultSet) -> T): List<T> =
        pool.connection.use { connection ->
            connection.autoCommit = true
            connection.prepareStatement(sql).use { statement ->
                statement.queryTimeout = timeout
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
              roles=excluded.roles,weight=excluded.weight,processor_catalog_digest='',processor_catalog=null,allocation_ready_at=null,
              sequencing_contracts=null,sequencing_incarnation_id=null,
              started_at=clock_timestamp(),heartbeat_at=clock_timestamp(),
              expires_at=clock_timestamp()+? * interval '1 millisecond'
            where n.state='STOPPED' or n.expires_at<=clock_timestamp()
            returning generation
        """
        val ttl = settings.membershipTimeout.toMillis()
        return checkNotNull(query(sql, scope + listOf(settings.nodeId, id, settings.roles.sorted().joinToString(","),
            settings.weight, ttl, ttl), leases) { it.getLong(1) }.singleOrNull()) {
            "Axon node ${settings.nodeId} already has a live process"
        }
    }

    internal fun cutover(name: String, plan: String, epoch: Long): AxonCutover =
        checkNotNull(query("""
            select segment_count,token_position,source_fingerprint,catalog_hash,previous_digest
            from medol_axon_sequencing_history
            where cluster_id=? and application_id=? and processor_name=? and plan_id=? and next_epoch=?
              and previous_mode='LEGACY' and rollback_of is null
        """, scope + listOf(name, plan, epoch)) { row ->
            AxonCutover(plan, row.getInt(1), row.getLong(2), row.getString(3), row.getString(4), row.getString(5))
        }.singleOrNull()) { "No matching sequencing cutover for $name at epoch $epoch" }

    // Recheck the same immutable plan in the lease transaction, including during drain.
    private val cutoverMatch = """
        and (s.effective_mode='LEGACY' or exists (
            select 1 from medol_axon_sequencing_history h
            where h.plan_id=p.value->'cutover'->>'plan' and h.cluster_id=s.cluster_id
              and h.application_id=s.application_id and h.processor_name=s.processor_name
              and h.next_epoch=s.epoch and h.next_mode=s.effective_mode and h.next_digest=s.effective_digest
              and h.previous_mode='LEGACY' and h.rollback_of is null
              and h.previous_digest=p.value->'cutover'->>'previousDigest'
              and h.catalog_hash=p.value->'cutover'->>'catalog'
              and h.source_fingerprint=p.value->'cutover'->>'source'
              and h.token_position=(p.value->'cutover'->>'position')::bigint
              and h.segment_count=(p.value->'cutover'->>'segments')::int
        ))
    """

    internal fun renew(
        id: UUID, generation: Long, state: AxonNodeState, catalog: String, processors: String?,
        contracts: AxonConsumptionContracts, admission: Boolean
    ): Boolean {
        require(state != AxonNodeState.EXPIRED && (!admission || state == AxonNodeState.READY))
        val gated = state == AxonNodeState.READY || state == AxonNodeState.DRAINING
        val ttl = if (state == AxonNodeState.STOPPED) 0L else settings.membershipTimeout.toMillis()
        return leases.connection.use { connection ->
            // Hikari restores the network timeout on return. Admission may verify multiple cutovers.
            if (leases !== dataSource) connection.setNetworkTimeout(Runnable::run, (timeout + 1) * 1000)
            connection.autoCommit = false
            try {
                if (admission) contracts.policies.forEach { (name, policy) ->
                    policy.cutover?.let { AxonSequencingMigration.verifyResume(connection, name, it, timeout) }
                }
                // Bootstrap only epoch-one LEGACY groups, in deterministic order. A loser
                // reads the winner's committed contracts in the next READ COMMITTED statement.
                if (admission) connection.prepareStatement("""
                    insert into medol_axon_sequencing
                        (cluster_id,application_id,processor_name,effective_mode,effective_digest,epoch)
                    select ?,?,key,'LEGACY',value->>'digest',1 from jsonb_each(?::jsonb)
                    where value->>'mode'='LEGACY' and value->>'epoch'='1'
                    order by key on conflict do nothing
                """).use { ps ->
                    ps.queryTimeout = timeout
                    ps.setString(1, settings.clusterId)
                    ps.setString(2, settings.applicationId)
                    ps.setString(3, contracts.json)
                    ps.executeUpdate()
                }
                val accepted = connection.prepareStatement("""
                    with expected as (select ?::jsonb as bindings),
                    matched as materialized (
                        select s.processor_name from expected e, jsonb_each(e.bindings) p
                        join medol_axon_sequencing s on s.processor_name=p.key
                        where s.cluster_id=? and s.application_id=? and not s.blocked
                          and s.effective_mode=p.value->>'mode' and s.effective_digest=p.value->>'digest'
                          and s.epoch=(p.value->>'epoch')::bigint
                          ${if (contracts.policies.values.any { it.cutover != null }) cutoverMatch else "and s.effective_mode='LEGACY'"}
                        order by s.processor_name for share of s
                    )
                    update medol_axon_node set state=?,processor_catalog_digest=?,
                        sequencing_contracts=case when ? and state='STARTING' then bindings else sequencing_contracts end,
                        sequencing_incarnation_id=case when ? then incarnation_id else sequencing_incarnation_id end,
                        allocation_ready_at=case when ?='READY' then coalesce(allocation_ready_at,clock_timestamp()) end,
                        processor_catalog=coalesce(?,processor_catalog),heartbeat_at=clock_timestamp(),
                        expires_at=clock_timestamp()+? * interval '1 millisecond'
                    from expected
                    where cluster_id=? and application_id=? and node_id=? and incarnation_id=? and generation=?
                      and expires_at>clock_timestamp() and state<>'STOPPED'
                      and (state=? or state='STARTING' or ? in ('DRAINING','STOPPED'))
                      and (not ? or state='STARTING')
                      and (not ? or ((state='STARTING' or sequencing_contracts=bindings)
                           and (select count(*) from matched)=?))
                """).use { ps ->
                    ps.queryTimeout = timeout
                    val args = listOf(contracts.json) + scope + listOf(state.name, catalog, gated, gated, state.name, processors, ttl) +
                        scope + listOf(settings.nodeId, id, generation, state.name, state.name, admission, gated, contracts.names.size)
                    args.forEachIndexed { i, value -> ps.setObject(i + 1, value) }
                    ps.executeUpdate() == 1
                }
                if (accepted) connection.commit() else connection.rollback()
                accepted
            } catch (failure: Exception) {
                connection.rollback()
                throw failure
            }
        }
    }

    /** Read-only diagnostic view, never used to adopt a new epoch during startup. */
    fun sequencingPolicies(): Map<String, AxonEffectivePolicy> = query("""
        select processor_name,effective_mode,effective_digest,epoch,blocked
        from medol_axon_sequencing where cluster_id=? and application_id=? order by processor_name
    """, scope) { row ->
        row.getString(1) to AxonEffectivePolicy(row.getString(2), row.getString(3), row.getLong(4), row.getBoolean(5))
    }.toMap()

    /** Both discovery and actual topology come from one PostgreSQL statement snapshot. */
    internal fun allocationInputs(owner: String): AxonObservation {
        val nodes = mutableListOf<AxonCandidate>()
        val counts = mutableMapOf<String, Int>()
        val owned = mutableMapOf<String, Int>()
        var free = 0
        var unknown = 0
        query("""
            with ready as (
                select node_id,incarnation_id,generation,weight,processor_catalog,
                       allocation_ready_at + ? * interval '1 millisecond' <= statement_timestamp() as stable
                  from medol_axon_node
                 where cluster_id=? and application_id=? and state='READY'
                   and expires_at>statement_timestamp() and processor_catalog is not null
                   and sequencing_incarnation_id=incarnation_id and sequencing_contracts is not null
            )
            select node_id,incarnation_id,generation,weight,processor_catalog,stable,
                   null::text,null::int,null::int,null::int,null::int from ready
            union all
            select null,null,null,null,null,null,t.processor_name,count(*)::int,
                   count(*) filter(where t.owner=?)::int,
                   count(*) filter(where t.owner is null)::int,
                   count(*) filter(where t.owner is not null and r.node_id is null)::int
              from token_entry t left join ready r on t.owner='axon-' || r.incarnation_id::text
             group by t.processor_name
        """, listOf(settings.joinDelay.toMillis()) + scope + owner) { row ->
            if (row.getString(1) == null) {
                val name = row.getString(7)
                counts[name] = row.getInt(8)
                owned[name] = row.getInt(9)
                free += row.getInt(10)
                unknown += row.getInt(11)
            } else nodes.add(AxonCandidate(row.getString(1), row.getObject(2, UUID::class.java), row.getLong(3),
                row.getInt(4), AxonProcessorCatalog.decode(row.getString(5)), row.getBoolean(6)))
            Unit
        }
        return AxonObservation(nodes.sortedBy { it.nodeId }, counts, owned, free, unknown)
    }

    /** EXPIRED is derived, so a crash needs no cleanup job and a stale process cannot revive the row. */
    fun members(): List<AxonMember> = query("""
        select *, case when state='READY' and sequencing_incarnation_id is distinct from incarnation_id then 'EXPIRED'
                       when state<>'STOPPED' and expires_at<=statement_timestamp() then 'EXPIRED'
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
