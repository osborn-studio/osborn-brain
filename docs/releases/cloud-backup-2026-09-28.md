# 迁云 M4：云端每日加密备份上线（2026-09-28 北京时间）

依据：owner 确认的迁云方案（M4），源码见 PR #49（`main` @ `6235515`），设计见
[云端备份与恢复](../deployment/CLOUD-BACKUP.md)。未购买新资源，全程无模型调用，Brain 保持硬暂停。

## 1. 主机安装与首次导出（时间为 UTC）

- 已安装：证书 `/etc/osborn-brain/backup-recipient.pem`（0644，仅证书；上传前已确认不含私钥）、
  `/var/backups/osborn-brain`（root，0700）、`/opt/osborn-brain/backup/backup_export.py`、
  `osborn-brain-backup.service/.timer`。`systemd-analyze verify` 通过。
- 首次导出 16:50:16–16:50:24（8 秒）：`result: success`，
  导出文件 `brain-20260927T165018Z-982e7dd1.cms`，Brain 备份 `backup-982e7dd1-053d-4c58-a276-3afa4cce5418`；
  明文 536 448 字节，密文 537 542 字节，收件证书 sha256 `487218bd…`。
- 定时器已启用：下一次在北京时间 2026-09-28 03:30（`Persistent=true`，随机延迟 10 分钟以内）。
- Brain 未受影响：PID 与重启次数不变，硬暂停保持；导出前后主机阈值检查全部正常。

## 2. Mac 拉回并校验

- `backup_pull.py pull`：`pulled_verified`，经 TAT 分 30 块取回，用时 135 秒；密文与明文 sha256 均一致。
  主机端用 OpenSSL 3 流式加密，Mac 端用系统自带的 openssl 解密，两端互通；解密后通过 Brain 的 `verifyBackup`。
- 本地只保留密文与说明文件：`/Volumes/AIMATE_WORK/Developer/_backups/brain-cloud/`（0700）。

## 3. 恢复演练与 RTO

- `backup_pull.py drill`：`restore_verified`。完整性 ok；18 张表的行数与 manifest 全部一致
  （文档 21、版本 21、任务 301、成果 158、事件 938、回执 39）；恢复出的数据库处于暂停状态；
  当前 store 打开后逻辑内容不变。
- **RTO（数据恢复）**：已有密文时 0.2 秒；从主机最新一份导出算起，加上 135 秒拉取，约 2.5 分钟即可得到一份经校验的数据。
  **整机重建未测**：需要新主机的初始化脚本（不在 M4 范围）。
- 演练恢复出的明文目录已在记录结果后删除。
- **RPO**：主机导出 ≤ 24 小时，Mac 侧通常再晚约 1 小时。

## 4. Mac 每日拉取

- 首次安装时，launch agent 被 macOS 隐私保护（TCC）拒绝读取外置盘（`Operation not permitted`）。
- 解决方式（PR #51）：不放宽"完全磁盘访问权限"，改为让 launchd 运行装在内置盘上的部署副本，
  与本机 Brain 运行时装在 `~/Library/Application Support` 同理；仓库代码仍只在外置盘：
  - `~/.osborn/brain-cloud-backup/bin/backup_pull.py`（从 `ops/cloud` 复制）；
  - `~/.osborn/brain-cloud-backup/bin/backup-verifier.js`（`bun build` 打包 Brain 的 `verifyBackup`，245 KB）；
  - `~/.osborn/brain-cloud-backup/exports/`（已导入首份密文）。
- 验证：安装后 `launchctl kickstart` → 退出码 0，结果 `up_to_date`（launchd 下 TAT 与打包校验器均正常）。
  每天本地时间 13:30 运行，日志在 `~/Library/Logs/osborn-brain-cloud-backup-pull.log`。
- 外置盘上 `_backups/brain-cloud/` 的首份密文保留为额外副本，之后的每日密文存放在内置盘（30 份约 15 MB）。

## 顺带发现

- IMA 每日同步（`com.osborn.ima-kb-sync`，代码在外置盘）原先被 TCC 拦住。owner 给 `/bin/bash` 开启完全磁盘访问权限后，
  launchd 下的探测返回 `SSD_OK`；同步脚本以 `--dry-run --limit 1` 在 launchd 下已能运行到请求 IMA 接口，
  但 IMA 服务端返回 `-200`，要求把本机 IMA skill 从 1.1.9 升级到 1.1.10。升级需要从 IMA 官方下载，由 owner 决定。
  这是 M5 连接器的文章来源。
- 更正：此前记录的“GitHubRadar 刷新从 2026-09-12 起失败”不对。那是 stderr 里 09-12 的旧报错；
  它每天都在运行，2026-09-27 那次状态为 `degraded`（70 个中 32 个 GitHub 元数据失败、3 个扫描失败），
  退出码 3 表示这个降级状态，与权限无关。

## 回滚

- `systemctl disable --now osborn-brain-backup.timer`，删除两个单元、脚本与证书；
  `/var/backups/osborn-brain` 与 Brain 内部备份目录中的内容可保留作为历史。
- Mac：`launchctl bootout gui/$(id -u)/com.osborn.brain-cloud-backup-pull` 并删除 plist。
