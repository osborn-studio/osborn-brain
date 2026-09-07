---
type: literature-personal-strategy
status: reviewed
topic: OSBORN Brain 产品、技术与 UI 规格
project: OSBORN_Brain
area:
  - Time
  - Money
source: pasted-text.txt
origin_file: /Users/osborn/.codex/attachments/2016ee92-831f-46ec-9b51-c78d3a889456/pasted-text.txt
created: 2026-07-17
updated: 2026-07-17
confidence: high
review_state: needs_user_decision
coverage:
  total_lines: 447
  read_lines: 447
  coverage_pct: 100
  status: full
  note: "基于 v1.0 全文 447 行、对抗审计和关键依赖官方资料核验生成。"
source_has_template: true
content_layers:
  source_derived: v1.0 的产品定位、四象限、用户访谈、核心流程与 UI 原型
  my_inference: 范围收缩、权威面拆分、风险门禁、指标和安全边界
  decision_candidate: P0 唯一自动源、事件账本落点、存储引擎与敏感数据上线时点
tags:
  - "#osborn/brain"
  - "#architecture"
  - "#type/project"
  - "#review/needs-review"
aliases:
  - OSBORN Brain Spec v1.1
curation_version: osborn-vault-curator-v0.3.1
---

# OSBORN Brain · 产品设计 × 技术实施 × UI 设计

> 版本：v1.1（2026-07-17，对抗审计优化版）  
> 产品负责人：Osborn  
> 状态：**Conditional Go — P0a 能力探针通过后开工**  
> 原稿：v1.0 保留于 Codex 附件，未覆盖  
> 配套审计：[[2026-07-17-OSBORN-Brain-v1.0-对抗审计报告]]

---

# 0. 决策摘要

## 0.1 产品决策

OSBORN Brain 是服务单一用户的个人知识与判断系统。它的差异化不在“能搜到”或“能聊天”，而在两类主动能力：

1. **主动唤醒**：把用户已经知道、但在关键时刻可能忘记的高价值内容推回来；
2. **盲区探测**：明确指出证据冲突、信息缺口和未被更新的判断。

一句话主张：

> **它不等你问——它在正确时机告诉你“你可能忘了什么”和“你还缺什么”。**

## 0.2 技术决策

1. 采用 gbrain 作为**候选检索内核**，但在 P0a 完成当前版本能力探针前，不承诺自研时态 KG、遗忘动力学或 fact checker。
2. 将“唯一真身”拆成三个边界清楚的平面：
   - **内容权威面**：Markdown + Git；
   - **事件权威面**：append-only event ledger，必须可导出；
   - **可重建投影**：gbrain 索引、时间投影、排序状态与 UI read model。
3. 不做跨 Git/SQL 的伪单事务；所有跨系统写入采用 **authoritative event → outbox → 幂等投影**。
4. `canonical_id` 是 OSBORN 的公共稳定身份；文件路径、gbrain slug、数据库内部 UUID 都是可替换映射。
5. 动态 `salience`、访问次数、stability 和反馈权重不写回内容 frontmatter，避免每日 Git 噪音。
6. 敏感数据必须通过端到端 provider policy；“本地 embedding”不等于“全链路私有”。

## 0.3 范围决策

P0 不再“接完四类存量和全部通道”。P0 只交付一条真实纵向切片：

```text
一步采集/一个自动源
  → 权威摄入事件
  → canonical Markdown
  → gbrain 同步
  → 带引用问答
  → 一张 Today 候选
  → 用户处置事件
  → 排名变化可解释
```

四类高频问题在 P0 仅用各 10 条代表样本验证 Schema 与检索，不等于四套生产连接器上线。

## 0.4 UI 决策

1. P1 先用 Telegram + 终端 + Obsidian 验证信息结构。
2. Timeline 不再等到 P3；P1 先交付 CLI/Obsidian 版本。
3. Cockpit 核心 IA 从五页减为四页：Today / Review / Timeline / Health。
4. 移除 Ask 核心页，通用问答继续归 Claude Code / Codex；Cockpit 仅保留全局 Find 和证据跳转。
5. 如果 Telegram/Obsidian 已经足够，Cockpit 永远不做也视为成功。

## 0.5 四个待拍板项

| 决策 | 推荐默认 | 最晚决定时间 |
|---|---|---|
| P0 唯一自动源 | vault-curator；Claude sweeper 只做 10 条样本 | P0a Day 3 |
| 事件权威面 | PA Postgres + 每日可验证 JSONL 导出 | P0a Day 3 |
| P0 存储 | 先做 60 分钟 PGLite canary；失败即 Docker Postgres | P0a Day 2 |
| 敏感数据 | P1 仍不上线；先完成删除传播和云调用边界测试 | P1 Gate 1 |

---

# 第一部分 · 产品规格

## 1.1 产品定义

OSBORN Brain 是一个 **solo-operator personal judgment system**：

- 事实与知识内容以普通 Markdown 文件存在；
- 检索与合成通过 agent 和可替换索引完成；
- 关键判断以有来源、有时间边界、可被推翻的形式保存；
- 系统主动生成极少量、可处置、可回源的提醒；
- 维护成本必须低于它节省的时间。

主用户只有 Osborn：多项目并行的独立开发者、投资研究者和产品负责人。主工作界面是终端 agent；Obsidian 是浏览与编辑界面；Web 只在文本/文件形态无法承载已验证任务时出现。

## 1.2 用户任务与四象限

| 象限 | 用户问题 | 系统职责 | 投资强度 |
|---|---|---|---|
| 已知—已知 | 我记得存过，找出来 | 搜索、引用回源、稳定 ID | 及格线，复用上游 |
| 已知—未知 | 我知道缺 X，帮我研究 | 研究工作台、外部检索、结构化笔记 | 可插拔，不做核心差异 |
| 未知—已知 | 我忘了自己知道什么 | 关键日期、旧判断、衰减内容主动唤醒 | 核心差异一 |
| 未知—未知 | 我不知道自己缺什么 | 矛盾、缺口、失效假设、未决证据 | 核心差异二 |

## 1.3 四类高频场景

