# 阅读分诊设计（WP-B4） / Reading triage design

日期：2026-09-26。来源：《实施总纲 2026-09-22》§5.8 反馈事件、§8.4 WP-B4「阅读分诊（有标签后）」、§9 阶段 2、§11 数据边界。常设授权下按默认方案执行。分支 `codex/wp-b4-reading-triage`（Brain）与 `codex/wp-b4-triage-judge`（Alpha）。

## 目标 / Goal

1. **§5.8 反馈事件视图**：把 PA 送来的阅读/价值事件与本地阅读计划标签统一投影成一张只读的反馈事件表（`item_id, event_type, phase, reason, source_channel, occurred_at`），可导出。
2. **Jev 影子分诊**：对一份阅读计划的候选收件，按 Alpha 当前活跃 thesis 问三问（相关 / 反证 / 新颖），与 `local-reading-v2` 的选择和操作员读前/读后标签对照，输出交集 / 漏选报表（每个比例都带分母）。
3. 20 篇真实读前/读后标签是**运行门槛**，不是构建门槛：本包交付基础设施与合成测试；真实运行是操作员步骤。

## 非目标 / Non-goals

- 不改 `local-reading-v2` 排序；不自动改标签；不写入 PA。
- Brain 不持 Jev 凭据；Jev 调用在 Alpha（同 B3 模式：文件交换）。
- 不新增持久表：反馈事件是对既有事件（PA bridge `feedback_event` 记录 + 本地 `reading_feedback_saved` 事件）的投影。

## §5.8 反馈事件视图 / Feedback events

`src/reading/feedback-events.ts`：`projectFeedbackEvents({bridgeEvents, localFeedback, plans})` → 行：

| 字段 | 取值 |
|---|---|
| `item_id` | PA canonical id（`brain_canonical_id` / 候选 `canonical_id`），否则 `sha256:<version_id>` 过渡键 |
| `event_type` | `read / unread / star / unstar / archive / unarchive / worth_reading / defer / irrelevant / owner_judgment` |
| `phase` | `pre_read / post_read / null` |
| `reason` | 事件自带 reason，无则 `""` |
| `source_channel` | `pa_reader` 或 `brain_local` |
| `occurred_at` | 事件时间（ISO） |

PA 映射：`knowledge.read→read`、`knowledge.unread→unread`、`knowledge.starred→star`、`knowledge.unstarred→unstar`、`knowledge.archived→archive`、`knowledge.unarchived→unarchive`、`reading.value.worth_reading→worth_reading`、`reading.value.defer→defer`、`reading.value.not_relevant→irrelevant`、`reading.value.changed_view / action_taken→owner_judgment`；PA `phase` `before_reading→pre_read`、`after_reading→post_read`。`source.withdrawn / scope.revoked / rights.changed` 不是阅读反馈，不进视图。本地 `ReadingFeedback`：`decision` 同名映射（`not_relevant→irrelevant`），`stage` 同上。排序 `occurred_at, item_id, event_type`；同一 `(item_id, event_type, phase, occurred_at, source_channel)` 去重。CLI `brain-feedback-events --runtime-root <abs> --out <abs.jsonl>`（只读运行时库；输出在运行时目录之外）。

## 分诊导出 / Triage export（Brain → Alpha）

`brain-reading-triage export --plan <plan_id|latest> --policy <abs.json> --out <abs.json>`：对计划中 `version_id` 非空的候选，导出 `brain-reading-triage-items/1.0`：`{schema_name, schema_version, generated_at, plan_id, policy_version, question, items:[{item_id, version_id, title, source_url, text(≤24 000 字符), body_sha256, local:{selected, disposition, semantic_conclusion}}]}`。

**外发边界（§11）**：只导出内容策略允许云端处理的条目——`sensitivity: public` 且 `provider_policy: cloud_allowed`（由运行时 `ContentPolicy` 判定；PA 来源另需 `rights.external_processing !== 'deny'`）。其它条目写进 `excluded:[{item_id, reason}]`，只参加本地对照。任何 `restricted/blocked` 条目连标题都不导出。

内容策略由操作者显式提供：`--policy` 指向 `{rules:[{source_key_prefix, sensitivity, provider_policy}]}`，每条规则须通过运行时 `validateContentPolicy`（否则 `policy_invalid`），按最长匹配前缀命中。没有 `--policy` 或来源未被任何规则覆盖时，条目以 `policy_unknown` 排除：未知授权一律不出机。

