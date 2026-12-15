# 云端备份与恢复（迁云 M4）

2026-09-27 初版，2026-12-15 补充拉取修复与传输选型（仅源码，未部署）。
云端 Brain 每天生成一份经 Brain 自身校验的备份，加密后拉回 owner 的 Mac，支持异地恢复和核对。

```text
Daoplatform 03:30（主机时间，Asia/Shanghai）  osborn-brain-backup.timer
  └─ backup_export.py（root）
       ├─ 经主机回环的控制台桥调用 Brain 备份接口：一致性快照 + 原文 + 成果 + manifest，Brain 自己校验
       ├─ tar + xz（固定顺序）→ openssl cms 加密（AES-256-CBC，RSA 收件人 = owner 的证书）
       └─ /var/backups/osborn-brain/brain-<时间>-<id>.cms + .json（两个 sha256），保留 7 份；Brain 内部备份保留 3 份
Mac 13:30（仓库模板为本地时间，冬季太平洋时间对应次日北京 05:30）  com.osborn.brain-cloud-backup-pull
  └─ backup_pull.py pull：TAT 逐块校验并续传（每块 18 000 字节）→ 核对密文 sha256 → 解密 → 核对明文 sha256
       → 私有目录解压 → Brain 的 verifyBackup（打包成单文件的校验器）→ 只保留密文与说明文件（30 份），
         解密内容当场删除；全部在内置盘 ~/.osborn/brain-cloud-backup/ 下运行
```

## 目标与实测

| 指标 | 值 | 依据 |
|---|---|---|
| RPO | 目标 ≤ 24 小时（主机导出），Mac 侧另计调度差和实际传输用时 | 每日定时，`Persistent=true` 让停机期间错过的导出在开机后补跑。Mac 需核对最后成功回执与 captured_at |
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
- **取回只用 TAT 只读命令**（`ls`、`cat`、主机已有的 `python3 -I -B` 只读指定范围），不新增任何登录权限。

## 传输选型与故障处理（2026-12-15）

据现场反馈，Mac 最后成功于 10-23，密文已超过 22.9 MB，单次耗时超过 2.5 小时。
[首次演练](../releases/cloud-backup-2026-09-28.md)的 30 块已增至至少 1,273 块。
原来的 120 秒限制分别约束单次 CLI 调用和主机命令，超时会中断运行。旧代码也可能把短块拼入密文，
到整包比对才失败。未接触现场数据，无法归因到某一个块，也未验证恢复。

| 路径 | 云端变更 | 费用与安全影响 |
|---|---|---|
| TAT 分块（当前默认） | 复用现有实例、TAT 授权和 Python，免装服务、免开入站端口，无新桶或密钥 | [助手功能免费](https://cloud.tencent.com/document/product/1340/50825)，仍消耗实例资源和调用配额。命令历史含密文片段，限制历史读取权限。往返次数随文件增长 |
| 私有 COS 中转 + 短时预签名 HTTPS | 新建同地域私有桶，禁公网匿名访问，设置短生命周期。另设上传任务和限前缀 PUT 授权，签发方用临时凭证生成仅限单对象的 GET 链接，经受控通道给 Mac。需允许上传任务出站，不开放主机入站，不放宽仅回环的导出单元 | [标准存储、请求及外网下行](https://cloud.tencent.com/document/product/436/53863)按地域和用量计。按 22.9 MB × 30 次约 687 MB/月下行，未计增长和重试。只暂存 CMS，说明文件走 TAT。[持有链接即可下载](https://cloud.tencent.com/document/product/436/14116)，禁止写入日志、命令历史或回执 |
| SSH 上的 scp/SFTP 或 rsync | 新设受限只读账号和专用 SSH 公钥，固定主机指纹。仅向指定来源或私网开放 SSH 安全组，另建仅含密文与说明的只读目录，保留原目录 root 0700。SFTP 限目录，rsync 需服务端程序与受限命令 | 无需桶。核算实例公网流量、超额费及可能的私网费用。增加登录入口、主机密钥核验和轮换责任，禁交互 shell 与转发 |

**长期推荐私有 COS 中转**，可将上千次控制面命令缩减为对象传输，无需开放 SSH。
具体报价和现场耗时未知。待 owner 批准费用、地域、授权和清理策略后再实现、演练。
当前只启用 TAT，`--transport cos` 与 `--transport ssh` 会在访问前返回 `transport_disabled`。
任何路径都须保留双哈希、Brain 校验和 Mac 独占解密私钥的边界。

### 当前 TAT 修复

- [TAT 命令输出最多保留 24 KB](https://cloud.tencent.com/document/api/1340/52695)。
  18,000 字节经 Base64 后已有 24,000 字符，还需偏移和 SHA-256，继续增大收益很小。
  每次只读一块并在主机内存中计算摘要。拒绝截断标记、非法编码、错偏移、错长度和摘要不符。
  同源摘要用于发现传输损坏，不提供独立的主机身份或签名保证。
- 列表、说明文件和密文读取的 TAT 失败最多尝试三次，退避 2、4 秒。只重试读取，不重放托管写操作。
  `--transfer-timeout` 默认 21,600 秒，限制所有 TAT 调用、轮询与退避，后续本地解密和校验另计。
  `pull_progress` 记录首块、每 50 块和末块的已核验、复用及总字节数和耗时。
  `pull_read_failed` 记录偏移、尝试次数与错误码。进度写 stderr，最终结果写 stdout。
- 中断或 `transfer_timeout` 后，同一目标目录重跑会在锁内重验 `.pull.partial`（0600）中的密文块，
  只重取缺失和损坏部分。仅复用文件名、密文摘要、长度和分块规格均相同的最新导出。
  若等到新导出出现会重新开始，建议在下一次导出前重试。整包密文不符即丢弃断点。
  通过全部校验后才发布正式文件并清理断点。失败期间不淘汰旧备份。
- 上线需另行批准安装 Mac 副本。验收时核对 `pulled_verified`、最新导出时间、双哈希和 Brain 校验，
  再做隔离恢复演练。源码测试不能证明定时任务已恢复。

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
- `~/.osborn/brain-cloud-backup/exports/`：密文与说明文件（保留 30 份，另预留一份断点和解密校验空间）；
- 日志在 `~/Library/Logs/osborn-brain-cloud-backup-pull.log`。

恢复演练（`drill`）是人工操作，照常在仓库里用 `--repo` 运行。代码更新后重新运行安装脚本即可替换部署副本。

## 验证

- `ops/cloud/test_backup_export.py`、`test_backup_pull.py`、`test_backup_units.py`：等待判定（只接受新的、
  已校验、完整的备份）、确定性打包、保留策略、分块、安全解压、真实 openssl 加解密往返与篡改拒绝。
- CI `cloud-install` 第 7 步：在模拟主机上由 systemd 真实触发导出，本地取回并通过 Brain 的 verifyBackup，
  再做恢复演练（完整性、逐表行数、暂停状态、当前 store 打开后数据库不变），最后启用定时器。
