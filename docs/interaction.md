# Interaction 公共运行时

Axon5 和 Refine 使用现有读模型、HTTP 路由与权限元数据。重新生成后端 Skeleton 和 slices、前端 Skeleton 和资源页即可接入。无需额外导入内置上下文或更改 CodegenModel。原命令 API、读模型查询、Supabase liveProvider 和 [Execution](axon5-execution.md) 保持独立。

## 三级配置

使用 `VITE_INTERACTION_CONFIG` 配置 JSON。Vite 构建和容器启动均支持，容器运行时的非空配置整体覆盖构建值。修改后重新加载应用。示例可直接写入前端的 .env 文件。

```dotenv
VITE_INTERACTION_CONFIG='{"default":{"refresh":{"mode":"MANUAL"},"wait":{"timeoutMs":0}},"resources":{"Queue":{"refresh":{"mode":"SUBSCRIBE"},"wait":{"timeoutMs":1000}},"support.Queue":{"refresh":{"mode":"POLLING","intervalMs":5000}}}}'
```

优先级从低到高，逐字段覆盖，显式 0 会保留。

1. 全局 `default`。省略 mode 时，旧开关 `VITE_INTERACTION_ENABLED=true` 提供 SUBSCRIBE 默认值。关闭旧开关仍可单独启用某个资源。
2. `resources` 使用区分大小写的读模型名。生成列表与详情使用相同键。涉及多个后端时，可用 `dataProviderName.ReadModelName` 进一步覆盖同名资源。以生成页面中 `useInteractionRefresh` 的第一个参数和 resource 为准。
3. 单次调用直接传策略字段。自定义页面传 `resource`、可选的 `provider` 匹配资源策略，省略时只继承全局配置。`resolveInteraction({resource: "Queue"})` 可查看合并结果。

| 字段 | 缺省值 | 作用 |
| --- | --- | --- |
| refresh.mode | MANUAL | MANUAL 不自动刷新，POLLING 只轮询，SUBSCRIBE 使用 SSE 并支持降级 |
| refresh.intervalMs | 3000 | 页面轮询或断流补查间隔 |
| refresh.reconcileMs | 30000 | SSE 在线时的核对间隔 |
| wait.timeoutMs | 0 | 显式调用等待 API 的受理后预算。0 直接返回 pending 与原键 |
| wait.pollMs | 500 | 限时等待期间的主动补查间隔，与页面刷新独立 |

原扁平字段 mode、intervalMs、reconcileMs、timeoutMs 和 waitPollMs 仍可使用。同层同字段以分组值为准，高层级的扁平值仍能覆盖低层级的分组值。

时间单位为毫秒，必须是整数，上限 2147483647。只有 timeoutMs 允许为零。JSON 无法解析、出现未知字段或值非法时，控制台给出警告，关闭默认自动刷新并使用内置时间参数。单次调用参数非法时在提交前报错。

生成页面沿用应用扩展点解析当前后端模块，刷新当前查询，保留分页、过滤和排序。普通命令保持原有回执。即使资源设置了 timeoutMs，也只对显式调用等待 API 的代码生效。MANUAL 允许主动限时等待。要关闭服务端推流，可设置 `medol.interaction.enabled=false`，订阅模式仍可补查。

## 传输与降级

| 位置 | 行为 |
| --- | --- |
| 标准 JPA 投影 | 保存后在 Spring 事务提交回调推进版本。无外层事务时仓储返回后推进。回滚不发送提示 |
| GET 列表路径附加 `/_interaction/updates` | 要求认证、对应资源的 list 或 read 权限或通配授权。请求 Accept 为 text/event-stream |
| 受限查询 | 启用租户的部署、含行或字段策略的读模型直接返回 204。原查询继续执行权限过滤 |
| 实例内推送 | 每 250 ms 合并同一模型的变化。心跳约 15 秒，流 60 秒到期重连。默认每实例 128 条连接，使用 `medol.interaction.max-streams` 调整，超限返回 503 |
| Refine | 同一 URL 复用连接，使用现有认证头。收到 ready 和 refresh 重查，默认在线每 30 秒核对，断流每 3 秒补查。同一连接上的各个观察者保留自己的间隔。25 秒无数据断开重试，退避 1 至 30 秒 |
| 降级 | 204、404、405 转轮询。流端点 401、403 降级为普通查询。原数据查询返回 401、403 时停止该观察。最后一个订阅解除时停止计时并中止连接 |

