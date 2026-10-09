# 云端安装流程（迁云 M1）

2026-09-27。把 Daoplatform 上 Brain 的服务定义和安装步骤收进仓库，做成可重复的
“构建 → 打包 → 预演 → 安装 → 回退”流程。此前这些文件只在服务器上
（`/etc/systemd/system/osborn-brain*` 与 `/home/ubuntu/brain-deepseek-20260923/` 下的一次性脚本）。
本文件只描述流程；每次生产执行仍按 [M0 阈值](CLOUD-MIGRATION-M0.md) 单独确认窗口。

## 仓库里的文件（`ops/cloud/`）

| 文件 | 作用 |
|---|---|
| `osborn-brain.service` | 主服务，来自线上并改了两处：描述，以及 `LimitFSIZE` 从 16M 提到 4G（见下） |
| `osborn-brain.service.d/30-deepseek.conf.in` | release 指针模板（`@RELEASE_DIR@`），安装时渲染 |
| `osborn-brain.service.d/40-resources.conf`、`50-pa-machine.conf` | 与线上逐字节一致 |
| `osborn-brain-egress.*`、`osborn-brain-pa-egress.*` | 出网中继；补上线上已有的 `Slice=osbornbrain.slice`，渲染 `@BRAIN_UID@` 后与线上逐字节一致 |
| `osborn-brain.logrotate` | 安装为 `/etc/logrotate.d/osborn-brain`，只轮转 Brain 自己的两个日志（8 MB × 5） |
| `package_release.py` | 把构建好的 release 与上述文件打成确定性压缩包 |
| `install_release.py` | 在已配置好的主机上升级 Brain，失败自动回退 |
| `guard.py` | M0 回退阈值检查（主机侧与 Mac 侧门户检查） |
| `fixtures/live-2026-09-27/` | 2026-09-27 只读取回的线上单元文件，测试用它逐字节核对 |

## `LimitFSIZE` 隐患

线上主服务设了 `LimitFSIZE=16M`。这个限制作用于 Brain 进程写的每一个文件，包括
`brain.sqlite` 和两个日志。任何一个超过 16 MB，进程会被 `SIGXFSZ` 直接终止。
云端数据库目前 3.5 MB（约 22 篇），本机 289 篇已 6.7 MB，千篇规模必然越线。
仓库版本提到 4G：真正的磁盘配额是 Brain 专用的 18.7 GB loop 卷，逐文件上限只需远高于预期即可。
日志另由 logrotate 控制。

## 流程

```sh
# 1. Mac：从 main 构建 release（目标上级目录须为 0700，且不在外置 exFAT 盘上）
bun run ops/local-console/cli.ts build --source "$PWD" --destination <private-dir>/release \
  --curator-package "$PWD/vendor/osborn-vault-curator" \
  --curator-manifest "$PWD/vendor/osborn-vault-curator-release.json"

# 2. Mac：打包，输出 sha256
python3 ops/cloud/package_release.py --release <private-dir>/release --release-id <id> --out <file>.tar.gz

# 3. 主机（root）：先只读核对单元差异，再预演，最后安装
python3 -I install_release.py --archive <file> --sha256 <sha> --release-id <id> --label <label> --check-drift
python3 -I install_release.py ... --dry-run
python3 -I install_release.py ...
```

安装器的保证：

- 前置：root、systemd ≥ 255、Brain 运行中且 `PrivateNetwork=yes`、内存 2 GiB、CPU 60%、
  数据在 `data.img` loop 卷上、无待 reload 单元、配置 0600、**Brain 处于硬暂停**、
  三个服务账号互不相同，以及 M0 阈值（根盘 ≥ 20 GB、inode ≤ 50%、Brain 卷 ≤ 80%、可用内存 ≥ 3 GiB）；
  Brain 卷还须至少留出“数据库大小 × 2 + 256 MB”，容纳部署备份与一次兼容性副本，否则在停机前拒绝。
  兼容性副本用完即删，数据库指纹逐行流式计算，不把整个库读进内存。
- 压缩包：sha256 必须匹配；只允许 `release/`、`cloud/` 下的普通文件和目录，拒绝链接、
  越界路径、`._*` 元数据和可写权限。
