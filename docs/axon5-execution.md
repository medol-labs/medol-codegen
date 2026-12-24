# Axon5 公共执行运行时

生成器在 `shared.infrastructure.execution` 提供 ExecutionRuntime。单模块生成在应用中，多模块放入 shared-kernel。它负责按配置调度消费者、合并唤醒、限制本实例并发、定期补查和关闭线程池。业务适配器负责可靠存储、原子领取、租约校验、回执及领域命令。没有注册消费者的实例不会创建执行线程池。

这项能力直接使用已有 CodegenModel，不增加 MEDOL 语法。重新生成 Axon5 Skeleton 可更新公共代码、推理适配器和测试。业务状态机和 Provider 接口保持不变。页面等待和结果订阅见 [Interaction](interaction.md)。ModelInference 的队列、调度、限流和回执处理由 medol-ai-runtime 执行。

## Axon 事件处理线程池

每个 Spring 应用上下文提供一组共享的调度线程池。Axon Spring 创建的 pooled streaming 处理器（包括自动发现的处理器）通过模块定制器接入。默认值如下。

```yaml
medol:
  axon:
    executors:
      enabled: true
      coordinator-threads: 4
      automation-threads: 8
      projection-threads: 8
      runtime-threads: 4
      shutdown-timeout: 10s
```

协调任务独立运行。名称以 `automation-` 或 `integration-` 开头的处理器使用自动化池，`readmodel-` 使用投影池，其余处理器使用运行时池。四个池分别使用 `axon-coord-`、`axon-auto-`、`axon-view-` 和 `axon-runtime-` 线程名前缀。线程数和退出等待时间必须为正。线程按需启动，默认总计最多 24 个池线程。这个上限不包含 UmaDB 订阅读取线程、AI 推理、HTTP 和其他基础设施线程。

共享池统一设置处理器的协调和工作执行器，覆盖单个处理器的执行器设置。需要沿用 Axon 原有执行器策略时，将 `medol.axon.executors.enabled` 设为 `false` 并重启。该开关不改变处理器名称、事件排序、分段、Token Store 或批量大小，无需重置消费进度。

每个处理器只借用执行器。Axon 停止处理器后由 Spring 销毁池，取消未来的延迟任务和周期任务，所有池共用一个排空期限。超时后向剩余任务发送中断，阻塞操作需要自行响应中断。调度线程池限制并发线程数，队列仍需结合事件积压和 Token 续租延迟监控。调整线程数时同时检查数据库连接占用和慢处理器。

## UmaDB 订阅读取与背压

每条活动事件流按需创建一条名为 `umadb-event-stream-reader` 的虚拟线程。等待数据和等待队列空间都在读取端完成，避免占用 Axon 的共享线程池。Spring 管理默认 gRPC 客户端的生命周期。关闭事件流会中断等待、取消当前订阅并释放积压。

`medol.axon.umadb.subscription-capacity`（环境变量 `UMADB_SUBSCRIPTION_CAPACITY`）默认 512，必须为正整数，单位是每条订阅可排队的事件数。默认库和租户库使用同一规则。订阅及超时补读的请求批量取容量和 `UMADB_BATCH_SIZE`（默认 256）的较小值。容量小于批量时也能运行，代价是请求次数可能增加。

读取端只在队列能容纳一批时请求一个 gRPC 响应。超出请求批量的响应按剩余空间分段入队，队列满时暂停，消费者取走事件后继续。订阅结束或超时时从最后已检查的位置补读，跳过重叠位置。内存游标不会提交 Axon Token，重启时仍按持久化 Token 回放。

评估内存时要计入所有活动流、每条流正在解码的响应、Axon 取出的批次和传输层缓冲。容量只限制队列条数，大事件仍可能占用较多内存。该配置不改变聚合历史读取和分段策略。

## 分段和 Token 续租

每个应用模块生成 `AxonSegmentPolicy` 和 `AxonSegmentMigration`。策略通过 Spring 模块定制器接入 pooled streaming 处理器，关闭共享线程池时仍然生效。各节点使用相同的策略。以下为默认值，`overrides` 使用完整处理器名称，优先于分类配置。包含点号的名称用 Spring Map 的方括号语法保留原键。

```yaml
axon:
  eventhandling:
    tokenstore:
      claim-timeout: 30s
medol:
  axon:
    segments:
      projection: 2
      automation: 2
      runtime: 2
      overrides: {}
      claim-interval: 5s
      renewal-threshold: 10s
      coordinator-renewal: true
```

分段数允许 1 到 1024 之间的二次幂。`readmodel-` 对应 projection，`automation-` 和 `integration-` 对应 automation，其他处理器使用 runtime。领取检查间隔和续租阈值均至少 1 毫秒。为续租和调度留出余量，Token Store 占用超时须大于两倍续租阈值加领取检查间隔。升级保留了自定义 application.yml 的项目时，请确认已配置占用超时。该值增加会延长异常退出后的接管等待时间。自定义 Token Store 还需核对自身的超时实现。

初始分段数只影响新处理器。对于 PostgreSQL JPA 的 OID 版 token_entry，使用后端 JAR 附带的离线命令。命令读取 Spring 配置文件和环境变量，不启动消费者。用 `SPRING_DATASOURCE_URL` 明确指定 JDBC 地址和目标 schema，设置对应用户名和密码。

1. 备份数据库与大对象。等待进度追平并停止所有相关节点，确认已释放占用。
2. 执行 `java -jar app.jar axon-segments --processor=NAME` 预览。可用 `--target=N` 指定目标，或将单处理器参数换成 `--all` 处理整个表。共享库优先按名称操作。
3. 核对数据库、范围和计划，保留预览参数并追加 `--offline --apply=PLAN_ID` 执行。事务内会锁表、重新验证计划、记录变更前的 Token 引用并校验映射。冲突或异常使整批回滚。
4. 再次预览确认变化数为零，再恢复实例。逆向调整使用当前进度重新规划。保留 `medol_axon_segment_history` 引用的大对象。

只迁移均衡拓扑的 GlobalSequenceTrackingToken 或 ReplayToken。缩容按目标掩码分组，仅合并类型和内容逐字节一致的同组分段。扩容为每个新增子分段复制原进度。若进度不齐，先恢复消费并等待追平，禁止直接清空 Token 表。

## 动态分段领取上限

每个 Spring 应用上下文有一个 `AxonSegmentCapacity`。它为 pooled streaming 处理器安装 Axon 的 `MaxSegmentProvider`，按处理器全名查询当前实例允许持有的分段数量。初始快照版本为 0。默认没有条目，保留已有提供器的上限。若已有更低上限，则两者取较小值。后续自定义配置不得覆盖已安装的提供器。

```yaml
medol:
  axon:
    capacity:
      limits:
        readmodel-example: 2
```

启动配置允许 1 到 32767。Axon 5.1.1 在创建 Coordinator 时检查正数。处理器全部启动后，应用内的协调组件可以注入 `AxonSegmentCapacity`，发布取值为 0 到 32767 的完整快照。例如对同一个已启动的处理器执行以下步骤，每步之间等待 Token Store 确认归属。

```kotlin
capacity.publish(AxonCapacitySnapshot(1L, mapOf("readmodel-example" to 2)))
// After checking actual ownership, pause this processor on the local node.
capacity.publish(AxonCapacitySnapshot(2L, mapOf("readmodel-example" to 0)))
// Resume without recreating the processor.
capacity.publish(AxonCapacitySnapshot(3L, mapOf("readmodel-example" to 4)))
```

- 每次发布替换整个映射。遗漏的处理器回到 Axon 原有上限，包括曾在启动配置中出现的名称。若需继续暂停，必须保留显式 0。名称必须与实际注册名完全一致，包括租户后缀等限定信息。
- 新版本原子替换并返回 `true`。旧版本或同版本同内容重复投递返回 `false`。同版本冲突、负版本、空白名称和非法容量会抛出异常。发布方应在处理器启动完成后使用单调递增版本。版本和快照仅在本进程内有效，重启后从启动配置恢复。
- 回调读取内存快照。Axon Coordinator 在原生领取周期中释放超额分段、重新领取可用 Token。该过程异步完成，可能需要多个检查周期。通过 `processingStatus()` 以及 Token Store 的实际所有者确认。容量控制不指定分段编号，不重置 Token，不调整分段拓扑。
- 所有实例的可用容量之和不足时，会有分段暂停消费。计划交接应先为目标实例留出容量，再降低源实例上限。此组件不提供节点发现、集群分配算法、持久计划或外部管理接口。涉及外部副作用的处理器仍需要幂等写入和重试保护。

## Axon 消费节点注册与启动资格（R5-B）

使用生成的 PostgreSQL 迁移和 JPA Token Store 时，可启用以下配置。默认关闭，关闭时沿用原有 Token Store，不启动心跳线程。

```yaml
medol:
  axon:
    cluster:
      enabled: true
      cluster-id: production
      application-id: example
      node-id: consumer-0
      roles: [consumer]
      weight: 100
      heartbeat-interval: 5s
      membership-timeout: 20s
      auto-ready: true
```

