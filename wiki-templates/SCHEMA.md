# Wiki 层契约 / Wiki layer schema

版本：`brain-wiki-layer/1.0`。本目录由 Brain 拥有并写入；来源见 Brain 仓 `docs/superpowers/specs/2026-09-25-wiki-layer-design.md`。

## 目录 / Layout

- `entities/<company-slug>.md`：公司页。
- `themes/`、`concepts/`、`comparisons/`、`queries/`：综合页。
- `SCHEMA.md`（本文件）、`index.md`（入口）、`log.md`（只追加日志）。

## 页面 frontmatter / Page frontmatter

公司页必填：`entity_id`（Alpha 实体键）、`lei`（字符串或 `null`）、`tickers`（字符串数组，可空）、`sources`（`source_id@version` 字符串数组）、`confidence`（`high` | `medium` | `low`）、`generated_by`、`generated_at`（毫秒 UTC ISO 8601）、`last_lint_at`（ISO 8601 或 `null`）。

综合页（themes / concepts / comparisons / queries）必填：`page_id`、`sources`、`confidence`、`generated_by`、`generated_at`、`last_lint_at`；没有 `lei` 与 `tickers`。

## 断言与引用 / Assertions and citations

- 正文每条断言以 `^[source:<id>@<version>#<span>]` 结尾，`<span>` 是 Brain 冻结快照中的字节区间引用。
- 综合页只能引用 raw 或已引用 raw 的实体页；不引用其他综合页。
- 一条原始证据的多次传播分开记录，不合并为一条来源。

## 写入边界 / Write boundary

- PA 只写 raw 类目录；Brain 只写 `wiki/`；任一方不修改对方文件。
- `log.md` 只追加，每行格式：`- <ISO 时间> <动作> <路径或说明>`。人工改动同样追加。
- `generated_by` 记录生成方（例如 `brain-wiki-generator/1.0` 或 `owner`）。