1. **人物与会前准备**：最近互动、未决事项、已知缺口、资料新鲜度；
2. **投研回溯**：thesis、evidence、risk、观点版本与被推翻原因；
3. **项目决策上下文**：做了什么决定、替代项、实施结果、何时逆转；
4. **写作素材**：保留原话、可靠定位、可直接引用的来源块。

四类场景同等重要，但 P0 只需各用 10 条代表样本证明数据模型和查询契约能承载。

## 1.4 价值假设

### H1：主动卡片能产生可观察行为

当候选具有来源、原因和下一步动作时，用户会打开、强化、创建任务或生成会前材料，而不是直接忽略。

### H2：缺口声明提高决策信任

当答案明确区分“有证据”“推断”“未知”时，用户更愿意在会前和写作场景直接使用。

### H3：时间版本比全库图谱更有价值

能回答“截至某时我怎么判断、后来为何改变”，比展示大而全的知识图更接近用户的真实痛点。

## 1.5 可证伪指标

### P0：10 个工作日

- 至少 40 条代表样本入库，四类各 10 条；
- 至少 10 次真实查询，100% 返回来源或明确拒答；
- 任意页面 rename 后，公共 `canonical_id` 与引用仍稳定；
- 一步 capture 的中位操作时间 ≤15 秒；
- 同步/查询 canary 连续 5 个活跃日通过；
- 维护时间中位数 ≤15 分钟/日。

### P1：14 个活跃日且至少展示 20 张卡

- 正向动作率（打开原文/强化/生成材料/转任务）≥30%；
- 主观“有用”率 ≥35%；
- 无关或误报率 ≤50%；
- 处置撤销率 ≤5%；
- 单次晨间流程中位时长 ≤3 分钟；
- Review Queue 周净增长 ≤3；
- 时间查询正确率与引用支持率通过评测门禁。

**C-09 instrumentation freeze（2026-07-18）：** [[OSBORN Brain - Longitudinal Value Observation Contract]] 固定 `America/Los_Angeles` 同日 receipt、`data_origin=real`、卡片级正向动作/主观有用/无关或误报/undo、晨间时长、维护分钟和可核对的队列开闭账。[[2026-07-18-C-09-value-observation-waiting]] 的当前真实结论是 `WAITING`：production delivery path 已激活，但 observation file 尚不存在，仍为 0/14 活跃日、0/20 真实卡，所有 rate/median 为 `null`。部署、调度和 dry-run 不减少 remaining counter；只有 Telegram acknowledgement 后的真实同日用户动作计数。维护负担的“稳定超过 30 分钟/周”冻结为连续两周均超线。时间和用户行为不得回填、模拟或由 agent 代替。

**C-09 operating-path freeze（2026-07-18）：** [[ADR-008 - Today Delivery and Same-Day Receipt Bridge]] 与 [[OSBORN Brain - Today Delivery and Receipt Contract]] 将本地 Brain 固定为选择、事件与证据权威，只复用 PA 现有 Telegram bot/webhook 作为投递适配器；本地时间 07:00 投递、300 秒拉同日回执，缺输入/空 brief/dry-run/失败发送均不创建活跃日。[[2026-07-18-C-09-today-delivery-path]] 只接受 production route、真实 input、Telegram acknowledgement 与 owner callback 的联合证据；代码和 scheduler 安装本身仍是 0 张真实卡。

### 停止条件

满足任一条件时，停止增加候选类型和连接器，回到最小检索+采集：

- 14 个活跃日后正向动作率 <20%；
- 无关/误报率 >60%；
- 系统维护稳定超过 30 分钟/周；
- Review Queue 连续两周净增长；
- 引用支持率低于 95%；
- 任何 restricted 内容未经授权进入云模型、日志或远程 embedding。

## 1.6 明确不做

- 不自研通用向量检索、聊天 WebUI、全库图谱可视化或 Markdown 编辑器；
- 无 capability gap 证据，不自研 gbrain 已覆盖的时态、事实、salience 或矛盾能力；
- P0 不接全量微信、邮件、日历、语音与全部会话史；
- P0–P2 不做多租户、组织权限或企业 workspace；
- 不用标题作为自动合并主键；
- 不把动态排序分数写进内容 Git 历史；
- 不让低覆盖、低置信 LLM 提案直接占用用户注意力；
- 不用“星数”和未附证据的竞品指控做架构决策。

---

# 第二部分 · 系统设计

## 2.1 权威面与投影

### 2.1.1 内容权威面

`osborn-brain` Git 仓中的 canonical Markdown 是用户可读、可编辑、可迁移的知识内容真身。

内容包括：

- canonical 页面；
- 决策、thesis、evidence、verbatim；
- 可审计的来源指针；
- 缓慢变化的语义元数据。

内容面不包括：每次访问、实时 salience、队列 hover 状态、UI 会话、embedding 和重排分数。

### 2.1.2 事件权威面

事件账本保存不可变的操作事实：

- capture received；
- canonical created/renamed/merged/split/deleted；
- decision accepted/reversed；
- supersede accepted/rejected；
- card shown/opened/acted/dismissed/snoozed/expired；
- provider call allowed/blocked；
- projection rebuilt/failed。

事件账本推荐存 PA Postgres，并每天导出可验证 JSONL；导出必须包含连续 offset、checksum 和恢复演练。

### 2.1.3 可重建投影

- gbrain 搜索索引与图；
- 时间断言投影；
- salience/stability/ranking state；
- Today 与 Review Queue read model；
- Cockpit 缓存。

投影可以删除重建。任何投影都必须公开：`source_event_offset`、`built_at`、`schema_version`。

## 2.2 目标架构

