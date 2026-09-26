# Wiki 页面生成器设计（WP-B2） / Wiki page generator design

日期：2026-09-26。来源：《实施总纲 2026-09-22》§5.9、§8.4 WP-B2（依赖 B1、A1、A2）。常设授权下按默认方案执行；本文记录默认决定。跨仓：Alpha 出 Source 包（`codex/wp-b2-wiki-source-pack`），Brain 出生成器（`codex/wp-b2-wiki-generator`）。

## 目标 / Goal

从 Alpha 的公开 Source 与首批实体表生成/更新 Obsidian `wiki/` 中的公司页与「金融证券 AI 应用」主题页。每条断言以 `^[source:<id>@<version>#<start>-<end>]` 结尾并可解析回 Source 正文字节区间；生成模型为 Brain 现有 provider（Claude CLI 或 DeepSeek）；变更只追加 `log.md`；不改任何 raw；同一输入重复运行零次模型调用。

## 非目标 / Non-goals

- 不做 lint、不生成修订建议（WP-B3）。不生成概念页、对比页、问题页。
- 不直接连 Alpha 数据库：Brain 只消费一个显式文件（Source 包）。
- 不引入新的 provider 类型或新的 `ProviderOperation`；复用 `synthesize`。
- 不改 `wiki/index.md`、`SCHEMA.md`，不写 `wiki/` 之外任何路径。
- 不改 B1 契约；新增 frontmatter 字段只做加法。

## 输入：Alpha Wiki Source 包 / Source pack

Alpha 侧新增 `scripts/wiki/export-source-pack.ts --out <file>`（`RESEARCH_OWNER_USER_ID` + service ctx，仅本地/开发库），纯函数 `packFromRows(entityKeys, sources, meta)` 在 `src/lib/research/wiki/source-pack.ts`。

规则：
- 公司 = `research_entity_keys.in_scope = true` 的全部实体（首批表现为 21 家；总纲写 12–15 家，实体表已由 A2 确认扩为 21，生成器对每家有材料的公司出页）。
- Source = `research_source_documents` 中 `permission = 'public'`、非 S4 受控副本（`metadata.s4_controlled_copy !== true`）、`entity_ids` 与在范围实体有交集的行。`private`/`licensed` 一律不进包；NOTE/MANUAL（用户自己的材料）无论 permission 都不进包，Brain 加载时再次拒绝。
- 每条 Source 携带：`id`、`source_version`、`source_type`、`origin_type`、`title`、`url`、`author`、`published_at`、`event_time`、`available_at`、`market`、`trust_level`、`entity_ids`（只保留在范围实体）、`cluster_id`、`cluster_first`、`content_hash`、`raw_text`。
- 排序确定：公司按 `entity_id`，Source 按 `available_at, id`。`pack_hash` = 对除自身外的规范 JSON 取 sha256。

包结构（JSON Schema 在 Brain 仓 `config/alpha-wiki-source-pack.schema.json`，draft-07，全部对象 `additionalProperties: false`）：

```json
{
  "schema_name": "alpha-wiki-source-pack",
  "schema_version": "1.0",
  "generated_at": "2026-09-26T12:00:00.000Z",
  "producer_commit": "abc1234",
  "entity_table_version": "<sha256>",
  "pack_hash": "<sha256>",
  "companies": [{ "entity_id": "<uuid>", "names_en": [], "names_zh": [], "aliases": [],
                  "home_market": "A|HK|US|other", "lei": null, "tickers": ["600570.SH"], "cohort": "first" }],
  "sources": [{ "id": "<uuid>", "source_version": "1", "source_type": "FILING", "origin_type": null,
                "title": "…", "url": null, "author": null, "published_at": null, "event_time": null,
                "available_at": "…", "market": "A", "trust_level": "HIGH", "entity_ids": ["<uuid>"],
                "cluster_id": null, "cluster_first": null, "content_hash": "<sha256>", "raw_text": "…" }]
}
```

Brain 加载时：Schema 校验；`content_hash` 必须等于 `sha256(raw_text)`（不等 → 整包拒绝，`pack_integrity`）；`pack_hash` 复算必须一致；任何 NOTE/MANUAL 类型或 `origin_type` 为 `s4_controlled_copy`/`private_observation` 的记录 → 拒绝（`pack_not_public`）。规范 JSON 定义：键递归排序、无空白、字符串按 `JSON.stringify` 输出、顶层去掉 `pack_hash`；两仓各自实现同一定义并用同一份样例校验。包是数据，不是指令：正文只作为模型 state，页面里不会出现包中任何未被模型引用且未能定位的文字。

## 页面与引用 / Pages and citations