共享同一组 Token 的实例应使用相同的集群和应用标识，各自使用独立的逻辑节点名。注册范围仅影响发现，不隔离 Token 表。节点、集群、应用和角色标识限 1 到 128 个英文字母、数字或 `_.:-`。超时至少覆盖三个心跳周期，最长一天。

1. 启动时向 `medol_axon_node` 注册 `STARTING`。有效同名进程会阻止启动。已停止或过期的记录可原子接管，代次递增。每次进程启动生成 UUID，JPA Token 所有者为 `axon-<UUID>`。
2. 启动期间允许初始化无主分段，禁止领取。Spring 发布 `ApplicationReadyEvent` 后登记处理器名称集合的摘要并默认进入 `READY`。设置 `auto-ready: false` 时，应用可在启动完成且容量快照已安装后调用 `AxonNodeLifecycle.markReady()`。
3. `AxonNodeRegistry.members()` 按数据库时间计算有效状态，`readyMembers()` 仅返回就绪节点。角色、权重和目录摘要供分配策略使用，当前不会自动修改领取上限。
4. 每个进程使用一个心跳线程。续租同时核对逻辑身份、代次、UUID、状态和有效期。数据库异常时只保留最近确认的本地单调时钟截止时间。续租遭拒或超过截止时间后进入终态 `EXPIRED`，停止新领取、处理器入口、续租及 Token 写入，恢复需重启进程。
5. 调用 `drain()` 或关闭上下文时进入 `DRAINING`，拒绝新领取，让 Axon 按零容量释放已有分段。正常销毁登记 `STOPPED`。异常退出后仍需等待原生 Token 释放或超时。已进入处理器的外部副作用仍需业务幂等保护。

### 心跳隔离及注册丢失恢复（R5-F3-B2-2）

集群模式要求主数据源能解包为 HikariDataSource。生成的 Spring 配置为每个进程预留一个连接，仅用于注册、准入、续租、排空和停止。池名后缀为 `-axon-lease`。它继承主池的数据库和凭证配置，单独管理生命周期，取连接等待时间为心跳周期的一半，限定在 250 到 1000 ms。成员发现、策略查询和分段观测仍使用主池。业务池饱和时分配快照仍可能过期，不能将有效心跳当作消费有进展的证明。

独立的 `axon-node-deadline` 线程检查本地截止时间。SQL 异常会在下一次心跳重试，只有在原期限内确认的续租才能延长资格。数据库明确拒绝续租或超过期限会永久隔离旧代次，迟到响应无法重新开启消费。健康组件 `axonRegistration` 在 READY 时报告 UP，失效时报告 DOWN，其余阶段报告 OUT_OF_SERVICE。意外失效还会发布拒绝流量及存活异常事件。

`medol.axon.cluster.restart-on-expiry` 默认为 false。启用后意外失效会以 75 退出整个 JVM。仅在配置了自动重启和退避的受管服务上启用。正常排空和关闭不触发该退出。新进程必须等旧注册失效，使用新 UUID、递增的代次和新 Token 所有者完整执行启动准入。策略不匹配、有效同名进程或数据库不可用时仍会阻止启动。持续故障时检查数据库和策略契约，避免无退避的反复启动。

## 集群分段分配（R5-C）

在 R5-B 注册配置上增加 `medol.axon.cluster.allocation-enabled=true`，所有共享 Token 的实例都应启用注册和分配。默认关闭。先运行 `V2026122202__axon_processor_catalog.sql`。未启用分配的实例仍按本机规则领取，滚动升级期间应等所有实例切换完成后再核对分布。

| cluster 下的配置 | 适用范围 | 默认值 |
|---|---|---|
| `projection-role` | `readmodel-*` | `consumer` |
| `automation-role` | `automation-*`、`integration-*` | `consumer` |
| `runtime-role` | 其余处理器 | `consumer` |
| `required-roles` | 处理器全名到所需角色的映射，优先于以上规则 | 空 |

集群应使用相同的角色规则，各节点按自身的 `roles` 声明能力。进入 READY 时节点发布本机已注册且角色匹配的处理器全名及 R5-A 本机上限，后续本机快照变更在下一次心跳传播。空目录表示没有合格处理器，缺失目录表示未参与分配。目录摘要仍用于对比完整的本机处理器集合。

每个就绪进程用单独的调度线程，按心跳间隔从同一条 SQL 读取有效 READY 成员及 `token_entry` 的实际分段数。按处理器名称、逻辑节点名排序后执行平滑加权轮询。每分配一个名额，尚有容量的节点累加自身权重，累计值最大的节点获得名额并扣减本轮总权重。候选集合相同的处理器共用累计值，使单分段处理器也能按权重分散。每次从相同输入重算得到相同结果，无需选主。没有合格节点或容量不足时记录未分配数。

`AxonNodeLifecycle.allocationSnapshot()` 返回当前进程的计划，版本仅在本进程内有意义。未列出的处理器在集群计划中上限为零。首次计划前或计划超过 `membership-timeout` 未刷新时，集群上限也为零。最终上限取集群计划、本机容量和原生上限的最小值。调度线程只读数据库，Axon 原生机制决定具体分段的释放与领取，交接期间各节点观察到的快照可能短暂不同。稳定性应通过实际 Token 归属验证。权重衡量分段数量，无法保证各节点 CPU 或事件吞吐量相等。

## 计划稳定性与交接节流（R5-D）

先应用 `V2026122203__axon_allocation_ready.sql`。以下参数属于 `medol.axon.cluster`，仅在注册和分配均启用时参与调度。

| 参数 | 默认值 | 作用 |
|---|---|---|
| `join-delay` | 10s | 每个代次从首次 READY 起连续等待，可设为 0s |
| `handover-interval` | 5s | 同一源节点两批计划下调的最短间隔 |
| `handover-batch` | 32 | 单个源节点每批最多主动让出的分段名额 |
| `max-pending-releases` | 64 | 同一源节点尚未完成释放的名额占用交接预算 |

注册表用数据库时钟记录 `allocation_ready_at`，心跳不会重置它。新代次重新计时，排空和失效在下一轮发现时移出分配。首个实例也要等待准入窗口。各节点应使用相同的加入延迟，升级期间没有就绪时间的旧版本行无法进入新分配器的候选集。

目标按稳定节点与真实拓扑计算。仅本机生效上限发生变化时推进本机版本，过期计划重新建立时使用新版本。普通交接先允许接收方扩容，源节点按处理器名排序，在本轮剩余预算内下调已持有的名额。预算跨处理器共享，不积攒空闲额度。每轮先扣除已超过生效上限的持有数，达到待释放阈值时等待原生释放。实际检查由心跳间隔驱动，批次间隔可能更长。各源节点独立计数，多节点同时交接时总量可以超过单节点上限。

本地硬限额、暂停、资格丢失、计划过期和排空立即约束领取。失效接管所需的扩容无需等待批次预算。Token 的具体释放和领取仍由 Axon 异步执行，控制器不承诺单位时间内实际所有权变更次数。

### 运行监控

`AxonNodeLifecycle.allocationStatus()` 提供最近一次观测的目标、本机生效上限、实际归属及未分配数。诊断时同时检查 `eligible()` 和状态的 `valid()`。失效后保留的历史值仅用于排查。Micrometer 使用固定指标名，前缀为 `medol.axon.balance.`，采集只读内存，无处理器、节点或代次标签。

| 后缀 | 含义 |
|---|---|
| `valid`、`age.seconds`、`failures`、`version` | 节点有资格且观测未过期、观测年龄、连续刷新失败次数、本机生效版本 |
| `nodes.ready`、`nodes.stable` | 启用分配的就绪节点数、已通过加入窗口的节点数 |
| `segments.target`、`segments.applied`、`segments.owned` | 本机目标、已下发上限、Token 表实际持有数 |
| `segments.deferred`、`segments.pending`、`segments.deficit` | 本机分批等待下调数、已超出上限的持有数、距离目标仍缺少的数量，逐处理器计算 |
| `segments.free`、`segments.unknown`、`segments.unassigned` | 全表无主数、所有者未匹配就绪成员的数量、稳定候选容量不足的分段数 |

全表指标在各实例上重复观测，聚合时避免跨实例求和。先检查有效性和观测年龄，再结合持续多轮的缺口、待释放数和无主数判断交接是否卡住。启动窗口内可能暂时没有可分配容量。

## 配置推理执行

在应用的外部 Spring 配置文件添加以下配置。配置按后端实例生效。

```yaml
medol:
  execution:
    profiles:
      interactive:
        dispatch: IMMEDIATE
        concurrency: 2
      batch:
        dispatch: QUEUED
        concurrency: 2
      control:
        dispatch: IMMEDIATE
        concurrency: 1
  inference:
    execution:
      batch: batch
      interactive: interactive
      control: control
    limits:
      batch: { per-second: 5, max-in-flight: 4 }
      interactive: { per-second: 10, max-in-flight: 8 }
    observation:
      batch: { initial-ms: 1000, max-ms: 5000 }
      interactive: { initial-ms: 100, max-ms: 1000 }
    poll-ms: 1000
```