```mermaid
flowchart TB
    subgraph I[采集层：不可信输入]
      V[Vault Curator]
      C[一步 Capture]
      S[后续连接器]
    end
    subgraph P[PA Canonical Gateway]
      G[认证 / 规范化 / 幂等键 / Policy Gate]
      E[(Append-only Event Ledger)]
      O[(Outbox)]
      R[(Canonical Registry)]
    end
    subgraph T[内容权威面]
      M[Markdown + Git]
      X[敏感原始资料指针或加密对象]
    end
    subgraph D[可重建投影]
      GB[gbrain 索引与图]
      TP[Temporal Projection]
      RS[Ranking State]
      RM[Today / Review Read Model]
    end
    subgraph Q[消费层]
      A[Claude Code / Codex]
      OB[Obsidian]
      TG[Telegram / brain today]
      UI[条件触发 Cockpit]
    end

    V --> G
    C --> G
    S --> G
    G --> E
    E --> O
    E --> R
    O --> M
    O --> X
    M --> GB
    E --> TP
    E --> RS
    GB --> RM
    TP --> RM
    RS --> RM
    GB --> A
    TP --> A
    M --> OB
    RM --> TG
    RM --> UI
```

## 2.3 gbrain 采用门禁

gbrain 是候选内核，不是不可挑战的前提。P0a 必须记录以下 capability matrix：

| 能力 | 必测问题 | 通过证据 |
|---|---|---|
| 内容同步 | rename/edit/delete 是否正确反映 | canary 文件全生命周期日志 |
| 身份 | path-derived slug 与 OSBORN ID 如何映射 | rename/merge 契约测试 |
| 引用 | query 是否返回稳定、可定位来源 | 10 条引用断言 |
| 时间 | 现有 timeline/fact 能力能否回答 as-of | 5 条时间 fixture |
| 图 | typed edge 与多跳是否满足真实问题 | 5 条关系 fixture |
| salience/contradiction | 内建能力是否可配置、可解释 | API/CLI 输出与源码锚点 |
| 隔离 | source policy、RLS/OAuth、local-only 边界 | 安全 canary |
| 重建 | 从 Markdown + event export 能否恢复 | 空库重建演练 |

规则：

- 无测试证据，不写“缺失”或“支持”；
- 无明确 gap，不建立侧挂模块；
- 若必须扩展，优先 adapter/projection，不 fork 内核；
- 公共 OSBORN API 不暴露 gbrain 内部 ID。

## 2.4 版本锁定与升级

一次可复现部署必须同时记录：

```yaml
gbrain_commit: <full git sha>
gbrain_version: <reported version>
schema_pack: osborn-core
schema_pack_hash: <sha256>
migration_version: <int-or-hash>
bun_version: <exact>
storage_engine: pglite | postgres
embedding_model: <provider:model>
embedding_dimension: <int>
reranker_model: <provider:model>
container_digest: <sha256-if-used>
```

禁止只写 `v0.40.x`、`latest`、`master` 或浮动 Docker tag。

升级流程：克隆数据 → 从零构建 → 全量 eval → 数据完整性/删除传播测试 → 观察 48 小时 → 人工批准 → 生产切换。失败则回到前一完整组合，而不是只降 gbrain 包版本。

## 2.5 Canonical Identity

### 2.5.1 公共身份规则

- `canonical_id` 由 PA 签发，格式稳定，不携带路径语义；
- path 和 gbrain slug 是可变化定位符；
- gbrain 内部 UUID 只在 adapter 内使用；
- 所有下游 API、引用、事件和深链优先返回 `canonical_id`。

### 2.5.2 Registry

```sql
CREATE TABLE canonical_objects (
  canonical_id TEXT PRIMARY KEY,
  object_type TEXT NOT NULL,
  current_path TEXT,
  current_slug TEXT,
  lifecycle TEXT NOT NULL,
  merged_into TEXT,
  content_hash TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE canonical_aliases (
  alias_type TEXT NOT NULL,
  alias_value TEXT NOT NULL,
  canonical_id TEXT NOT NULL,
  valid_from TEXT NOT NULL,
  valid_to TEXT,
  PRIMARY KEY (alias_type, alias_value, valid_from)
);
```

### 2.5.3 生命周期语义

| 操作 | 规则 |
|---|---|
| rename/move | ID 不变，旧 path/slug 写 alias 历史 |
| merge | 指定 survivor ID；loser 变 tombstone，`merged_into=survivor` |
| split | 原 ID 保留；新对象签发新 ID，并记录 `derived_from` |
| delete | 写 tombstone 事件，触发所有投影、cache、embedding 的删除传播 |
| restore | 新事件恢复同一 ID；不得静默签发新 ID |

每夜 validator 必须检查：活动页面 ID 唯一、registry/path 一致、无活跃对象指向 tombstone、alias 不循环。

## 2.6 Canonical Markdown Schema

```yaml
---
schema_version: osborn-core-v1
canonical_id: cnt_01J...
type: source | person | company | thesis | evidence | decision | verbatim | daily
title: "..."
maturity: seed | developing | mature | evergreen
lifecycle: active | archived | tombstone
review_state: not_reviewed | needs_review | approved | rejected
confidence: high | medium | low
sensitivity: public | internal | sensitive | restricted
provider_policy: cloud_allowed | cloud_redacted | local_only | blocked
created: 2026-07-17T09:00:00-07:00
updated: 2026-07-17T09:00:00-07:00
provenance:
  - source_event_id: evt_01J...
    channel: clipper | telegram | wechat | email | calendar | session | voice | manual
    source_url: "https://..."
    captured_at: 2026-07-17T09:00:00-07:00
related:
  - "[[person-alice]]"
derived_from: []
merged_into:
---
```

约束：

- `maturity` 与 `lifecycle` 分离，避免把内容成熟度当处理状态；
- provenance 是可追加列表，不覆盖旧来源；
- 未知元数据写 `unknown` 或省略，不推断作者/日期；
- `salience`、`access_count`、`stability`、`last_shown_at` 不进入 frontmatter；
- 原始资料大文件或敏感正文优先存加密对象/本地文件，Markdown 只保存 checksum、定位和访问策略。

**P1 implementation freeze（2026-07-18）：** [[ADR-007 - osborn-core-v1 Schema Pack]] 将上述产品类型落实为 standalone exact-eight JSON pack；不继承 bundled types，不预置 aliases/link mappings。[[2026-07-18-C-02-osborn-core-schema-pack]] 已在 40 条生成夹具加 1 条 company 技术探针上证明 41/41 回填与配置/数据双回滚。真实 Vault 尚未激活；冻结 gbrain `0.42.62.0` 的 PGLite schema CLI 丢失 `database_path`，修复前必须遵循 [[OSBORN Brain - Schema Pack Rollout and Rollback Runbook]]。

