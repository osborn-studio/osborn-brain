# 迁云 M7：端到端验收（2026-09-28 北京时间）

依据：[迁云方案](../superpowers/specs/2026-09-27-brain-cloud-migration-design.md) M7。
M0–M6 的逐步回执见同目录记录：`cloud-runtime-2026-09-27.md`、`cloud-console-2026-09-27.md`、
`cloud-backup-2026-09-28.md`、`cloud-cutover-2026-09-28.md`。时间为 UTC。

## 结论

迁云完成。新文章链路为 **IMA → Mac 同步 → 连接器 → PA 规范入库 → 自动云端分析 → PA Reader → owner 反馈 → 云端 Brain 回执**，
方案中 M7 列出的三项验收全部通过。本机 Brain 为只读归档。

## 1. 真实链路与 Mac 离线演练

owner 在 IMA 收藏新文章“a16z：VC正在吞噬世界”后：

| 步骤 | 证据 |
|---|---|
| Mac 离线 | `launchctl bootout` 停连接器；手动 `daily-sync.sh --now`：本机新写入 7 篇（含该文，IMA 列表第 1 条，40 张图全部取回），连接器台账无记录、PA 无新条目 |
| 恢复补传 | `launchctl bootstrap` + `kickstart`：一次运行 `posted 7 / ingested 7`，无重试、无待核对 |
| 自动分析 | 7 篇均在入库时（12:47:30–12:47:39）自动建云端任务，无需点击（owner 2026-09-28 常设授权，`BRAIN_AUTO_ANALYSIS=ima`） |
| 云端加工 | 该文 14:06:31 发布；结论 `read`，8 维中 5 项已评分（3、2、3、2、2），总分 80，9 个关键词 |
| Reader 与反馈 | owner 在新版三栏 Reader 中一键反馈“有帮助”（14:30:43），界面显示已保存到 PA |
| Brain 回执 | 14:30:56 云端 Brain ACK（13 秒，经 `pending_feedback`） |

同步本身有 3 篇失败（微信返回无正文：验证页或已删除），属于 IMA 同步抓取问题，与链路无关；
每次同步最多 10 篇新条目，其余顺延到下一次。

## 2. 真人阅读反馈

累计 5 条 owner 反馈，全部被云端 Brain 确认（10–75 秒），满足“至少三次真人阅读反馈”。

## 3. 生产状态（验收时）

- PA：`dpl_4A5Ph66k9uGGcjFM3m8Sp9vmKzxV`（`main` @ `bd61552`，含 osborn-pa #80–#85）。
  迁移 `20260928120000_knowledge_ima_import`、`20260928130000_brain_machine_article_status` 已按单事务应用并写入历史。
- 云端 Brain：`release-m3-50378ed81225`，`max_jobs` 500，`pending_feedback` 开，
  预算 `deepseek-flash-300cny-v1` 已用约 4.46 元（含启用前 39 次调用的 1.5 元）；无后台错误。
- 云端任务累计 94：85 发布、8 失败、1 撤回。当日自动分析 68 篇中 4 篇 `validation` 失败（约 6%），
  按决定 G 不自动重试。
- Mac：IMA 同步 `com.osborn.ima-kb-sync`（北京 02:00）、连接器 `com.osborn.ima-connector`（每小时）、
  备份拉取 `com.osborn.brain-cloud-backup-pull`（每天）；本机 Brain 已去掉 `ima_inbox` 并硬暂停。
- 备份：云端每日 03:30 加密导出，Mac 每日拉回并校验（M4）。

## 4. 验收期间新增的产品改动（owner 决定）

- 新 IMA 文章自动分析（常设授权，可撤销；历史 1086 篇不在范围内）。
- Reader 改为三栏：总分与阅读建议（列表徽标 + 正文上方一条）、云分析关键词、八维评分与下一步移到右侧“我的记录”，
  “我的想法”默认收起，左右栏可隐藏、专注模式、手机底部抽屉。

## 5. 未完成与后续

- 约 6% 的 `validation` 失败：逐篇看原因再决定是否调整提示或校验（不自动重跑，重跑会再次计费）。
- IMA 同步抓取失败（微信验证页）与每日 10 篇上限：属于 `ima-to-obsidian`，按需另开任务。
- 云端 Brain 数据卷上约 1.9 GB 的 `.bun` 缓存、历史 stderr 中约 378 行 `delivery_pending`：待清理/排查。
- 方案 §7 之外的后续：公网控制台与账号体系、IMA 抓取上云、整机重建脚本（M4 未测）。
- 预算为累计上限；接近用完前需做显式预算迁移（Brain 不允许同一 runtime 换预算 id）。
