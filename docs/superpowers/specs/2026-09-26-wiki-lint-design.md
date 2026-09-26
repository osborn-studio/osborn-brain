# Wiki lint 设计（WP-B3） / Wiki lint design

日期：2026-09-26。来源：《实施总纲 2026-09-22》§6.1 WL 问题、§8.4 WP-B3（依赖 B2、A6）、§9 阶段 2「lint 首轮」。常设授权下按默认方案执行。分支 `codex/wp-b3-wiki-lint`（叠在 `codex/wp-b2-wiki-generator` 上，B2 合并后改基到 main）；Alpha 侧 `codex/wp-b3-wl-judge`。

## 目标 / Goal

每月对 vault `wiki/` 做一次 lint：确定性检查（frontmatter、引文字节定位、sources 一致性、断链、孤页、主题页引用回溯）+ 成对 WL 问题（页面断言 × 该公司页生成之后出现的新 Source 片段）→ 修订建议队列与人可读报告。**lint 不改任何页面正文**；唯一允许的页面写入是 frontmatter `last_lint_at`。Jev 调用不在 Brain 发生。

## 非目标 / Non-goals

- 不自动改写断言、不合并修订、不删页。
- Brain 不持有 Jev 凭据、不向 typesafe.ai 发请求；WL 判定由 Alpha 脚本完成，结果以文件交回。
- 不写入 local-console 的 `wiki_revisions` 存储（那是 owner 亲笔修订的域）；建议队列先落文件，接入留给后续。
- 不做 B4（阅读计划/反馈校准）。

## 三段流水 / Pipeline

1. **Brain `wiki-lint` 确定性检查 + 候选对导出**（零模型调用）
   输入：`--vault-root`、`--pack`（B2 同一种 Source 包，必须比页面新）。输出：报告页 + `--pairs-out <file>`（WL 候选对）。
2. **Alpha `judge-wl`**：读候选对文件，对每对问 Jev WL 问题；`--max-cost-usd` 封顶；写 `--out <answers.json>`。真实调用花钱，操作员执行。
3. **Brain `wiki-lint --wl-answers <answers.json>`**：把 ≥ 阈值的「矛盾/被取代」答案变成修订建议，写入报告页与 `--queue-out` 队列文件。

三步都幂等：同样输入再跑一次不产生新增（候选对按 `pair_id` 去重；答案按 `pair_id` 跳过已有；报告页按日期覆盖同一文件只在内容变化时重写）。同日重跑时既有报告里操作员已勾选的框按建议键带入新报告；已复核但本期不再出现的建议整块归档到「既往已复核（本期未再出现）」小节，不删除；重跑未带 `--wl-answers` 时保留旧报告的「修订建议」节而不清空。接受率统计包含当日既有报告。

## 确定性检查 / Deterministic checks

对 `wiki/entities/*.md`、`wiki/themes/*.md`（以及存在的 concepts/comparisons/queries）：

| code | 含义 |
|---|---|
| `frontmatter_invalid` | `validateWikiFrontmatter` 不通过 |
| `no_sources` | 生成页（`generated_by` 以 `brain-wiki-generator/` 开头）的 `sources` 为空 |
| `citation_unresolved` | 正文任何位置的引用（含独立成行的）无法在包中定位（源缺失、版本缺失、区间越界或切断字符） |
| `citation_source_changed` | 引用能定位，但该 Source 在包里已有更新版本（`source_version` 更大）——提示证据可能过期 |
| `sources_mismatch` | frontmatter `sources` 与正文引用集合不一致 |
| `broken_link` | 双方括号 wikilink 的目标不在 `wiki/` 内 |
| `orphan_page` | 公司页的 `entity_id` 不在包的公司表中，或综合页（含生成的主题页）没有任何来自其它页面或 index.md 的入链；自链不算；lint 报告页不检查 |
| `theme_citation_unbacked` | 主题页引用了没有任何公司页引用的 Source（违反 SCHEMA 的综合页规则） |
| `stale_page` | `generated_at` 之后该公司新增 Source ≥ 1 且页面未重生成（供操作员决定是否重跑 B2） |

报告每条：`code`、页面路径、位置（引用字串或链接文本）、说明。

## WL 候选对 / WL candidate pairs

- 只对公司页；对每条断言（带引用的正文行），候选新 Source = 包中绑定该 `entity_id`、`available_at > 页面 generated_at`、且未被该页引用的 Source；按 `available_at` 取最新 **5** 条（`--max-new-sources`）。
- 每对一条：`pair_id = sha256(page path | assertion index | assertion text | source_id@version | sha256(candidate.text) | sha256(候选 title+available_at) | 规范 JSON(cited_snippets))`——判定所见的全部证据都进身份，引用改动即新对，旧答案自然失配（计入 `unknown_pair`）；携带 `assertion_text`、`cited_snippets[]`（由引用解析出的原文字节）、`candidate: {source_id, source_version, title, available_at, text（≤ 8 000 字符，从头截断）}`、`entity_id`、`page`。
- 候选对文件最多 5 000 对（schema 上限）：超出部分按确定顺序从尾部截掉，`truncated` 字段与 CLI 输出 `pairs_truncated` 报告数量。
- 候选对文件 schema `config/wiki-wl-pairs.schema.json`（`brain-wiki-wl-pairs/1.0`）；答案文件 schema `config/wiki-wl-answers.schema.json`（`alpha-wiki-wl-answers/1.0`，每条：`pair_id`、`selected ∈ {contradicts, superseded, consistent, unrelated} | null`、`confidence`、`distribution`、`abstained`、`backend_model`、`cost_micros`）。
- 包只含 public Source（B2 加载器再校验），所以候选对文件天然只含公开材料；Alpha 侧再按 id 回查 `permission='public'`，任何一条不满足则整份拒绝。

