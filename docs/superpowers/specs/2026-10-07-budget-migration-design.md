# 云端预算迁移工具（知识闭环 Top 10 第 4 项）

2026-10-07。owner 决定：
1. **只做迁移工具，暂不换预算**：云端继续用 `deepseek-flash-300cny-v1`（累计 300 元，已用约 8.70 元）；用完、改费率或第 10 项换模型时再执行一次迁移。
2. **先排空再迁移，由每次迁移显式指定是否结转**：`--carry committed`（新预算从旧预算的已用金额起算）或 `--carry zero`（从 0 起算，如按月额度），旧预算记为已关闭并保留完整账本。

## 现状

- 预算 ID 绑定在运行时库里（`machine_budget_binding/runtime`），换 ID 构造即抛 `budget_rotation_requires_migration`（`budget.ts:43`），
  服务以 `runtime_unavailable` 退出（`Restart=no`）；`configure_machine.py` 对已有预算一律 `budget_immutable`。仓库内没有迁移实现。
- 调用记录 `machine_budget_call` 只以摘要为键，不含预算 ID；`bridgeRecords` 丢弃键，无法列出“仍为 reserved 的调用”。
- `configure_machine.py --dry-run` 用一次性空库做 `check`，看不到真实绑定。
- 既有审计要求（SCALE-OPUS-ROUND2 P1-1）：新预算须指明前任、结转已用与违规状态；至少在有 reserved/unknown 调用或违规时拒绝换 ID。

## 设计

Codex 设计审查（gpt-6.1-sol：3 BLOCKING + 6 P1）后的收窄：首版只接受**正常排空、迁移前已凭外部证据对账**的库；
备份恢复、违规、遗留 reserved 的处理另走流程（迁移一律拒绝）。数据库与配置的切换靠“同一命令重跑即收敛”，不另设日志。

### A. 账本操作 `migrateMachineBudget(store, {from, to, carry, evidence, dryRun})`（`src/cloud-machine/budget.ts`）

单个 `bridgeTransaction`（BEGIN IMMEDIATE）内检查并追加，任一失败整体不写：

前置条件（固定错误码；检查逻辑与正式执行共用，演练用只读快照事务，正式执行在 IMMEDIATE 写事务内重新检查）：
- **先判幂等**：绑定已是 `to` 且 `machine_budget_migration/<to>` 的不可变字段（from、to、carry、evidence、to_config_digest）与本次一致
  → `already_migrated`；绑定是 `to` 但字段不同 → `budget_migration_conflict`。
- `to` 合法（与构造器同一校验）、`to.id ≠ from`、`to.id` 无任何预算痕迹（config/total/migration/closed/violation/reconciliation/
  required）→ 否则 `budget_id_reused`；`to.model` 与旧预算相同或由包装器保证等于 provider model。
- 当前绑定 = `from` 且有其配置记录 → 否则 `budget_migration_from_mismatch`。
- 硬暂停且准入已停 → 否则 `budget_migration_not_drained`；任务日志无 `claiming/claimed/running` → `budget_migration_jobs_active`。
- 所有 `machine_budget_call` 最新状态已知：任一 `reserved` → `budget_migration_calls_in_flight`；状态缺失/未知值 → `budget_migration_ledger_invalid`；
  按键最新记录超过上限 → 拒绝（`journal_limit`），绝不截断后判断。
- **迁移前对账**：存在 `machine_budget_reconciliation/<from>`，且其偏移晚于 ① 最近一次 `machine_budget_reconciliation_required/<from>`
  （每次服务启动追加，见 B）② 任何 `unknown` 调用记录 ③ 任何调用记录 → 否则 `budget_migration_reconciliation_required`。
  含义：操作员在排空后、迁移前，已用外部证据（DeepSeek 用量/账单）核对并入账全部支出，包括结果未知的调用；从旧备份恢复的库在启动后
  必须先完成这一步。
- `from` 无违规 → `budget_migration_violation`；`from_committed` 为非负安全整数（缺 total 记为 0）；`carry=committed` 时 ≤ `to.limit` → `budget_migration_exceeds_limit`。

追加记录（全部 append-only）：
1. `machine_budget_closed/<from>`：`{to, committed}`；
2. `machine_budget_migration/<to>`：`{from, to, carry, from_committed, carried_committed, from_config_digest, to_config_digest, evidence}`；
3. `machine_budget_config/<to>`：完整配置；
4. `machine_budget_total/<to>`：`{committed: carry=committed ? from_committed : 0}`；
5. `machine_budget_binding/runtime`：`{id: to, previous: from, migration: <迁移记录摘要>}`。

幂等：绑定已是 `to` 且其迁移记录与本次参数完全一致 → `already_migrated`（不追加）；参数不同 → `budget_migration_conflict`。
`dryRun` 只做检查并返回将写入的数额。

