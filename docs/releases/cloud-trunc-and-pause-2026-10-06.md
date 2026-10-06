# 云端 Brain：#57 部署与一周停摆事件（2026-09-29 — 2026-10-06）

依据：迁云 M7 验收（[cloud-acceptance-2026-09-28.md](cloud-acceptance-2026-09-28.md)）之后的生产变更与事件。时间为 UTC，另注 CST。

## 1. 部署 #57（截断调用按实际用量计费），2026-09-29

- 来源：main `83e399b`（合并 #57 `codex/truncation-usage`，其前含 #56 模型输出规范化）。
- 构建：`ops/local-console/cli.ts build` → release `c1c0b997a280…`；`ops/cloud/package_release.py` 打包，
  sha256 `48998b36…e6dcad`；经腾讯云 TAT 分块上传到 `/root/brain-trunc`，远端校验一致。
- 主机顺序：`install_release.py --check-drift` → `machine-admission {"stopped":true}` → 等待 `active:false` → `pause`
  → `--dry-run` → 安装（服务 09:01:27 CST 重启）→ 按启动 id 做 `machine-budget-reconcile`（expected = accounted = committed）
  → `machine-admission {"stopped":false}` → `resume`。服务在 09:42:43 CST 再次重启，之后 01:43 UTC 读回
  `paused:false`、`committed_micro_cny 7420446`、published 96、held 9。
- 运行版本：`dependencies.curator.package_root = /opt/osborn-brain/release-trunc-c1c0b997a280/curator`。
- 停服时 systemd 记录的 `status=1/FAILURE` 是已知的退出码问题（`brain-local-runtime.ts` 在 shutdown_timeout/lock_changed 时 exit(1)），
  不是本次发布引入。

## 2. 事件：运行时自动暂停一周（2026-09-29 — 2026-10-06）

**现象**：PA 侧 `brain_machine_private.job` 最后一次 published 为 2026-09-29 01:02 UTC；
2026-09-29 18:34 至 2026-10-05 18:35 的 18 篇新 IMA 文章全部停在 `pending`，最早一篇 2026-10-06 18:34 过期。

**原因**：`src/cloud-machine/runner.ts` 在 `worker.tick()` 抛错时一律 `store.setPaused(true)`（持久暂停、不重试，
避免重复计费的模型调用），只往 `state/logs/service.stderr.log` 写一行不含内容的 JSON。日志中最后一次暂停原因是
`{"component":"pa-machine","state":"paused","reason":"pa_unavailable"}`：一次 PA 接口不可用（时间未记录；同期 PA 有多次生产部署）
即让云端停摆，且没有任何告警。期间预算、`max_jobs`（500，已用约 105）、出网 socket 都正常；`osborn-brain-backup` 每日照常导出，
与暂停无关（`backup_export.py` 不调用暂停）。

**发现**：2026-10-06 owner 要求核查知识闭环时，PA 生产数据显示 18 篇 pending；控制台 `status` 显示 `paused: true`。

**处置**：2026-10-06 08:34 UTC owner 批准后 `POST /api/control/resume`（仅解除暂停，不改配置与预算）。
08:35 起逐篇处理，约 1 篇/分钟；结果见下节。

## 3. 恢复结果

08:35–09:05 UTC 逐篇处理完 18 个积压任务：**16 篇发布、2 篇搁置**（控制台 published 96 → 112，held 9 → 11），
之后运行时空闲、未再暂停。预算账本 `committed_micro_cny` 7 420 446 → 8 698 596，**本次 1.28 元**（约 0.071 元/篇），
累计 8.70 / 300 元；`max_jobs` 已用约 123 / 500。2 篇搁置的具体错误码待在 PA `brain_machine_private.job.error_code` 核对
（处置时 PA 控制台查询页无响应，未取得）。

## 4. 后续

1. **暂时性错误不应持久暂停**：`pa_unavailable`、`transport_outcome_unknown` 这类 PA 侧暂时故障应退避重试（不重复已派发的模型调用），
   只有 journal 冲突、回执无效、磁盘不足等需要人工检查的情况才持久暂停。
2. **暂停要有告警**：至少在 PA 侧（pending 超过阈值、最近一次发布过久）或主机侧（status 为 paused）触发通知。
3. **日志带时间戳**：`service.stderr.log` 的暂停记录应包含时间，便于对照 PA 部署。
4. 发布记录要随部署写入仓库（本次 #57 部署证据此前只在操作员本地，未入库）。
