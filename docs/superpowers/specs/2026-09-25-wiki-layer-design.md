# Wiki 层结构设计（WP-B1） / Wiki layer scaffold design

日期：2026-09-25。来源：《实施总纲 2026-09-22》§5.9、§4.2、§8.4 WP-B1。用户已确认：模板与 SCHEMA 进 Brain 仓，脚本在 vault 里建目录；设计已批准。

## 目标 / Goal

固化 Brain 拥有的 Obsidian `wiki/` 层的目录布局与页面契约，并提供一个幂等脚本在指定 vault 中建出空结构。B1 不生成任何页面内容，不读任何 Source，不调模型；页面生成是 WP-B2。

## 非目标 / Non-goals

- 不写公司/主题页正文；不接入 Alpha Source；不做 lint（WP-B3）。
- 不改 PA 的 raw 目录，不读写 vault 里 `wiki/` 之外的任何路径。
- 不在 Brain 运行时注册新配置项；`wiki-init` 只接显式 `--vault-root`。

## 目录与文件 / Layout

vault 内（由脚本创建，全部在 `<vault-root>/wiki/` 之下）：

```
wiki/
  SCHEMA.md      契约（复制自仓内模板）
  index.md       入口页（复制自仓内模板）
  log.md         只追加日志（首次创建时写入一行 init 记录）
  entities/      公司页  <company-slug>.md
  themes/        主题页
  concepts/      概念页
  comparisons/   对比页
  queries/       问题页
```

仓内（`wiki-templates/`，随仓库版本管理，`bun run docs:lint` 直接覆盖）：`SCHEMA.md`、`index.md`、`log.md`、`entities/_template.md`、`themes/_template.md`、`concepts/_template.md`、`comparisons/_template.md`、`queries/_template.md`。`_template.md` 不会被复制进 vault，只作为 B2 生成器与本仓测试的样板。

## 页面契约（写入 SCHEMA.md）/ Page contract

- 公司页 frontmatter 必填：`entity_id`（Alpha 实体键）、`lei`（字符串或 `null`）、`tickers`（字符串数组，可空）、`sources`（形如 `source_id@version` 的字符串数组）、`confidence`（`high|medium|low`）、`generated_by`、`generated_at`（毫秒 UTC ISO）、`last_lint_at`（ISO 或 `null`）。主题/概念/对比/问题页同一组字段但无 `lei`、`tickers`；`entity_id` 改为 `page_id`。
- 断言规则：正文每条断言以 `^[source:<id>@<version>#<span>]` 结尾；综合页（themes/concepts/comparisons/queries）只能引用 raw 或已引用 raw 的实体页；一条原始证据的多次传播分开记录。
- 写入边界：PA 只写 raw 类目录；Brain 只写 `wiki/`；任一方不修改对方文件；`log.md` 只追加，每行 `- <ISO 时间> <动作> <路径或说明>`。
- 生成与人工：`generated_by` 记录生成方（如 `brain-wiki-generator/1.0` 或 `owner`）；人工改动同样追加日志。

## 组件 / Components

| 单元 | 职责 | 依赖 |
|---|---|---|
| `wiki-templates/**` | 契约与模板文本 | 无 |
| `src/wiki/layout.ts` | `WIKI_DIRECTORIES`、`WIKI_ROOT_FILES` 常量；`initWikiLayer({vaultRoot, now})`；`validateWikiFrontmatter(kind, markdown)` | `yaml`（已在依赖中） |
| `scripts/wiki-init.ts` | `--vault-root <绝对路径>`，调用 `initWikiLayer`，输出 `{created, existing, wiki_root}` JSON | layout |

`initWikiLayer` 规则：
1. `vaultRoot` 必须是绝对路径、已存在的目录、且其 realpath 与传入路径一致（拒绝符号链接祖先）；否则抛 `invalid_vault_root`。
2. `<vault-root>/wiki` 若不存在则创建；若存在但不是目录或是符号链接，抛 `wiki_root_conflict`。
3. 逐项创建缺失的子目录与根文件；已存在的文件**绝不覆盖**，记入 `existing`。
4. 只有当 `log.md` 是本次新建时，追加一行 `- <now> init wiki layer (brain-wiki-layer/1.0)`；已存在的 `log.md` 不追加。
5. 返回确定性排序的 `created`/`existing` 相对路径列表。文件权限 0o644，目录 0o755（vault 由 Obsidian 读）。

`validateWikiFrontmatter(kind, markdown)`：解析 `---` 块（YAML），按 kind 校验必填字段与类型；返回 `{ok:true, frontmatter}` 或 `{ok:false, errors:[...]}`，错误只含字段名与原因，不含正文。

## 错误处理 / Errors

CLI 退出码：0 成功；2 参数错误（缺 `--vault-root`、相对路径）；1 `invalid_vault_root` / `wiki_root_conflict` / IO 失败，stdout 输出 `{error:{code}}`，不输出路径以外的系统信息。

## 测试 / Tests

- `tests/wiki/layout.test.ts`：两次 `initWikiLayer` 幂等（第二次 `created` 为空、`existing` 为全集）；已有文件内容不变；`log.md` 只在首次追加一行；相对路径、不存在的目录、符号链接根、`wiki` 为文件时分别抛对应错误；模板文件的 frontmatter 全部通过 `validateWikiFrontmatter`；缺字段、`confidence` 非法、`sources` 格式错时返回错误。
- `tests/cli/wiki-init-cli.test.ts`：参数校验退出码；成功输出 JSON 与磁盘一致。
- 仓内 docs lint 覆盖 `wiki-templates/**.md` 的 frontmatter 与围栏；模板内不使用 wikilink 以免误报断链。

## 验收 / Acceptance

`bun run verify` 通过；在临时目录跑 `bun run scripts/wiki-init.ts --vault-root <tmp>` 两次得到幂等结果；Codex CLI（中等强度）独立评审无 P1。
