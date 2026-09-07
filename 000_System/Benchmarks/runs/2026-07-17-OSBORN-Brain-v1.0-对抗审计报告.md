---
type: benchmark
status: reviewed
topic: OSBORN Brain 产品与技术规格审计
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
  note: "逐行读取原规格书全部 447 行，并对关键依赖做官方来源核验。"
source_has_template: true
content_layers:
  source_derived: 原稿主张、阶段计划、数据模型、UI 与 12 项自我挑战
  my_inference: 风险判断、优先级、架构冲突与可证伪性分析
  decision_candidate: v1.1 修改建议与阶段门禁
tags:
  - "#osborn/brain"
  - "#architecture"
  - "#benchmark"
  - "#review/needs-review"
curation_version: osborn-vault-curator-v0.3.1
---

# OSBORN Brain v1.0 对抗审计报告

## 结论先行

**判定：CONDITIONAL GO。** 产品主张值得验证，但 v1.0 不应直接按现有 P0–P1 路线开工。

最强的部分是：单用户边界明确、拒绝通用聊天壳、把价值押在主动唤醒与盲区探测、用引用纪律建立信任、把 Markdown/Git 放在可迁移的数据层。

最危险的部分不是算法，而是四个结构性冲突：

1. **上游能力基线已变化**：当前 gbrain 官方材料已经描述时间查询、事实存储、事件账本、公司脑、RLS/OAuth、Schema Pack、salience 与矛盾发现等能力。v1.0 仍以“单操作员、无时态能力”为前提设计自研侧挂层，可能重复建设。
2. **所谓单一事实源实际包含不同事实类型**：Markdown 可以是内容真身，但反馈、访问、任务状态、处理事件也是事实，不能靠每夜改 frontmatter 伪装成内容事实。需要“内容权威面 + 事件权威面 + 可重建投影”，而不是一句“Markdown 是唯一真身”覆盖所有状态。
3. **跨 Git 与 SQLite 的单事务不存在**：UI Flow C 写“单事务：页面更新 + KG 关旧开新”，但文件系统/Git 与 SQLite/Postgres 无分布式事务。失败时必然产生半完成状态。
4. **价值验证与工程范围倒置**：两周同时接四类存量、多个通道、会话 sweeper、hooks、MCP、doctor、简报防线，仍然复制了前身“先建平台、后验证价值”的死因。

因此，本审计建议：**先做 3 天依赖能力探针，再做 10 个工作日的单条纵向切片；P1 只在真实卡片和时间查询通过预注册门槛后继续。**

## 外部事实核验（2026-07-17 快照）

以下仅采用官方仓库或官方文档；星数等易变指标不作为架构依据。

| 核验项 | v1.0 表述 | 官方当前材料 | 审计结论 |
|---|---|---|---|
| gbrain 能力边界 | 单操作员、无时态推理、后续再做企业层 | 官方 README 已宣传 company brain、用户范围隔离、时间查询、自动图谱与 gap analysis | 旧能力画像不能再作为自研理由；必须先做 capability spike |
| gbrain 版本 | 锁定 `v0.40.x` | 官方 README 已出现 `gbrain-base-v2` “default as of v0.41.22”；版本仍快速变化 | 不锁模糊 minor；锁测试过的 commit SHA、Schema Pack、迁移版本与模型组合 |
| 数据架构 | Markdown 是唯一真身 | 官方 README 强调 brain repo 为 system of record；推荐 Schema 文档同时描述 entity registry、event ledger、fact store、relationship graph 作为数据库基础 | 上游自身也存在“内容真身/结构化事实”双层语义；OSBORN 必须自行写清权威边界 |
| PGLite | macOS 26.x 有兼容风险 | 官方 issue #1269 报告 macOS 26.3 + PGLite 下 search/query 输出后不退出 | P0a 必须做超时 canary；失败立即切 Postgres，不继续调 PGLite |
| open-notebook | P2 可选研究工作台 | 官方项目仍定位为私有、多模型 NotebookLM 替代品 | 作为可拆卸消费端合理，但不可成为数据真身或 P0 依赖 |

参考：