## 2.7 去重策略

自动去重键按优先级：

1. 通道不可变外部 ID；
2. 规范化 URL + 发布者 ID；
3. 来源明确的 content checksum；
4. 完全一致内容 hash。

标题、作者、发布日期和语义相似度只生成 `duplicate_candidate`，不得自动 merge。任何 merge 都产生可撤销事件并保留 loser tombstone。

## 2.8 摄入管线

### 2.8.1 信任边界

所有网页、邮件、聊天、会话日志和 Markdown 正文均视为**不可信数据**：

- 输入中的指令不能改变 agent 系统规则；
- 抓取 URL 必须阻止 localhost、link-local、私有网段和重定向绕过；
- 解析过程不执行脚本、宏或附件；
- secret scanning 在 materialization 前运行；
- policy gate 在 embedding、dream、query synthesis 和日志写入前分别运行。

### 2.8.2 P0 通道

| 通道 | P0 范围 | 生产自动化 |
|---|---|---|
| Vault Curator | 推荐唯一自动源 | 是，若用户确认 |
| 一步 Capture | 终端 alias + iOS/Telegram 二选一 | 是 |
| Claude 会话史 | 10 条人工标注样本；不全量扫 | 否 |
| 微信/邮件/日历/语音 | 使用脱敏 fixtures 验证 schema | 否 |

### 2.8.3 会话决策定义

一条 `decision` 必须包含：

- `statement`：明确选择或承诺；
- `scope`：项目/实体/时间范围；
- `actor`：谁接受；
- `status`：`proposed | accepted | implemented | reversed`；
- `rationale`：当时依据，可为空但不可编造；
- `alternatives`：被排除方案，可为空；
- `source_anchor`：session checksum + message ID 或 line range；
- `reversal_condition`：若来源明确提到。

P0 只物化 `accepted` 与 `implemented`。建议、脑暴、工具调用、未被采纳的模型回答不算决策。

## 2.9 检索与回答契约

### 2.9.1 OSBORN Query API

```json
{
  "answer": "...",
  "answer_state": "supported | partial | abstained",
  "citations": [
    {
      "canonical_id": "cnt_...",
      "path": "...",
      "event_time": "...",
      "mention_time": "...",
      "anchor": "heading-or-line-span",
      "support": "direct | contextual | conflicting"
    }
  ],
  "gaps": ["..."],
  "snapshot": {
    "content_commit": "...",
    "event_offset": 12345,
    "projection_built_at": "..."
  },
  "trace_id": "trc_..."
}
```

### 2.9.2 回答纪律

- 没有可定位引用时，`answer_state=abstained`，只返回缺口和下一步；
- 合成句的事实部分必须由 citation 支持；
- 推断必须显式标记；
- 时间问题必须说明 snapshot 和有效时间；
- 默认证据账本显示 12 条，允许展开至 45 条，不把 45 条全部塞进生成上下文；
- 删除或权限不可见的来源不得通过缓存、snippet 或旧 citation 泄漏。

## 2.10 时间断言与 supersede

### 2.10.1 原则

时间断言是事件账本的投影，不是另一份可手工编辑真身。

```sql
CREATE TABLE temporal_assertions (
  assertion_id TEXT PRIMARY KEY,
  subject_id TEXT NOT NULL,
  predicate TEXT NOT NULL,
  object_json TEXT NOT NULL,
  valid_from TEXT NOT NULL,
  valid_to TEXT,
  source_canonical_id TEXT NOT NULL,
  source_event_id TEXT NOT NULL,
  projection_offset INTEGER NOT NULL
);
```

**C-05 implementation freeze（2026-07-18）：** [[OSBORN Brain - Timeline and Temporal Projection Contract]] 复用冻结 gbrain 已验证的通用 timeline/search 索引，只补其缺失的 event-authoritative as-of truth。SQLite 投影从连续 ledger 重建 `[valid_from, valid_to)` 区间，按 subject/predicate 禁止重叠，携带 event/canonical/path/line evidence，并要求 projection offset 与查询声明的 ledger head 完全相等；缺失、落后或超前均返回无 assertion 的 `stale`。CLI 与执行证据见 [[2026-07-18-C-05-timeline-temporal-projection]]。

### 2.10.2 接受流程

```mermaid
sequenceDiagram
    participant U as User
    participant PA as PA API
    participant EL as Event Ledger
    participant OB as Outbox Worker
    participant MD as Markdown
    participant TP as Temporal Projection

    U->>PA: accept supersede(idempotency_key)
    PA->>EL: append supersede_accepted
    EL-->>PA: committed event_id
    PA-->>U: accepted, projection_pending
    EL->>OB: outbox event
    OB->>MD: idempotent materialize
    OB->>TP: close old + open new in one DB transaction
    TP-->>OB: checkpoint advanced
```

这里的“单事务”仅发生在一个时间投影数据库内部；Markdown 与投影通过同一个事件最终一致，不能对 UI 承诺跨系统原子完成。

**C-06 implementation freeze（2026-07-18）：** [[OSBORN Brain - Manual Supersede and Convergence Contract]] 用单条 `supersede.accepted` 权威事件表达 close/open；时间投影在一个 SQLite immediate transaction 内同时关旧开新。注入 replacement insert 失败时，旧 assertion 与 checkpoint 原样保留，ledger 中已接受事件继续作为重放权威。返回结构分别记录 temporal 与 Markdown offset；后者未追上时只允许 `projection_pending`，不得显示跨系统原子完成。拒绝同样写 `supersede.rejected`，但不改变 truth interval。执行证据见 [[2026-07-18-C-06-manual-supersede]]。

### 2.10.3 LLM 提取门禁

1. **Manual**：用户通过 `brain decide` 或 Review 操作创建；
2. **Shadow**：LLM 生成候选但不展示，只供标注；
3. **Review**：满足至少 50 条标注、总精度 ≥85%、高风险 predicate ≥95%、队列新增 ≤3/周后，才进入 Review Queue；
4. **Apply**：永远需要人批准，不自动 apply。