**只读运行时**：两个 CLI 以 `readonly: true` 打开 `brain.sqlite`（不建库、不改权限、不迁移、不建索引）；运行时缺失返回 `runtime_unavailable`。输出路径按 realpath 判定在运行时根之外，拒绝符号链接目的地；已存在的目标文件只有在可识别为本工具产物时才覆盖（导出 JSON 须含 `"schema_name":"brain-reading-triage-items"`，JSONL 须为空或每行都是事件行），否则 `output_conflict`。反馈事件视图读取计划的全部 `reading_feedback_saved` 记录（含被覆盖的旧标签），对照报告仍用每版本每阶段的最新标签。 PA 事件的身份先经桥接 `mapping` 记录（`source_ref` → 本地版本/规范 ID）解析，映射（及其指向的计划候选）的 ID 优先，信封自带的 `brain_canonical_id` 仅作未映射事件的回退；只有解析到计划候选的事件才进入该计划的视图。 映射键包含 owner_scope，跨所有者的同名 source/version 不会串接。`compare` 除校验 `items_hash` 外，还要求每条答案的 `item_id` 属于导出的 `items` 且不重复（否则 `answers_membership`）。`source_url` 超过 4 000 字符时导出为 null（不截断成错误 URL）。计划未校验正文哈希（`body_sha256` 为空）的候选以 `no_body_hash` 排除，绝不导出空哈希。

## Jev 影子三问 / Alpha judge

Alpha `scripts/reading/judge-triage.ts --items <abs> --out <abs> [--max-cost-usd X] [--dry-run]`：读取条目文件，取 ACTIVE/WATCH/AT_RISK thesis，对每条目一次 System One 请求，问题（`triage/1.0`，每 thesis 三个 Noul）：

| id | 问题 | 阈值 |
|---|---|---|
| TR1 相关 | 这份材料是否与该 thesis 的支柱、观察指标或失效条件相关 | > 0.6 相关；0.4–0.6 弃权 |
| TR2 反证 | 这份材料是否包含削弱该 thesis 或触发其失效条件的事实 | > 0.6 反证 |
| TR3 新颖 | 相对 thesis 已记录的支柱与催化剂，材料是否含新增事实 | > 0.5 新颖 |

答案文件 `alpha-reading-triage-answers/1.0`：每条目 `{item_id, verdicts:[{thesis_id, relevant, counter, novel, p_relevant, p_counter, p_novel}], triage: 'read' | 'skip' | 'abstain', cost_micros}`；条目级 `triage = read` 当任一 thesis 相关且（反证或新颖），`abstain` 当所有相关问题弃权。预算、幂等（按 `item_id` 跳过）、传输失败不入答案（可重试）、成本预留——沿用 judge-wl。

## 对照报表 / Comparison report（Brain）

`brain-reading-triage compare --plan <id> --answers <abs> --out <abs.json>`：对每个阶段（读前 / 读后）与整体，给出：

- 三个集合：`local_selected`（local-reading-v2 选中）、`jev_read`（影子分诊 read）、`owner_worth`（标签 worth_reading）；每两两交集与差集计数。
- 漏选：`owner_worth − local_selected`、`owner_worth − jev_read`，分母 = `|owner_worth|`。
- 误选：`local_selected − owner_worth` 与 `jev_read − owner_worth`，分母 = 各自集合大小（只计有标签的条目）。
- 弃权率、被策略排除数、无标签数；全部比例带 `k/n`。
- 输出 JSON + Markdown（表格）；不写 vault、不改计划或标签。

## 测试 / Tests

- 投影：每种 PA 事件与本地事件的映射、phase、`item_id` 过渡键、去重与排序、非阅读事件被排除。
- 导出：策略过滤（public/cloud_allowed 进、其它进 `excluded`、restricted 不含标题）、文本截断、schema 校验、幂等字节一致。
- 对照：交集/漏选/误选与分母、弃权、无标签；Markdown 形状。
- Alpha：请求构造（每 thesis 三问）、答案解析与条目级分诊、预算与幂等、活跃 thesis 过滤；假 fetch。

## 验收 / Acceptance

- 合成数据上三段流水往返成功；`bun run verify` / `npm test` 通过。
- 真实首轮（操作员，有 20 篇标签后）：报表中交集/漏选带分母；Jev 只见到策略允许的条目。
