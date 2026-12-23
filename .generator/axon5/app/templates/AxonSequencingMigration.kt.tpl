package <%= rootPackage %>.shared.infrastructure.configuration

import com.fasterxml.jackson.core.JsonParser
import com.fasterxml.jackson.databind.DeserializationFeature
import com.fasterxml.jackson.databind.ObjectMapper
import org.axonframework.messaging.eventhandling.processing.streaming.token.GlobalSequenceTrackingToken
import org.springframework.boot.context.config.ConfigDataEnvironmentPostProcessor
import org.springframework.boot.context.properties.bind.Binder
import org.springframework.core.env.StandardEnvironment
import org.springframework.jdbc.datasource.DriverManagerDataSource
import <%= rootPackage %>.infra.umadb.GrpcUmaDbClient
import <%= rootPackage %>.infra.umadb.UmaDbClient
import <%= rootPackage %>.infra.umadb.UmaDbEventStorageProperties
import <%= rootPackage %>.shared.infrastructure.sequencing.EventSequencing
import java.security.MessageDigest
import java.sql.Connection
import java.sql.PreparedStatement
import java.time.Duration
import java.util.HexFormat

/** Offline entry point. Only the explicit drain path runs native Axon consumers. */
object AxonSequencingMigration {
    private val mapper = ObjectMapper().enable(JsonParser.Feature.STRICT_DUPLICATE_DETECTION)
        .enable(DeserializationFeature.FAIL_ON_TRAILING_TOKENS)
    internal fun hash(value: Any): String = HexFormat.of().formatHex(
        MessageDigest.getInstance("SHA-256").digest(mapper.writeValueAsBytes(value)))

    fun run(args: List<String>) {
        val options = args.associate { it.substringBefore('=') to it.substringAfter('=', "") }
        val approval = options["--apply"]
        val drain = options["--drain"]
        if (drain != null) {
            require(args.size == options.size && args.all {
                it == "--offline" || it.matches(Regex("--drain=[A-Za-z0-9_.:-]+(,[A-Za-z0-9_.:-]+)*|--timeout=[1-9][0-9]{0,3}|--apply=[a-f0-9]{64}"))
            } && ("--offline" in options) == (approval != null)) {
                "axon-sequencing --drain=NAME[,NAME...] [--timeout=SECONDS] [--offline --apply=PLAN]"
            }
        } else require(args.size == options.size && args.all {
            it == "--offline" || it.matches(Regex("--processor=.+|--target=(KEYED|SERIAL)|--(apply|rollback)=[a-f0-9]{64}"))
        } && "--processor" in options && (("--target" in options) xor ("--rollback" in options)) &&
            (("--offline" in options) == (approval != null))) {
            "axon-sequencing --processor=NAME (--target=KEYED|SERIAL | --rollback=ORIGINAL_PLAN) [--offline --apply=PLAN]"
        }
        val env = StandardEnvironment()
        ConfigDataEnvironmentPostProcessor.applyTo(env)
        val binder = Binder.get(env)
        val cluster = binder.bindOrCreate("medol.axon.cluster", AxonNodeSettings::class.java)
        val segments = binder.bindOrCreate("medol.axon.segments", AxonSegmentPolicy::class.java)
        val url = env.getRequiredProperty("spring.datasource.url")
        require(cluster.enabled && url.startsWith("jdbc:postgresql:") &&
            env.getProperty("medol.axon.event-storage") == "umadb" && !<%= tenancyEnabled %>) {
            "Requires clustered PostgreSQL JPA and a single non-tenant UmaDB source"
        }
        val target = env.getRequiredProperty("medol.axon.umadb.target")
        val props = UmaDbEventStorageProperties(target, env.getProperty("medol.axon.umadb.plaintext", "true").toBooleanStrict(),
            env.getProperty("medol.axon.umadb.api-key", ""), 1,
            Duration.parse(env.getProperty("medol.axon.umadb.request-timeout", "PT10S")))
        GrpcUmaDbClient(props).use { client ->
            val datasource = DriverManagerDataSource(url, env.getRequiredProperty("spring.datasource.username"),
                env.getRequiredProperty("spring.datasource.password"))
            datasource.connection.use { db ->
                if (drain != null) {
                    AxonSequencingDrain.execute(datasource, db, cluster, segments, client, props, drain.split(','),
                        options["--timeout"]?.toInt() ?: 120, approval)
                    return
                }
                val name = options.getValue("--processor")
                execute(db, cluster, name, segments.count(name), options["--target"], options["--rollback"], approval) {
                    boundary(client, target, it)
                }
            }
        }
    }

    internal data class Boundary(val position: Long, val source: String)

