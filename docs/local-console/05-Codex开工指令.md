# Codex 开工指令

## 目标与已获授权

在所有准备审查收敛后，按本目录 T01–T08 开发本地OSBORN Brain。先从T01开始，不等待云平台、全量数据迁移或原生App建设。此授权涵盖可逆代码、隔离开发、测试和小范围验证；不包括突然重启用户机器、交易、联系第三方或外发私人内容。

当前有效基线是 `a7f465212e29482597e8dc2d58d67a18a946bcba`；开发分支 `codex/brain-local-console`；物理开发目录 `/Volumes/AIMATE_WORK/Developer/CodeX/Osborn-brain-local-console`。原目录 `/Volumes/AIMATE_WORK/Developer/CodeX/Osborn-brain` 保留既有AGENTS.md修改、研究证据和旧runtime，不自动merge回去。

本包复制到开发目录 `docs/local-console/`，以该目录README为唯一执行入口。根README指向它。评审长prompt、原始模型回执和真实文章不复制进开发仓库；必要审查结论保留在06文档，原始证据仍在研究目录。

## 环境准备

依赖用当前lockfile安装。完整现有测试依赖冻结的GBrain子模块：新worktree先运行 `bun run bootstrap:gbrain`，其脚本校验固定commit/version、初始化submodule及安装锁定依赖。不得为让181项基线通过而跳过真实GBrain适配器测试。

当前工作区的 `bun run verify` 会扫描未跟踪research原始JSON并报格式问题；保留原始回执hash，不在原目录格式化。隔离开发目录只包含产品文件和有效实施包，完整verify应通过。开发所需依赖与冻结submodule属于构建环境，不代表日常产品依赖GBrain服务启动。

## 为什么使用 Loop Engineering

使用 `loop run` 有限执行“读取任务→Codex修改→机械校验→有限修复→保存状态”。它负责开发过程，不是日常文章处理器。不要执行 `loop start`、`serve --install` 或为开发循环安装登录项；不要创建无限循环或一批同时领取全部T任务。

已查本机 CLI 有 `--cycles`、`--max-iter`、`--max-runtime-ms`、`--command-timeout-ms`、`--max-tokens`、`--max-cost-usd`、`--artifact-verification`、`--target-path`、`--forbid-path`。token/cost上限依赖adapter回报，未知时不能称已强制；以时间、任务数、迭代数和非付费测试作为第一层硬限制。

在原始脏工作区不使用会自动merge回来的 `--worktree`。本次已手工建立隔离feature worktree，在其中有限运行可用 `--checkpoint`；若之后改为每任务子worktree，只允许合回该隔离开发分支，不能自动合回用户原目录。

## 每次执行方式

1. 检查 `准备状态.json` 的开工门和当前git状态；读取本包及目标T任务。
2. 只用 `loop enqueue` 创建当前一个任务，capability明确 `code.write`，context指向任务和允许路径。任何旧/不相关tasks文件不参与本次发现。
3. **本机预检发现默认Codex adapter固定read-only。** 首次执行改用有限Loop的 `--execute` 启动器，内部固定调用 `codex exec -s workspace-write -C <隔离目录> --json -`，prompt经stdin。无需改全局osstack或放开整机权限；不使用auto-agent。未来适配器支持明确工作区写模式时可切回。开发模型使用该CLI现有配置，与Astra/Fable审查身份分开记录。
4. `loop run` 取1个cycle，最多2次迭代，总时限20分钟，命令时限15分钟，`--stop-when-idle`。验证用本仓 `bun run verify` 加本任务检查，不能用Skill默认 `pnpm test`。
5. 完成后看 STATE.md、LOOP-STATE.json、实际diff和测试，不仅看退出码；复核T任务验收，再进入下一个任务。

示意命令以实际安装CLI和目标任务参数为准：

```bash
node /Volumes/AIMATE_WORK/Developer/CodeX/osstack/packages/cli/dist/bin.js loop run \
  --workspace /Volumes/AIMATE_WORK/Developer/CodeX/Osborn-brain-local-console \
  --source task_queue \
  --execute 'python3 /Volumes/AIMATE_WORK/Developer/CodeX/Osborn-brain/research/2026-09-06-local-first-implementation/run_codex_t01.py' \
  --verify 'bun run verify' \
  --cycles 1 --max-iter 2 --max-runtime-ms 1200000 \
  --command-timeout-ms 900000 --stop-when-idle --no-lesson-drafts \
  --state .runtime/development/T01-LOOP-STATE.json \
  --markdown .runtime/development/T01-STATE.md --json
```

此命令不是自动执行文件。入队先决条件是目标任务已冻结，代码路径、测试和禁止范围明确。`--artifact-verification` 要同时设置至少一个target与相应forbid；确认本机实现检查哪些路径后启用，不把路径前缀匹配当作完整沙箱。工作目录隔离和prompt边界仍需审查。

`--execute`启动器自身以15分钟超时和单任务固定prompt执行；Loop的cost/token预算无法从普通shell自动获得Codex消耗，必须保存Codex原始JSONL回执另行核对，不能称为osstack已强制模型费用封顶。总20分钟优先于最多2次尝试，不保证第二次有剩余时间。`.runtime/`已在基线gitignore中排除。

## T01 的可直接执行内容

读取 `docs/local-console/01-首版实施方案.md`、02契约和04任务，仅实现T01。只读环境/健康页面，不创建业务DB，不扫描文章正文，不调用Provider，不安装LaunchAgent，不运行旧采集或Curator。不得改AGENTS.md、vendor、既有domain/security/storage实现、用户Vault、历史research或全局osstack仓库。

允许文件为 `src/local-console/health.ts`、`server.ts`、`page.ts`、`tests/local-console/console.test.ts` 与 `package.json`。若验收证据证明需要扩展允许文件，先在当前任务明确记录原因，不能顺手实施T02。新增 `console` 脚本启动服务，未提供配置时显示尚未配置；测试用fixture路径与临时端口，退出时关服务器。

本任务不得自动git push/merge/deploy，不执行当前用户应用关闭或重启。代码完成后提供浏览器可打开的控制台入口及未实现功能清单，不能把read-only T01界面称作整个知识系统上线。
