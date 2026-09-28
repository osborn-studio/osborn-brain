# 迁云 M6：切换运行手册

依据：[迁云方案](../superpowers/specs/2026-09-27-brain-cloud-migration-design.md) M6，以及 owner 2026-09-28 的三项决定：
PA 侧用专用 IMA 入库（osborn-pa PR #81）；云端加工仍由 owner 在 PA Reader 逐篇点“分析”授权；
首批 `max_jobs` 22 → 122。本文件只描述步骤，执行结果另写发布记录。

## 1. 为什么要改代码

- PA 生产的 `/api/knowledge-save` 走旧保存路径，新文章没有正文修订，Brain 的 `enqueue` 会拒绝（`BRAIN_NO_BODY`）。
  PR #81 让 IMA 连接器专用令牌改走 `knowledge_ima_import`，结果与 1086 篇历史导入同形。
- 云端安装器原样保留 `runtime.json`，无法修改 `max_jobs`、`pending_feedback`、预算：新增
  `ops/cloud/configure_machine.py`（[云端安装](CLOUD-INSTALL.md#修改云端加工设置迁云-m6)）。
- 本机安装器能加 `ima_inbox` 不能去掉：新增 `--retire-ima-inbox yes`，只删这一项，停服务后生效、失败随 release 回退。

## 2. 预算（owner 定总额 300 元）

```json
{
  "id": "deepseek-flash-300cny-v1",
  "model": "deepseek-flash",
  "limit_micro_cny": 300000000,
  "input_micro_cny_per_million": 2000000,
  "output_micro_cny_per_million": 8000000,
  "input_token_ceiling": 1000000,
  "tariff_version": "deepseek-official-peak-cache-miss-2026-09-28",
  "tariff_source": "https://api-docs.deepseek.com/zh-cn/quick_start/pricing"
}
```

- 费率取 DeepSeek 官方 `deepseek-flash` **高峰、未命中缓存**价（输入 2 元/百万、输出 8 元/百万；闲时减半），
  输入上限取官方上下文 1M。按规则只用未命中缓存价，偏保守。
- 这是**累计**上限，不按月清零，比“每月 300 元”更严；用完需另做预算迁移。
- 实测：云端已有 39 次调用共约 47.5 万输入、6.4 万输出 token，按上述费率约 1.46 元，约 0.075 元/篇。
  启用后首次对账把这笔历史费用计入：`expected=0`、`accounted=1500000`。

## 3. 顺序

1. **PA**：合并 PR #81 → 生产库应用 `20260928120000_knowledge_ima_import.sql` → 部署。
2. **令牌**（owner 本人）：生成 `IMA_CONNECTOR_TOKEN` 写入 `~/.config/osborn-pa/ima-connector.token`（0600），
   同值配到 Vercel 生产环境并重新部署。
3. **连接器**：部署内置盘副本 → 用 PA 现有 IMA id 播种台账 → dry run → `--limit 1` 正式发一篇，
   核对 PA 有 canonical item 与正文修订、Brain `source` 返回 ok → 安装 launchd（每小时）。
   步骤见 osborn-pa `docs/operations/2026-09-28-ima-connector.md`。
4. **单一写入者交接**：本机 Brain `install --retire-ima-inbox yes`（同一 release 重装），
   再在本机控制台硬暂停，本机转为只读归档（1744 个排队任务不迁移）。
5. **云端设置**（root，Daoplatform）：`configure_machine.py --max-jobs 122 --pending-feedback on --budget-file budget.json`，
   先 `--dry-run`。执行后仍为硬暂停。
6. **对账与恢复**（云端控制台，经 M3 隧道或主机 netns 内）：
   `GET /api/control/status` 取 `machine.budget_reconciliation` →
   `POST /api/control/machine-budget-reconcile {startup, expected: 0, accounted: 1500000, evidence: "pre-budget-39-calls-2026-09-27"}` →
   `POST /api/control/machine-admission {stopped: false}` → `POST /api/control/resume {}`。
7. **首篇验收**：owner 在 PA Reader 对一篇新入库的 IMA 文章点“分析”，确认云端领取、发布、账本扣费。

## 4. 回退

- 云端：控制台 `machine-admission {stopped: true}`（在途完成后不再领取）或 `pause`；
  `configure_machine.py --max-jobs <当前累计数>` 收紧上限。预算不可删除（设计上不可改名清零）。
- 连接器：`launchctl bootout gui/$(id -u)/com.osborn.ima-connector`；撤 Vercel 上的令牌。
- PA：执行 `supabase/rollbacks/20260928120000_knowledge_ima_import.sql`（只删函数，已入库文章保留）。
- 本机：用原参数（`--ima-inbox-root …`）重装即恢复 `ima_inbox`，解除本机暂停。
- 已产生的反馈、回执、账本记录全部保留。