- 出网中继不在本流程内：压缩包里的出网脚本或单元与已安装的不一致时直接拒绝。
- 预演（`--dry-run`）：解压到 `/opt/osborn-brain/release-<label>-<id前12位>`（归 Brain 用户、只读），
  在无网络沙箱里校验 release id；用新旧两个版本分别打开线上数据库的副本，要求都不改动数据；
  跑一次 runtime check；校验日志轮转配置。不停服务、不改配置。
- 安装：停 Brain → 备份配置、数据库、原单元 → 在**停机后的备份副本**上再验一次兼容性 →
  写入配置（只改 Curator 路径）与单元 → daemon-reload → 核对 ExecStart 和 `LimitFSIZE` →
  启动 → 连续 15 秒 PID 与重启次数不变 → 隔离属性仍在 → 私有网络内 `/api/health` 为 200 →
  仍处于暂停。任何一步失败都会自动恢复数据库、配置、单元和日志轮转文件，并重启原版本。
- 已解压过的 release 目录会被复用（预演后再安装、回退到旧版本），复用前重新校验 release id。
  重装当前版本会被拒绝。
- 从不操作 Docker、其他服务或主机软件包；只报告其他容器身份是否变化。

回退到上一个版本：对上一版本的压缩包和标签再运行一次安装器即可，目录已存在时会被复用。

## 阈值检查

```sh
# 主机（root）：变更窗口开始时记录容器身份，之后按需检查
python3 -I guard.py host --baseline <file> --write-baseline
python3 -I guard.py host --baseline <file> [--stop-on-breach]
# Mac：每 5 分钟一次
python3 -I ops/cloud/guard.py portal --url https://daoplatform.ai/ --state <file>
```

返回 0 表示在阈值内，3 表示越线。拿不到测量值同样视为越线；主机侧只采用 15 分钟内、
间隔连续的 sysstat 样本。门户检查每条记录带时间，两次间隔超过 10 分钟（例如 Mac 休眠）判为
监控缺口，窗口从最新一次重新累计。`--stop-on-breach` 只会执行
`systemctl stop osborn-brain`。

## 修改云端加工设置（迁云 M6）

`ops/cloud/configure_machine.py` 只改 `cloud_machine` 的三项：`max_jobs`（累计领取上限，1–2000）、
`pending_feedback`、`budget`（预算账本）。其他配置原样保留。预算一经绑定不可替换（Brain 启动时绑定第一个
预算 id，换 id 需另做显式迁移），重复提交相同值是空操作。

```bash
# 主机（root）：先预演，再执行；budget.json 为预算对象（字段见 SCALE-READINESS.md）
python3 configure_machine.py --max-jobs 122 --pending-feedback on --budget-file budget.json --dry-run
python3 configure_machine.py --max-jobs 122 --pending-feedback on --budget-file budget.json
```

流程与升级相同：主机门槛检查 → 用当前 release 校验新配置 → 停服务 → 备份配置与数据库 → 确认暂停 →
原子替换配置 → 启动 → 稳定性、隔离、健康检查 → 仍处暂停。任何一步失败都会把配置和数据库一起恢复
（启动时写入的预算绑定也随之撤销）并重启。执行后 Brain 仍是硬暂停；配置了预算的 runtime 启动时还会
停止领取并加对账锁，需先经控制台提交对账、再恢复领取，最后解除暂停。

## 预算迁移（换预算 id）

设计：[2026-10-07-budget-migration-design.md](../superpowers/specs/2026-10-07-budget-migration-design.md)。
预算 id 不可改名清零；换额度、改费率、换模型或按月新额度，都走一次显式迁移，旧预算记为关闭、账本完整保留。

前提（缺一即拒绝，固定错误码）：硬暂停且准入已停；没有 claiming/claimed/running 任务；没有仍为 reserved 的调用；
**本次启动之后、最后一次调用之后已经对账**（用 DeepSeek 后台用量等外部证据核对，含结果未知的调用）；旧预算无违规；
新 id 从未用过。

```bash
# 1. 控制台：确认空闲 → 停止领取（machine-admission stopped）→ 暂停 →
#    申请迁移前对账（POST /api/control/machine-budget-reconcile-request {}，返回新的 budget_reconciliation）→
#    用外部用量对账（machine-budget-reconcile，startup 填上一步返回值）
# 2. 主机（root）：先预演（读真实账本的一致副本，打印将结转金额），再执行
python3 configure_machine.py --migrate-budget-file next.json --carry committed --evidence usage-2026-10 --dry-run
python3 configure_machine.py --migrate-budget-file next.json --carry committed --evidence usage-2026-10
```