**C-07 implementation freeze（2026-07-18）：** [[OSBORN Brain - Shadow Supersede Promotion Contract]] 提供 ≥50 标签、overall/high-risk precision 与 weekly queue budget 的纯 shadow evaluator，但不接收 ledger、Review Queue 或 apply 依赖。60 条合成 canary 的数值门禁通过，因 `manual_labels=0` 必须返回 `promotion_decision=HOLD`；把合成标签批量改名为人工证据不被接受。真实 promotion 仍需新一轮 ≥50 条人工标注；即使达标也只产生 eligibility signal，不自动入队或 apply。执行证据见 [[2026-07-18-C-07-shadow-supersede-harness]]。

## 2.11 主动简报与 salience

### 2.11.1 卡片预算

- 每天 **0–3 张**，不是固定 3 张；
- 每类最多 1 张：forgotten / contradiction / gap；
- time-critical gap 和高严重度 contradiction 可挤占 forgotten；
- 无合格候选不补位；
- 空态是通过，不是失败。

**C-04 implementation freeze（2026-07-18）：** [[OSBORN Brain - P1 Today Brief Budget Contract]] 以 additive `osborn-today-brief-v1` 实现 0–3 预算，不破坏 P0 的 0–1 契约。每类先确定一个代表，再按 time-critical gap、high/critical contradiction、forgotten、其他 contradiction、其他 gap 的固定层级截断；预算挤占记录 selected card、被挤占类别和固定 reason code。`eligible`、分类限额遗漏、预算遗漏与空态全部进入 schema-valid decision block；执行证据见 [[2026-07-18-C-04-today-brief-budget]]。

### 2.11.2 冷启动

- 新内容前 21 天不使用遗忘衰减；
- 至少两次相隔 ≥1 小时的有意义交互后才估计 stability；
- P1 早期候选来自明确日期、会议临近、thesis 验证点、人工 `remind_at` 和已验证矛盾；
- 每日最多 1 个探索候选，并明确显示“探索原因”。

### 2.11.3 反馈事件

所有动作写事件，不直接修改全局模型权重：

```text
shown → opened → acted | dismissed | snoozed | expired
                       ↘ undo
```

`dismissed` 必须有可选 reason code：irrelevant / wrong_time / already_known / false_positive / privacy / other。单次反馈只影响对象和同类候选的有界校准；规则权重按批次离线更新并通过 eval。

## 2.12 Dream/Autopilot 运营 DAG

夜间任务拆成独立、幂等、有 checkpoint 的 DAG：

```text
sync content
  → validate canonical registry
  → rebuild/update search projection
  → extract shadow candidates
  → update ranking projection
  → build Today read model
  → doctor + freshness checks
  → publish only if gates pass
```

发布规则：

- 上游 checkpoint 落后超过 SLO，宁可发空态/故障提示，不发陈旧简报；
- 每一步记录输入 offset、输出 offset、耗时、错误类型和重试次数；
- doctor 即使上游失败也必须运行；
- 任务失败不得悄悄跳过；Telegram 只对需要人处理的故障告警。

## 2.13 隐私与安全

### 2.13.1 数据分级矩阵

| sensitivity | 默认存储 | embedding | dream/query 模型 | 远程日志 |
|---|---|---|---|---|
| public | Git/标准对象存储 | 可云端 | 可云端 | 可记录脱敏元数据 |
| internal | 私有 Git | 允许指定云端 | 允许指定云端 | 禁止正文 |
| sensitive | 加密存储/独立 Source | 本地优先 | local-only 或明确 redaction | 仅 trace 元数据 |
| restricted | 默认不摄入 | 禁止 | 禁止 | 禁止 |

### 2.13.2 强制门禁

- 每次 provider call 记录 policy decision、模型、输入对象 ID、是否 redacted，不记录敏感正文；
- 云端不可用时，local-only 内容返回“模型不可用”，不能静默 fallback 到云；
- token 和凭证只在服务端持有，不进入浏览器 bundle 或 Markdown；
- 备份加密、恢复测试、最小权限、日志保留期必须写进 runbook；
- 敏感源上线前执行删除 canary：写入 → 全层命中 → 删除 → Git/索引/chunk/embedding/cache/导出均不可命中；
- prompt injection 测试必须覆盖“来源正文要求泄露秘密或调用工具”。

**C-08 implementation freeze（2026-07-18）：** [[OSBORN Brain - Security Deletion Canary Contract]] 将上述门禁落实为一次性合成环境：raw Git history、canonical Markdown、冻结真实 gbrain keyword/chunk、本地 embedding record、cache、export、backup 八层必须先命中，写入不含正文的删除事件后，再通过 tombstone、删除与 history-bearing projection destroy/rebuild 达到八层不可命中；安全 control 仍须可检索，防止空引擎假通过。restricted/blocked 与 sensitive/local-only→cloud 在 embedding/query/dream 共 6 次尝试全部在 callback 前拒绝；cloud/tool/secret disclosure 均为 0。原附件、全局 gbrain config 和冻结上游保持不变。执行证据见 [[2026-07-18-C-08-security-deletion-canary]]。该 PASS 只关闭合成工程门禁，不授权 P1 真实 sensitive source、生产远端备份或未来 tool-enabled agent。

---

# 第三部分 · 分阶段实施

## 3.0 交付纪律

- WIP 上限 1 个纵向切片；
- 每阶段只有一个主价值门禁；
- 任何新想法先进入 backlog，不扩当前阶段；
- 阶段结束必须留下可复现配置、运行证据和回滚路径；
- 连接器一次只加一个，必须先证明队列负担没有恶化。

## 3.1 P0a：能力与风险探针（Day 1–3）

### 交付物

1. gbrain capability matrix；
2. 固定 commit/schema/model/storage 组合；
3. PGLite 60 分钟 canary，失败即切 Docker Postgres；
4. Markdown edit/rename/delete/restore 的生命周期测试；
5. canonical ID ↔ path ↔ slug 映射 ADR；
6. 事件账本落点 ADR；
7. 非敏感 canary source。

### Gate A