    internal fun boundary(client: UmaDbClient, endpoint: String, at: Long? = null, deadline: Long? = null): Boundary {
        fun <T> await(request: java.util.concurrent.CompletableFuture<T>): T =
            if (deadline == null) request.join()
            else request.get(deadline - System.nanoTime(), java.util.concurrent.TimeUnit.NANOSECONDS)
        val head = if (at == null) await(client.head()).position() else Math.subtractExact(at, 1L)
        check(head > 0) { "Cannot prove a boundary for an empty UmaDB source" }
        val last = await(client.read(UmaDbClient.ReadRequest(head, 1, 1, emptyList()))).events().single()
        check(last.position() == head && last.event().eventIdentifier().isNotBlank()) { "Unverifiable UmaDB head" }
        // Same convention as UmaDbEventStorageEngine.trackedContext and latestToken.
        return Boundary(Math.addExact(head, 1L), hash(listOf(endpoint, last.event().eventIdentifier())))
    }

    private fun Connection.bind(sql: String, values: List<Any?>): PreparedStatement =
        prepareStatement(sql).apply { values.forEachIndexed { i, value -> setObject(i + 1, value) } }

    internal fun verifyResume(db: Connection, name: String, cutover: AxonCutover, timeout: Int) {
        tokens(db, name, cutover.segments, Boundary(cutover.position, cutover.source), timeout)
    }

    internal fun tokens(db: Connection, name: String, count: Int, boundary: Boundary,
                        resumeTimeout: Int? = null, drainPositions: MutableList<Long>? = null): String {
        require(resumeTimeout == null || drainPositions == null)
        AxonSegmentPolicy.validateCount(count)
        val proof = mutableListOf<List<Any>>()
        db.bind("""
            select segment,mask,owner,token_type,token::text,lo_get(token),timestamp,xmin::text
            from token_entry where processor_name=? order by segment
        """, listOf(name)).use { query ->
            if (resumeTimeout != null) query.queryTimeout = resumeTimeout
            query.executeQuery().use { row ->
                while (row.next()) {
                    val id = row.getInt(1)
                    check(!row.wasNull() && id == proof.size && row.getInt(2) == count - 1 && !row.wasNull()) {
                        "Invalid segment topology for $name"
                    }
                    check(resumeTimeout != null || row.getString(3) == null) { "Claimed segment $name/$id" }
                    val bytes = checkNotNull(row.getBytes(6)) { "Missing Token at $name/$id" }
                    val tree = mapper.readTree(bytes)
                    val global = GlobalSequenceTrackingToken::class.java.name
                    val type = row.getString(4)
                    // Only a virgin empty-store replay marker can enter a drain, never a reset in progress.
                    val position = if (drainPositions != null && type == global.substringBeforeLast('.') + ".ReplayToken") {
                        check(tree == mapper.readTree("""{"tokenAtReset":{"@class":"$global","globalIndex":-1},"currentToken":null,"resetContext":""}""")) {
                            "Active or unsupported replay at $name/$id"
                        }
                        -1L
                    } else {
                        check(type == global) { "Unsupported, replaying or missing Token at $name/$id" }
                        val index = tree.path("globalIndex")
                        check(tree.isObject && tree.size() == 1 && index.isIntegralNumber && index.canConvertToLong()) {
                            "Invalid global Token at $name/$id"
                        }
                        index.longValue()
                    }
                    when {
                        drainPositions != null -> {
                            check(position == -1L || position in 1..boundary.position) { "Unsafe drain position at $name/$id" }
                            drainPositions.add(position)
                        }
                        resumeTimeout != null -> check(position >= boundary.position) { "Rewound Token at $name/$id" }
                        else -> check(position == boundary.position) { "Unsafe Token at $name/$id, boundary ${boundary.position}" }
                    }
                    proof.add(listOf(id, count - 1, row.getString(5), hash(bytes), row.getString(7), row.getString(8)))
                }
            }
        }
        check(proof.size == count) { "Expected $count segments for $name, found ${proof.size}" }
        return hash(proof)
    }

    private data class Policy(val mode: String, val digest: String, val epoch: Long)

    private fun rollbackTarget(
        db: Connection, scope: List<String>, original: String, current: Policy, count: Int,
        head: Boundary, readBoundary: (Long?) -> Boundary
    ): Policy {
        return db.bind("""
            select previous_mode,previous_digest,segment_count,token_position,source_fingerprint
            from medol_axon_sequencing_history
            where cluster_id=? and application_id=? and processor_name=? and plan_id=? and rollback_of is null
              and next_mode=? and next_digest=? and next_epoch=? and catalog_hash=?
        """, scope + listOf(original, current.mode, current.digest, current.epoch, EventSequencing.catalogHash)).use { query ->
            query.executeQuery().use { row ->
                check(row.next()) { "Rollback must reference the current switch in this deployment" }
                val originalBoundary = Boundary(row.getLong(4), row.getString(5))
                check(row.getInt(3) == count && head.position >= originalBoundary.position &&
                    readBoundary(originalBoundary.position) == originalBoundary) {
                    "Rollback cannot verify the original topology and UmaDB event at the cutover"
                }
                Policy(row.getString(1), row.getString(2), Math.addExact(current.epoch, 1L))
            }
        }
    }