| 参数 | 默认行为 |
| --- | --- |
| medol.execution.profiles | 内置 default，QUEUED、并发 1。可以覆盖 default 或定义其他名称 |
| dispatch | QUEUED 仅周期扫描。IMMEDIATE 在工作项写事务提交后额外唤醒，保留周期扫描 |
| concurrency | 每个配置名称共用一个固定大小的线程池，并发数必须大于零。多个副本的额度分别计算 |
| `medol.execution.profiles.<name>.poll-ms` | 可选正整数，覆盖该配置下消费者的扫描间隔，单位毫秒 |
| medol.inference.execution.submit | 默认 default，领取尚未提交的工作 |
| medol.inference.execution.control | 默认 default，负责取消、观察、已记录发送意图的恢复与回执处理 |
| medol.inference.poll-ms | 默认 1000，每个扫描线程完成一轮后再等待该毫秒数。每轮默认最多 16 项 |
| medol.inference.execution.interactive-batch-size | 分级模型的 INTERACTIVE 每批最多处理的任务数，默认 16，必须为正整数 |
| medol.inference.worker-enabled | 仅显式启用时执行推理。关闭后仍持久化工作，不注册推理消费者 |

有任务等级的模型分别领取 BATCH、INTERACTIVE 和控制工作。未指定 batch 或 interactive 时回退到 submit。不同等级可共享 profile，隔离线程时应使用不同名称。上例的限额仅用于演示。per-second 和 max-in-flight 默认均为 0，表示不限制。共享同一工作表的实例应保持限额一致。控制工作不消耗提交配额。

INTERACTIVE 批次大小按通道生效，即使共用 profile，BATCH 和 CONTROL 仍使用默认值 16。未分级模型不读取该参数。大小为 1 时，每完成一项就结束当前批次。IMMEDIATE 可把续批请求放回执行器队列，QUEUED 等待下一次周期扫描。批次大小不改变单次模型输入、在途限额或业务顺序，也不保证下一项由其他节点领取。

从 runtime 0.3.6 起，只要等级开启任一限额，领取时就用有效的 submit 租约预留容量。四个线程争抢两个名额时最多两个任务进入 inspect。begin 在相同等级锁下再次核验发送资格。申请与发送为两个短事务，二者之间的聚合读取和准备工作不持有等级锁。更新共享队列的全部消费者时，先排空旧 Worker 再统一启动，不要求新增 Flyway 迁移。

0.3.7 的 InferenceQueueStore 实现 AutoCloseable。Spring 销毁队列时归还本实例尚未提交的租约。进程失联时其他实例按数据库时间接管。自定义 AttemptQueue 实现须提供 owns，并在写操作中同时核对租约标识和有效期。已提交工作只允许控制通道接管。生成的 InferenceRuntimeTest 覆盖关闭 Spring 上下文后由其他实例继续领取的场景。

0.3.8 为分级队列生成 InferenceCapacitySignals，仅在 worker-enabled=true 的节点装配。本地通知和满载退避自动生效。跨节点提示通过 medol.inference.capacity-notifications-enabled=true 开启，需要 Hikari 的 PostgreSQL JDBC URL，每个 Worker 额外使用一个独立数据库会话。数据库代理需要支持会话级 LISTEN。禁用跨节点通知时仍保留本地唤醒和定时补偿。IMMEDIATE 收到提示后尝试运行，QUEUED 保持周期领取，提示只清除其退避。

旧版无等级模型的提交和控制使用同一配置时合并为一条领取路径。不同配置按数据库 action 筛选，避免慢提交占满取消和核对线程。只设置 submit 时，control 仍使用 default。启动时拒绝未知配置引用、重复信号名、非正并发和非正扫描间隔。配置需在服务端指定，浏览器不传线程池或调度参数。

IMMEDIATE 从队列提交时起加速执行。实际延迟还包括前置自动化、远端响应、状态投影和客户端取结果。异步模型的后续观察继续尊重队列到期时间。分级模型的 ObserveDueInferences 只唤醒扫描，不重置单项退避。旧版队列仍可提前唤醒未持租约的观察项。SYNC、ASYNC 继续描述远端协议。

## 可靠交接

1. 推理适配器消费现有 InferenceDispatchQueued、InferenceCancellationQueued 和 InferenceScanQueued。继续使用 `medol_inference_work` 和原 Flyway 迁移，按 taskId、attemptId 保持唯一工作项。禁止用事件重放重新派发。
2. 队列写入生效后发送 WorkAvailable。Spring 事务内通过 AFTER_COMMIT 监听，回滚不会调用执行器。没有 Spring 事务时仅适用于数据库已提交的写入。提示只在本进程传递，丢失或消费者停用时，其他实例或重启后的定时扫描仍可领取已提交工作。
3. 每条消费路径最多保留与并发数相同的待处理唤醒。领取前没有为每个工作项创建内存任务。周期和即时路径共用数据库条件更新，只有赢得租约的 Worker 才能执行。单次扫描失败不会取消后续扫描。
4. 发送前记录意图。发送后先存回执，再发状态命令。过期租约、进程中断或超时不能直接证明模型尚未执行。恢复时优先应用已存回执，结果未知由推理适配器核对。业务重试仍需 RetryInference 和新 attemptId。
5. 取消先到时保留取消工作，迟到的提交不能覆盖。取消使旧租约失效，已保存的完成或失败回执交给业务状态机裁决。工作项不会替代业务授权和状态检查。

持久性依赖业务事件存储、事件消费位置和工作表的一致性。扫描只能找回已经落库的工作项。生产部署需使用持久化事件存储并验证中断恢复。该机制不提供跨服务恰好一次调用，也不自动使外部接口幂等。

## 新增独立消费者

在应用的手写 infrastructure 目录注册实现 ExecutionSource 的 Spring Bean。下例中 `store` 和 `handler` 由接入模块提供，类型按实际工作项替换。

```kotlin
@Component
class ExportSource(private val store: ExportStore, private val handler: ExportHandler) : ExecutionSource {
    override fun lanes() = listOf(
        ExecutionLane(
            signals = setOf("export.render"),
            profile = "default",
            pollMs = 2000,
            claim = { store.claimDue() },
            process = { work -> handler.runAndRecord(work) },
            defer = { work, error -> store.deferIfOwned(work, error) }
        )
    )
}
```

- 通过 ApplicationEventPublisher 在持久化工作项的事务内发布 `WorkAvailable("export.render")`。信号名在同一进程必须唯一。信号只表示可能有工作，不携带用户凭据或文件内容。
- claim 应原子领取到期工作并返回含租约标识的快照，无工作时返回 null。process 必须完成或重新安排工作。异常进入 defer，失败时保留到期可恢复的租约。状态更新必须核对代次和租约。
- 不要在数据库事务中等待远端调用。需要外部副作用的模块自行保存发送意图、实现远端核对并保存回执。接入前移除同一工作的旧调度器，避免重复的消费入口。

## AI 运行时依赖

Axon5 为本部署启用模型目录、任务推理或流式推理的应用模块生成 `tech.medo:medol-ai-runtime-core:0.3.9` 依赖。可直接使用固定版 Maven 发行包。从源码联调时在 medol-ai-runtime 根目录执行 `./scripts/verify.sh`。CI 和容器使用独立 Maven 仓库时须先在对应环境安装，或从内部制品库提供父 POM、api 和 core，托管流式推理还需要同版 worker。生成器镜像本身无需加载 JAR。

R4 流式部署的升级及验证见 [Streaming runtime](streaming-runtime.md)。

R3 升级同时更新应用 POM 和 modelinference/runtime。原 Flyway 脚本、事件命名空间、业务等级策略和自定义 InferenceProvider 接口保留。SpringInferenceSql 桥接 JdbcTemplate、事务和数据库时钟选择。InferenceWorker 将 Axon 状态转换为运行时快照，并将结果转为领域命令。独立 HTTP Provider 的响应上限为 16 MiB。手写代码若引用队列内部类型，应改用 tech.medo.ai.runtime.core.inference 包，队列工作项的等级使用 tech.medo.ai.runtime.api.InferenceServiceClass。领域事件仍使用生成枚举。

启用目录时一起重新生成 modelintegration/runtime。ModelDirectory 保留事件、发布状态和快照映射。ModelRouteResolver 负责选择已注册的适配器和校验历史快照。运行时负责摘要、动作与协议校验、端点覆盖、凭证解析和远端调用。构建后可执行 `./mvnw -Dtest=ModelDirectoryTest,ModelStreamingRoutesTest test`，旧版无流式目录仅运行 ModelDirectoryTest。

手写 ModelServiceAdapter 通过解析后的 ModelRoute 调用。自定义 HttpModelAdapter 使用受保护的 exchange，二进制模型仍使用 ModelTransport.sendBinary。旧版直接构造 ModelRoute 并传入 endpoints 或调用 ModelTransport.send 的扩展需要改用目录解析和受控调用入口。端点覆盖应通过远端模型修订声明。普通 JSON 响应默认上限为 16 MiB。目录凭证配置保持不变，每次发送都会重新读取。

## 验证

在生成器的 `.generator` 目录运行 `node --test axon5/app/test/model-inference.test.js axon5/app/test/model-integration.test.js`。生成仅导入 ModelInference，或同部署导入 ModelInference 和 ModelIntegration 的测试项目后，在生成的单模块根目录运行以下命令。

```sh
./mvnw -Dtest=ExecutionRuntimeTest,InferenceRuntimeTest,InferenceFlowTest test
```