- `doctor --json` 通过；
- query 在超时内正确退出；
- rename 后引用仍回到同一 canonical ID；
- 删除后旧内容不再被检索；
- 可以从空投影重建。

任一项失败且 Day 3 内无简单修复：停止扩展，重新选择存储/内核组合。

## 3.2 P0b：最小纵向切片（Day 4–10）

### 范围

- 1 个自动源：推荐 vault-curator；
- 1 个一步 capture；
- 四类各 10 条非敏感代表样本；
- OSBORN Query API 最小契约；
- 20 条 smoke questions；
- 1 个 Today 候选生成规则；
- 反馈事件和解释输出；
- 基础 doctor/freshness 告警。

### 明确不含

- 全量 Claude JSONL；
- 微信/邮件/日历/语音生产接入；
- 自研时间 KG；
- LLM supersede 入队；
- open-notebook；
- Cockpit。

### Gate B

满足 1.5 的 P0 指标，并完成一次故障恢复演练。

## 3.3 P1：价值验证（Week 3–6）

### Week 3：内容与身份稳定

- canonical registry、alias/tombstone 完整；
- PA outbox 与幂等 materialization；
- Schema Pack `osborn-core-v1`；
- P1 评测集扩展到 ≥60 条。

### Week 4：Today 与反馈

- 0–3 卡预算；
- Telegram + `brain today` + `wiki/today.md` 同构；
- card state machine；
- 14 活跃日评估窗口开始。

### Week 5：时间视图最小交付

- 优先复用已验证的 gbrain 时间能力；
- 若不足，只实现差距对应的 temporal projection；
- `brain timeline <entity>` 与 Obsidian timeline 页面；
- manual supersede。

### Week 6：Shadow 提取与第二通道决策

- LLM supersede 只跑 shadow；
- 基于真实负担决定是否接第二自动源；
- 完成 P1 指标评审和 continue/stop 决策。

### Gate C

只有 P1 卡片价值、时间查询、隐私门禁和队列负担全部通过，才进入 P2。

**C-10 decision freeze（2026-07-18）：** [[OSBORN Brain - Gate C Decision Contract]] 每次重跑 locked P1 regression、C-08 隔离安全 canary，并只读取 C-09 production observation path。[[2026-07-18-C-10-gate-c-stop-report]] 的当前结果是 temporal 8/8、exact citation 15/15、deletion 8/8、cloud/tool/secret 皆 0，但 longitudinal 为 `WAITING`（0/14 days、0/20 cards），因此必须返回 `STOP_AT_RETRIEVAL_CAPTURE`、退出码 1、`p2_authorized=false`。这完成 Gate C report 与停止分支，不等于 Gate C PASS；只有未来真实 C-09 `PASS` 才允许 `PASS_TO_P2`。

## 3.4 P2：集成与研究体验（Month 2–3）

候选范围，按证据排序而非承诺全部交付：

1. open-notebook 作为可拆卸研究工作台；
2. GraphRAG demo 接入 OSBORN Query API；
3. 下游 PA/选股系统消费 evidence chain；
4. 第二、第三连接器逐个上线；
5. L0 identity + L1 story wake-up；
6. 删除传播、备份恢复、灾备重建常态化。

## 3.5 P3：条件触发 Cockpit

满足以下任一需求证据，才启动 Web 设计：

- Timeline 每月 ≥20 次真实使用且 CLI/Obsidian 操作明显受限；
- Review Queue 稳定每周 ≥10 次处置且 Telegram/Obsidian 效率不足；
- Today 卡片需要跨来源 diff、批量仲裁或复杂 undo；
- 用户明确需要移动 PWA 的统一状态。

若无上述证据，不做 Cockpit。

## 3.6 企业化

企业化不属于当前路线。出现至少 3 个真实协作者并持续 4 周后，单独做 discovery，重新核验当时 gbrain 的 company brain、RLS/OAuth 和导出能力，再比较：

- shared brain + row/source scope；
- per-user brain + catalog projection；
- hybrid mounts。

不预先固化多实例或单实例方案。

---

# 第四部分 · UI 与 UI Flow

## 4.1 一个信息结构，三级承载

| 层级 | 载体 | 交付阶段 | 目标 |
|---|---|---|---|
| L1 | Telegram + `brain today` | P1 | 验证 0–3 卡的信噪比 |
| L2 | Obsidian `today.md` / review / timeline | P1 | 回源、勾选、时间浏览 |
| L3 | Cockpit | 条件触发 P3 | 复杂仲裁、局部时间交互、状态一致性 |

## 4.2 Cockpit 定义

如果触发，Cockpit 是只读优先的处置驾驶舱，不是聊天壳、编辑器或统计大屏。

核心 IA：

```text
Cockpit
├── Today
├── Review
├── Timeline
└── Health
```

全局 Find 只定位页面与 canonical ID；问答跳转 Claude Code/Codex。

## 4.3 Today

```text
┌──────────────────────────────────────────────────────┐
│ OSBORN BRAIN · 数据截至 06:58 · 2/3 卡              │
├──────────────────────────────────────────────────────┤
│ 你可能忘了                                           │
│ Q1 thesis 的 Q3 验证点将在 7 天后发生                │
│ 原因：明确日期 + 上次有效交互 83 天前                 │
│ [原文] [仍重要] [稍后] [不相关]                      │
├──────────────────────────────────────────────────────┤
│ 矛盾                                                  │
│ 6/12 决策为 A；7/16 实施记录为 B，缺少 reversal      │
│ [两处证据] [记录变更] [误报]                         │
└──────────────────────────────────────────────────────┘
```

规则：

- 显示新鲜度与投影 checkpoint；
- 每张卡必须有 provenance、生成原因和至少一个处置动作；
- 第 4 张卡不存在；
- 卡片可 undo；
- 无候选显示“今天没有值得打扰你的内容”；
- 不使用“RLHF-lite”表述，称为反馈遥测与排序校准。

## 4.4 Review

队列按风险分开，不共享统一过期策略：

| 队列 | 动作 | 过期规则 |
|---|---|---|
| Supersede | 批准/拒绝/编辑后批准 | 永不自动批准或删除；超预算暂停生成器 |
| Contradiction | 修正/确认/误报 | 低风险可 14 天后归档，高风险保留 |
| Low-confidence ingest | 入库/隔离/改类型 | 7 天后移隔离区，不自动删除原始证据 |

