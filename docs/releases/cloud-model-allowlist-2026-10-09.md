# 云端 Brain：#64 模型白名单与上报部署（2026-10-09）

时间为 UTC。

## 来源

- main `a44aec5`：含 #64（模型白名单、`--switch-model`、claim 上报模型）和 #63（主机重建第一阶段，只新增脚本与文档）。
- PA 侧前置：osborn-pa #109 已部署（`85b5f000`），迁移 `20261008150000_brain_machine_model` 已应用。旧版 PA 会拒绝带 `model` 的 claim，所以 PA 必须先于 Brain 部署。

## 构建与上传

- 构建：`ops/local-console/cli.ts build` 得到 release `46c47e6285f9…`。
- 打包：`ops/cloud/package_release.py`，sha256 `880f1f96…8e2207`，313 277 字节。
- 上传：经 TAT 分 14 块传到 `/root/brain-model`。同时上传 main 的 `install_release.py`（sha256 `c5799994…`）。三个哈希在远端都已校验一致。

## 出网中继手工更新（安装器不支持）

`install_release.py` 发现压缩包里的 `deepseek-egress.py` 与已安装版本不同时，会直接拒绝（`egress_update_not_supported`）。#64 改了中继：claim 现在可以带白名单内的 `model`。所以中继要先手工更新：

1. 确认已安装版本的 sha256 是 `d4205d29…`，即 `5a6dd83` 的版本。新版本 `f5e7361d…` 相对它只多了 claim 的 `model` 字段，并且仍然接受不带 `model` 的旧格式。
2. 在硬暂停、准入已停、空闲的状态下：
   - 旧文件备份为 `/root/brain-model/deepseek-egress.py.d4205d29`；
   - 用 `install -o root -g root -m 0444` 写入临时文件，再原子 `mv` 覆盖；
   - 复核 sha256，并确认两个中继 socket 仍是 active。
3. 中继按连接拉起新进程，下一次连接就会用新文件，不需要重启任何服务。

## 主机顺序

1. `--check-drift`：无差异。
2. `machine-admission {"stopped":true}` → 等待 `active:false` → `pause`。
3. 更新中继（见上节）。
4. `--dry-run` 第一次被拒：`preflight_daemon_reload_clean`。
   - 原因：账本容器 `brain-ledger-rehearsal-api-1`（第 8 项启动）的 transient docker scope 标记为 NeedDaemonReload，与 Brain 无关。
   - 处理：执行 `systemctl daemon-reload`。之后容器的 PID 和启动时间不变，6 个容器全部不变，Brain、两个中继 socket 和 `brain-ledger.service` 都是 active。
   - 第二次预演通过，唯一的单元变化是 `30-deepseek.conf`（指向新的 release 目录）。
5. 安装：`installed_paused`，release 目录为 `/opt/osborn-brain/release-model-46c47e6285f9`，备份在 `deploy-backup-20261009T014839Z-913363`，其他容器不变。
6. `machine-budget-reconcile`：startup `cbe16c57…`，expected = accounted = 9 231 586，evidence `deploy-model-20261009`。
7. `machine-admission {"stopped":false}`。`resume` 已先于对账执行，但当时准入仍是停止的，没有领取任何任务。
   - 第一次尝试解析 startup id 失败、没有发出对账请求；随后解除准入的请求被 `budget_reconciliation_required` 正确拒绝。

## 验证

- `console.py status`：`paused:false`、`claims_stopped:false`、runner `ok`，预算 9.23 / 300 元不变，published 117、held 11。
- PA：`brain_machine_private.runtime_model` 在 01:51:07 记录到 `deepseek-flash`。端到端链路已经打通：Brain claim 上报 → 中继 → PA 记录 → PA 新任务使用该模型。
- 本次没有切换模型；切换方法见 `docs/deployment/CLOUD-INSTALL.md` 中的「切换分析模型」。

## 后续

- 安装器应支持经过评审的中继更新（与 release 一起校验、备份、回退），不要再依赖手工步骤。
- `console.py` 的 status 输出里，`budget_reconciliation` 是一个字符串（startup id），脚本解析时要注意。
