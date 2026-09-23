# 分布式部署清单验证（2026-09-23）

基线 `bebcf03`，独立分支 `codex/distributed-deployment-boundary`。
此次与主机探针 PR #7 独立，不依赖其合并。用户确认的目标为：PA 和 Alpha＋OSanalyst
保留 Vercel，Brain 在腾讯云，Mac mini 采集；不再要求 PA 迁移或 PA/Brain 同机。

`/1` 输入、字段、报告和同机规则保持兼容；`/2` 使用独立拓扑和证据集。
原有 S1/S2 schema/golden 未修改；没有冻结新 HTTP 协议或启用云加工授权。

## 验证方法

- 新版测试先于实现运行，因缺失 `distributedInventoryTemplate` 导出而失败。
- 25 项部署测试通过，覆盖新旧模板、缺失证据、跨版本混用拒绝、CLI 回放和授权标记。
- TypeScript 严格类型检查通过。
- 对基线 `/1` 代码运行 12 种 hosting/decision/完整性组合，报告字节完全一致。
- 文档检查和 GithubRadar 五份本地修订文档的相对链接检查通过。

遵循 AGENTS，有限 Loop 使用独立 OSSTACK_HOME：`task_fcc13855` 的全量验证超过
包装器 120 秒上限，退出 124；后续 `task_8f666579` 的专项和类型检查通过。
整体 Loop 历史仍包含第一次失败，不能声称全部 Loop 运行成功。生成的失败状态 JSON
又被 Biome 扫描触发格式错误；本轮生成的运行状态移至仓库外保留后独立执行全量 verify。

所有测试使用合成证据。版本 2 的 `inventory_complete` 仍只是信息完整性，不表示
证据核实、网络联调、恢复演练或生产部署授权通过。

## 审计处置

Claude CLI 使用 `claude-opus-5-5`、无工具、禁用 slash commands、空 MCP 配置。
第一轮指出多主机场景资源/备份字段归属模糊，以及旧 capture 切换窗口仍有必要。
已改为显式独立 `/2` 字段列表，Brain 与 connector 资源分别命名；保留
`brain_writer_cutover_window`，PA/Alpha 数据归属备份单列，三个交接边授权、服务
凭证管理及 PA outbox 触发方式独立记录。对应新增测试先失败，修复后通过。
旧版 CLI stderr 帮助文本会包含新版入口，但旧输入、报告和退出码保持兼容。

GithubRadar 本地总纲、索引、11/12 文档新增当前决策优先提示，13 号文档作为部署
v1.2.2 修订（不是新增站点）；历史正文和审计原文保留。此批本地方案未随 Brain PR 发布。

## 最终结果与范围

独立 `bun run verify` 通过：686 项测试、0 失败，以及 lint、严格类型检查、139 篇
Markdown/33 份 Schema 文档检查。既有 lint warnings 保留。
第二轮 Opus 5.5 确認首轮修订，并补提独立用途 grant 和 connector 路由切换窗口两项。
已补字段，新增断言先失败后通过；之后 25 项专项、类型检查、文档检查和 12 组旧版
兼容对照再通过。这次最终字段补充后没有再做第三次全仓回归或第三轮模型审计。
没有宣称模型最终无意见；两轮意见和本地处置分别记录。

- brain-distributed-review: actual model `claude-opus-5-5`, cost USD `0.21850619999999998`, prompt SHA-256 `d8c5adce3c590aeb4a3dacbe64f202bd4a4260f0b9c264e43c5799f382a05511`.
- brain-distributed-followup: actual model `claude-opus-5-5`, cost USD `0.2164852`, prompt SHA-256 `b4b532c864c4c2f5928bd8dbb1d3d339653640f91970ab1d11a362efc89e2cf9`.
- `src/deployment/inventory.ts` SHA-256 `698243bc80d69c01db3f3560659d0ece7f9bbea8bae8c403dd12b140a765436b`.
- `scripts/check-deployment-inventory.ts` SHA-256 `f30dd1b28e9d1f30fc174f1b25f6f7c57262a1fe25e83b954c3c74d5cc5f286c`.
- `tests/deployment/distributed-inventory.test.ts` SHA-256 `ea0fa9be2738db3c494b477a04ad14933f305a82d46982ff555c73a2b262441f`.
- `tests/deployment/inventory-cli.test.ts` SHA-256 `ad86f11c63c95d6b891d5da367b7ba892f7fb3885c2220ab26f27558012e0d17`.