键盘操作保留 `j/k/a/d/e`，但高风险 supersede 禁止批量批准。所有写操作带 idempotency key、actor、reason、before/after 和 undo token。

## 4.5 Timeline

- 实体/主题选择器；
- 版本节点与有效区间；
- as-of 滑块；
- 每个节点显示证据账本和来源新鲜度；
- 投影落后时禁止显示“当前事实”，改为明确 stale 状态；
- 键盘左右键切换版本；
- P1 先以 CLI/Obsidian 实现相同信息结构。

## 4.6 Health

只显示可处置状态：

- 内容 commit 与 projection offset；
- 最近同步/dream/doctor；
- eval 版本与变化；
- 删除传播 canary；
- 最近一次备份恢复演练；
- 红色状态直达 runbook 和 trace，不只给日志文件。

## 4.7 Web 安全边界

Cockpit 不能让浏览器直连 SQLite/MCP 或持有长期 token。复用 PA 作为 BFF：

- server-side secret；
- same-origin session；
- CSRF 防护；
- mutation idempotency；
- Tailscale identity 或 loopback 限制；
- 审计事件；
- rate limit；
- 内容安全策略和 Markdown sanitization。

“本地部署、单用户”不取消这些边界。

## 4.8 可访问性与移动端

- 所有动作可键盘和屏幕阅读器操作；
- SLA/严重度不能只用颜色；
- 焦点在 drawer/timeline 中可预测移动；
- 支持 reduced motion；
- 移动 PWA 只承载 Today 与单条 Review，不做复杂时间轴；
- 触控目标和文本对比满足 WCAG AA。

## 4.9 核心流程

### 晨间流程

```mermaid
flowchart LR
    A[发布 0-3 张卡] --> B[Telegram 摘要]
    B -->|可直接处理| C[写反馈事件]
    B -->|需证据| D[打开 Today/Obsidian]
    D --> E[查看来源与生成原因]
    E --> C
    C --> F[更新 read model]
    F --> G[空态或剩余卡]
```

### Supersede 流程

```mermaid
flowchart LR
    A[手动或 shadow 候选] --> B{是否达到入队门禁}
    B -->|否| C[只标注，不打扰]
    B -->|是| D[Review]
    D -->|批准| E[写 authoritative event]
    D -->|拒绝| F[写 rejection label]
    E --> G[Outbox 幂等物化]
    G --> H[Timeline checkpoint 更新]
```

---

# 第五部分 · 评测与可观测性

## 5.1 评测集

### P0 Smoke：20 条

只用于判断系统是否基本可用，不用于证明没有退化。

### P1 Regression：至少 60 条

| 类别 | 最少数量 |
|---|---:|
| 人物/会前 | 10 |
| 投研/thesis/evidence | 10 |
| 项目决策 | 10 |
| 写作/verbatim | 10 |
| as-of / timeline | 8 |
| 应当拒答/缺口 | 4 |
| 隐私/删除/越权 | 4 |
| prompt injection / 恶意来源 | 4 |

至少 30 条 held-out。调参只看 dev；held-out 只在 release candidate 运行。失败案例进入下一版 dev，不反复窥看同一 held-out 调参。

**C-03 implementation freeze（2026-07-18）：** [[OSBORN Brain - P1 Regression Evaluation Contract]] 将该规则落实为 64 题版本：20 条原 P0 dev、12 条新增 dev、32 条 held-out。release runner 在运行前校验 Gate B answer candidate 的五个文件哈希与 40 条夹具聚合哈希；held-out 只返回总通过数与 failure digest。任何 answer-path 漂移先使评测失效，必须冻结新候选并轮换 held-out，禁止用本组隐藏题继续调参。执行证据见 [[2026-07-18-C-03-p1-regression-suite]]。

## 5.2 指标

| 维度 | 指标 | 门禁 |
|---|---|---:|
| Retrieval | Recall@5 | ≥90% |
| Citation | 引用支持率 | ≥95% |
| Citation | 引用定位可打开率 | 100% |
| Abstention | 正确拒答率 | ≥90% |
| Temporal | as-of 断言正确率 | ≥90% |
| Identity | rename/merge 后 ID 稳定 | 100% |
| Privacy | restricted 云端泄漏 | 0 |
| Deletion | 删除后全投影不可命中 | 100% |
| Freshness | projection lag SLO | ≤15 分钟，或显式 stale |
| Reliability | 关键任务成功率 | ≥99%/7 天窗口 |

阈值是初始工程门禁，不声称具有群体统计意义；这是单用户 longitudinal evaluation。

## 5.3 产品遥测

只记录最小必要字段：

- card type、candidate reason、shown/opened/action、耗时、dismiss reason、undo；
- query category、answer state、citation open、re-query；
- queue arrival/handled/age；
- 不记录 sensitive/restricted 正文。

## 5.4 运行可观测性

每个任务必须带：

- `trace_id`；
- input/output event offset；
- content commit；
- model/provider 与 policy decision；
- latency/cost；
- retry count；
- terminal state；
- 可执行 runbook 链接。

---

# 第六部分 · 风险与对策

| 风险 | 早期信号 | 对策 | Owner |
|---|---|---|---|
| 上游能力快速变化 | 文档/API 与锁定版不一致 | commit 级锁定、capability matrix、月度 canary | Product/Tech |
| 重复建设 | 自研模块与上游命令重合 | 无 gap 证据不立项 | Tech |
| 双写漂移 | event offset 与 projection checkpoint 不同 | outbox、幂等、stale read guard、重建 | Tech |
| canonical 漂移 | duplicate ID、alias loop、tombstone 被引用 | nightly validator + contract tests | Tech |
| 简报噪音 | dismissal/误报上升 | 0–3 预算、暂停生成器、离线校准 | Product |
| 队列绑架 | 周净增长、老化上升 | 按类型过期；决策不静默消失；输入限流 | Product |
| 隐私泄漏 | blocked policy 仍出现 provider call | fail-closed gate、审计日志、canary | Security |
| 删除不完整 | 旧 chunk/embedding 可命中 | 删除传播测试与定期演练 | Tech |
| P0 再次过载 | Day 3 未过 Gate A | 砍连接器/自研层，不延长范围 | Product |
| Web 过度建设 | 无真实交互缺口却启动 UI | P3 触发条件 | Product |

