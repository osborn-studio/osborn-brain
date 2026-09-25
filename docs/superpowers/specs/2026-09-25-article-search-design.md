# 旧文检索最小切片设计 / Local article search design

日期：2026-09-25。范围：交接文档第 9 节工作包 F 的第一项（旧文检索）。用户已确认：数据范围为 Brain 本地已处理文章；入口为本地控制台只读 HTTP 端点与 CLI 两者；实现方案 A（进程内匹配，不加索引、不改 schema）。

## 目标 / Goal

在 Brain 本地控制台里，按关键词和时间范围查找**已经处理过**的文章，返回来源、canonical id、处理回执和一个短片段，供 owner 回忆“我以前读过/处理过什么”。只读、离线、不调模型、不联网、不改变任何状态。

## 非目标 / Non-goals

- 不做语义检索、排序打分或问答；不是 `src/query/query-service.ts` 的替代。
- 不索引 PA 云端、IMA 收件箱未登记内容或未处理版本。
- 不返回全文，不打开原始 locator，不绕过来源访问授权。
- 不改 SQLite schema、备份/恢复流程或控制台页面。

## 语料 / Corpus

一条可检索记录 = 一个 `versions` 行，满足：

1. `availability = 'available'`；
2. 存在最近一次 `stage='semantic_score'` 且 `state='succeeded'` 的 job（即 `store.readingSemantic(version_id)` 非空）；
3. `store.sourceAccessAllowed(version_id)` 为真。PA 来源的版本有带时限的访问授权，授权过期即从语料中消失，只计入 `omitted.source_access_blocked`，不读、不显示标题。

文本来自 `sourceEvidence(store.snapshot(version_id).bytes, source_key)`：`title` 与 `text`（IMA 来源已剥离 frontmatter）。这与 pipeline 读取来源的方式一致：只读已登记的冻结快照，从不打开原始 locator。快照字节解析失败（`invalid_source`）的版本计入 `omitted.invalid_source`。

## 查询 / Query

| 参数 | 规则 |
|---|---|
| `q` | 必填。按 `query-planner` 的规则归一：NFKC、小写、按字母/数字连续段切词，去停用词与重复，最多 16 个词项；少于 1 个有效词项返回 400 `invalid_query`。词项之间是 AND。匹配为大小写不敏感子串匹配，作用于 `title` 与 `text`；中文无空格短语作为一个词项整体匹配。 |
| `from` / `to` | 可选，`YYYY-MM-DD`。按快照 `acquired_at`（UTC 日期）过滤，闭区间；格式错误或 `from > to` 返回 400 `invalid_range`。 |
| `limit` | 可选，默认 20，范围 1–50；越界返回 400 `invalid_limit`。 |

排序：`acquired_at` 倒序，再按 `canonical_id` 升序，确定性。

## 返回 / Response

```json
{
  "schema_version": "brain-article-search/1.0",
  "query": { "terms": ["..."], "from": null, "to": null, "limit": 20 },
  "scanned": 123,
  "omitted": { "source_access_blocked": 2, "invalid_source": 0 },
  "hits": [
    {
      "canonical_id": "...",
      "version_id": "ver_...",
      "title": "...",
      "locators": ["..."],
      "acquired_at": "2026-09-01T00:00:00.000Z",
      "matched": { "title": ["词项"], "text": ["词项"] },
      "snippet": "……命中前后各 ≤100 字……",
      "processed": {
        "job_id": "job_...",
        "stage": "semantic_score",
        "state": "succeeded",
        "output_hash": "<sha256>",
        "receipt_id": "<receipt or null>",
        "conclusion": "read"
      }
    }
  ]
}
```

- `snippet` 只在 `text` 命中时给出：取第一个命中词项前后各不超过 100 个字符，总长不超过 200 字符，两端截断处加 `…`；只命中标题时为 `null`。绝不返回超过 200 字符的正文。
- `receipt_id` 取该 job 最近一次带回执的 attempt；没有则 `null`。
- `conclusion` 直接取 semantic_score 输出的 `conclusion`。
- 键集合固定；测试用 exact-keys 断言，避免日后无意泄露字段。

## 组件 / Components

| 单元 | 职责 | 依赖 |
|---|---|---|
| `src/local-console/article-search.ts` | 纯函数：`parseArticleQuery(params)` 校验与归一；`searchArticles(rows, query)` 匹配、片段、排序、截断。不碰数据库。 | `query-planner` 的分词规则（抽出共享的 `tokenizeKeywords`） |
| `LocalConsoleStore.listSearchableArticles()` | 只读遍历 `versions()`，套用语料三条件，读快照并解析，产出 `{canonical_id, version_id, title, text, locators, acquired_at, processed}` 数组与 `omitted` 计数。 | `readingSemantic`、`sourceAccessAllowed`、`snapshot`、`sourceEvidence`、attempts |
| `ConsoleControl.searchArticles(params)` | 组合上面两者。 | store |
| `GET /api/articles/search` | 加入 `routes` 表；沿用现有会话门控；非 POST 所以不需要 CSRF/Origin；参数错误映射为 400 与稳定 `error.code`。 | api.ts |
| `scripts/search-articles.ts` | `bun run scripts/search-articles.ts --runtime-root <dir> --q "<q>" [--from D] [--to D] [--limit N]`，用与 runtime 相同的 `runtime_root` 打开只读 store，打印同一 JSON。 | runtime 配置解析、`LocalConsoleStore` |

`listSearchableArticles` 每次查询都重新读快照。当前语料几百篇，单次查询在秒级以内；这是刻意的简单实现，规模增长后再考虑 FTS5（方案 B）。

## 错误处理 / Errors

- 参数错误 → HTTP 400，`error.code ∈ {invalid_query, invalid_range, invalid_limit}`；CLI 退出码 2 并输出同一 code。
- 单条版本读取失败不终止查询：计入 `omitted`，继续。
- 未授权会话 → 沿用现有 401；控制台不可用 → 现有 503。
- 任何错误信息不含路径、locator 或正文。

## 测试 / Tests

- `tests/local-console/article-search.test.ts`：纯函数。中文与英文词项、AND 语义、大小写与 NFKC、日期闭区间、limit 边界、排序确定性、片段 ≤200 且只在正文命中时给出、返回键集合精确、16 词项上限。
- `tests/local-console/store.test.ts` 增量：合成 store 中登记 3 个版本（一个无 semantic_score、一个 PA 来源且授权过期、一个可检索），断言语料筛选与 `omitted` 计数；受限来源不出现标题。
- `tests/local-console/api.test.ts` 增量：未授权 401；`GET /api/articles/search?q=` 400；正常返回 200 且 `Cache-Control: no-store`；POST 405。
- `scripts` 测试：用临时 runtime_root 跑 CLI，比较 JSON 与 HTTP 返回一致；参数错误退出码 2。
- 突变检查：去掉授权过滤、去掉片段截断、去掉 AND 之一，均应有测试失败。

## 验收 / Acceptance

`bun run verify` 通过；合成样例下 HTTP 与 CLI 对同一查询返回逐字节相同的 JSON；受限来源与未处理版本不出现在结果中；文档记录在 `docs/local-console/`（一段落，指向本规格）。
