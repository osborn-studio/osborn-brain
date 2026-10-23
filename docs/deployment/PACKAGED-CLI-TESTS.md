# 打包发布 CLI 测试规格（W8）

状态（2026-10-23）：测试已实现于 `tests/ops/packaged-cli.test.ts`；尚未部署任何东西，仅补 PR #69（P3-c）声明的
"Not exercised: packaged-release tests for the new CLIs"。

## 现状

- 发布包由 `ops/local-console/release.ts` 的 `PRODUCT_FILES` 白名单构建，主机经 `ops/cloud/install_release.py` 安装。
- P3-c 新增的 `src/cli/brain-seal-migrate.ts`、`brain-erase.ts`、`brain-keys.ts`、`brain-watermark.ts` 与
  `brain-machine-budget.ts` 已在白名单中；此前没有测试从**打包目录**运行它们，源码树能跑不等于打包闭包完整。
- 这些 CLI **没有 `--help` 子命令**：`--help` 或无参数一律走 `invalid_arguments`（退出码 2，stderr 一行 JSON）。
  本包不新增 `--help`，只把现行行为钉住。
- `src/cli/brain-policy-console.ts` 是操作员在检出目录里起的回环控制台（读取 `BRAIN_POLICY_CONTROL_URL`/`TOKEN`
  并**直接启动 HTTP 服务**，没有用法错误路径），依赖 `src/recommendation/`，该目录不在发布闭包内。它**不属于发布包**。

## 不变量

1. 所有命令只从构建出的发布目录（`/private/tmp` 下，位于检出目录之外）运行，绝不引用源码树的 `src/`。
2. 运行前后对发布目录、沙箱（HOME、cwd、数据目录）做全量哈希快照，必须逐字节相同（唯一例外见下）；发布目录仍满足
   `verifyFrozen`；源码 `src/cli` 也不得变化。
3. 子进程环境最小化（`PATH`、`HOME`、`BUN_RUNTIME_TRANSPILER_CACHE_PATH=0`）。关闭转译缓存是因为 Bun 自身会往
   `HOME/Library/Caches/bun` 写缓存，这不是 CLI 行为。
4. 不改依赖：`runtime-dependencies.json` 的哈希钉与 `tests/ops/local-console-install.test.ts` 保持通过；全程只用 bun。

## 变更（仅测试与文档）

- `tests/ops/packaged-cli.test.ts`：用 Curator 夹具构建一份发布（`beforeAll`），随后：
  - 清单：五个 CLI 的 `src/cli/<name>.ts` 都在 `PRODUCT_FILES` 与 `release-manifest.json` 中，清单哈希等于源文件与打包文件的
    sha256；`brain-policy-console` 与 `src/recommendation/` 明确不在包内。
  - 五个 CLI 的 `--help` 与无参数：退出码 2，stdout 为空，stderr 为 `{"ok":false,"error":"invalid_arguments"}`。
  - 无副作用子命令（均在沙箱内，快照前后相同）：
    - `brain-seal-migrate switch`（无迁移日志）：退出码 3，`migration_order`。
    - `brain-keys import`：参数非法退出码 2；配置文件不存在退出码 4（失败即关闭）。
    - `brain-watermark verify`：配置文件不存在退出码 3；无还原会话时退出码 0 且输出 `restore_session:false`。
    - `brain-erase status`：配置文件不存在退出码 4。
    - `brain-machine-budget migrate --dry-run`：运行目录无数据库，退出码 4，`runtime_unavailable`。
- 失败用例所需的“不存在路径”全部分配在各自快照过的沙箱内（Codex 设计审计第 1 轮 P2，已吸收）。
- 观察到的唯一副作用：`brain-watermark verify` 在无还原会话时，`openSealRuntime(allowCreate:false)` 仍会在运行目录旁
  创建空目录 `user-keys/`。该目录位于配置指定的数据目录内，不越界；测试把它钉为唯一差异。是否收紧属于后续安全包，不在本包。

- 与 `local-console-install.test.ts` 一致，该测试用 macOS 构建发布，故从 `test:linux` 中排除（`package.json`）；临时目录用 `os.tmpdir()`（Codex 代码评审第 1 轮 P1，已吸收）。

## 不做

- 不新增 `--help`、不改任何 CLI 行为、不把 `brain-policy-console` 加入发布包（需要先决定 `src/recommendation/` 的发布闭包）。
- 不覆盖会改动数据的子命令（`build`/`erase`/`resume`/真实 `migrate`）；这些由 PR #69 的单元与契约测试负责，真实账本集成见 W9。

## 文件所有权

`tests/ops/packaged-cli.test.ts`、本文档与 `package.json` 的 `test:linux` 排除项；不触碰 `ops/`、`src/`、`config/`。

## 审计记录

见 PR 正文（Codex 设计审计各轮结论与吸收情况）。