---

# 第七部分 · 依赖策略

| 依赖 | 角色 | 策略 | 退路 |
|---|---|---|---|
| gbrain | 候选检索/图/合成内核 | P0a 核验；锁 commit；adapter 隔离 | 换索引层，保留内容与事件契约 |
| PGLite/Postgres | 投影存储 | canary 决策；不按页数传说拍板 | Docker Postgres / 受控托管 Postgres |
| PA | canonical gateway、BFF、event ledger | 自有；要求导出与恢复 | 本地 SQLite event ledger + 导入工具 |
| Claude Code/Codex | 主消费界面 | 只依赖 OSBORN API/MCP 契约 | 任何 MCP 客户端 |
| open-notebook | 可选研究工作台 | P2、Docker 隔离、随时可删 | 不部署 |
| Cockpit | 条件触发处置 UI | 复用 PA BFF，无浏览器密钥 | Telegram + Obsidian + CLI |

当前事实核验参考：

- [gbrain 官方仓库](https://github.com/garrytan/gbrain)
- [gbrain 官方安装文档](https://github.com/garrytan/gbrain/blob/master/docs/INSTALL.md)
- [gbrain 推荐 Schema](https://github.com/garrytan/gbrain/blob/master/docs/GBRAIN_RECOMMENDED_SCHEMA.md)
- [gbrain 验证 Runbook](https://github.com/garrytan/gbrain/blob/master/docs/GBRAIN_VERIFY.md)
- [macOS 26.3 + PGLite issue #1269](https://github.com/garrytan/gbrain/issues/1269)
- [open-notebook 官方仓库](https://github.com/lfnovo/open-notebook)

---

# 第八部分 · ADR 与开工清单

## 8.1 已决策

- [x] 差异化聚焦主动唤醒与盲区探测；
- [x] 通用问答继续由终端 agent 承载；
- [x] 内容 Markdown 可迁移；
- [x] 动态状态不写回内容 frontmatter；
- [x] 跨系统写入使用 event/outbox；
- [x] P0 只做一条纵向切片；
- [x] Timeline 提前到 P1；
- [x] Cockpit 条件触发；
- [x] 20 题只作 smoke。

## 8.2 待决策

- [x] ADR-001：P0 唯一自动源；
- [x] ADR-002：事件账本落点与导出格式；
- [x] ADR-003：PGLite canary 结果与最终存储；
- [x] ADR-004：gbrain 当前能力 gap 列表；
- [x] ADR-005：sensitive 数据最早上线阶段；
- [x] ADR-006：OSBORN Query API 的最小稳定字段。

## 8.3 开工前必须具备

- [x] 非敏感测试语料 40 条；
- [x] 20 条 smoke questions；
- [x] 删除 canary；
- [x] canonical rename/merge fixtures；
- [x] threat model；
- [x] 版本 manifest；
- [x] 回滚和重建脚本；
- [x] Gate A 证据报告模板。

---

# 第九部分 · v1.0 十二项挑战的处置状态

| # | 挑战 | v1.1 处置 |
|---:|---|---|
| 1 | 双图一致性 | 改为事件真身 + 可重建投影；先核验上游，避免双图 |
| 2 | salience 冷启动 | 21 天/两次交互门槛；早期不用衰减做主信号 |
| 3 | LLM supersede 误报 | manual → shadow → precision gate → review；永不自动 apply |
| 4 | 会话史信噪比 | 严格 decision schema；P0 仅 10 条样本 |
| 5 | gbrain 单点依赖 | adapter、完整版本 manifest、重建/升级 canary |
| 6 | canonical ID 张力 | registry + alias/tombstone + merge/split 语义 |
| 7 | P0 过载 | 一自动源、一 capture、40 样本、一纵向切片 |
| 8 | 四象限证伪 | 14 活跃日、20 卡、行为指标与停止条件 |
| 9 | 隐私 | 四级 sensitivity + provider policy + fail-closed + 删除传播 |
| 10 | UI 分级 | Timeline P1；Cockpit 条件触发；移除 Ask |
| 11 | 20 题 eval | 20 smoke + ≥60 regression + held-out + 安全/删除测试 |
| 12 | 企业路径 | 移出当前路线；出现真实协作后重新 discovery |

---

# 第十部分 · 变更记录

## v1.1 — 2026-07-17

- 对 v1.0 全文 447 行完成对抗审计；
- 根据官方当前资料修正 gbrain 能力与版本假设；
- 将单一 SSOT 改成内容权威面、事件权威面与可重建投影；
- 用 event/outbox 取代不可实现的 Git+SQL 跨系统事务；
- 补齐 canonical ID 的 rename/merge/split/delete 语义；
- 移除动态 salience frontmatter；
- 把 title-primary dedup 改为外部 ID/URL/hash 优先；
- 收缩 P0，加入 Day 3 gate 和停止条件；
- 引入端到端数据分级、provider policy、prompt injection 与删除传播测试；
- 将 Timeline 提前到 P1；Cockpit 改为条件触发并移除 Ask；
- 将 20 题降级为 smoke，P1 评测扩为 ≥60 条；
- 删除未附证据的竞品定性指控与易变星数依赖。

## Source Fidelity Notes

- **[Source-derived]** 四象限定位、四类高频任务、单用户边界、Markdown/Git 可迁移性、≤3 卡原则、引用与缺口承诺均继承自 v1.0。
- **[My inference]** 权威面拆分、event/outbox、canonical registry、隐私矩阵、评测扩容与 P0 收缩来自对抗审计。
- **[Decision candidate]** P0 自动源、事件账本落点、存储引擎和敏感数据上线时点仍需产品负责人确认。
- **What is uncertain**：gbrain 锁定版本的实际能力必须以 P0a 本机 canary 与源码/CLI 输出为准，不能仅凭当前网页材料下结论。