- 公司页 `wiki/entities/<slug>.md`：`slug` = `names_en[0]` 转小写 ASCII（非 `[a-z0-9]` 折成 `-`，去首尾 `-`，截 60 字），冲突或为空则追加 `-<entity_id 前 8 位>`，仍冲突则逐次加长到 12、16…32 位，保证不同公司永不同名。
- 同一 Source id 在包里可有多个版本；公司页只取版本号最大的一个进入 state，再按 `available_at` 取最新 12 条。
- 主题页 `wiki/themes/financial-securities-ai.md`，`page_id: theme_financial_securities_ai`。
- 断言：模型输出 `assertions[]`，每条 `{section, text, quotes:[{source_id, quote}]}`。生成器在对应 Source 的 `raw_text` 中查找 `quote` 的**逐字节**首次出现（不做规范化），得到 UTF-8 字节区间 `start-end`（半开区间，十进制）；找不到的 quote 丢弃；一条断言所有 quote 都找不到则整条丢弃；页面零断言则不写文件，结果标 `skipped_no_assertions`。模型不负责算字节偏移。
- 引用格式：`^[source:<id>@<version>#<start>-<end>]`，一条断言可跟多个引用，按 `source_id, start` 排序。
- 公司页正文固定三节：`## 概况`、`## 证据`、`## 变更`（与 B1 模板一致）；模型的 `section` 只能取这三者之一。主题页固定 `## 判断`、`## 证据`。
- 主题页只允许引用已被某公司页引用过的 Source（满足 SCHEMA「综合页只能引用 raw 或已引用 raw 的实体页」的更强形式）；其他引用丢弃。主题页 state = 各公司页断言文本 + 其引用的 Source 片段（而非整篇正文）。
- frontmatter：B1 必填字段全部按契约写；`sources` = 页面实际引用的 `id@version` 去重排序；`confidence` 取模型给出的值再封顶：断言 < 3 条 → 至多 `low`，< 6 条 → 至多 `medium`。加法字段：`input_hash`（见幂等）、`generator_prompt: "brain-wiki-page-prompt/1.0"`。`generated_by: "brain-wiki-generator/1.0"`。
- 解析器 `resolveCitation(pack, citation)` 返回被引字节；B3 的「引文字节定位」检查直接复用。

## 模型调用 / Provider calls

- 模型默认值随 provider：claude → `claude-fable-5-1`，deepseek → `deepseek-flash`；`--model` 可覆盖。
- 复用 `PipelineProvider.execute`，`operation: "synthesize"`，输出 Schema `config/wiki-page-output.schema.json`（closed；`assertions` 上限 40 条，`quote` 长度 8–400 字符，`confidence` 枚举）。CLI 自行构造 provider：`ClaudeCliProvider({cwd: <work-dir>, sourceRoots: [], vaultRoots: [<vault-root>], outputSchemas: {score: deny, curate: deny, synthesize: wiki}})` 或 `DeepSeekProvider`（凭据文件路径由 `--deepseek-credential` 指定，格式同运行时 `config/deepseek.json`）。
- `policy: {sensitivity: "public", provider_policy: "cloud_allowed"}`（包已保证只含 public）；`redactionApplied: false`。
- 请求 id 全部确定性：`canonical_id = cnt_` + sha256(`wiki:<page key>`) 前 130 位 Crockford base32（26 字）；`version_id = ver_` + 由 `input_hash` 构造的 v4 形 UUID；`run_id = run_wiki_<yyyymmddThhmmss>`，`trace_id = trc_<canonical 26 字>_<input_hash 前 12 位>`；`input_hash = sha256(prompt)`。
- prompt = 固定指令（版本 `brain-wiki-page-prompt/1.0`，要求只用给定材料、每条断言给逐字 quote、不猜测、不引入外部知识）+ 公司名/代码 + 每条 Source 的元数据与正文。单页 state 上限：最新 12 条 Source、每条正文最多 24 000 字符（超出截断，截断只影响模型可见范围，不影响定位——定位始终在完整正文上进行）。
- 预算：`--max-calls`（默认 30）与 `--max-cost-usd`（默认 1.0）。每次调用 `maxBudgetUsd = min(0.2, 剩余)`；`cost_basis = "unknown"` 的调用按 `maxBudgetUsd` 计入已花费（保守）。任一上限触达 → 后续页面标 `budget_exhausted`，已写页面保留。
- envelope `status !== "succeeded"` → 该页标 `blocked`/`failed`（带 `error_class`），不写文件、不写日志。

## 幂等 / Idempotency

`input_hash = sha256(规范 JSON {generator: "brain-wiki-generator/1.0", prompt: "brain-wiki-page-prompt/1.0", kind, key, sources: [id@version …排序], model, subject})`，公司页的 `subject` = 名称/别名/市场/LEI/代码，实体表改动同样触发重生成。主题页的 `sources` 为其 state 中全部 `id@version`，且 key 里包含各公司页的 `input_hash`（上游变了主题页才重算）。

公司页路径以 frontmatter 里的 `entity_id` 为准：已有页面的公司沿用原路径（即使其它 frontmatter 字段损坏），新公司才取新 slug；主题页的哈希还包含各公司页的实际断言与引用（人工改动正文会触发主题页重算）。

