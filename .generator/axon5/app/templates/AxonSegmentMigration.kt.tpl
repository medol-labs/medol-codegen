package <%= rootPackage %>.shared.infrastructure.configuration

import org.springframework.boot.context.config.ConfigDataEnvironmentPostProcessor
import org.springframework.boot.context.properties.bind.Binder
import org.springframework.core.env.StandardEnvironment
import java.security.MessageDigest
import java.sql.Connection
import java.sql.DriverManager

/** Offline PostgreSQL/JPA maintenance. Never start an application context or an event processor here. */
object AxonSegmentMigration {
    fun run(args: List<String>) {
        val options = args.associate { it.substringBefore('=') to it.substringAfter('=', "") }
        require(options.size == args.size && args.all {
            it == "--offline" || it == "--all" || it.matches(Regex("--(processor|target|apply)=.+"))
        } && (("--all" in options) xor ("--processor" in options))) {
            "axon-segments (--all | --processor=NAME) [--target=N] [--offline --apply=PLAN_ID]"
        }
        val approval = options["--apply"]
        require((approval != null) == ("--offline" in options)) { "Apply requires --offline and the reviewed plan ID" }
        val env = StandardEnvironment()
        ConfigDataEnvironmentPostProcessor.applyTo(env)
        val policy = Binder.get(env).bindOrCreate("medol.axon.segments", AxonSegmentPolicy::class.java)
        val url = env.getRequiredProperty("spring.datasource.url")
        require(url.startsWith("jdbc:postgresql:")) { "Only the PostgreSQL JPA token store is supported" }
        DriverManager.getConnection(url, env.getRequiredProperty("spring.datasource.username"),
            env.getRequiredProperty("spring.datasource.password")).use { db ->
            execute(db, policy, options["--processor"], options["--target"]?.toInt(), approval)
        }
    }

    private data class Entry(
        val id: Int, val mask: Int, val owner: String?, val timestamp: String,
        val type: String?, val payload: ByteArray?, val version: String
    ) {
        fun samePosition(other: Entry) = type == other.type && payload.contentEquals(other.payload)
    }

    private fun rows(db: Connection, processor: String?): Map<String, List<Entry>> {
        val sql = """SELECT processor_name, segment, mask, owner, timestamp, token_type, lo_get(token), xmin::text
            FROM token_entry ${if (processor != null) "WHERE processor_name = ?" else ""}
            ORDER BY processor_name, segment"""
        return db.prepareStatement(sql).use { query ->
            if (processor != null) query.setString(1, processor)
            query.executeQuery().use { rs ->
                val result = linkedMapOf<String, MutableList<Entry>>()
                while (rs.next()) result.getOrPut(rs.getString(1)) { mutableListOf() }.add(
                    Entry(rs.getInt(2), rs.getInt(3), rs.getString(4), rs.getString(5), rs.getString(6), rs.getBytes(7), rs.getString(8))
                )
                result
            }
        }
    }

    private fun issue(entries: List<Entry>, target: Int): String? {
        val size = entries.size
        if (size.countOneBits() != 1 || entries.withIndex().any { (i, e) -> e.id != i || e.mask != size - 1 })
            return "irregular segment topology"
        if (entries.any { it.owner != null }) return "claimed segments"
        if (size == target) return null
        if (entries.any { it.type !in supported || it.payload == null || it.payload.isEmpty() }) return "unsupported or missing token"
        // Axon hashes sequence identifiers with the segment mask. Only identical siblings may collapse.
        if (entries.any { !it.samePosition(entries[it.id and (target - 1)]) }) return "different sibling positions"
        return null
    }

    private val supported = setOf("GlobalSequenceTrackingToken", "ReplayToken").map {
        "org.axonframework.messaging.eventhandling.processing.streaming.token.$it"
    }.toSet()

