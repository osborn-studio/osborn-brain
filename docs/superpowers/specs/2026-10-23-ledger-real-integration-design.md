# P3-c 与 P3-d 账本真实集成测试 — 设计

2026-10-23。范围：Brain 仓。PR #69（P3-c）写明"Not exercised: P3-d 账本服务（只有契约与 fake）"。本包用真实 HTTP 服务和真实 PostgreSQL 17 替换这一句，不改生产代码语义。

## 现状

- 客户端：`src/security/ledger-client.ts` 的 `httpLedger`（`tombstone_head` / `tombstone_append` / `tombstone_chain`，分页至 `truncated=false`）、`verifyWatermark`；`src/security/erase.ts` 第 3 步用它们（最多 5 次"取头 → 追加"，只有 `LEDGER_CONFLICT` 才重试）。
- 服务端：`src/deletion-ledger/{server,provider,frontdoor}.ts`；`container-entry.ts` 读 `/run/secrets/ledger.json` 后 `import("./server.ts")`。SQL：`ops/deletion-ledger/{schema,functions,upgrade-durability,upgrade-tombstone}.sql`。
- 已有真实 PG 测试（`tests/deletion-ledger/tombstone-chain.test.ts`）只调 `postgresStore`，不经 HTTP，也不经 Brain 客户端。擦除测试（`tests/security/erase.test.ts`）用 `tests/fixtures/fake-ledger.ts`，`created_at`、错误体、分页都是 fake 自己编的。

## 不变量

1. 链哈希 = sha256(`seq, namespace, op_id, subject, prev_head_hash, log_head_hash, created_at` 以 `\n` 连接)，`created_at` 为 UTC ISO 含微秒和 `Z`；空链头 64 个 0；一次 `tombstone_chain` 至多 200 条。
2. `(namespace, op_id)` 先重放后 CAS：响应丢失后同一 op 重试返回同一 `seq`，不增行。
3. 过期的 `expected_prev_head_hash` 被拒绝，且 Brain 客户端把它识别为 `LEDGER_CONFLICT`（擦除循环据此重试）。
4. 水位校验对真实链通过；本地日志头与账本不一致时失败。

## 变更

仅测试与最小的测试夹具扩展，外加 CI 一行说明：

- `tests/security/ledger-real.test.ts`：每个场景一个全新的 PG 数据库（随机库名与角色，沿用现有夹具写法）。
  - 构建路径 A（生产路径）：legacy 形态（`schema.sql` 中 durability 表之前的部分）→ `upgrade-durability.sql` → `upgrade-tombstone.sql`，均以非登录 owner 经 psql 执行；路径 B：全新 `schema.sql`。
  - HTTP：进程内 `Bun.serve`，处理链与生产一致：`ledgerAdmission(ledgerHandler(token, namespace, postgresStore(sql)))`，`maxRequestBodySize: 2048`。`server.ts` 本身写死端口 43218、角色名 `brain_deletion_client`，且 `container-entry` 走 `managed_sync`，所以不能在测试里直接 import；这些差异见"不做"。
  - Brain 端：真实 `httpLedger`（`fetcher` 只用于模拟"响应丢失"）、真实 `EraseRunner`（经 `eraseHarness` 的新选项 `ledgerClient`）、真实 `TombstoneLog`、`verifyWatermark`。
