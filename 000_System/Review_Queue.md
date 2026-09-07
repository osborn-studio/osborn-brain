---
type: review_queue
status: reviewed
project: OSBORN_Brain
updated: 2026-07-19
confidence: high
review_state: needs_user_decision
tags:
  - "#osborn/review-queue"
  - "#review/needs-review"
curation_version: osborn-vault-curator-v0.3.1
---

# OSBORN Brain Review Queue

## Needs User Decision

| ID | 决策 | 选项 | 推荐 | 决策截止 |
|---|---|---|---|---|
| ADR-001 | P0 唯一自动源 | vault-curator / Claude decision sweeper | **已决：** vault-curator；sweeper 仅保留 10 条手工样本，不做自动源 | 已完成 A-08 |
| ADR-002 | 事件权威面 | PA Postgres + JSONL export / 本地 SQLite + Git 归档 | **已决：** P0 SQLite 权威账本 + checksum-chain JSONL；P1 通过同一接口显式迁移到 PA Postgres | 已完成 A-06 |
| ADR-003 | P0 存储 | PGLite / Docker Postgres | **已决：** P0 采用 PGLite；锁定 Docker Postgres 保留为 parity/fallback | 已完成 A-03 |
| ADR-004 | gbrain 扩展范围 | 复用内建 / temporal projection / 自研更多模块 | **已决：** gbrain 作为可替换读投影；仅补 capability matrix 证实的 OSBORN 权威契约缺口 | 已完成 A-04 |
| ADR-005 | sensitive 数据上线 | P1 / P2 / 暂不上线 | **已决：** 真实 sensitive 最早 P2；P1 仅允许隔离的合成安全 canary | 已完成 A-07 |
| ADR-006 | Query API 契约 | 立即冻结 / P0 后冻结 | **已决：** 按 Gate B 实测响应冻结 v1；破坏性变更进入 v2 | 已完成 B-12 |
| ADR-007 | OSBORN Schema Pack | 继承 gbrain base / standalone exact-eight | **已决：** `osborn-core-v1` standalone JSON；generated-first；配置与数据双回滚 | 已完成 C-02 |
| ADR-008 | Today 真实投递边界 | Brain 直连 Telegram / PA 复用桥 / Vercel 直接调度 | **已决：** Brain 保留本地权威与 LA 07:00 调度；PA 仅复用既有 bot/webhook + Redis mailbox；缺输入不发卡 | C-09 operating path |

## Needs Verification

| 项目 | 要验证什么 | 通过标准 | 证据位置 |
|---|---|---|---|
| gbrain 时间能力 | 当前锁定 commit 的 as-of/timeline/fact 能力 | **已验证边界：** gbrain derived timeline 可复用；C-05 补 event-authoritative as-of；Gate C temporal 8/8 | [[2026-07-18-A-04-gbrain-capability-matrix]]；[[2026-07-18-C-05-timeline-temporal-projection]] |
| gbrain ID 行为 | rename/merge/delete 后 page ID、slug、citation 行为 | **已验证：** engine ID 不公开；OSBORN canonical ID 跨 rename/delete 稳定 | [[2026-07-18-B-06-gbrain-adapter]]；[[OSBORN Brain - Canonical Identity Lifecycle Contract]] |
| PGLite/macOS 26 | doctor、search/query 退出、重建 | **工程 canary 已通过：** 26/26 hard-timeout lifecycle，无 hang；未声称完成字面 60 分钟 production soak | [[2026-07-18-A-02-pglite-lifecycle-canary]]；未来生产 soak 仍条件化 |
| 删除传播 | Markdown、chunk、embedding、cache、export | **工程门禁已通过：** 八层先命中、删除后全层不可命中；真实部署仍需 connector-specific 演练 | [[2026-07-18-C-08-security-deletion-canary]]；[[OSBORN Brain - Security Deletion Canary Contract]] |
| Provider policy | sensitive/local-only 是否 fail-closed | **工程门禁已通过：** 6/6 deny，cloud/tool/secret disclosure 均为 0 | [[2026-07-18-C-08-security-deletion-canary]] |
| Review 负担 | shadow supersede 的真实精度和周新增 | 工程 harness 已完成；仍需 ≥50 条真实人工标注、总精度 ≥85%、高风险 ≥95%、周新增 ≤3 | [[2026-07-18-C-07-shadow-supersede-harness]]；当前 promotion HOLD |
| Held-out 轮换 | 新 answer candidate 不得复用 C-03 held-out 调参 | 先冻结候选，再版本化新 held-out；仅公布聚合结果 | [[OSBORN Brain - P1 Regression Evaluation Contract]] |
| Gate C longitudinal | 真实卡片是否产生可持续价值 | 2026-07-19 首张卡已投递但无同日 owner callback/operations facts，因此不计 active day；20 个只读 Vault 来源候选已补足，但供给不等于回执；当前仍为 0/14 active days、0/20 real cards | [[2026-07-18-C-09-value-observation-waiting]]；[[2026-07-19-C09-real-candidate-supply]]；`WAITING` |
| Gate C 决策 | 是否授权 P2 | **当前 STOP_AT_RETRIEVAL_CAPTURE：** engineering green，但 longitudinal waiting；P2/P3/new connectors 均 blocked | [[2026-07-18-C-10-gate-c-stop-report]]；`p2_authorized=false` |

## Deferred, Not Lost

| 项目 | 推迟到 | 重新触发条件 |
|---|---|---|
| Cockpit | P3 | Timeline/Review 的真实交互量证明 L1/L2 不足 |
| 企业 workspace | 独立 discovery | ≥3 个真实协作者持续 4 周 |
| 全量 Claude 会话 sweeper | P1/P2 | decision 样本精度与隐私门禁通过 |
| 微信/邮件/日历/语音 | P1/P2 逐个接 | 前一通道未恶化队列和维护成本 |
| LLM supersede 入队 | P1 后段 | ≥50 标注，精度/队列预算通过 |
| 自研时态 KG | capability spike 后 | gbrain 当前能力存在可复现 gap |

## Closed by v1.1

- [x] 原附件保留，不覆盖。
- [x] 动态 salience 移出内容 frontmatter。
- [x] 跨 Git/SQL 写入改为 event/outbox。
- [x] title-primary dedup 降为候选信号。
- [x] Timeline 提前到 P1。
- [x] Cockpit Ask 页从核心 IA 移除。
- [x] 20 题改为 smoke；P1 扩展为 ≥60 条。
