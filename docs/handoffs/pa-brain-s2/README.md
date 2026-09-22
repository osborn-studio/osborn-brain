# PA → Brain S2 开发预览

2026-09-22。范围为 S2.1–S2.4：受控文件包导入、引用型 Wiki 候选与明确接受、
PA 反馈消费、独立结果包、离线影子评测。没有安装到现用服务，也未进入 S3 阅读器接线。

## 可重复启动

在源码仓库根目录执行：

```bash
bun install --frozen-lockfile
bun run bootstrap:gbrain
bun --no-env-file src/cli/brain-pa-bridge.ts demo \
  --runtime /private/tmp/brain-s2-demo --port 0
```

首次请选择不存在的运行目录；后续相同目录可恢复。命令打印本机 GUI 地址。
打开普通工作台的 PA → Brain 区域，检查候选、原文引用和前版差异；勾选已核对、
填写修改理由后才能接受。退出用 Ctrl-C；不需要系统后台安装或开机启动。
CLI 拒绝占用现用 43127 端口和未归属的目录，不会调用外部模型。

默认导入的是 S1 新编工程样例；候选由 `offline-quoted-extract/1.0` 提取原文片段。
它不是语义综合模型，不证明推荐质量或真实用户完成阅读。默认只生成待审候选，
不自动写入 WikiRevision。接受后复用现有 Wiki 账本、版本链和冲突检查。

独立的 `/bridge-shadow` 页面默认为空。评测仅支持 disabled/fixture、预算为零。
每次展示结果必须先提交曝光记录；曝光后或覆盖未知的接受进入独立隔离存储，
不写正常 Wiki。不要删除评测数据库后补写历史覆盖来制造独立性。

## 跨机交接边界

输入遵循 [S1 来源与契约说明](../../../config/pa-bridge/PROVENANCE.md)；输出遵循
[Brain ResultPack](../../../config/pa-bridge/RESULT-CONTRACT.md)。PA 原始身份保留，
本地 canonical/version 只通过映射关联。PA 的每个不可变版本有独立本地投影，
同一 PA 来源的版本链仍由 source_id/supersedes_version_id 关联；这避免同字节版本
复用本地权限与引用。原有 Brain 自有条目不改号，同文不自动成为独立证据。

S1 工程样例只授权本机加工，外部模型处理为 deny。结果包保留修订 hash、来源版本、
权限版本与引用坐标；供 PA 展示的正文和摘录为空。PA 显示正文需要另行配置匹配的
`pa_reader_display` / `pa-reader` 授权；fixture 始终不能进入日常 baseline。

`FeedbackConsumer.consumeBatch` 是当前离线反馈入口。它先逐个提交合法控制事件，
再处理普通反馈；返回每个事件的回执、错误与连续 cursor。五种价值标签独立存储为
`origin=pa_reader, plan_id=null`，不混入旧每日计划统计。archive 的 read_at 副作用
不伪造额外 read 行为。网络传输与 PA 日常展示留给 S3。

## 已知限制

- 这是私有源码开发预览；自动检查与工程样例不能代替真实阅读和语义准确性验收。
- 本轮最终服务的 HTTP 与引用检查通过；实际浏览器接受、刷新持久化和响应式复验因
  Mac 锁定、内置浏览器不可用、Chrome 拦截本机页面而未完成。既有模拟端口浏览器
  测试不替代这个检查。
- 撤权隐藏正文、派生 Wiki 与引用，保留本地受控审计和快照；不承诺磁盘安全擦除。
  同一 locator 再导入保留 PA 身份。控制事件后的重新授权恢复尚未提供 GUI。
- 权限必须有有效到期日。固定契约不支持永久授权；过期后需要受控重新授权流程。
- 本地单用户 actor 绑定固定；fixture/baseline 运行模式首次写入后不能切换。
- Shadow 接受检查用独立 SQLite 写锁串行化曝光，并在回调中写主库；不声称跨库
  分布式事务。回调只允许受信同步代码，失败时不输出日常 baseline。
- 导出文件 rename 与 SQLite commit 尚未做进程被强制结束的故障注入；异常回滚已有
  检查，但不能宣称跨介质崩溃原子性，收到孤立包仍须以提交回执重新对账。
- 研究候选信封已定义，样例不自动产生股票或企业判断；S3 需要用户明确选择。

验证入口：`bun run verify`。本次验收细节与固定包摘要见 [HANDOFF](HANDOFF.md)，
未完成的检查必须保持未完成，不能以源码已发布替代现场部署和使用验收。