- `tests/fixtures/erase-harness.ts`：新增可选 `ledgerClient`，传入时用它代替 fake，并把返回的记录抄进 `records` 供 fake PA 校验收据元组；默认行为不变。
- 跨仓哈希向量：测试内固定一组 PA `ledger.js` 的 `tombstoneHash` / `ledgerSubject` 输出（来自 PA `apps/web/app/api/lib/brain-reading/ledger.js`，只读使用）。设置 `PA_READING_TEST_WORKSPACE`（已有约定）时，再动态 import PA 的模块，对真实链的每条记录做同一计算。
- CI：`deletion-ledger` 作业（`CI_RUNS_ON_DB`，占用 55439）在 `scripts/verify-deletion-ledger.ts` 之后追加 `bun test tests/security/ledger-real.test.ts tests/deletion-ledger/tombstone-chain.test.ts`，并设 `LEDGER_REAL_REQUIRED=1`：PG 不可达时直接报错而不是 skip（顺带让此前在所有 CI 作业里都因无 PG 而被 skip 的 `tombstone-chain.test.ts` 真正跑起来）。其它作业（macOS、`runtime`）没有 PG，本文件整体 skip 并打印原因。
- 客户端修正（测试证明的真实分歧）：`httpLedger` 只认响应体的 `code`，而 `ledgerHandler` 的 409 响应体是 `{error: "LEDGER_CONFLICT"}`；fake 直接抛 `LedgerError("LEDGER_CONFLICT")`，所以 fake 测试一直是绿的，而真实服务端下"头冲突"会被当作 `LEDGER_UNAVAILABLE`，擦除第 3 步的重试循环从不触发。改为同时认 `error` 与 `code`。

## 测试

连续两次擦除 seq 1、2 且链连续；响应丢失 → resume 返回同一 seq 且仅一行（含"头已前进"的情形）；过期头被拒；`tombstone_chain` 在 200 边界（恰 200 不截断、201 截断）分页完整；`verifyWatermark` 通过 / 本地头不同失败；哈希向量。

## 不做

- 不测 `managed_sync`（需要物理复制夹具，已由 `scripts/verify-managed-ledger.py` 覆盖）。
- 不改 `server.ts` / 容器入口；不改线上账本；不测 TLS（`readLedgerConfig` 要求 https，本测试直接构造 `LedgerConfig` 指向回环 HTTP）。
- 不决定 PA 与 Brain 的 namespace 约定分歧（见审计记录），只记录。

## 文件所有权

仅新增 `tests/security/ledger-real.test.ts` 与本规格；改动 `tests/fixtures/erase-harness.ts`、`.github/workflows/verify.yml`；若测试证明客户端与服务端错误体不一致，则最小修正 `src/security/ledger-client.ts` 的冲突识别。

## 审计记录

第 1 轮（Codex `gpt-6.1-sol` low，设计审计）：4 个 P2，全部吸收。

1. 经 HTTP 灌 201 条会撞 `ledgerAdmission`（64 令牌，每秒补 16）而偶发 429 → 分页用的数据经 `postgresStore` 直接灌入（同一 SQL 函数），只用 HTTP 读。
2. `resume` 会先取新头，不能证明"先重放后 CAS" → 另加显式用原 op_id 与**过期**的 `expected_prev_head_hash` 重放原追加，要求返回原 seq 且 `replayed:true`。
3. 服务端冲突体是 `{error:"LEDGER_CONFLICT"}`，而 `httpLedger` 读 `data.code` → 断言精确的客户端错误类型；并在 runner 的 head 读与 append 之间确定性地插入一条竞争追加，要求擦除重试后完成。若客户端不认冲突，则按"文件所有权"最小修正 `ledger-client.ts`。
4. `upgrade-durability.sql` 已 include `functions.sql`（已含 `brain_tombstone`），升级路径对建链是空转 → 路径 A 在 durability 升级后 `DROP TABLE deletion_private.brain_tombstone`，断言其不存在，再跑 `upgrade-tombstone.sql`，断言已建出。

另记录（不在本包决定）：PA `ledger.js` 以 `brain-erase` 为 namespace 并拒绝任何其它 namespace 的链条目，Brain 客户端写入 `brain`；PA 读 Brain 的条目会 `LEDGER_UNAVAILABLE`。决定：PA 把 `TOMBSTONE_NAMESPACE` 改为 `brain`（PA 的 W14 PR 跟踪），Brain 不变；本包的 PA 工作区门控测试断言两侧 namespace 相等且哈希向量一致，PA 改动落地前保持红，之后任一侧漂移都会变红。