ExecutionRuntimeTest 验证提交、回滚、配置、并发和扫描恢复。InferenceRuntimeTest 使用 H2 验证领取、旧租约失效、取消与回执恢复。InferenceFlowTest 使用内存事件存储验证同步、异步和可选模型目录路径。多实例 PostgreSQL 与进程崩溃恢复需要独立部署验证。

## 流式模型目录与绑定

导入 ModelIntegration 后，新版本的服务目录支持在服务修订中声明 streamingTransport，在远端模型修订中声明 streamingCapabilities。未设置这两个字段的修订沿用原有的摘要输入。旧版 CodegenModel 仍生成普通目录。仅在当前部署导出 `modelIntegration.deployments[].streaming` 时生成流式绑定入口。

### 接入与校验

- `medol-http-v1` 可声明 HTTP、Invoke 和重复单次调用，输入输出格式为 `application/json`。声明能力不会启动连续调用。
- 自定义 ModelServiceAdapter 通过 `streaming` 返回 StreamingAdapterSupport，显式列出协议、格式、重复调用、取消、恢复与有状态支持。原生流还须声明 STREAM 动作及 nativeStreamPath，预热须声明 WARMUP 动作及 warmupPath。路径相对已授权的 HTTP(S) 基础地址，协议适配器负责实际通信。不要把这两个动作加入普通 HTTP endpoints 或 endpointOverrides。
- 服务摘要覆盖流式传输配置。路由摘要覆盖服务摘要与模型能力，格式集合在计算摘要及冻结快照前排序。新绑定只能选择已发布修订。恢复历史快照时允许查找退役修订，仍核对摘要、模型版本、适配器、目标地址和凭证授权。

### 定义绑定

使用与普通 DefineStreamingBinding 相同的执行权限，调用 `POST /streamingbinding/defineintegratedstreamingbinding`。请求只接收导出契约 inputs 列出的字段。

```json
{
  "capabilityId": "11111111-1111-4111-8111-111111111111",
  "modelRevisionId": "22222222-2222-4222-8222-222222222222",
  "revision": 1,
  "executionMode": "REPEATED_UNARY",
  "maxInFlightFrames": 1,
  "maxBatchSize": 1,
  "defaultPolicy": {
    "targetFramesPerSecond": 15,
    "maxBufferedFrames": 1,
    "maxFrameAgeMs": 80,
    "maxResultAgeMs": 150,
    "backpressurePolicy": "LATEST_ONLY",
    "idleTimeoutSeconds": 30,
    "reconnectTimeoutSeconds": 10
  }
}
```

REPEATED_UNARY 选择 Invoke，NATIVE_STREAM 选择 Stream。目录解析版本、预热要求及以 `mi_stream_` 开头的保留 Provider 标识。手工入口不能指定该前缀。模型必须承诺返回实际版本，在途帧与批大小均不得超过模型上限。

导入完整的流式能力目录后，目录入口从事件溯源的 StreamingCatalog 读取启用中的能力，核对输入输出格式、状态依赖与处理策略，并采用该能力的 operation 和 schemaDigest。手工绑定仍需提供匹配的 DefineStreamingBindingService，返回结果须与目录一致。旧版仅定义绑定的导出契约保留原有端口路径。激活时再次检查已发布的路由及独占状态，禁用时允许服务已退役。定义、激活和禁用事件均保留冻结路由。后续会话负责实际预热、连接、容量分配及每次执行的版本核对。

生成样例后运行 `./mvnw -Dtest=ModelStreamingRoutesTest,ModelDirectoryTest,DefineStreamingBindingDecisionTest test`。ModelDirectoryTest 在本机回环地址启动 HTTP 服务。

## 流式会话控制

生成的 StreamingSessionFactory 使用可信元数据中的 userId 和事件溯源目录。应用提供唯一的 StreamingSourceAuthorizer 校验 caller、streamId、capabilityId 与 inputFormat。仅允许已授权且格式匹配的来源。多用户项目需导入 data-access 以启用两个会话视图的调用者过滤。

用户可创建会话、启动、暂停、恢复和停止。创建按 callerScope 与 requestId 去重，所有控制操作校验所有者及控制版本。RequestInitialStreamAllocationProcessor 禁止重放，重复申请不会重新分配标识。工作端根据当前申请事件携带的 controlRevision 填写 expectedRevision，授权通过后使用内部命令网关确认。工作端需独立验证资源租约与外部操作完成证据。

在仅导入 ModelIntegration 和 ModelStreamingInference 的样例中运行 `./mvnw '-Dtest=StreamingBindingFlowTest' test` 可验证授权、幂等、资源申请、控制回执和清理。测试使用 H2、内存事件存储和模拟回执，不启动真实模型服务。

## 流式资源租约与监控

包含 RequestStreamAllocation 的模型生成 StreamLeases。SessionAllocationRequested 自动打开申请，重复投递不产生第二份申请。分配器负责原子预留容量、签发 workerId 和 allocationEpoch，并通过内部命令授予、激活或拒绝申请。生成器不执行物理分配。服务端必须限制内部命令网关的访问，Worker 标识不能代替身份认证。

- StreamLeaseTimeouts 以 `medol.streaming.lease-scan-ms` 配置扫描间隔，默认 5000 毫秒。每轮按截止时间读取最多 100 条 Granted、Active、Releasing 记录。内部扫描跨调用者查询，只提交到期候选，不暴露外部接口。命令处理时从事件状态核对 UTC 时间、Worker、分配代次和租约版本。多节点部署应同步时钟。
- 到期事件阻止继续使用租约。分配器在验证实际资源已回收后发送 ReclaimStreamAllocation，再由控制端发送 ConfirmSessionReleased。正常停止则依次使用 ReleaseStreamAllocation 和 ConfirmStreamAllocationReleased。未获得资源的申请可提交 RejectStreamAllocation。
- RecordStreamCheckpoint 只用于恢复边界。RecordStreamingMetrics 接收低频汇总窗口，时延单位为毫秒。两个命令都校验当前输入代次。实时运行时仍需在接收帧和结果时检查资源持有者及截止时间。
- 在同部署的 ModelIntegration 和 ModelStreamingInference 样例中运行 `./mvnw '-Dtest=StreamingBindingFlowTest,StreamLeasesTest' test`，覆盖过期扫描、旧版本续租、检查点、统计窗口和释放顺序。

## R5-F1 事件与推理观测

默认启用本地 Micrometer 记录，沿用已有的 OTLP 导出设置。设置 `MEDOL_OBSERVABILITY_RUNTIME_ENABLED=false` 可关闭这组记录，无需修改 Axon 执行器、事件日志或分段策略。节点取 `medol.axon.cluster.node-id`，空值使用 local，多副本应配置不同节点名。指标不会开启新的 HTTP 端点。

| 指标 | 除 node 外的标签 | 口径 |
|---|---|---|
| medol.axon.event.hits | processor, segment | Pooled streaming 拦截器入口次数，分段来自当前 ProcessingContext 的 Segment.RESOURCE_KEY，缺失记 unknown |
| medol.axon.event.age | processor, segment | 事件时间戳至处理入口，包含回放、积压和时钟偏移，跳过负值 |
| medol.axon.event.handle | processor, segment, result | 从处理入口到消息流成功或失败，包含同步异常，不含后续事务提交 |
| medol.inference.signal | lane | WorkAvailable 发布至本进程提交后监听器。没有事务时使用即时回调，计数不等于实际唤醒次数 |
| medol.inference.claim | lane, trigger, result | 每次领取调用的耗时，结果为 claimed、empty 或 error，empty 包含当前不可领取的情况 |
| medol.inference.dispatch.to.claim | tier | 匹配的 submit 尝试从领域 queuedAt 到领取返回后的时间，含派发消费及重试等待，排除状态检查耗时 |
| medol.inference.stage | tier, stage, result | enqueue、process、inspect、prepare、admit、provider.submit/observe/cancel、receipt、record、release、defer、reroute、reschedule |

除 hits 为 Counter 外，其余均为 Timer。按相同时间窗口比较 count 和 totalTime 增量，按处理器和节点聚合后再计算均值。耗时使用单调时钟，跨进程时间差依赖系统时钟同步。事件命中包含重试，代表处理调用数。process 覆盖领取后的处理，内部各阶段与其重叠。success 代表方法正常返回，absent 代表返回空值，rejected 代表返回 false，error 代表抛出异常。Provider 返回业务失败回执也可能是一次成功调用。

trigger 表示启动本批扫描的来源，POLL 为定时扫描，SIGNAL 为本地提示，DEADLINE 为到期计时器，CONTINUATION 为上批满载后的继续扫描。领取节点和入队节点可不同。每次领取只调用一次原队列，采样不增加 SQL。

需要串联单次尝试时，可在各节点统一设置 `MEDOL_OBSERVABILITY_RUNTIME_ATTEMPT_SAMPLE_RATE` 为 0 至 1 的概率，默认 0。按 attempt UUID 稳定采样的 INFO 日志包含该 UUID、节点、阶段、结果及纳秒耗时。仅在受控日志环境启用。指标标签不包含业务 ID、异常详情、输入或输出。信号只按通道聚合，不能与某次领取一一对应。