    internal fun execute(db: Connection, policy: AxonSegmentPolicy, processor: String?, target: Int?, approval: String?) {
        target?.let(AxonSegmentPolicy::validateCount)
        require(db.autoCommit) { "Migration requires its own connection" }
        db.isReadOnly = approval == null
        db.autoCommit = false
        try {
            val scope = db.createStatement().use { statement ->
                statement.execute("SET LOCAL lock_timeout = '3s'")
                statement.execute("SET LOCAL statement_timeout = '30s'")
                if (approval != null) statement.execute("LOCK TABLE token_entry IN ACCESS EXCLUSIVE MODE NOWAIT")
                statement.executeQuery("SELECT current_database(), current_schema(), 'token_entry'::regclass::oid, current_user").use {
                    check(it.next())
                    (1..4).joinToString("/") { i -> it.getString(i) }
                }
            }
            val before = rows(db, processor)
            require(before.isNotEmpty()) { "No matching processors" }
            val counts = before.keys.associateWith { target ?: policy.count(it) }
            val digest = MessageDigest.getInstance("SHA-256")
            fun add(value: String?) {
                digest.update("${value?.length ?: -1}:".toByteArray())
                if (value != null) digest.update(value.toByteArray())
            }
            // Include the actual server and MVCC versions so inverse resizes cannot revive an old plan.
            add(db.metaData.url)
            add(scope)
            add(processor)
            add(target?.toString())
            var blocked = 0
            val changes = counts.filter { (name, n) -> before.getValue(name).size != n }
            for ((name, entries) in before) {
                val n = counts.getValue(name)
                val problem = issue(entries, n)
                if (problem != null) blocked++
                println("$name ${entries.size} -> $n ${problem ?: "OK"}")
                add(name)
                add(n.toString())
                for (e in entries) {
                    add("${e.id}/${e.mask}/${e.timestamp}")
                    add(e.version)
                    add(e.owner)
                    add(e.type)
                    add(e.payload?.let { java.util.Base64.getEncoder().encodeToString(it) })
                }
            }
            val id = java.util.HexFormat.of().formatHex(digest.digest())
            println("scope=$scope changes=${changes.size} blocked=$blocked segments=${before.values.sumOf { it.size }}->${counts.values.sum()}")
            if (approval == null) {
                if (blocked == 0 && changes.isNotEmpty()) println("plan=$id")
                db.rollback()
                return
            }
            require(blocked == 0 && approval == id) { "Blocked or stale plan. Stop all consumers and review again." }
            createHistory(db)
            for ((name, n) in changes) resize(db, name, before.getValue(name), n, id)
            val after = rows(db, processor)
            check(before.keys == after.keys)
            for ((name, n) in changes) {
                val previous = before.getValue(name)
                val current = after.getValue(name)
                check(current.size == n && current.withIndex().all { (i, e) ->
                    e.id == i && e.owner == null && e.mask == n - 1 && e.samePosition(previous[i and (previous.size - 1)])
                }) { "Token verification failed for $name" }
            }
            db.commit()
            println("Applied plan $id")
        } catch (failure: Throwable) {
            db.rollback()
            throw failure
        }
    }

    private fun createHistory(db: Connection) {
        // Retain removed large objects in the history. Never unlink an OID that may still be referenced.
        db.createStatement().use {
            it.execute("""CREATE TABLE IF NOT EXISTS medol_axon_segment_history (
                plan_id text NOT NULL, changed_at timestamptz NOT NULL DEFAULT now(), changed_by text NOT NULL DEFAULT current_user,
                processor_name text NOT NULL, segment int NOT NULL, mask int NOT NULL, target int NOT NULL,
                token_type text NOT NULL, token oid NOT NULL, token_timestamp text NOT NULL,
                PRIMARY KEY(plan_id, processor_name, segment))""")
        }
    }

    private fun resize(db: Connection, name: String, entries: List<Entry>, n: Int, plan: String) {
        db.prepareStatement("""INSERT INTO medol_axon_segment_history
            (plan_id, processor_name, segment, mask, target, token_type, token, token_timestamp)
            SELECT ?, processor_name, segment, mask, ?, token_type, token, timestamp FROM token_entry WHERE processor_name=?""").use {
            it.setString(1, plan)
            it.setInt(2, n)
            it.setString(3, name)
            check(it.executeUpdate() == entries.size)
        }
        if (n < entries.size) {
            db.prepareStatement("DELETE FROM token_entry WHERE processor_name=? AND segment>=?").use {
                it.setString(1, name)
                it.setInt(2, n)
                check(it.executeUpdate() == entries.size - n)
            }
        } else {
            db.prepareStatement("""INSERT INTO token_entry (processor_name, segment, mask, timestamp, token_type, token)
                SELECT processor_name, child, ?, timestamp, token_type, lo_from_bytea(0, lo_get(token))
                FROM token_entry CROSS JOIN generate_series(?, ?) AS child
                WHERE processor_name=? AND segment=(child & ?)""").use {
                it.setInt(1, n - 1)
                it.setInt(2, entries.size)
                it.setInt(3, n - 1)
                it.setString(4, name)
                it.setInt(5, entries.size - 1)
                check(it.executeUpdate() == n - entries.size)
            }
        }
        db.prepareStatement("UPDATE token_entry SET mask=? WHERE processor_name=? AND mask<>?").use {
            it.setInt(1, n - 1)
            it.setString(2, name)
            it.setInt(3, n - 1)
            check(it.executeUpdate() == minOf(n, entries.size))
        }
    }
}