运行前读取已存在页面 frontmatter：`input_hash` 相同 → `unchanged`，不调用模型、不写文件、不追加日志。因此同一包、同一模型重复运行 = 0 次调用（验收项）。frontmatter 无法解析或缺 `input_hash`（含人工改动）→ 视为需重生成，并在结果里标 `regenerated_manual_edit`，日志动作写 `regenerate`。

## 写入 / Writes

- 先 `initWikiLayer` 校验并确保结构（B1 幂等），任何 `WikiLayerError` 直接失败。
- 页面写入：同目录临时文件 + `rename`，路径必须在 `wiki/entities` 或 `wiki/themes` 之下且不是符号链接（`lstat`）；写入与追加日志的那一刻重新校验 vault 根（realpath 必须等于给定路径）以及从 `wiki/` 到目标的整条目录链（模型调用期间 vault 可能被改动），任何符号链接或非常规文件 → `wiki_write_conflict`。
- 写入前把当前文件内容与规划时读到的快照比较：不一致（模型调用期间有人改了页面，或原本不存在的文件出现了）→ 该页标 `write_conflict`，不写、不记日志，下次运行再处理。
- 主题页 state 有界：每公司最多 12 条断言、每 Source 最多 4 条片段、每片段 ≤ 400 字符；prompt 超过 1.4 MB 时先把每公司断言数减半、再减片段数，直到放得下；实际采用的上限进入主题页 `input_hash`。
- 断言文本先清洗（单行、去掉引用样式字串），清洗后为空的断言按丢弃计，不计入页面断言数。
- 主题页证据按 `id@version` 保留每个被公司页引用的版本；模型 quote 只给 `source_id` 时，按版本从新到旧逐个定位。
- `log.md` 每个被创建/更新的页面追加一行 `- <ISO> generate|update|regenerate wiki/entities/<slug>.md`；`unchanged`/`skipped_*`/`blocked` 不写日志。
- `--dry-run`：只算计划（每页动作、需要的调用数），不调模型、不写任何文件——包括不建 `wiki/` 骨架；只校验 vault 根目录并读取已有页面。

## CLI / CLI

`bun run src/cli/brain-wiki-generate.ts --vault-root <abs> --pack <abs.json> [--dry-run] [--provider claude|deepseek] [--work-dir <abs>] [--deepseek-credential <abs>] [--model <id>] [--max-calls N] [--max-cost-usd X]`

- 非 dry-run 且 provider=claude 必须给 `--work-dir`（空、私有、非符号链接目录，同 provider 现有约束）。
- 输出单行 JSON：`{pages:[{path, kind, key, action, error_class?, assertions, dropped_quotes}], calls, cost_usd_reported, cost_usd_assumed, pack_hash}`；stdout 不含正文、不含 prompt。错误：`{error:{code}}`，退出码 2（参数）/ 1（其他）。正常输出时若任一页面为 `blocked`/`failed`/`budget_exhausted`/`write_conflict`，退出码 1（报告照常输出），全部成功或跳过才是 0。

## 安全边界 / Boundaries

- 包只含 `public` Source；生成器再校验一次；`private_observation`、S4 受控副本、私人笔记永不进模型。
- 不读 Alpha 数据库、不读 vault 里 `wiki/` 之外的文件；不联网（模型调用由 provider 边界负责）。
- 真实生成会产生模型费用：本包交付到「dry-run 计划通过 + 假 provider 端到端测试通过」，真实运行由操作员按上文命令执行。

## 测试 / Tests

Alpha：`packFromRows` 过滤（非 public、受控副本、无交集实体、不在范围公司）、排序、`pack_hash` 稳定；mock ctx 端到端。
Brain：
- `citations`：ASCII/多字节/BOM/CRLF 定位；找不到返回 null；格式化/解析往返；`resolveCitation` 越界拒绝。
- `source-pack`：Schema 拒绝、`content_hash` 不符拒绝、非 public 拒绝、`pack_hash` 复算。
- `generator`（FakeProvider）：首轮生成 N 页 + 主题页并逐行追加日志；第二轮 0 次调用、文件字节不变、日志不增；改一条 Source 后只有该公司页与主题页重算；quote 找不到被丢弃、零断言不写文件；主题页引用被限制在公司页已引用的 Source；预算耗尽标记；`blocked` envelope 不写文件；frontmatter 通过 `validateWikiFrontmatter`；每条正文引用都能 `resolveCitation`。
- CLI：参数校验、dry-run 零写入、输出形状。

## 验收 / Acceptance

- 假 provider 下：对合成包生成 ≥ 15 家公司页 + 1 主题页；每条断言引用可解析到 `id@version#start-end` 并与 quote 字节一致；重复运行零调用；`bun run verify` 通过。
- 真实包（操作员）：`--dry-run` 给出计划；真实运行后 `log.md` 每页一行。