## R5-F2-B1 事件顺序契约检查

CodegenModel 的事件消费者可以携带 `sequencing.version = 1`。生成器在筛选部署前校验完整模型，随后在生成 Skeleton 和切片之前检查每个部署的实际处理组。局部重新生成也检查同一部署中的其他切片，避免漏掉同组方法。

- `SERIAL` 必须由模型显式声明，不携带目标和字段映射。`KEYED` 需要业务身份及每个入站事件唯一的字段映射。字段只支持必填、单值、顶层 UUID、Long 或 String。只有普通读模型可以使用 `PROJECTION_ID` 推导来源。
- 自动化使用与 Kotlin 写入器相同的命令路由。本地命令归入 automation 组，远端调用归入 integration 组。处理组按部署独立检查，预留的空命名空间不参与判断。
- 同组任一方法携带契约时，所有方法都必须有契约，且串行和按键不能混用。按键方法需要一致的业务身份、类型和租户范围。同一个事件类在同一组内只能取一个字段。不同事件可以用不同的字段名表示同一个身份。
- 标准投影沿用生成 `findProjectionById` 的字段解析和存储转换。生成前检查主键来源，在写入 Kotlin 时再次检查最终表达式。无法对应到处理方法的声明、受专用写入器控制的投影及数据交换处理器会报错。
- 没有契约的组沿用既有策略。当前检查范围为生成器可识别的事件方法，不覆盖额外注册的手写 Spring 处理器。通过检查不会启用新的 Axon 顺序策略，也不会迁移 Token。切换前仍需核对运行时注册目录和历史进度。

在 `.generator` 下运行 `node --test axon5/app/test/sequencing.test.js` 可验证契约、分组和投影写入键检查。

## R5-F2-B2 顺序策略候选目录

Axon5 生成器为每个部署输出两个文件。Skeleton 和切片生成都会更新目录。目录以部署内的完整模型为准，首次编译按键策略前应生成其依赖的所有事件类。

- `src/main/kotlin/<根包>/shared/infrastructure/sequencing/EventSequencing.kt` 包含按命名空间索引的 `EventSequencing.groups`、无参策略类和强类型提取方法。
- `src/main/resources/medol/axon-sequencing.json` 包含部署、命名空间、消费方法、事件 ID、事件类型、字段路径、目标身份和策略摘要。查看 `groups[].candidate` 可以区分 KEYED、SERIAL 和 LEGACY。

静态目录中的 `effective` 为初始值 LEGACY。C3 的进程生效状态由 `AxonNodeLifecycle.effectivePolicies()` 和消费资格共同确定。生成器保留原处理器定义和方法注解，候选类由 Axon 构造。离线检查可通过 `group.policy?.getDeclaredConstructor()?.newInstance()` 构造候选类，向 `sequenceIdentifierFor` 传入带已反序列化载荷的 EventMessage。

| coverage | 含义 |
|---|---|
| MAPPED | 在生成模型中已覆盖的候选组，仍需运行时验证 |
| UNDECLARED | 生成方法没有顺序契约 |
| RUNTIME | 内置运行时的显式方法清单，候选与生效模式均为 LEGACY |
| UNVERIFIED | 仅发现命名空间，例如预留组或尚未登记方法的特殊处理器 |

候选摘要按部署、组、策略版本、编码、业务身份及排序后的方法与事件来源计算 SHA-256。展示标题、导出 ID、声明顺序和显式或推导来源不影响摘要。摘要用于离线比较，不能充当集群生效凭证。

| 编码 | 取值 |
|---|---|
| NATIVE_V1 | 保留 UUID、Long 或非空白 String 的类型和原值 |
| TENANT_PAIR_V1 | 按租户、业务键的顺序组合，要求消息元数据 tenantId 非空白且与事件 medolTenantScope 相同 |
| CONSTANT_V1 | 整组使用固定字符串 `medol:serial:v1`，跨租户也不拆分 |

按键提取遇到无法识别的载荷、缺键、空白键或租户冲突时抛出异常。异常信息不包含实际键值。切换前仍需验证历史事件反序列化、过滤失败时的 Token 行为、手写方法覆盖和集群切换边界。内置推理队列保持 LEGACY。

## R5-F2-B3 方法级策略和 Token 故障验证

从 `.generator` 目录运行 `npm run test:sequencing-runtime`。需要 Node、相邻的 MEDOL 仓库（或设置 `MEDOL_SOURCE_ROOT`）、支持 JVM target 21 的 JDK、Maven 和本机 Docker。测试使用独立临时工作区、只监听本机随机端口的 UmaDB 0.7.8 容器和 H2 内存数据库。运行结束后删除容器，控制台打印的临时目录保留 Maven 测试报告。故障注入会产生预期异常日志，验收以断言和 Surefire 结果为准。

脚本从 MEDOL 生成订单投影，先确认目录为 LEGACY 且生成方法没有顺序注解，通过 C3 的方法绑定器装配原始生成投影。临时副本上的 `@SequencingPolicy` 仅用于拒绝越权注解的反例。使用 Axon 5.1.1 的 AnnotatedEventHandlingComponent、PooledStreamingEventProcessor、Spring 事务和 JpaTokenStore。测试用两个分段、批量大小 1，先读取已有事件，再追加故障事件和同键后续事件。停止处理器后由独立的 TokenStore 实例读取已提交位置。阻塞用例使用新的处理器和 owner 在同一数据库中重试。

| 验收场景 | 预期结果 |
|---|---|
| 方法绑定、UUID 载荷 | 返回原始 UUID，四个分段中只有一个匹配 |
| 内存事件库和 UmaDB 正常消费 | 两个分段均推进，前后两组事件各交付一次 |
| 缺少 UUID、历史类名失效导致 Map 回退 | 选段前失败，两个 Token 均停在故障事件之前 |
| 未支持的事件版本 | 无论来自消息类型还是已存元数据，候选策略均拒绝取键 |
| 投影更新器抛异常 | 负责该键的 Token 不越过故障位置，同键后续事件不交付 |
| 错误处理器记录后正常返回（反例） | 选段失败被当成不匹配，后续事件继续交付，两个 Token 均越过故障位置 |

方法参数转换发生得太晚，不能依赖它为选段恢复载荷。即使 Jackson 能显式还原 Map，方法级候选策略看到的仍可能是 Map。UmaDB 读取路径会尝试根据已存类名恢复类型，失败时可能返回通用对象。历史映射必须在选段前完成验证。不得把失败回退到默认分段。

当前生成的事件使用版本 `0.0.1`。UmaDB 重建 MessageType 时使用默认版本，原版本仍可能保存在 `axon_event_version`。候选策略检查消息版本和存在的已存版本，允许缺少该元数据的默认版本事件。预期版本写入候选目录并参与摘要计算。重新生成会改变 B2 的候选摘要，生效策略仍为 LEGACY。

**启用限制**：必须确认实际部署中选段和处理异常可向上传播。测试中的反例会跳过数据，不能把仅记录日志的 ErrorHandler 用作安全屏障。该测试验证处理器重建，不涵盖生产 Spring 自动配置、PostgreSQL 故障切换、进程断电或真实历史数据全集。正式切换前仍需核对上述条件。

## R5-F2-B4 生产装配与顺序门禁

生成工程通过 `AxonSequencingConfiguration` 为 Spring 提供唯一的 `ProcessorModuleFactory`，委托 Axon 5.1.1 的 `DefaultProcessorModuleFactory` 构建模块。保留定义、Spring 设置与扩展顺序，在全部扩展后检查每个 pooled 处理器的最终 ErrorHandler。仅接受 `PropagatingErrorHandler.INSTANCE`。记录后返回、自定义包装器、重复工厂、非 pooled 模块和提前添加的类级或事件方法级顺序注解均会导致启动失败。升级 Axon 时要重新验证最终检查的执行顺序。

配置项 `medol.axon.sequencing.mode` 可通过 `MEDOL_AXON_SEQUENCING_MODE` 设置。

| 模式 | 目录漂移时的行为 | 实际选段 |
|---|---|---|
| LEGACY（默认） | 记录警告与快照 | LEGACY |
| VERIFY | 缺失已登记组、方法不匹配或未知组时终止装配 | LEGACY |
| BOUND（C3） | 拒绝指定方法缺失、多余、改派或未绑定的计划 | 计划覆盖的组使用经 C2 审批的候选，其他组保留 LEGACY |

不接受 KEYED、SERIAL、ACTIVE 或额外的 enabled 开关。所有模式都要求 classpath 上的 `medol/axon-sequencing.json` 与生成 Kotlin 内嵌的文件 SHA-256 一致。文件校验用于发现混装，包含类名与导出 ID 等构建细节。候选路由摘要仍只包含选段语义。切换前仍需 R5-F2-C 的持久化生效摘要、代次、消费资格和离线 Token 边界核验。

核验过程观察真实选择器结果，无显式匹配时沿用 Axon 的 Namespace 或包名。按处理组比较处理类、方法名和首个事件参数类型，保留重复次数。启动日志输出各状态数量。通过 `AxonSequencingGuard.snapshot()` 可查看预期和实际方法、候选模式与摘要、生效模式、最终错误传播检查是否通过。方法核验与处理器配置分阶段执行，单独的 VERIFIED 不能证明处理器已启动。