    internal fun execute(
        db: Connection, cluster: AxonNodeSettings, name: String, count: Int, target: String?,
        rollback: String?, approval: String?, readBoundary: (Long?) -> Boundary
    ): String {
        require(db.autoCommit && cluster.enabled && ((target != null) xor (rollback != null)))
        val group = requireNotNull(EventSequencing.groups[name]) { "Unknown processor $name" }
        require(group.policy != null && group.digest != null && (target == null || target == group.candidate.name)) {
            "Only the mapped candidate for $name may be selected"
        }
        val methods = AxonSequencingGuard(AxonSequencingSettings()).expected.getValue(name)
        check(methods.isNotEmpty() && methods.distinct().size == methods.size)
        val legacy = AxonConsumptionContracts.legacyDigest(name, methods)
        val scope = listOf(cluster.clusterId, cluster.applicationId, name)
        val boundary = readBoundary(null)
        db.isReadOnly = approval == null
        db.autoCommit = false
        try {
            val database = db.createStatement().use { sql ->
                sql.execute("SET LOCAL lock_timeout = '3s'")
                sql.execute("SET LOCAL statement_timeout = '15s'")
                sql.execute("SET LOCAL idle_in_transaction_session_timeout = '30s'")
                if (approval != null) {
                    sql.execute("LOCK TABLE medol_axon_node, medol_axon_sequencing, medol_axon_sequencing_history IN SHARE ROW EXCLUSIVE MODE NOWAIT")
                    sql.execute("LOCK TABLE token_entry IN SHARE MODE NOWAIT")
                }
                sql.executeQuery("""select current_database(),current_schema(),current_user,
                    'token_entry'::regclass::oid,'medol_axon_sequencing'::regclass::oid,
                    inet_server_addr(),inet_server_port()""").use { rows ->
                    check(rows.next())
                    (1..7).map { rows.getString(it) }
                }
            }
            db.bind("""select 1 from medol_axon_node where cluster_id=? and application_id=?
                and state<>'STOPPED' and expires_at>clock_timestamp() limit 1""", scope.take(2)).use { query ->
                query.executeQuery().use { check(!it.next()) { "Stop all consumer processes and wait for registry expiry" } }
            }
            val (previous, version) = db.bind("""
                select effective_mode,effective_digest,epoch,xmin::text from medol_axon_sequencing
                where cluster_id=? and application_id=? and processor_name=? and not blocked
            """, scope).use { query ->
                query.executeQuery().use { row ->
                    check(row.next()) { "Missing or blocked effective policy for $name" }
                    Policy(row.getString(1), row.getString(2), row.getLong(3)) to row.getString(4)
                }
            }
            val next = if (rollback == null) {
                check(previous.mode == "LEGACY" && previous.digest == legacy) { "Source differs from registered LEGACY policy" }
                Policy(group.candidate.name, group.digest, Math.addExact(previous.epoch, 1L))
            } else {
                check(previous.mode == group.candidate.name && previous.digest == group.digest)
                rollbackTarget(db, scope, rollback, previous, count, boundary, readBoundary).also {
                    check(it.mode == "LEGACY" && it.digest == legacy) { "Historical policy incompatible with catalog" }
                }
            }
            val snapshot = tokens(db, name, count, boundary)
            val plan = hash(listOf("axon-sequencing-v1", database, scope, EventSequencing.catalogHash, version,
                previous, next, rollback, count, boundary, snapshot))
            if (approval != null) {
                check(approval == plan) { "Stale sequencing plan. Review a new dry run" }
                db.bind("""update medol_axon_sequencing set blocked=true
                    where cluster_id=? and application_id=? and processor_name=? and epoch=? and not blocked""",
                    scope + previous.epoch).use { check(it.executeUpdate() == 1) }
                db.bind("""update medol_axon_sequencing set effective_mode=?,effective_digest=?,epoch=?,blocked=false
                    where cluster_id=? and application_id=? and processor_name=? and epoch=? and blocked""",
                    listOf(next.mode, next.digest, next.epoch) + scope + previous.epoch).use { check(it.executeUpdate() == 1) }
                db.bind("""insert into medol_axon_sequencing_history
                    (plan_id,cluster_id,application_id,processor_name,previous_epoch,previous_mode,previous_digest,
                    next_epoch,next_mode,next_digest,segment_count,token_position,token_snapshot,source_fingerprint,catalog_hash,rollback_of)
                    values (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)""",
                    listOf(plan) + scope + listOf(previous.epoch, previous.mode, previous.digest, next.epoch, next.mode,
                        next.digest, count, boundary.position, snapshot, boundary.source, EventSequencing.catalogHash, rollback)
                ).use { check(it.executeUpdate() == 1) }
                check(tokens(db, name, count, boundary) == snapshot) { "Token snapshot changed" }
            }
            check(readBoundary(null) == boundary) { "UmaDB advanced or changed during maintenance" }
            db.commit()
            println("axon-sequencing ${if (approval == null) "DRY_RUN" else "APPLIED"} plan=$plan " +
                "cluster=${cluster.clusterId} application=${cluster.applicationId} processor=$name " +
                "segments=$count position=${boundary.position} from=$previous to=$next rollbackOf=$rollback")
            return plan
        } catch (failure: Throwable) {
            db.rollback()
            throw failure
        }
    }
}
