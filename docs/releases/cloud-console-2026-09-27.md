# 迁云 M3：云端控制台访问上线（2026-09-27）

依据：owner 确认的迁云方案（决定 D：先用 SSH 隧道），以及 2026-09-27 选定“新建隧道专用钥匙”。
设计见 [云端控制台访问](../deployment/CLOUD-CONSOLE.md)，源码在 PR #47。全程未产生模型调用，Brain 保持硬暂停。

## 1. 云端升级（让“专属地址”生效）

| | |
|---|---|
| 升级前 | `release-m2-2c1b5f3ea96f` |
| 升级后 | `release-m3-50378ed81225`，id `50378ed812258f1dcb0591460c07ca522d974a9d0b98f0cdf2c1ac03d37e2f35`，`main` @ `6db8586` |
| 压缩包 | sha256 `a8bca1cc63eee1294b1e157710704bccf124692e215e36972782d4426cf2784b`，与 CI 演练同一 release id |

- 预检：硬暂停保持；已记录本次变更窗口的容器基线；主机阈值全部正常；单元与仓库无差异；门户 200。
- 预演通过，将改动 `30-deepseek.conf`。切换时间 15:29:12–15:29:35 UTC，结果 `installed_paused`；
  部署备份 `deploy-backup-20260927T152918Z-7e32b1`；其他容器未变化；门户 200。
- 回归：新 PID，重启次数 0，ExecStart 指向新 release，`LimitFSIZE` 4 GiB，`PrivateNetwork=yes`。
  在私有网络内：Host `brain-cloud.localhost:43127` → 200，`127.0.0.1:43127` → 200，`localhost:43127` → 403。
  硬暂停保持、完整性 ok、任务 301 条不变；SQLite 文件归 Brain 用户；单元无差异；阈值正常；stderr 无新增。

## 2. 主机侧：隧道账号与桥

- 账号 `brain-console`：系统账号，shell 为 `/usr/sbin/nologin`，无密码。
- 授权文件 `/etc/ssh/osborn-brain-console/authorized_keys`（root，0644），指纹 `SHA256:JC9B1FPV…`，对应 owner Mac 上的专用钥匙。
- sshd 片段 `/etc/ssh/sshd_config.d/60-osborn-brain-console.conf`：
  - `sshd -t` 通过；改动前后 root 的实际策略逐项相同。
  - `brain-console` 的生效策略：`allowtcpforwarding local`、`permitopen 127.0.0.1:43127`、`permitlisten none`、
    `allowstreamlocalforwarding no`、`permittty no`、`forcecommand /usr/sbin/nologin`，agent 与 X11 关闭。
  - 已 `reload ssh`，现有会话不受影响。原 `sshd_config.d` 备份在主机 `/root/brain-m3-2026-09-27/backup-ssh/`。
- 桥：`osborn-brain-console.socket/.service` 已启用（挂在 `osborn-brain.service` 上），只监听主机 `127.0.0.1:43127`。
  主机回环上 `brain-cloud.localhost` → 200，`localhost` → 403；Brain 进程未变化。

## 3. Mac 侧验证

- `~/.ssh/config` 中的 `daoplatform-console`：用户 `brain-console`、专用钥匙、严格主机校验；主机 ed25519 指纹经 TAT 读取后固定。
- `scripts/cloud-console-tunnel.sh`：ssh 监听 `[::1]:43127`，本机 Brain 仍在 `127.0.0.1:43127`，两者互不冲突。
- 经隧道：Host `brain-cloud.localhost` → 200，`localhost` → 403。本机：`127.0.0.1` → 200，拒绝云端名 → 403。
  `brain-cloud.localhost` 解析到 `::1`。
- 浏览器：`http://brain-cloud.localhost:43127/` 显示云端实例（无 IMA 收件配置，任务队列是 2026-09-24 的 PA 机器任务）；
  `http://127.0.0.1:43127/` 是本机实例（有 IMA 收件与 09-09 的阅读计划）。验证后已关闭隧道，按需再开。

## 注意

- 页面标题栏仍写着“MAC MINI”。这是前端固定文案，不能用来区分实例，以地址和页面内容为准；之后可以让云端模式显示“云端”。
- 控制台里的暂停、恢复、停止领取、预算对账，都是对云端生产的真实操作。Brain 在 M6 之前保持硬暂停。

## 回滚

- 访问：
  - 清空 `/etc/ssh/osborn-brain-console/authorized_keys`，钥匙即失效。
  - 删除 sshd 片段，`sshd -t` 通过后 reload。
  - `systemctl disable --now osborn-brain-console.socket`，并删除两个单元。
- 版本：旧 release `release-m2-2c1b5f3ea96f` 仍在，可用 M2 的压缩包（`/root/brain-m2-2026-09-27/`）通过安装器复用该目录回滚。
