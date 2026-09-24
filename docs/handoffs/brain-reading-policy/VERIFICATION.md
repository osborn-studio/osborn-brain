# W0/W1 实施验证与审计处置

记录日期：2026-09-24 UTC（Mac 当地 2026-09-23）。这是源码和可消费包验收，不是生产或真实阅读效果验收。

## 已实现与验证

- `bun install --frozen-lockfile`、固定版本 gbrain bootstrap 成功。
- 最终 `bun run verify` 成功：762 tests / 105 files，0 fail，6671 assertions；包含 lint、typecheck、文档检查。lint 有非阻断警告，不声称零警告。
- 新推荐测试单独执行：20 tests / 253 assertions，全部通过。覆盖全部 125 种 C* 组合、12 格排序、作用域隔离、精确引用、预算、去重、版本、时效、资源限制和生成校验器一致性。
- 官方 Unicode 15.1 NormalizationTest：19,074 行、95,370 次 NFKC 对照通过。Unicode 数据/许可随源码及构建产物保存。
- 干净 npm 消费目录安装实际 tarball；Node 26.5.0（禁止字符串动态生成代码）与 Bun 1.3.13 运行 golden，结果逐字节相同。尚未验证 PA 生产 Node 版本。
- OSStack 最终有限循环 `loop_519eff5c-d98f-474f-a30d-6c662f369d71`：1 task / 1 iteration / success，typecheck 和推荐+既有评分测试均 exit 0；未启动后台循环。
- 包构建检查 schema 与已提交 standalone validator 一致、实际 Node 执行 bundle、许可证存在且被打包。不是只测源文件。

## 构建产物

`dist/osborn-brain-reading-policy-1.0.0.tgz`，69,914 bytes。

- tarball SHA-256: `a11fc45829358ffb3af8d9ff883c8a5ec6ac7db84b07ab1da05fddb135bc4b02`
- bundle SHA-256: `05336f554f65f14567b05198874ffea96daaf07672b406393e3ab335d6218dd8`

重新构建以当次 `dist/reading-policy-artifact.json` 为准；激活必须固定产物完整性，不能只依赖版本字符串。包未上传 registry，未部署。

## Claude Opus 5.5 共审

本轮通过 Claude Code CLI 实际调用三次，返回 modelUsage 均为 `claude-opus-5-5`，均无调用错误。模型基于提供的文本/代码做静态审计，未自行执行测试；上述执行证据由 Codex 产生。原始模型回执保存在本机私有 verification 目录，不提交仓库。

| 轮次 | 发现与处置 |
|---|---|
| 跨项目审计 | 单一画像权威、并发提交、清空/恢复、旧严格契约与新 sidecar、曝光污染及工程出口；落实到六站 v1.3 工作包，跨仓业务代码未实现。 |
| 代码审计 | 字节限额必须前置、错误不能泄漏其他租户 ID、最新版本选择、非拉丁文阅读时长、真实构建验证；已修复并加边界测试。 |
| 代码短复核 | 符号/长无空格串时长低估、拒绝的匹配扫描无界、许可证未入包、Node/Ajv 构建来源记录及旧 validator 风险；已修复并通过回归/构建检查。模型未再次复审这些最终修复，不声称模型最终零问题签字。 |

保留的产品裁决：已读/暂缓按正文 hash，正文变化允许重新出现；冻结的截止日排序和第十位探索规则不在本轮重设。探索仅允许可靠 C*=H 候选，当前云协议无法提供所需证据，安全结果仍为 U，不伪造高分。

另已纠正上轮误判：既有评分 schema 的 allOf 本来就强制整数外部核查维度使用 external_check/check_id；本轮增加回归测试，未修改 scoring.ts 或评分 schema，撤销无必要的 validator-v2 改造。

## 尚未闭合

PA W2/W3：可信快照、隔离 worker、画像/展示事务与 CAS、反馈 UI、策略固定与回退；后续清空墓碑、备份恢复、影子曝光均需端到端验收。推荐包只接收服务端可信数据，不自行认证调用者或核查外部来源。

跨项目：Wiki 验收、旧语料找回、工程草案实际接单/回执、Alpha 实源行情与匹配市场身份仍有缺口。其他项目的历史验收记录只作背景，本轮未替它们重跑测试。没有重启现用服务或改变生产开关。