## 修订建议 / Revision suggestions

- 阈值：`confidence ≥ 0.6`（§6.1 WL）且 `selected ∈ {contradicts, superseded}` → 一条建议；`consistent`/`unrelated`/弃权不产生建议但计入统计。
- 建议内容：页面、断言原文、新 Source 引用 `source_id@version`（供人核对，不自动生成新断言）、WL 结论与置信度、`pair_id`。
- 队列文件（`--queue-out`，`brain-wiki-revision-queue/1.0`）：每条为 WikiRevision 兼容形状 `{idempotency_key: pair_id, question: "WL", text: 建议说明, source_version_ids: [id@version], claim_references: [{kind:"source_span", source_id, source_version, start, end, quote}], change_reason, dispute_scope: page}`，`status: "proposed"`。
- 报告页 `wiki/queries/lint-<YYYY-MM-DD>.md`（问题页，`page_id: lint_<YYYY-MM-DD>`，`generated_by: brain-wiki-lint/1.0`，`sources` = 涉及的 `id@version`）：三节「检查结果」「修订建议」「统计」；每条建议一行任务框 `- [ ] 接受 | - [ ] 误报`，操作员勾选。
- **接受率/误报率**：下次 lint 解析既往 `lint-*.md` 中已勾选的框，统计 `accepted / (accepted + false_positive)` 与 `false_positive / total`，写入本期「统计」节。零自动改写。

## 写入边界 / Writes

- 新建/覆盖仅限 `wiki/queries/lint-<date>.md`；更新各被检查页面的 `last_lint_at`（只改这一字段，保留文件原有换行风格 LF/CRLF，正文字节不动；页面损坏到无法解析 frontmatter 时不改）。引用片段超过 4 000 字符时截断导出，`end` 按导出字节重新计算。每次写入追加 `log.md`：`lint <path>` / `lint-report <path>`。
- 写入前复用 B2 的目录链校验（`assertOwnedPath` 抽到 `src/wiki/fs.ts`）。
- 操作员输出文件（`--pairs-out`、`--queue-out`）必须是 vault 之外的 `.json` 路径（按 realpath 判断，符号链接父目录也不能落回 vault），在任何写入之前校验，违反 → `invalid_output_path`。
- `last_lint_at` 只在它是单行标量（`null`/引号字符串/时间）时改写；块标量等形式不动并计入 `last_lint_skipped`。链接解析的目标清单包含 lint 报告页，报告页本身不参与内容检查。
- `--dry-run` 只读：不写报告、不改 `last_lint_at`、不追加日志，只输出 JSON。

## CLI / CLI

`bun run scripts/wiki-lint.ts --vault-root <abs> --pack <abs.json> [--pairs-out <abs>] [--wl-answers <abs>] [--queue-out <abs>] [--max-new-sources N] [--today YYYY-MM-DD] [--dry-run]`

输出单行 JSON：`{report, findings: {code: n}, pairs, suggestions, stats: {pages, assertions, acceptance_rate, false_positive_rate}}`；错误 `{error:{code}}`，退出码 2（参数）/ 1（其他）；有 `frontmatter_invalid`/`citation_unresolved` 等结构性发现时退出码仍为 0（报告即结果），只有无法完成检查才非 0。

## Alpha 侧 / Alpha side（`docs/superpowers/specs/2026-09-26-wl-judge-design.md`）

- `src/lib/research/wiki/wl.ts`：`WL_QUESTION`（Choice，四选项与 criteria），`buildWlRequest(pair)`（System One：state = 断言 + 已引片段 + 新片段，questions = {WL}），`parseWlAnswer`，阈值 0.6；`judgeWlPairs({pairs, fetch, apiKey, maxCostUsd, existing})` 纯逻辑：跳过已有 `pair_id`，按 `estimateTokens × 45 micros/1k` 预估并累计实际 usage，超预算停止并标记 `budget_exhausted`。
- `scripts/wiki/judge-wl.ts --pairs <abs> --out <abs> [--max-cost-usd X] [--dry-run]`：`TYPESAFE_API_KEY` 缺失 → 退出 1 且不写；回查每个 `source_id` 在库中 `permission='public'`（service ctx），否则拒绝整份。
- 测试：请求构造、答案解析、预算停止、幂等、非 public 拒绝；全部用假 fetch。

## 测试 / Tests（Brain）

- 检查器：对合成 vault（用 B2 生成器 + 假 provider 建出）逐个制造缺陷并断言 code；无缺陷 → 零发现。
- 候选对：时间过滤、已引排除、上限、`pair_id` 稳定、二次运行零新增。
- 建议：阈值、选项映射、队列形状、报告页 frontmatter 通过校验、勾选统计。
- 写入：只动 `last_lint_at` 与报告；dry-run 零写入；符号链接拒绝。

## 验收 / Acceptance

- 合成 vault 上：每类 code 至少一个用例；候选对与答案往返得到建议；重复运行零新增；`bun run verify` 通过。
- 真实首轮（操作员）：报告页出现在 Obsidian，发现数/建议数/成本记录在报告「统计」节；页面正文零改动。