| 状态 | 含义 |
|---|---|
| VERIFIED | 已登记的方法完全匹配，包括仅支持 LEGACY 的处理组 |
| MISSING / MISMATCH | 已登记组未注册，或方法缺失、重复、增加、类型不同或无法识别 |
| UNKNOWN | 运行时出现目录外的处理组，或仅预留组名却出现实际方法 |
| RESERVED | 预留命名空间，目录与运行时均无方法 |

### R5-F2-D1 内置与手写处理器登记

生成器按当前部署的运行时生成条件，登记 InferenceQueue 的三个 on 方法和 StreamControlRegistry 的 changed、lost、revoked 方法。保留队列名称和流式控制器的包名。系统未启用这些运行时时不会要求注册对应方法。

业务工程可在手写 infrastructure 配置中为每个独立的 LEGACY 处理组提供一个 `AxonLegacyGroup` Bean。以实际 Axon Namespace、处理类、方法名及首个事件参数的 JVM 类型声明完整清单。条件装配的处理器和清单应使用相同条件。不要通过扫描实际 Handler 来构建预期清单。

```kotlin
@Bean
fun trackingGroup() = AxonLegacyGroup(
    "order-tracking",
    AxonLegacyGroup.Handler(TrackingHandler::class.java, "on", OrderCreatedEvent::class.java)
)
```

清单在启动核验时与生成目录合并，拒绝空清单、重复签名、重名扩展和覆盖生成组。手写登记无法创建可绑定的策略。生成目录哈希覆盖生成资源，集群 LEGACY 摘要逐组覆盖实际方法签名。无候选的自动化也核对方法集合。VERIFY 发现漂移会拒绝装配，默认 LEGACY 对未知组仍记录告警。

运行 `cd .generator && npm run test:sequencing-runtime`。B4 在 Spring ApplicationContextRunner 中加载 Axon 自动配置和真实模块构建器，以测试替身提供事件源、TokenStore 和工作单元。覆盖最终吞错扩展、非法配置、测试注解、重复工厂、重定向、默认分组、缺失和重复注册。B3 的带注解处理器只存在于临时工程测试源码，仍用独立的真实 UmaDB 和 JPA TokenStore 验证消费与恢复。两组测试均不改动现有部署和 Token。

## R5-F2-C1 持久化生效策略与消费资格

启用 `medol.axon.cluster.enabled=true` 后，生成的消费节点必须使用受保护的 RegisteredTokenStore。即使关闭分段均衡，节点也只能领取已登记且角色允许的处理组。未启用集群的单机模式继续按原方式运行。共享 Token 表的所有消费者必须启用门禁并使用同一组 cluster-id 和 application-id。

### 持久化边界

Flyway 迁移 `V2026122204__axon_sequencing.sql` 新增以下数据。

| 数据 | 用途 |
|---|---|
| medol_axon_sequencing | 按 cluster_id、application_id、processor_name 保存 effective_mode、effective_digest、epoch、blocked |
| medol_axon_node.sequencing_contracts | 进程首次进入 READY 时确认的各处理组策略快照 |
| medol_axon_node.sequencing_incarnation_id | 把快照绑定到当前进程 UUID，防止复用逻辑节点时继承旧证明 |

切换代次按处理组独立递增。节点重启只改变进程代次。LEGACY 的生效摘要取 UTF-8 JSON 数组 `["medol-axon-legacy-v1",处理组名,排序后的实际方法签名列表]` 的 SHA-256，保留重复次数。实际方法集合或 JVM 类名改变时需要离线复核。候选键、候选摘要、容量和进程身份变化不会改变 LEGACY 摘要。不同角色的节点只对各自实际消费的组承担校验责任。

### 领取与续租

1. 节点启动时注册 STARTING。Spring 就绪后冻结实际注册、最终错误传播检查通过且角色允许的处理组。目录不匹配或方法身份无法解析时拒绝相应节点进入 READY。建议在上线前使用 B4 的 VERIFY 模式检查缺失组和目录外组。
2. 首次准入仅允许为缺失的 LEGACY 第 1 代建立基线。在同一事务内按名称排序插入，遇到已有行不覆盖，随后批量加共享锁核验模式、摘要、代次和封锁状态，再更新节点。任何一组失败都会回滚整次准入和新增基线。
3. READY 与 DRAINING 心跳均核对本机冻结快照、节点登记证明及持久化策略。续租不补建缺失行。明确拒绝后进程进入 EXPIRED。连接或查询异常只能使用上次确认的本地租约，超时后拒绝消费。封锁传播存在心跳窗口，不能假设数据库写入后所有线程立即停止。
4. 领取、事件处理入口、延长持有和写入 Token 只读本地资格。DRAINING 停止新领取，允许已有任务在有效租约内完成。失效后仍允许释放。已发生的外部副作用需要业务幂等保护。
5. 使用 `AxonNodeRegistry.sequencingPolicies()` 查看持久化策略和封锁状态，与 `AxonNodeLifecycle.effectivePolicies()` 的本机快照对比。判断当前资格还需检查节点状态和租约。过期进程保留的快照仅供排查。

### 升级与切换限制

迁移会拒绝没有当前进程证明的 READY 写入，包括旧版本的续租。升级前应排空旧节点，隔离不会登记或可能自动重启的旧二进制，备份数据库并核验实际 Token owner。迁移保留历史登记行。旧逻辑节点取得新进程身份时清空证明。不要在仍有旧消费者运行时切换策略。

配置 `medol.axon.cluster.sequencing-epochs` 为处理组名到正整数的映射，未指定时使用 1。该配置只声明本机预期代次，不修改数据库。已有组不允许删除、改名或原地覆盖。必须先封锁，待相应 READY 和 DRAINING 租约结束后，才允许以恰好下一代重新开放。回滚也需要新代次。不能通过重启自动采纳新代次。应用运行账号应禁止清空策略表和绕过触发器。

C1 不包含离线切换工具，不检查 Token 是否追平，也不启用 KEYED 或 SERIAL。数据库触发器只约束登记租约与代次。正式切换仍需停写、排空、确认无 owner、验证共同 Token 边界和历史事件兼容性。

运行 `cd .generator && npm run test:sequencing-runtime`，使用临时 PostgreSQL 16 与 UmaDB 容器。集群测试在同一 JVM 内创建多个独立消费节点，覆盖并发建档、冲突回滚、角色和作用域隔离、封锁、旧证明复用、失效及代次推进。

## R5-F2-C2 离线顺序策略切换与回滚

`axon-sequencing` 在生成应用的 main 入口读取 Spring 配置，直接连接 PostgreSQL 和 UmaDB，完成后退出。它不启动 Spring 容器、消费线程、定时任务或 Flyway。先应用 `V2026122205__axon_sequencing_history.sql` 和之前的迁移。

**上线限制**　C2 只变更持久化生效契约。未接入 C3 的 B4/C1 消费者只执行 LEGACY，会拒绝已切到 KEYED 或 SERIAL 的组。请在隔离库演练，直到目标消费者能够绑定对应方法策略、摘要和代次，并通过历史载荷及混合版本验收后，再在生产库执行切换。切换与回滚都需要维护窗口。

### 维护前提

1. 使用启用了集群登记的非租户应用、单一 UmaDB 事件源和 PostgreSQL JPA TokenStore。核对实际数据库、schema、集群、应用、事件源及生成目录。每次操作一个处理组，仅支持从已登记的 LEGACY 迁移到该组唯一的生成候选。预检和应用使用同一制品、配置及数据库身份。
2. 停止所有写入来源，包括外部生产者、定时任务、补偿和在途异步副作用。先让旧消费者追平，再排空并停止该集群和应用的所有节点，隔离旧进程自动重启。备份数据库、Token 大对象和事件库。维护期间保持停写，直到完成新版本准入核验。PostgreSQL 表锁无法阻止 UmaDB 写入，提交前的再次读取也无法排除最后一次读取与提交之间的外部写入。
3. 所有节点登记必须已停止或过期，含 STARTING 和 DRAINING。每个分段均须无 owner，分段数量须与配置一致，编号连续，mask 为数量减一。禁止同期重分段。
4. 仅接受非空事件库及 Axon 的 GlobalSequenceTrackingToken。检查 PostgreSQL OID 大对象中的严格 JSON，唯一字段 globalIndex 必须是整数，且每段都等于 UmaDB 最末事件位置加一，与生成存储引擎写入的跟踪位置一致。回放、合并、带洞、未知、空、落后、超前和无法解码的 Token 都会阻止切换。业务处理完成不一定代表所有分段已保存同一位置。预检失败时保留当前策略，禁止手动拉齐 Token。

### 预检和执行

以下示例假设应用配置已指向隔离库，GROUP 为候选模式为 KEYED 的实际处理组。串行候选对应 `--target=SERIAL`。命令行不接受任意目标摘要。先只读预检，核对输出的作用域、处理组、位置、分段数、前后模式、摘要和代次。将输出的 plan 值保存为 SWITCH_PLAN。

```sh
java -jar app.jar axon-sequencing --processor="$GROUP" --target=KEYED
java -jar app.jar axon-sequencing --processor="$GROUP" --target=KEYED \
  --offline --apply="$SWITCH_PLAN"
```

