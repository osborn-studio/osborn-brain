> 2026-09-25：最新扩量状态见[千篇候选池与放行条件](deployment/SCALE-READINESS.md)。下方旧时点的“待开发／未部署”保留为历史记录，不能覆盖该入口。

# 文档总导航 / Documentation map

[中文首页](../README.md) · [English overview](../README.en.md)

阅读顺序：**当前状态 → 对应操作手册 → 具体验收证据**。源码合并、现场安装、生产启用和真人验收是不同事实；以同一范围内较新的明确记录为准，不把较早的验收清单当成当前状态。

Read current status first, then the relevant operating guide and its dated evidence. Merged source, installation, production activation and human acceptance are separate facts. Most detailed operational documents are currently in Chinese; deployment/provider documents also include English records.

## 按任务查找 / Find by task

| 目的 / Task | 入口 / Entry |
| --- | --- |
| 当前能力与未完成项 / Current status | [发布状态与下一步](local-console/07-发布状态与下一步.md) |
| 本地启动、暂停、恢复 / Local operations | [操作与恢复手册](local-console/03-操作与恢复手册.md) |
| IMA 收件、快照与去重 / IMA intake | [自动收件验收](local-console/09-IMA自动收件验收.md) |
| 每日阅读与反馈 / Reading and feedback | [阅读计划](local-console/10-每日阅读计划与反馈.md) |
| 部署职责 / Deployment responsibilities | [Topology](deployment/TOPOLOGY.md) |
| 云端准备与验收 / Cloud deployment | [Deployment index](deployment/README.md) |
| Linux 运行与隔离 / Linux isolation | [Linux verification](deployment/LINUX-VERIFICATION.md) |
| DeepSeek 配置 / Provider setup | [DeepSeek](deployment/DEEPSEEK.md) · [Egress](deployment/DEEPSEEK-EGRESS.md) |
| PA 云端加工 / PA machine processing | [Protocol and operations](deployment/PA-MACHINE.md) · [Verification](deployment/PA-MACHINE-VERIFICATION.md) |
| 正文范围、未知日期 / Source quality | [Source-quality revision](deployment/SOURCE-QUALITY.md) · [Reading digest v8](deployment/READING-DIGEST.md) |
| S2 契约与影子评测 / S2 handoff | [S2 index](handoffs/pa-brain-s2/README.md) |

## 文档分层 / Document layers

- `local-console/`：本地首版契约、运行手册及按日期累计的验收；[目录](local-console/README.md)。首版的“仅本地”范围不是永久部署约束。
- `deployment/`：后续云端边界、配置、门槛和证据。每份 verification 只证明其记录的范围与日期。
- `handoffs/`：跨项目契约与样例。合成样例不证明私人语料已经迁移或真人已经阅读。
- `releases/`：[初次 Studio 发布](releases/studio-preview-2026-09-07.md)及其来源记录，保留当时事实。
- `300_Projects/`、`000_System/`：历史设计、决策与工程证据；不覆盖后续明确的运行边界。
- `vendor/`：固定第三方或内部依赖，文档属于对应依赖，不作为 Brain 当前状态入口。
- `wiki-templates/`（仓根）：Brain 拥有的 Obsidian `wiki/` 层契约与页面模板；`bun run scripts/wiki-init.ts --vault-root <绝对路径>` 在 vault 里幂等建出空结构，绝不覆盖已有文件。设计见 [Wiki 层规格](superpowers/specs/2026-09-25-wiki-layer-design.md)，契约见 `wiki-templates/SCHEMA.md`；页面生成属于后续 WP-B2。

Local contracts, cloud deployment records, cross-project handoffs and historical evidence retain their own scopes. Do not rewrite old evidence into current claims or move files merely to make the tree look cleaner.

## 维护与检查 / Maintenance

新增文档放入对应主题目录并更新入口；中英文首页同步更新。记录真实执行日期、环境、版本及未完成项，保留被替代记录的历史语境。不得写入私人文章、密钥或模型原始回执。

```sh
bun run docs:lint
osstack neat check --all
```

Neat 的机械检查通过不等于模型语义审计、生产部署或真人验收通过。整理范围及本轮检查见[文档整理记录](maintenance/2026-09-24-neat.md)。

## Jev 旁路复核

- [显式运行、回执与验收边界](deployment/JEV-SHADOW.md)：开发预览；未接入现用 worker 或发布状态。

- [Jev 本地自动旁路队列](deployment/JEV-QUEUE.md)：显式授权、累计调用上限与恢复边界；云端出网尚未适配。