SSE 只传失效提示，不带实体、用户、事件、状态或 ID。订阅开始时鉴权，连接存续期间权限撤销后仍可能收到提示，数据读取每次重新授权。代理需支持流式转发。多副本之间没有提示总线，跨实例更新和绕过仓储的写入依赖补查。刷新不承诺逐条送达，不能用于审计或业务自动化。

## 运行状态与资源释放

- 等待 API 接受 `onStatus`。普通观察使用 `observeReadModel(url, options)(refresh, { onStatus, onError, signal })`，生成页面的 `useInteractionRefresh` 也返回状态。DISABLED 表示手动刷新，CONNECTING、SUBSCRIBED、RECONNECTING 表示流状态，POLLING 表示轮询，UNAUTHORIZED 表示查询权限不足，STOPPED 表示已释放。状态只用于页面展示或诊断。
- 共享连接中的监听器独立处理同步异常和 Promise 拒绝。自定义刷新回调应返回查询 Promise，权限错误需包含 statusCode、status 或 response.status。生成页面不重试 401、403。账号、租户切换会中止原观察，调用方在新身份下重新创建观察。
- 页面已有查询进行时收到更新，完成后追加一次刷新，多个提示合并。页面隐藏时普通观察跳过刷新，重新可见时立即补查。限时等待独立计时。
- 等待只消费流提示，自己维护一个补查计时器。每次查询完成后再安排下一次。在线状态使用 `max(wait.pollMs, min(3000, floor(wait.timeoutMs / 2)))` 毫秒，其他状态使用基础间隔。收到提示可提前查。页面轮询和在线核对不会额外叠加到该等待上。
- 同一会话内等待相同资源时，provider、resource、listUrl、读取函数引用和业务键均相同才共享在途读取。对象键按引用比较。读取函数需要覆盖该查询的完整语义，涉及不同版本或过滤条件时请使用不同读取函数。观察者各自处理终态、取消和超时，最后一个退出时才取消在途请求。

## 自定义页面

`@/providers/interaction` 导出公共函数，可独立使用，无需开启生成页面自动刷新。以下示例由项目提供提交函数、查询函数和受信的完整列表 URL。请从当前后端模块解析 URL，避免将用户输入作为发送认证头的目标。

```ts
import { executeAndAwait, awaitResult, ObservationError } from "@/providers/interaction";

const options = {
  resource: "Queue",
  provider: "support",
  listUrl,
  read: loadById, // (id, signal) => Promise<Row | null>
  classify: (row: Row) => row.outcome, // "pending" | "success" | "failure" | "cancelled"
  signal: controller.signal,
};
try {
  const result = await executeAndAwait({
    ...options, submit: sendOnce, onAccepted: saveReceipt, onStatus: showTransport,
    refresh: { mode: "SUBSCRIBE" }, wait: { timeoutMs: 1000 },
  });
  if (result.status === "pending") {
    displayReceipt(result.id);
    // 可在稍后以原键继续查询。
    render(await awaitResult(result.id, { ...options, wait: { timeoutMs: 15000 } }));
  } else {
    render(result);
  }
} catch (error) {
  if (!(error instanceof ObservationError)) throw error;
  showObservationFailure(error.id, error.cause);
}
```

- `submit` 返回已确认受理的稳定业务键。提交异常或结果未知直接抛出，不自动重试。仅需回执时直接调用原命令。拿到业务键后立即执行同步 onAccepted 回调，请按提交时的身份保存回执。受理后的异常保留 id、cause 和可用的 statusCode，中止时 name 为 AbortError。恢复时用原键核对，禁止自动重新提交。
- 先注册可选订阅，再立即读取并按上述等待间隔补查。读取尚不可见的已受理结果可返回 null，其他错误向上传递。不要把所有 404 或权限错误统一解释成处理中。查询需遵守 AbortSignal，按业务键、版本或尝试编号排除旧结果。
- `timeoutMs` 从回执返回后起算。零表示立即返回 pending。超时保留原键，终态附带 value。页面卸载、切换记录或身份时由调用方中止 controller。中止等待释放监听，不撤销命令。业务取消继续调用原取消命令。
- 单独观察时用 `const stop = observeReadModel(listUrl, {resource: "Queue", mode: "POLLING"})(refresh)`，同时执行首次查询，离开时调用 `stop()`。刷新回调负责原查询和异常处理。
- 为兼容旧代码，直接调用 `observeReadModel(listUrl)` 且未指定资源或全局模式时默认订阅。等待 API 可继续传入自定义 `subscribe`，其优先于 listUrl。启用 SUBSCRIBE 时未提供任何订阅源仍可按 wait.pollMs 查询。