计划 ID 绑定数据库身份、生成目录、当前策略行版本、目标策略、分段快照及事件末尾指纹。执行时以 NOWAIT 方式锁定登记表、策略表、历史表和 Token 表，锁冲突立即退出。锁粒度是整张表，维护前也应协调共享这些表的其他应用。重新计算计划并核对审批值后，在一个事务内封锁、推进一代、解除封锁、写入历史，再核对 Token 和事件源。发生变化时回滚整个事务。命令不会修改 Token 或大对象。

### 回滚和提交结果核对

回滚引用原切换计划，先完成同样的停写、追平、停机及备份。预检额外核对原切换的目录、当前代次、分段数和原始边界处的 UmaDB 事件指纹。若切换后已有新事件，所有分段必须追至新的共同边界。将预检返回的新 plan 值保存为 ROLLBACK_PLAN。

```sh
java -jar app.jar axon-sequencing --processor="$GROUP" --rollback="$SWITCH_PLAN"
java -jar app.jar axon-sequencing --processor="$GROUP" --rollback="$SWITCH_PLAN" \
  --offline --apply="$ROLLBACK_PLAN"
```

回滚以新代次恢复原 LEGACY 摘要，保留最新进度。按最终 next_epoch 更新所有相关实例的 `medol.axon.cluster.sequencing-epochs`，核验准入和运行时实际方法策略后再恢复写入。

若连接在提交时中断，按计划 ID 查询历史并核对当前策略行。历史已存在且当前行与该次结果一致时，勿重复执行。当前行已推进到更高代次时，先核查后续变更。历史缺失时重新预检。

```sql
select h.plan_id, h.rollback_of, h.changed_at, h.changed_by, h.token_position,
       h.next_mode, h.next_digest, h.next_epoch, s.effective_mode, s.effective_digest, s.epoch, s.blocked
from medol_axon_sequencing_history h
join medol_axon_sequencing s using (cluster_id, application_id, processor_name)
where h.plan_id = :plan_id;
```

`cd .generator && npm run test:sequencing-runtime` 使用临时 PostgreSQL 和 UmaDB 验证生成命令入口、审批失效、锁冲突、异常 Token、末尾变化、切换和跨新边界回滚。迁移测试通过 Axon Jackson2Converter 构造 PostgreSQL Token 行，独立的 B3 测试覆盖真实处理器消费。

## R5-F2-C3 方法级绑定与混合版本隔离

每个进程启动时显式指定本机负责的处理组、C2 已提交的切换计划 ID 和对应 next_epoch。启用前须完成 C2 停写、排空和切换，并保留切换时的完整制品及目录。示例中的变量分别指向逻辑节点、切换计划和新代次，处理组名使用生成目录的 namespace。

```yaml
medol:
  axon:
    cluster:
      enabled: true
      cluster-id: production
      application-id: example
      node-id: ${AXON_NODE_ID}
      sequencing-epochs:
        readmodel-order-progress: ${ORDER_PROGRESS_EPOCH}
    sequencing:
      mode: BOUND
      plans:
        readmodel-order-progress: ${ORDER_PROGRESS_PLAN}
```

- `plans` 的值是 C2 执行结果中 64 位小写十六进制的 plan ID。模式和候选摘要来自已校验的生成目录。计划只在 BOUND 模式下有效，BOUND 至少指定一组且必须启用集群登记。不得给本机角色无权消费的组指定计划。
- `AxonMethodBindings` 按处理类、方法和事件参数选择目标方法，调用 Axon 5.1.1 的 `MethodSequencingPolicyEventHandlerDefinition`。KEYED 提取业务键，SERIAL 使用固定键。未选中的方法保留原处理逻辑。没有全局可变策略表，逐事件选段不查数据库。升级 Axon 后需重跑原生方法绑定及异常传播测试。
- READY 前核对实际注册方法、全部绑定结果、错误传播和 TokenStore。核对历史计划、处理组、集群、应用、代次、完整目录哈希、旧摘要、候选模式和摘要、分段数、原边界的 UmaDB 事件指纹。处理器实际拓扑必须保持一致，恢复进度须为可解码的全局 Token，位置不得早于切换边界。正常运行的其他节点允许已领取或推进分段。离线切换仍要求没有 owner 且全部分段与末尾位置严格一致。
- 启动和续租在同一登记事务内核对当前策略行与计划历史。任一组不匹配都会拒绝整个节点。确定的失配导致本机租约终止，数据库不可用时仅保留上次确认的截止时间。计划组和已推进代次的组禁止在消费进程内初始化或删除分段。新版本进程和旧版本进程即使声明相同代次，也必须使用相同的生效模式和摘要才能共同领取。
- `AxonSequencingGuard.snapshot()` 提供方法核验和绑定状态。检查 `AxonNodeLifecycle.eligible()`、`effectivePolicies()` 和数据库 `medol_axon_node.sequencing_contracts` 确认准入。方法绑定完成或 Spring 启动日志单独出现时，仍可能处于 STARTING。生产监控应同时检查节点租约和实际投影进度。
- 切换后恢复写入前，确认所有共享 Token 的消费者都遵守登记门禁。未启用集群登记的进程和早于门禁的旧镜像仍需部署层隔离。更换目录、变更拓扑及切换事件源前先安排离线维护。当前只支持 C2 允许的单一非租户 UmaDB 来源。
- 回滚时先按 C2 重新排空并提交反向计划。删除已回滚组的 plans 条目，将 sequencing-epochs 改为回滚产生的新代次。如果没有剩余计划，移除 plans 并改回 LEGACY 或 VERIFY。重启核验后恢复写入。配置变更不会热切换现有消费者。

运行 `cd .generator && npm run test:sequencing-runtime`。测试会启动独立 PostgreSQL、UmaDB 与生成应用，并在另一个 JVM 中尝试用相同代次的 LEGACY 消费者加入。默认子进程使用当前构建。可设置 `C3_LEGACY_CLASSES` 指向先前版本同一测试工程的 `target/classes`，仅复用当前 Maven 依赖运行旧版制品。

## R5-F2-C4 多节点切换、故障接管与回滚验收

从生成器目录运行以下命令。使用与 C3 相同的 Java、Maven、Node、MEDOL 和 Docker 环境。两条命令独立创建临时工程、本机回环端口的 PostgreSQL 16 和 UmaDB 0.7.8 容器。第一条覆盖真实双节点演练，第二条覆盖方法绑定、失败传播、异常 Token、集群登记和混合版本拒绝。

```sh
cd .generator
npm run test:sequencing-cluster
npm run test:sequencing-runtime
```

多节点验收启动两个独立 JVM，运行同一生成应用，开启集群分配。测试通过 UmaDB 存储引擎追加订单事件。生成的消费者负责初始化分段、领取、续租、更新投影和持久化 Token。两个投影组和一个自动化组各有两个分段。两个不同的 UUID 分别命中 KEYED 的两个分段，同一键多次更新。独立的 PostgreSQL 触发器在投影事务内记录写入顺序、事件标签和节点名，事务回滚时记录也回滚。

| 检查点 | 业务事件累计数 | 预期全局 Token | 验收条件 |
|---|---:|---:|---|
| 第 1 代 LEGACY | 8 | 9 → 10 | 每组两个不同 owner，排空后按组离线切换 |
| 第 2 代 KEYED 和 SERIAL | 16 | 18 | KEYED 两节点各提交 4 次，SERIAL 单节点顺序提交 8 次。逐条核对 Axon Segment 与实际提交节点 |
| 投影事务中断并接管 | 18 | 20 | 等待目标事务进入 PostgreSQL 锁等待后强杀所属 JVM。幸存节点接管六个分段，完成中断事件及同键后续事件 |
| 原逻辑节点重启 | 26 | 28 → 29 | 进程代次递增，UUID 改变，重新均衡。复核同键顺序和整个第 2 代的串行提交顺序 |
| 第 3 代 LEGACY | 34 | 37 | 三组均回滚，旧计划 JVM 无法就绪或持有 Token，恢复写入并再次排空 |

切换和回滚前先等业务事件处理完成，停止节点并确认 owner 已释放。测试各追加一条三个组均不订阅的事件，执行 F2 离线排空，验证六个分段推进且无业务写入。最终事件源包含 34 条业务事件和 2 条无关事件。测试在第一个处理组写历史时注入数据库异常，验证该组的生效策略、历史和 Token 一起保持原状，再重新预检、按组执行。各处理组独立提交，多个处理组之间不具备单一事务的原子性。正式维护时应在所有计划核验完成前持续停写。核对切换前后的 Token 内容、OID、行版本和时间戳，禁止通过修改游标满足检查。

成功日志包含 `C4 verified 34 events, 68 projection commits and three rollback links`。每个检查点都回读 UmaDB 并比较事件顺序、两个投影的逐键写入记录及最终值。最终要求三次正向切换和三次反向切换的历史可关联。本验收检查已提交的数据库结果，处理器尝试可重试，外部调用仍需各自的幂等保障。