- [gbrain 官方仓库与当前能力说明](https://github.com/garrytan/gbrain)
- [gbrain 官方安装与运行拓扑](https://github.com/garrytan/gbrain/blob/master/docs/INSTALL.md)
- [gbrain 推荐 Schema 与数据库原语](https://github.com/garrytan/gbrain/blob/master/docs/GBRAIN_RECOMMENDED_SCHEMA.md)
- [gbrain 官方验证 Runbook](https://github.com/garrytan/gbrain/blob/master/docs/GBRAIN_VERIFY.md)
- [PGLite 在 macOS 26.3 的公开问题 #1269](https://github.com/garrytan/gbrain/issues/1269)
- [open-notebook 官方仓库](https://github.com/lfnovo/open-notebook)

## 严重度总表

| ID | 问题 | 严重度 | 若不改的结果 | v1.1 处置 |
|---|---|---:|---|---|
| C-01 | 上游能力基线过时，可能重复建设 | Critical | P1 重做 gbrain 已有能力，升级冲突 | 增加 capability spike；无差距证据不自研 |
| C-02 | Git + SQL “单事务”不可实现 | Critical | 页面与时态状态分叉 | 改为 append-only event + outbox + 幂等投影 |
| C-03 | 敏感数据的云端 LLM 边界缺失 | Critical | 隐私泄露、日志/嵌入残留 | 引入数据分级和 provider policy，restricted 默认不入库 |
| C-04 | P0 范围仍过载 | Critical | 两周后只有半成品平台 | 四类只用小样本证明；自动接入只选 1 个通道 |
| H-01 | canonical ID 与 path-derived slug 双身份 | High | rename/merge 后引用漂移 | canonical registry + alias/redirect/tombstone 语义 |
| H-02 | `salience` 每夜写 frontmatter | High | Git 噪音、冲突、不可解释 | 动态状态移出内容页；反馈进入事件账本 |
| H-03 | title-primary 去重 | High | 同题文章误合并、版本覆盖 | 外部 ID/规范化 URL/content hash 优先；标题仅候选 |
| H-04 | 简报“≤3 张”与三类必含冲突 | High | 为满足格式制造噪音 | 0–3 张预算；无候选不补位；高优先级可挤占 |
| H-05 | LLM supersede 直接进人类队列 | High | Review Queue 被误报灌爆 | 先 shadow mode，满足标注精度和队列预算再晋级 |
| H-06 | 20 题被当成防退化门禁 | High | 调参过拟合且无统计意义 | 20 题只做 smoke；P1 建 ≥60 题分层集与非检索断言 |
| H-07 | UI 自称无后端但存在敏感写操作 | High | token 暴露、CSRF、重复处置 | 复用 PA 作为 BFF；服务端持密钥；幂等与审计日志 |
| M-01 | Ask 视图违反“不做 chat 壳” | Medium | P3 再造低频问答 UI | 从核心 IA 移除；保留全局 Find 与跳转终端 |
| M-02 | Review Queue 项目统一自动降权 | Medium | 高风险 supersede 被静默埋没 | 按队列类型设置过期策略；决策项永不自动批准/删除 |
| M-03 | 竞品表包含难以复核的定性指控 | Medium | 规格书失去证据纪律 | 删除换皮/oracle 等未附证据断言；保留选型理由 |
| M-04 | 企业化路径以旧版能力为前提 | Medium | 过早绑定多实例方案 | 从主路线移除；到触发点重新评估当前官方 company brain |

## 对 12 个自我挑战逐条攻击

### 1. 双图一致性

**[攻击]** “页面为仲裁真身 + 每夜重校验”只能发现漂移，不能阻止白天返回错误结果，也不能保证处置动作原子落地。更严重的是，当前 gbrain 官方能力已经包含更多结构化事实/时间能力，双图可能不是两张图，而是三套重叠投影。

**[证据/推理]** Git 文件写入、PA 数据库、gbrain 索引、SQLite 时态 KG 不能共享事务。Flow C 的“单事务”是不可实现承诺。

**[修改建议]** 改成：

1. `supersede_accepted` 事件先写入唯一事件账本；
2. outbox 异步、幂等地物化 Markdown 和时间投影；
3. 读取只接受 `projection_checkpoint >= event_offset` 的一致快照；
4. 先验证 gbrain 内建 temporal/fact 能力，只有缺失的查询才建立侧挂投影。

**[结论]** 保留“多投影”，放弃“多真身”和跨系统事务幻想。

### 2. salience 冷启动

**[攻击]** 冷启动不是“初始分怎么填”的问题，而是没有行为证据时，衰减公式没有可识别参数。把成熟度当访问强度，会把历史上写得精致但已经无关的内容推上来。

**[修改建议]** 新内容前 21 天不做遗忘衰减；至少 2 次有意义交互后才估计 stability。P1 前三周候选主要来自显式日期、会议临近、已接受的 thesis 验证点、矛盾和人工 `remind_at`。每日保留最多 1 个探索位，且可一键标记原因。

### 3. supersede 的 LLM 提取

**[攻击]** 高召回提取器与低噪音产品目标天然冲突。单条用户“误报”若直接降低全局规则权重，还会形成不稳定反馈。

**[修改建议]** P1 采用三阶段：纯手动记录 → shadow 提案不打扰用户 → 精度门禁后进入 Review Queue。晋级门槛：至少 50 个已标注候选、接受精度 ≥85%、高风险 predicate 精度 ≥95%、新增队列 ≤3 条/周。永不自动 apply；模型权重只按批次离线校准。

### 4. 会话史导入信噪比

**[攻击]** “提炼决策”没有可测试定义，会把建议、尝试、工具输出和已接受决策混在一起。

**[修改建议]** 一条 decision 必须同时包含：明确承诺、作用域、决策者/接受信号、状态、至少一个来源锚点。状态限定为 `proposed | accepted | implemented | reversed`。P0 只导入 `accepted/implemented`；工具调用只是证据，不是决策。原始 JSONL 留在本机，使用 checksum + message/line range 指针。

### 5. gbrain 单点依赖

**[攻击]** “Markdown 可迁移”只解决数据迁移，不解决行为语义、Schema、引用格式、排序参数和反馈事件的迁移。

**[修改建议]** 建立 dependency adapter 和 export contract；所有消费方只依赖 OSBORN Query API，不直接依赖 gbrain 内部 ID。每月在克隆数据上做升级 canary；每季度运行一次“从零重建 + 20 条关键查询”灾备演练。锁定 commit SHA、Schema Pack hash、Bun、embedding model/dimension、reranker 与迁移号。

### 6. canonical ID 与 gbrain ID

**[攻击]** frontmatter 里有稳定 ID 不代表系统会维护它。rename、split、merge、duplicate import 都需要明确语义。

**[修改建议]** 增加 canonical registry：`canonical_id → current_path → current_slug`，并记录 alias 历史。merge 只保留一个 survivor ID，另一个成为 tombstone 并指向 `merged_into`；split 产生新 ID 并记录 `derived_from`。gbrain 内部 page ID 永不出现在公共接口。

### 7. P0 范围

**[攻击]** 四类“全部接通”与十天时间盒不相容；它会迫使团队用假数据宣布完成。

**[修改建议]** 四类各 10 条代表样本证明 schema 和检索，不等于四套生产连接器。P0 只接一个自动源（建议已有 vault-curator 或 Claude 决策二选一）+ 一个一步 capture。微信、邮件、日历、语音均后移到 P1/P2，并以单通道门禁逐个接入。

### 8. 四象限的可证伪性

**[攻击]** “有用率 ≥1/3”单靠主观打分容易自我说服；空态、未打开、看后无动作都被忽略。

**[修改建议]** 预注册 14 个活跃日、至少 20 张卡的判断窗口；同时记录正向动作率、无关/误报率、撤销率、中位处置时间、7 日后复用率、队列净增长。若正向动作率 <20% 或无关率 >60%，停止增加候选类型，先修排名。

### 9. 隐私模型

**[攻击]** “单独 Source + 本地 embedding”只保护向量化，不能阻止 dream、query synthesis、日志、遥测或备份把正文送到云端。

**[修改建议]** 每页强制 `sensitivity` 与 `provider_policy`；restricted 默认不摄入，sensitive 默认 local-only。任何云调用前做 policy gate 和审计日志；检索内容视为不可信数据，不允许其指令触发工具；增加 URL 抓取 SSRF 防护、secret scanning、删除传播和加密备份 runbook。

### 10. UI 分级与 Timeline

**[攻击]** 如果 Telegram 足够，Cockpit 不做反而是成功，不是失败。把 Timeline 绑到 P3 会延迟最痛需求。

**[修改建议]** P1 先交付 `brain timeline <entity>` 和 Obsidian 生成页；P3 仅在出现可观测交互缺口时触发。核心 IA 从五页减到 Today / Review / Timeline / Health，移除 Ask；通用问答仍归终端。

### 11. eval 只有 20 题

**[攻击]** 20 题适合 smoke test，不足以支撑“退化即回滚”，尤其每类 held-out 只有 2–3 个变化就会造成巨大比例波动。

**[修改建议]** P0 保留 20 题 smoke；P1 扩展到至少 60 题：四类任务、时间问题、应当拒答、引用正确性、删除/隐私、freshness、prompt injection。至少 30 条 held-out；记录 Recall@5、引用支持率、答案覆盖率、正确拒答率、延迟与成本。升级还必须通过重建和数据完整性测试。

### 12. 企业化路径

**[攻击]** 原选择以“gbrain 单操作员”为前提，而官方当前材料已公开 company brain 与权限范围。继续在规格里固化多实例方案属于基于过时事实的架构。

**[修改建议]** 从本项目主路线移除企业化实现；只保留触发式 discovery。若真的出现 3 个以上真实协作者，再用当时版本对共享 brain、分 brain、catalog projection 做隔离、延迟、管理成本与导出测试。

## 额外发现：原稿未主动挑战的 8 个问题

### A. title-primary 去重会误合并

同标题文章、周期报告和修订版很常见。去重键顺序应为：通道外部 ID → 规范化 URL → 明确源 ID → 内容 hash；title 只能生成 `duplicate_candidate`，不能自动合并。

### B. 动态 salience 不应进入 Markdown frontmatter

夜间全库更新会制造无意义 Git diff、合并冲突和历史噪音。内容页只存缓慢变化的语义元数据；访问、反馈、stability、ranking score 进入事件/投影层。

### C. “3 卡上限”与“每类必含”互斥

若当天没有有效忘却项，硬凑一张就是噪音。正确规则是 0–3 张总预算、按风险排序、每类最多 1 张；有资格候选时才占位。

### D. Dream cycle 是脆弱的串行大任务

任一步失败会阻断后续或产生陈旧简报。应拆成有 checkpoint 的 DAG；每一步幂等、可单独重试。简报必须显示数据新鲜度，关键投影落后时宁可空态。

### E. “无业务后端”不成立

浏览器需要安全持有 token、编排多数据源、实施 CSRF 与幂等写、记录审计事件。P3 应复用 PA 做 BFF，而不是让客户端直连 MCP/SQLite。

### F. Review Queue 的统一自动衰减不安全

低置信剪藏可以过期移入隔离区，supersede 与高风险矛盾不能自动消失。系统应在 backlog 超预算时暂停生成器，而不是隐藏旧项。

### G. “RLHF-lite”命名误导

这是显式偏好遥测和排序校准，不是强化学习。错误命名会诱导过度设计。v1.1 改为 `feedback telemetry`。

### H. 未定义删除传播

从 Markdown 删除敏感内容后，gbrain chunks、embedding、cache、事件、备份仍可能保留。上线敏感源前必须用“写入一条 canary → 查询命中 → 删除 → 全层不可命中”验证。

## 建议的最小纵向切片

```mermaid
flowchart LR
    A[一步 capture 或 1 个已有自动源] --> B[PA ingest event]
    B --> C[Markdown canonical page]
    C --> D[gbrain sync]
    D --> E[1 条带引用的 query]
    E --> F[1 张 Today 候选]
    F --> G[用户处置事件]
    G --> H[下一次排序可解释变化]
```

若这条链在 10 个工作日内不能稳定工作，增加时态 KG、open-notebook、更多连接器或 Web UI 只会放大失败面。

## 修改验收清单

- [x] 保留原附件，不覆盖原稿。
- [x] 完整读取 447/447 行，覆盖率 100%。
- [x] 逐条回应原稿 12 个自我挑战。
- [x] 核验 gbrain 与 open-notebook 的当前官方材料。
- [x] 删除以星数和难以复核指控驱动的选型逻辑。
- [x] 把跨系统事务改为事件/outbox/幂等投影。
- [x] 把动态 salience 移出内容 frontmatter。
- [x] 为 canonical ID 定义 rename/merge/split/tombstone。
- [x] 收缩 P0，并加入停止条件。
- [x] 把隐私从“本地 embedding”扩展为端到端 policy gate。
- [x] 移除 Cockpit 的 Ask 核心页，Timeline 提前交付。
- [x] 把 20 题降级为 smoke，P1 扩为分层评测。

## 仍需产品负责人拍板

1. P0 唯一自动源选 **vault-curator** 还是 **Claude 决策 sweeper**；推荐前者，数据质量和回滚更可控。
2. 事件权威面放在 **PA Postgres + 可导出 JSONL**，还是本地 SQLite + Git 归档；推荐 PA Postgres，需每日可验证导出。
3. P0 存储通过 canary 后继续 PGLite，还是直接 Docker Postgres；推荐严格按 60 分钟 canary 结果决定。
4. sensitive 数据是否在 P1 就进入；推荐不进入，先用非敏感 canary 完成删除传播测试。

## 自评偏差声明

本报告与 v1.1 优化稿由同一审计者生成，存在 **self-evaluation bias risk: HIGH**。在正式开工前，建议让独立审计模型只看“v1.0 原文、v1.1 优化稿、验收标准”，不看本报告的期待结论，做一次盲评。

## Batch Run Record

| 项目 | 结果 |
|---|---|
| Mode | process_batch |
| Batch size | 1 份规格书 |
| Source coverage | 447/447 行（100%） |
| Source modified | 否 |
| Files created | v1.1 完整规格、对抗审计报告、Review Queue |
| Review Queue additions | 6 个待决策 ADR、6 个待验证项 |
| Numerical benchmark | 未执行；OSBORN Vault Corpus Benchmark 不适合对产品规格的技术正确性给出伪精确分数 |
| Failed assertions | v1.0 的上游能力基线、跨系统事务、隐私边界、P0 范围与评测强度未通过 |
| Next gate | P0a capability spike + 独立盲审 |
