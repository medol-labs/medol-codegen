# TOTO list

## Interaction 后续工作（P3）

- [ ] 支持记录级订阅，与资源级订阅并存。按原查询校验记录可见性、租户和字段策略，验证无权记录的存在性与变更时间不可推断。
- [ ] 扩展跨副本通知分发。保留实例内默认实现和补查，验证投影写入与订阅位于不同副本、断线恢复、重复和乱序提示。
- [ ] 与 MEDOL 的 ModelInference 业务服务等级设计对齐。待业务规则明确后再处理授权、快照、重放、执行组映射和配额。前端等待时间不得决定后端优先级。

## 其他工作

- 页面依赖其他聚合信息，下拉查询
- axon5 读模型更新
- 参照 axon4 结构
- 生成项目中附带对应 skills，用于后续代码生成
- 生成代码中 添加 organization 后自动添加了 federation member readmodel，逻辑有问题是添加federation后再维护 partition 才更新。
- 基础镜像 node 22，升级
- 支持显式 UI action 绑定语义，例如 `ui action on UserAccountCatalog`，用于指定 command 按钮挂载到哪个 readmodel/resource；没有显式声明时再使用当前的 owner concept / event projection 推断规则。
- 优化 Axon 生成项目的 processor 资源使用：生成的集成测试应复用统一的 Spring Test `ApplicationContext`，并允许测试环境关闭无关的 streaming processors，避免完整测试套件因重复启动大量 processor 耗尽 native threads；生产配置应支持按 processor 配置 segment 数、worker 数和自动启动策略，普通 read model 与低频 automation 默认使用保守并发度，并补充线程数、事件积压和 token claim 的监控建议。
- 前端生成器参考 Backstage 的 extension / override 体系演进，按阶段推进：
  - [x] 保持当前轻量扩展点，并生成 `EXTENSIONS.md`，把 frontend application、backend module、resource、command、field 的可扩展点、默认 fallback、override key、类型签名、稳定手写路径和示例先文档化。
  - [x] 引入 typed composition / blueprint 骨架：生成 `src/app/composition/composition.generated.ts` 作为 generated input，保留 `composition.custom.ts` 作为业务静态注册入口，通过 `composition.resolved.ts` 输出最终 composition，并提供 `platform/blueprint` contract/default/resolver。
  - [x] 将 resource page、toolbar、row actions、field renderer、menu icon、header action、route guard、backend resolver 的核心入口收敛到 typed extension point contract；field renderer、toolbar、row action、form behavior 已接入 generated list/show/command form 模板。
  - [ ] 引入构建期 override validation：target/slot 不存在、重复 override、重复 extension id、字段不存在、blueprint 继承循环时明确报错。
  - [ ] 将 resource page 生成从“直接生成完整页面”逐步演进为 blueprint composition，便于业务替换 toolbar、row action、field renderer，而不是整页覆盖。
  - [x] 支持 Behavior Extension：`beforeSubmit`、`afterSubmit`、`validate`、`mapCommandPayload`，避免业务为了提交逻辑被迫整页 override。
- 前端扩展体系文档需保持和生成物同步：
  - [x] 生成项目 README/AGENTS 说明哪些是 generated fallback，哪些是稳定手写扩展目录。
  - [x] `EXTENSIONS.md` 输出每个 frontend application、resource、command、field 对应的扩展点清单、默认实现、override 类型签名、稳定文件路径和示例。
  - [x] 生成 typed composition target 清单，作为 IDE、AI agent 和后续 Medol UI 的稳定扩展点入口。
  - [ ] MEDOL/codegen model schema 显式输出扩展点元数据，供 UI、文档、蓝图生成和后续设计器展示使用。
  - [ ] 在 MEDOL 文档中补充 Blueprint / Extension / Override 的建模含义和示例。
- 完善 Refine 生成列表的表格操作：保留 TanStack Table v8 + shadcn/ui，不引入 AG Grid 或 Excel 式编辑。
  - [ ] 在公共 `RefineDataTable` 和 `View` 工具栏支持列拖拽调序、调宽、左右固定和显隐；按用户和资源保存列布局，支持恢复默认。保留业务 `XxxList` 的列与操作声明，不在各页面重复实现。
  - [ ] 列头筛选复用现有 `QueryFilter`、URL 和 Refine data provider 查询链路；列布局独立于查询状态，调整布局不触发重新查询。
  - [ ] 用宽表验证固定列、横向滚动和刷新恢复；按实际数据量评估 TanStack Virtual。CSV 导出明确区分当前页与全部筛选结果，后者单独评估服务端取数与权限。
  - [ ] 等 Refine 表格适配器支持 TanStack Table v9 后再评估升级，不把升级作为上述功能的前置条件。
