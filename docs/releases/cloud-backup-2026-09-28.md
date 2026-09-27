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

- 新建运维专用 worktree `Osborn-brain-ops`（固定在 `main`，已安装依赖），避免日常开发切分支影响定时任务。
- launch agent `com.osborn.brain-cloud-backup-pull` 已加载，每天本地时间 13:30 运行。
- **尚未生效：** 手动触发时被 macOS 隐私保护（TCC）拒绝读取外置盘（`Operation not permitted`）。
  需要 owner 在“系统设置 → 隐私与安全性 → 完全磁盘访问权限”中加入
  `/Library/Developer/CommandLineTools/usr/bin/python3`，之后再手动触发一次验证。在此之前需手动拉取。

## 顺带发现

- 本机其他访问外置盘的 launchd 任务也被同一限制拦住：GitHubRadar 刷新从 2026-09-12 起失败；
  IMA 每日同步（`com.osborn.ima-kb-sync`）日志停在 2026-09-06，之后没有再运行。
  后者是 M5 连接器的文章来源，需要一并处理（给 `/bin/bash` 同样的权限）。

## 回滚

- `systemctl disable --now osborn-brain-backup.timer`，删除两个单元、脚本与证书；
  `/var/backups/osborn-brain` 与 Brain 内部备份目录中的内容可保留作为历史。
- Mac：`launchctl bootout gui/$(id -u)/com.osborn.brain-cloud-backup-pull` 并删除 plist。
