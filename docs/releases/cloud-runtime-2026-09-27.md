# 迁云 M2：云端 Brain 升级到 main（2026-09-27）

目标：Daoplatform（腾讯云新加坡轻量，`lhins-cafjip8t`）上的 `osborn-brain.service`。
依据：owner 2026-09-27 确认的迁云方案（决定 A–G）与 [M0 阈值](../deployment/CLOUD-MIGRATION-M0.md)；
流程见 [云端安装流程](../deployment/CLOUD-INSTALL.md)。全程未产生模型调用。

## 版本

| | release | 源码 |
|---|---|---|
| 升级前 | `release-scale-1b137206e7fa`（2026-09-25 起） | 未入库的一次性脚本部署 |
| 升级后 | `release-m2-2c1b5f3ea96f`，id `2c1b5f3ea96f4f1a4cce875afb376f46bf8567629b01a9d9a68d532e38d83750` | `main` @ `a10b3ec` |

压缩包 sha256 `8fb0a22c2e726c21bc1ab61509c47a471bda77644789c42348e506ecf5130908`（305 818 字节），
与 CI `cloud-install` 演练使用的压缩包逐字节相同。

## 步骤与回执（时间为 UTC）

1. 构建与打包：从 `main` 构建，打包两次结果一致。
2. 传输：通过 TAT 分块上传到主机的 root 私有目录（压缩包 10 块），压缩包与两个脚本的 sha256 在主机上核对一致。
3. 暂停与基线：线上 `pause_intent` 原为 0（22 篇上限已用满，所以没有在加工）；
   经控制台 API 硬暂停（14:27:58），会话令牌未落盘、未打印。记录了 8 个共享容器的身份基线。
   主机检查首次报 `monitoring_gap:io`：主机上的 sysstat 把 `DEV` 放在最后一列，
   修复为 PR #45，修复后的脚本在主机上检查全部通过（IO 等待 0.78 ms）。
4. 单元差异（只读）：只有 `osborn-brain.service` 不同（描述、`LimitFSIZE`），与预期一致。
5. 预演：新 release 解压为 Brain 用户所有、只读；沙箱校验、新旧版本兼容性、runtime check、日志轮转校验全部通过；
   服务 PID 与重启次数未变，临时目录已清理。
6. 切换（14:32:55–14:33:22）：`installed_paused`，部署备份 `deploy-backup-20260927T143307Z-f30ec6`，
   其他容器未变化。切换前后门户均为 200（1.13 s / 1.145 s）。
7. 回归：新 PID 2354060、重启次数 0、`/api/health` 200；ExecStart 指向新 release；
   `LimitFSIZE` 4 GiB、内存 2 GiB、CPU 60%、`PrivateNetwork=yes`；硬暂停保持、数据库完整性 ok、任务 301 条不变；
   配置只改了 Curator 路径（`max_jobs=22`、provider 不变）；SQLite 三个文件均归 Brain 用户；
   `/etc/logrotate.d/osborn-brain` 已安装；单元与仓库无差异；主机阈值全部正常；切换后 stderr 无新增。

## 现状与注意

- Brain 保持硬暂停，直到 M6。暂停期间机器轮询停止（最后一次 PA 调用 14:27:39），PA 侧反馈暂不同步。
- stderr 中 378 条 `pa-machine-feedback delivery_pending` 写于 2026-09-25，不是本次升级产生的；M6 前核查其含义。

## 回滚

旧 release `release-scale-1b137206e7fa` 与部署备份均保留。回滚步骤：停 Brain；把
`deploy-backup-20260927T143307Z-f30ec6/units/` 下的主服务与 drop-in 放回 `/etc/systemd/system/`，
恢复其中的 `runtime.json`；`systemctl daemon-reload`；按安装器的方式把附属文件归还 Brain 用户后启动；
确认健康检查与暂停状态。数据库无 schema 变化，一般不需要恢复（必要时使用备份中的 `brain.sqlite`）。
旧 release 没有仓库打包的压缩包，所以不能直接用安装器回滚。