### B. 运行时（同文件 + worker）

- 构造器：
  - 无绑定：若库中已有任何预算配置记录 → `budget_history_without_binding`；否则首次初始化（不变）。
  - 绑定 ID ≠ 配置 ID → `budget_rotation_requires_migration`（不变）。
  - 存在 `machine_budget_migration/<id>` 时，绑定必须带 `migration` 且摘要一致、`previous` = 记录的 `from`、`to_config_digest` = 当前配置摘要、
    `machine_budget_closed/<from>` 存在 → 否则 `budget_migration_mismatch`。
- 启动对账锁持久化：`requireBudgetReconciliation()` 追加 `machine_budget_reconciliation_required/<budget>`；锁本身仍在内存中，行为不变。
- 迁移前对账入口：`POST /api/control/machine-budget-reconcile-request {}`（仅在准入已停、无任务执行时）重新加对账锁并追加同一标记，
  返回新的 `budget_reconciliation`；随后照常 `machine-budget-reconcile`。本次启动已有付费调用时无需重启即可满足迁移前提。
- `reserve()`：预算已关闭 → `budget_closed`；新调用记录加 `budget: <id>`（加法）。`canStart/reserve` 同时拒绝前任预算的违规。
- `settle()` 不变：严格排空后不存在晚到的 reserved 结算；`unknown/estimated` 的晚到回执与今天一样不改账（由迁移前外部对账覆盖）。

### C. 存储

- `latestBridgeRecordsByKind(kind, limit)`：每个键的最新记录 `{id, offset, record}`，超过上限抛错（不截断）。
- `latestBridgeOffset(kind, id)`：最新记录的偏移（用于对账先后判断）。
- `bridgeReadSnapshot(fn)`：单个 deferred 读事务（只读库可用），给演练用。

### D. CLI `src/cli/brain-machine-budget.ts`

`migrate --runtime-root <abs> --from <id> --to <budget.json> --carry committed|zero --evidence <id> [--dry-run]`：
固定参数集、无环境默认值；`--dry-run` 以只读方式在单个读快照中检查真实库（服务运行时也可，结果只代表该快照）；
正式执行先获取与 runtime 相同的实例锁（存活未知的持有者 → 拒绝），再以读写打开已存在的数据库、在写事务内重新检查并追加，提交后释放锁。
输出一行 JSON；错误映射为固定码与退出码。

### E. `configure_machine.py --migrate-budget-file <json> --carry committed|zero --evidence <id> [--dry-run]`

- 与 `--budget-file` 互斥；`plan_machine_config` 仅在迁移模式下允许替换预算（且新预算 model = provider model），其余仍 `budget_immutable`。
- 演练：`runtime_check`（新配置）+ CLI `--dry-run` 读真实库 → 打印将结转的金额。
- 执行：既有流程（停服 → 校验 MainPID=0 → 备份配置与数据库 → 要求暂停已持有）→ **`changed=True` 后**以 brain 用户、在沙箱
  （无网络、固定 Bun、`--no-install --no-env-file`、资源上限，仅 `state/` 可写）运行 CLI 正式迁移 → 原子写配置 → 启动与稳定/隔离/健康/仍暂停检查；
  任一失败走既有 `rollback`（同时恢复数据库与配置）。
- 崩溃恢复：服务在“库已迁移、配置未换”或“配置已换、库未迁移”时都会构造失败、保持暂停，不会派发；重跑同一条命令：
  库已迁移 → CLI 返回 `already_migrated` → 写配置并启动；库未迁移 → 正常迁移。迁移模式下即使配置无变化也会运行 CLI 核验。

### F. 不在本项

实际执行迁移、按月自动迁移、违规结转/清除、遗留 reserved 的人工终结工具、备份恢复后的派发身份重建、预算历史查询接口。

## 测试

- `tests/cloud-machine/budget.test.ts`：每个前置条件拒绝；carry committed/zero 的总额；迁移后新 ID 启动成功、旧 ID 启动失败；
  篡改迁移记录/配置 → `budget_migration_mismatch`；幂等与冲突；中途失败不留记录；关闭预算不可 reserve；新调用记录含 `budget`；
  迁移后对账锁与按结转额对账。
- `tests/local-console/store*.test.ts`：按键最新记录。
- CLI 测试：参数校验、dry-run 只读不写、正式执行、错误码。
- `ops/cloud/test_configure_machine.py`：迁移模式的 plan 规则与参数互斥；非迁移模式仍 `budget_immutable`。
- `scripts/verify-cloud-install.py`（CI 真机安装）：`ci-budget` → `ci-budget-2` 迁移后服务健康且暂停、绑定为新 ID；失败回滚恢复旧绑定。
