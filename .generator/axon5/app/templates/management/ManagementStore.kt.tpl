// Generated MEDOL management runtime. Do not remove authoritative history or pending outbox rows.
package <%= rootPackage %>.management.infrastructure

import com.fasterxml.jackson.databind.ObjectMapper
import com.fasterxml.jackson.databind.node.ObjectNode
import org.springframework.jdbc.core.ConnectionCallback
import org.springframework.jdbc.core.JdbcTemplate
import org.springframework.jdbc.core.PreparedStatementCreator
import org.springframework.jdbc.core.RowCallbackHandler
import org.springframework.stereotype.Component
import org.springframework.transaction.PlatformTransactionManager
import org.springframework.transaction.TransactionDefinition
import org.springframework.transaction.support.TransactionTemplate
import java.util.UUID
import java.time.Instant
import java.sql.Timestamp

@Component
class ManagementStore(private val jdbc:JdbcTemplate,private val mapper:ObjectMapper,transactions:PlatformTransactionManager) {
 private val tx=TransactionTemplate(transactions).apply {propagationBehavior=TransactionDefinition.PROPAGATION_REQUIRES_NEW;timeout=30}
 init { require((transactions as? org.springframework.orm.jpa.JpaTransactionManager)?.dataSource === jdbc.dataSource ||
  (transactions as? org.springframework.jdbc.datasource.DataSourceTransactionManager)?.dataSource === jdbc.dataSource) {"Management requires the primary datasource transaction manager"} }
 fun <T> locked(capability:String,block:()->T):T =
<% if (tenancy) { %>  <%= rootPackage %>.shared.application.tenancy.TenantScope.control { transaction(capability,block) }
<% } else { %>  transaction(capability,block)
<% } %>
 private fun <T> transaction(capability:String,block:()->T):T {
  var result:Any?=null
  tx.executeWithoutResult {
   jdbc.queryForObject("select capability from medol_management_locks where capability=? for update",String::class.java,capability)
   result=block()
  }
  @Suppress("UNCHECKED_CAST") return result as T
 }
 fun record(capability:String,id:UUID):ObjectNode?=jdbc.queryForList("select payload_json from medol_management_records where capability=? and id=?",capability,id).firstOrNull()?.let {mapper.readTree(it["payload_json"] as String) as ObjectNode}
 private val h2 by lazy {
  jdbc.execute(ConnectionCallback { connection -> connection.metaData.databaseProductName == "H2" }) == true
 }

 // Only generated runtime code supplies column names and SQL predicates. Values are bound separately.
 internal fun jsonText(field:String, column:String="payload_json"):String {
  require(field.matches(Regex("[A-Za-z][A-Za-z0-9_]*")))
  if(!h2) return "jsonb_extract_path_text(cast($column as jsonb), '$field')"
  val json = "cast(($column format json).\"$field\" as varchar)"
  return "(case when $json = 'null' then null when left($json, 1) = '\"' " +
   "then stringdecode(substring($json, 2, char_length($json) - 2)) else $json end)"
 }

 internal fun exists(capability:String, kind:String, predicate:String, vararg values:Any?):Boolean =
  jdbc.queryForObject(
   "select exists(select 1 from medol_management_records where capability=? and kind=? and ($predicate))",
   Boolean::class.java, capability, kind, *values,
  ) == true

 internal fun first(capability:String, kind:String, predicate:String, vararg values:Any?):ObjectNode? =
  jdbc.query(
   "select payload_json from medol_management_records where capability=? and kind=? and ($predicate) order by id limit 1",
   {rs, _ -> mapper.readTree(rs.getString(1)) as ObjectNode}, capability, kind, *values,
  ).firstOrNull()

 internal fun matching(capability:String, kind:String, predicate:String, vararg values:Any?):List<ObjectNode> =
  buildList { forEachMatching(capability, kind, predicate, *values) {add(it)} }

 internal fun forEachMatching(capability:String, kind:String, predicate:String, vararg values:Any?, accept:(ObjectNode)->Unit) {
  jdbc.query(
   PreparedStatementCreator {connection ->
    connection.prepareStatement(
     "select payload_json from medol_management_records where capability=? and kind=? and ($predicate) order by id",
    ).apply {
     fetchSize=200
     setString(1,capability)
     setString(2,kind)
     values.forEachIndexed {index,value -> setObject(index+3,value)}
    }
   },
   RowCallbackHandler {rs -> accept(mapper.readTree(rs.getString(1)) as ObjectNode)},
  )
 }

 internal fun descendants(capability:String, kind:String, parentField:String, root:UUID):List<UUID> {
  val parent = jsonText(parentField, "record.payload_json")
  return jdbc.query(
   """with recursive descendants(id) as (
        select cast(? as uuid)
        union
        select record.id from medol_management_records record join descendants ancestor
          on $parent = cast(ancestor.id as varchar)
        where record.capability=? and record.kind=?
      )
      select id from descendants order by case when id=? then 0 else 1 end, id""",
   {rs, _ -> rs.getObject(1,UUID::class.java)}, root, capability, kind, root,
  )
 }
 fun historical(capability:String,id:UUID,revision:Long):ObjectNode = jdbc.queryForList("select payload_json from medol_management_history where capability=? and id=? and revision=?",capability,id,revision).firstOrNull()?.let {mapper.readTree(it["payload_json"] as String) as ObjectNode} ?: throw IllegalArgumentException("Revision does not exist")
 fun history(capability:String,id:UUID,after:Long,limit:Int):List<Map<String,Any>> {
  require(after>=0 && limit in 1..200)
  return jdbc.queryForList("select revision,event_kind,actor_id,created_at,payload_json from medol_management_history where capability=? and id=? and revision>? order by revision limit ?",capability,id,after,limit).map {row->row.filterKeys {it!="payload_json"}+mapOf("snapshot" to mapper.readTree(row["payload_json"] as String))}
 }
 fun save(capability:String,kind:String,id:UUID,row:ObjectNode,event:String,actor:String) {
  require(actor.isNotBlank() && actor.length<=160 && actor!="anonymous") {"Authenticated management identity required"}
  val current=record(capability,id);val revision=(current?.path("revision")?.asLong() ?: 0L)+1
  row.put("revision",revision)
  val json=mapper.writeValueAsString(row);require(json.toByteArray().size<=1048576) {"Management snapshot too large"}
  val eventId=UUID.nameUUIDFromBytes("management:$capability:$id:$revision".toByteArray())
  if(current==null) jdbc.update("insert into medol_management_records(capability,id,kind,revision,payload_json) values (?,?,?,?,?)",capability,id,kind,revision,json)
  else jdbc.update("update medol_management_records set revision=?,payload_json=? where capability=? and id=?",revision,json,capability,id)
  val now=Timestamp.from(Instant.now())
  jdbc.update("insert into medol_management_history(capability,id,revision,event_id,event_kind,payload_json,actor_id,created_at) values (?,?,?,?,?,?,?,?)",capability,id,revision,eventId,event,json,actor,now)
  jdbc.update("insert into medol_management_outbox(event_id,capability,event_kind,payload_json,actor_id,correlation_id,created_at) values (?,?,?,?,?,?,?)",eventId,capability,event,json,actor,id.toString(),now)
 }
}
