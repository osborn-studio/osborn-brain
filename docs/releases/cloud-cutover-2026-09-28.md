# 迁云 M6：切换完成（2026-09-28 北京时间）

依据：[M6 运行手册](../deployment/CLOUD-CUTOVER-M6.md)，owner 2026-09-28 的决定（专用 IMA 入库、Reader 逐篇授权、
首批 `max_jobs` 122、累计预算 300 元）。代码：osborn-pa PR #80、#81，osborn-brain PR #53。时间为 UTC。

## 1. PA

- 迁移 `20260928120000_knowledge_ima_import.sql`（sha256 `7a8cb425…`）：生产历史中此前唯一待应用的迁移。
  以 `postgres` 在单个事务内应用并写入 `supabase_migrations.schema_migrations`；事务内校验函数不存在、
  提交前校验 `service_role` 可执行、`anon`/`authenticated` 不可执行、为 security definer。
  函数只新建、不改表和数据，回退只需删函数，因此未走全量加密备份与恢复演练流程。
- 部署：生产此前为 `dpl_GwGzGFBSTBFRntC4amEYeWwoHSFP`（仅缺 #80/#81 两个默认不生效的改动）→
  `dpl_4961w3cHuYKCG6iHDT6cauKw8dQy` → 配置 `IMA_CONNECTOR_TOKEN` 后 `dpl_3uzNUv4kaTfiVvy3oXzJ68MxCVJ1`。
- 令牌由 owner 生成并配置（本机文件 0600；未经过助手）。探针：同一令牌用于非 IMA 渠道返回
  403 `IMA_CONNECTOR_SCOPE`，无写入。

## 2. Mac 连接器

- 部署在 `~/.osborn/ima-connector/`（内置盘副本），台账以生产 1086 个 IMA id 播种。
- 首篇 `--limit 1`：`ingested`，canonical `87fbc200…`；库内核对为 `webpage`、`tags={source/ima,connector/ima}`、
  `identity_state=resolved`、`00-inbox/` 路径、`partial` 正文修订、导入回执齐全；Brain `source` 返回 ok（事务内只读核对后回滚）。
- 其余 72 篇：64 篇入库、8 篇按 URL 判为重复（PA 已有同一文章），无需人工处理。PA 现有 IMA 1151 篇。
- 生产与本地 DB 测试的差异：生产的 `knowledge_coverage_on_current` 触发器会为新修订排一个 `score` 任务
  （1247 篇历史文章同样如此，全部 `succeeded`）；该打分器为本地分析器，不调用模型、无费用。
- launchd `com.osborn.ima-connector`（每小时，经 `/bin/bash` 读外置盘）：首次 kickstart 退出码 0，无新文章。

## 3. 本机 Brain

- 以同一 release（`2c1b5f3e…`，从 `a682c2d` 重建且 id 一致）重装，`--retire-ima-inbox yes`：
  配置仅少 `ima_inbox`，其余逐项相同；runtime check 通过，服务运行，控制台 200。
- 随后硬暂停：`paused=true`、无后台错误。本机转为只读归档；1744 个排队任务不迁移。
- 备份：`_release-backups/osbornbrain/2026-09-28/`（`runtime.json`、`current-release`）。

## 4. 云端 Brain

- `configure_machine.py` 预演 `dry_run_verified`，正式执行 `configured_paused`（其他容器身份不变），
  备份 `/var/lib/osborn-brain/config-backup-20260928T020624Z-4efadc`。配置：`max_jobs` 122、`pending_feedback` true、
  预算 `deepseek-flash-300cny-v1`（官方高峰未命中缓存价，累计 3 亿微元）。
- 启动后停止领取并要求对账；对账 `expected=0`、`accounted=1500000`（启用预算前的 39 次调用，按同一费率约 1.46 元，
  证据标记 `pre-budget-39-calls-2026-09-27`）→ 恢复领取 → 解除暂停。空闲轮询无错误，PA 出网中继正常。

## 5. 首批验收

- owner 在 PA Reader 对两篇新入库的 IMA 文章点“分析”（02:38:12、02:38:59）：两者均在约 1 分钟内
  `published`，PA 有 result 与 execution 记录，`model=deepseek-flash`，`review_status=unreviewed`。
- 预算账本 1 500 000 → 1 592 416 微元：两篇共约 0.092 元（约 0.046 元/篇）。云端已发布 20、隔离 4；累计领取 24/122。

## 回退

见运行手册 §4。当前可用的最快止损：云端控制台 `machine-admission {stopped:true}`；
连接器 `launchctl bootout gui/$(id -u)/com.osborn.ima-connector`。

## 未完成（M7）

真实链路（IMA 收藏 → 同步 → 连接器 → PA → 授权 → 云端 → Reader → owner 反馈 → 云端回执）、
Mac 离线补传演练、至少三次真人阅读反馈与 Brain ACK。