失败时查看控制台打印的临时工程目录，子进程日志位于 `axon5/c4-*.log`，JUnit 报告位于 `axon5/target/surefire-reports`。测试使用缩短的租约和心跳周期，模拟同机 JVM 异常退出。它没有覆盖物理主机断电、网络分区、事件库故障切换或生产规模性能。

## R5-F2-F1 同组多处理器类的选段

Axon 5.1.1 的 `ProcessorEventHandlingComponents.sequenceIdentifiersFor` 汇总组内所有组件的顺序标识，`DefaultWorkPackageEventFilter` 在任一标识匹配时放行。只做方法绑定时，没有匹配方法的兄弟组件可能返回默认键，让一个事件同时落入默认段和业务段。

- 生成器对共享命名空间且有多个处理器类的候选加入 `componentRouting=SHARED_POLICY_V1`，纳入候选摘要。单类多方法的组不受影响。LEGACY 和 VERIFY 沿用原选段逻辑。
- BOUND 在各处理器模块内部通过 `SequenceOverridingEventHandlingComponent` 为同组全部组件设置同一个生成策略实例。保留原方法绑定、载荷与版本校验、拦截器和错误传播。启动时核对方法签名和已装配组件数量，缺少绑定时拒绝消费。处理组名与 Token 拓扑保持不变。
- 升级前检查生效计划。若完整目录哈希变化，先使用原版本按 C2 排空和回滚已有 BOUND 计划，再升级并重新生成计划。即使某组候选摘要未变，旧计划也仍绑定原目录。禁止手工更改历史、摘要或 Token。
- `npm run test:sequencing-cluster` 在同一命名空间生成两个处理器类，分别接受 OrderRecorded 和 OrderAmended，经真实命令网关派发到独立的测试记录器。记录器不做去重，也不追加新类型的事件。每个稳定窗口逐键核对命令数量、顺序和持有节点。故障窗口检查命令未丢失，允许崩溃前已提交但 Token 未推进的命令重投。业务副作用仍需幂等。

## R5-F2-F2 过滤订阅的离线排空

过滤订阅可能已经处理完全部相关事件，但最后几条事件未被投递，Token 仍落后于全局边界。切换及回滚仍要求每个分段的普通全局 Token 精确等于 UmaDB 最后位置加一，且 owner 为空。遇到这种积压时，在 C2 预检前执行下列步骤。

1. 按 C2 备份，停写，等待现行消费者完成业务，再停止所有共用 Token 库的节点，防止自动拉起。维护窗口内保持事件源和分段拓扑不变。仅支持单一非租户 UmaDB 和集群 PostgreSQL JPA。
2. 使用与现行部署一致的制品、连接配置和处理组目录。指定明确的组名，检查每组起点、目标边界、来源摘要和计划。超时预算默认为 120 秒，可设为 1 至 3600 秒。数据库操作和关闭清理可能额外耗时。

```sh
java -jar "$JAR" axon-sequencing --drain="$PROCESSORS" --timeout=120
# PROCESSORS 为逗号分隔的 namespace。核对 DRY_RUN 输出后设置 DRAIN_PLAN。
java -jar "$JAR" axon-sequencing --drain="$PROCESSORS" --timeout=120 --offline --apply="$DRAIN_PLAN"
```

3. 预检从各组最小游标开始，按每页最多 128 条连续读取未过滤历史。只允许排除所有已登记方法事件类型后的尾部。任一落后分段范围内出现相关事件时恢复现行消费者处理，再停机预检。缺页、回放中、未知序列化格式、缺失分段、源或策略历史不符都须先排查。空库初始化留下的原始 ReplayToken 标记只允许作为排空起点，不能直接用于切换。
4. 应用时锁住节点登记和策略变更，复核数据库、目录、代次、源边界和 Token 快照。每组由原生 Axon 处理器使用 JPA TokenStore 消费经再次核验的有限区间，不加载业务处理器，不开放实时订阅。只有持久化进度全部到位、停机释放并复核成功才输出 DRAINED。
5. 各组及各批次独立提交。中断、超时或源变化时，已提交进度保留。确认进程退出并检查 owner 后重新预检，不手工改写 Token。数据库锁不能阻止外部 UmaDB 写入。成功后另行执行 C2 切换或回滚预检，排空计划不能用于策略变更。

## R5-F2-F3 UmaDB 历史读取与断线追赶

状态回放沿用 Axon 传入的起点、事件类型和标签条件。生成的 gRPC 客户端对正向、无 limit 的 Read 使用首包 head 固定快照，从同一条响应流按需解码事件。正常路径省去独立 Head RPC 和全量事件列表。只有完整读取后才交付全局位置加一的终止标记。提前结束的调用方必须关闭 MessageStream，释放底层 gRPC 请求。完整回放仍需处理每个匹配事件，执行时间也计入 gRPC deadline。慢消费者应结合历史长度检查 request-timeout。

UmaDB 0.7.8 的带 limit 读取可能只返回最后一个匹配位置。此类请求仍使用原分页接口，禁止将其 head 当作全局边界。首包缺少 head 时回退到先 Head 再 Read，排除读取期间追加到边界之外的事件。后续包的 head 变化、位置逆序或越界都会中断读取。首包交付前可以重试瞬时故障，回放已开始后遇到失败应丢弃本次状态并整体重试。

实时订阅完成或超时后，支持 StreamingHistory 的客户端复用一条有限快照流追赶。读取端先等待队列空间，按批交付。正常读到末尾后可以使用快照末位重连，避免再次扫描过滤掉的尾部。中途超时只从已接收的最后位置恢复，未发布的半批由下次订阅读取。该游标仅在当前读取器内有效。持久 Token 仍由 Axon 按真实事件提交，离线排空继续通过 F2 的受限适配器逐页核验。

执行 `npm run test:sequencing-runtime` 时会将 UmaDB Java 测试放入一次性工程的 Maven 测试源码目录，检查 Surefire 报告已生成。测试覆盖按需读取和取消、快照漂移、并发追加、稀疏尾部、半批超时、慢消费者和原有 Token 语义。运行 `npm run test:sequencing-cluster` 验证跨节点切换和回滚。

## R5-F3-C1 业务链路计时

应用可提供一个无状态的 `FlowKeyResolver` Bean，按明确的命令和事件类型返回 `FlowKey(request, task, attempt)`。无法唯一确定目标时返回 null。解析器在消息热路径内运行，只读取已有字段，禁止查询、解析输入 JSON 或发起命令。未注册解析器时保留原来的事件与 Worker 指标。手写适配器可使用 `RuntimeObservations.timed(key, stage, operation) { ... }` 包裹同步调用。异步结果必须等待实际完成，不能只计创建 Future 的耗时。

`medol.flow.duration` 为 Timer，标签为 node、stage、operation、processor 和 result。operation 来自解析器允许的消息类简单名称或调用方固定常量。processor 在事件阶段为实际处理组，其余阶段为 `-`。不可将业务 ID、路径、输入、版本或异常文本用作标签。

- `event.wait` 从事件时间戳到处理入口，负值跳过。每个组独立记录，重放和积压会增加该值。
- `event.handle`、`command.send`、`command.handle` 分别覆盖事件处理、命令派发和命令处理拦截器内的消息流。完成或异常只记录一次。正常返回不保证事务已经提交，也不表示业务一定接受。派发与处理可能嵌套。
- `medol.observability.runtime.enabled=false` 关闭计时。沿用 attempt-sample-rate 控制 Flow timing 日志，默认 0。按第一个存在的 request、task、attempt UUID 稳定采样。仅携带任务标识的消息与按申请采样的消息可能分开命中。完整诊断窗口需临时使用 1。日志的 startMs 取系统时钟，执行耗时 nanos 取单调时钟。事件等待取两个系统时间戳之差，精度为毫秒。

### 推理领取与批次观测（运行时 0.3.9）

保留原 claim 计时的 trigger 和 result。ExecutionLane 在一次 drain 内生成进程内递增 batch 和从 1 开始的 ordinal，仅在 claim 作用域提供 ExecutionScan。finally 恢复调用前的线程上下文。批内续领保留起始 trigger 和 origin，单独记为 INLINE。默认批大小仍为 16。

| 新指标 | 除 node 以外的标签 | 口径 |
|---|---|---|
| medol.inference.capacity | tier, stage | 释放、待发、合并、发送、接收、重试等事件数 |
| medol.inference.notification | tier, stage | SEND 记录待发耗时，SENT、FAILED 记录发送调用耗时 |
| medol.inference.batch | lane, origin | 批次首次扫描数，包括未领取到任务的批次 |
| medol.inference.wake.delay | lane, origin | 本地 WorkAvailable 创建至批次首次扫描，含提交与线程等待 |
| medol.inference.competition | lane, path, decision | 每次扫描的来源及最终判断 |
| medol.inference.admission.lock | lane | 每次扫描累计的等级行锁查询耗时，含 JDBC 往返 |

路径 WORK 表示普通工作提示，LOCAL、REMOTE、BACKOFF 分别表示本地释放、对端提示和退避到期。POLL、DEADLINE、CONTINUATION 沿用执行器触发类型。指标不含业务 ID、通知 ID、批次号或线程名。日志由原有 attempt-sample-rate 控制。采样开启时通知增加关联载荷，全量记录空扫描会产生额外日志，宜在短时隔离窗口使用。
