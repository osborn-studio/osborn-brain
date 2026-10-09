# 云端备份与恢复（迁云 M4）

2026-09-27。云端 Brain 每天生成一份经 Brain 自身校验的备份，加密后拉回 owner 的 Mac，
并能在另一个位置恢复、核对。不购买对象存储，不产生新费用。

```text
Daoplatform 03:30（主机时间，Asia/Shanghai）  osborn-brain-backup.timer
  └─ backup_export.py（root）
       ├─ 经主机回环的控制台桥调用 Brain 备份接口：一致性快照 + 原文 + 成果 + manifest，Brain 自己校验
       ├─ tar + xz（固定顺序）→ openssl cms 加密（AES-256-CBC，RSA 收件人 = owner 的证书）
       └─ /var/backups/osborn-brain/brain-<时间>-<id>.cms + .json（两个 sha256），保留 7 份；Brain 内部备份保留 3 份
Mac 13:30（本地时间）  com.osborn.brain-cloud-backup-pull
  └─ backup_pull.py pull：TAT 分块取回（每块 18 000 字节）→ 核对密文 sha256 → 解密 → 核对明文 sha256
       → 私有目录解压 → Brain 的 verifyBackup（打包成单文件的校验器）→ 只保留密文与说明文件（30 份），
         解密内容当场删除；全部在内置盘 ~/.osborn/brain-cloud-backup/ 下运行
```

## 目标与实测

| 指标 | 值 | 依据 |
|---|---|---|
| RPO | ≤ 24 小时（主机导出），Mac 侧通常再晚 1 小时 | 每日定时；`Persistent=true` 让停机期间错过的导出在开机后补跑 |
| RTO（数据恢复） | 见首次演练回执 | `backup_pull.py drill` 计时：解密、Brain 的 restoreBackup、完整性与逐表行数核对、当前 store 打开 |
| RTO（整机重建） | 未在真实主机上测 | 初始化与恢复见 [HOST-REBUILD.md](HOST-REBUILD.md)；CI `cloud-install` 第 8 步在一次性主机上拆除、重建并从 `.cms` 恢复 |

## 为什么这样做

- **复用 Brain 自己的备份与校验。** `createBackup` 与 Brain 的 store 协同取一致性快照；`verifyBackup`
  逐文件核对清单与权限，并重新计算各表行数与 manifest 比对；`restoreBackup` 只写入空目录。
- **私钥不上云。** 主机只有证书 `/etc/osborn-brain/backup-recipient.pem`；私钥在 Mac 的
  `~/.osborn/brain-cloud-backup/`（0700）。**私钥丢失即所有备份不可恢复**，请另存一份到密码管理器。
- **导出不进 Brain 的数据卷**，写在根盘 `/var/backups/osborn-brain`（root，0700），与 Brain 的配额互不影响。
- **只在 Brain 运行时导出。** 服务用 `Requisite=`，只经回环访问控制台桥（`IPAddressAllow=localhost`），
  文件系统只读，仅导出目录与 Brain 内部备份目录可写，资源受限并归入 Brain 的 slice。
- **取回只用 TAT 只读命令**（`ls`、`cat`、`tail | head | base64`），不新增任何登录权限。

## 恢复

1. `backup_pull.py drill --export <.cms> --key … --cert … --work <新目录>`：得到 `<新目录>/restored`，
   内含通过 Brain 校验的 `brain.sqlite`、原文快照、成果与配置。
2. 在目标主机上以停止状态替换 `state/` 中对应内容，SQLite 附属文件交还 Brain 用户后启动；保持硬暂停。
3. **恢复后禁止自动扩量。** 预算账本随数据库回退；恢复后必须与 PA 执行记录和供应商账单对账
   （`/api/control/machine-budget-reconcile`），确认剩余额度后再解除暂停。

## 安装

主机（root，经 TAT）：证书放到 `/etc/osborn-brain/backup-recipient.pem`（0644）；
`install -d -m 700 /var/backups/osborn-brain`；脚本放到 `/opt/osborn-brain/backup/backup_export.py`；
两个单元放到 `/etc/systemd/system/`，`systemd-analyze verify` 后 `systemctl enable --now osborn-brain-backup.timer`。

Mac：在 `~/.osborn/brain-cloud-backup/` 生成 RSA 3072 私钥与自签证书，然后运行
`python3 ops/cloud/install_pull_agent.py [--import-from <已有密文目录>]`。

macOS 的隐私保护（TCC）不允许 launchd 任务读取存放本仓库的外置盘，所以 launchd 实际运行的是
装在内置盘上的部署副本，与本机 Brain 运行时装在 `~/Library/Application Support` 同理；仓库代码仍只在外置盘：

- `~/.osborn/brain-cloud-backup/bin/backup_pull.py`：从 `ops/cloud` 复制；
- `~/.osborn/brain-cloud-backup/bin/backup-verifier.js`：`bun build ops/cloud/backup-verifier.ts` 的单文件产物，
  只含 Brain 的 `verifyBackup`；
- `~/.osborn/brain-cloud-backup/exports/`：密文与说明文件（保留 30 份，每份约 0.5 MB）；
- 日志在 `~/Library/Logs/osborn-brain-cloud-backup-pull.log`。

恢复演练（`drill`）是人工操作，照常在仓库里用 `--repo` 运行。代码更新后重新运行安装脚本即可替换部署副本。

## 验证

- `ops/cloud/test_backup_export.py`、`test_backup_pull.py`、`test_backup_units.py`：等待判定（只接受新的、
  已校验、完整的备份）、确定性打包、保留策略、分块、安全解压、真实 openssl 加解密往返与篡改拒绝。
- CI `cloud-install` 第 7 步：在模拟主机上由 systemd 真实触发导出，本地取回并通过 Brain 的 verifyBackup，
  再做恢复演练（完整性、逐表行数、暂停状态、当前 store 打开后数据库不变），最后启用定时器。