- `--carry committed`：新预算从旧预算已用金额起算（累计额度）；`--carry zero`：从 0 起算（如按月额度）。
- 执行：停服 → 备份配置与数据库 → 以 brain 用户在沙箱内、持实例锁运行 `src/cli/brain-machine-budget.ts migrate`
  （先迁账本）→ 原子替换配置 → 启动与各项检查 → 仍暂停。失败时配置与数据库一起恢复。
- 中途崩溃：服务在账本与配置不一致时拒绝启动（保持暂停，不派发）；**重跑同一条命令即可收敛**（账本已迁 → `already_migrated` → 写配置）。
- 迁移后照常：控制台按新预算的 committed（结转额或 0）对账 → 恢复领取 → 解除暂停。

## 切换分析模型（`--switch-model`，知识闭环第 10 项）

可用模型是一份经过评审的白名单：`deepseek-flash`、`deepseek-v4-pro`。它定义在 `src/cloud-machine/models.ts`，运行配置 schema、`configure_machine.py` 和 `deepseek-egress.py` 必须与它一致，由 `tests/cloud-machine/models.test.ts` 强制检查。新增模型需要改代码、评审并发布新版本，不能只改配置。

一份预算只对应一个模型和一份单价，所以换模型就是做一次预算迁移：迁到为新模型准备的新预算，同时把 `provider.model` 改成新模型。两者在同一次原子配置替换中完成。

```bash
# 前提与普通预算迁移相同：空闲、停止领取、暂停、迁移前对账。
# pro.json 是新预算：model 为 deepseek-v4-pro，单价取自 DeepSeek 官方价格页，id 必须是新的。
python3 configure_machine.py --migrate-budget-file pro.json --carry committed --evidence usage-2026-11 --switch-model --dry-run
python3 configure_machine.py --migrate-budget-file pro.json --carry committed --evidence usage-2026-11 --switch-model
```

- 不加 `--switch-model` 时，模型不同仍然拒绝（`budget_model_mismatch`）。加了 `--switch-model` 但模型没变，也拒绝（`model_switch_unchanged`）。
- 中途崩溃时，重跑同一条命令即可收敛，与预算迁移相同。
- 恢复领取后，worker 会在每次 `claim` 时把当前模型上报给 PA。PA 的新分析任务随之使用新模型，PA 设置页只读显示当前模型。PA 侧见 osborn-pa 的 `20261008150000_brain_machine_model`。
- 切换前已排队、但指定旧模型的任务，会照旧以 `model_not_configured` 搁置。
- 发布顺序：先部署 PA，因为旧 PA 会拒绝带 `model` 的 `claim`；再安装本版本。

## 验证

- `ops/cloud/test_*.py` 随 `bun run verify` 在 macOS 和 Linux 上运行，覆盖压缩包检查、单元渲染
  （与线上逐字节比对）、配置变更、M0 阈值、复用规则、确定性打包和阈值评估。
- CI `cloud-install` 任务在一次性 Ubuntu 24.04 机器上按线上形态搭建主机：用户、loop 数据卷、仓库单元；
  出网中继替换为只接受连接即关闭的替身，不会连到 DeepSeek 或 PA。随后依次验证：启动 Brain 与健康检查、
  单元无差异、预演、人为制造切换后失败并确认自动回退、真实升级、升级后无差异、拒绝重装当前版本；
  再验证 `configure_machine.py`：预演不动服务、让新配置启动几秒后被杀一次并确认配置与数据库（含预算绑定）恢复、
  真实修改后仍暂停且健康、重复执行为空操作、已绑定预算不可替换。

## 已知限制

- 首次在全新主机上搭建（用户、loop 卷、出网凭证）由 `ops/cloud/bootstrap_host.py` 完成，见 [HOST-REBUILD.md](HOST-REBUILD.md)。
  搭建时须预先创建 `state/logs/service.stdout.log` 与 `service.stderr.log`（归 Brain 用户、0600）：
  否则 systemd 会以 root 身份创建它们，runtime 的私有文件检查会以 `unsafe_file` 拒绝启动。
- 云端改用 DeepSeek 后，配置仍然要求带一个 claude 二进制（线上 233 MB）；可在后续让它按 provider 变为可选。
- CI 主机形态是模拟的，不能代替 M2 在 Daoplatform 上的预演。
