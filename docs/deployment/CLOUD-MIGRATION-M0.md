# 迁云 M0：基线与门槛（2026-09-27）

[迁云方案](../superpowers/specs/2026-09-27-brain-cloud-migration-design.md) 的第一阶段，全程只读。
owner 已确认决定 A–G 按推荐执行，模型预算为 **每月人民币 300 元**。
原始观测（主机身份、sysstat 历史、`/2` 清单与检查报告）保存在仓库外的私有证据目录，此处只放摘要。

## 1. Daoplatform 负载基线

来源：主机 sysstat 历史，2026-09-19 至 2026-09-27，每 10 分钟一个采样点；只读 TAT 命令。

| 指标 | 9 天观测 |
|---|---|
| CPU（2 vCPU） | 日均使用 1.7–2.3%；10 分钟峰值 30.5%（2026-09-24，即云端 20 篇批处理当天），其余各天 ≤ 6.2% |
| 可用内存（总 7685 MiB） | 最低 5830 MiB（同样在 2026-09-24） |
| 磁盘 IO（vda） | await 最高 0.2 ms，%util 最高 2.9% |
| 1 分钟负载 | 最高 2.24 |
| 根盘 / inode | 79 GB 中余 34 GB（55%）；inode 使用 10% |
| Brain 数据卷 | 独立 loop ext4 18.7 GB，已用 1.9 GB（这个卷本身就是 Brain 的磁盘配额） |
| Brain 单元上限 | MemoryMax 2 GiB，CPUQuota 60%，TasksMax 64，`PrivateNetwork=yes` |

局限：10 分钟均值会抹平短时尖峰；过去 9 天里主机上最重的负载就是 Brain 自己的批处理，
所以“忙时”基线包含了 Brain 本身。

## 2. 共享服务身份与健康基线

| 服务 | 启动时间（UTC） | 重启次数 | 状态 |
|---|---|---|---|
| daoplatform-public-portal-caddy-1 | 2026-09-11 05:18 | 0 | running |
| daoplatform-public-portal-tunnel-server-1 | 2026-09-11 03:28 | 0 | running |
| daoplatform-public-portal-frontend-1 | 2026-09-24 09:57 | 0 | running |
| daoplatform-public-frontend-1 | 2026-09-11 03:24 | 0 | running |
| public-zone-keycloak-db-1 | 2026-07-26 11:44 | 0 | running，healthy |
| brain-ledger-rehearsal-api-1 | 2026-09-24 20:33 | 0 | running（Brain 账本演练，256 MiB 上限） |

两个 `daoplatform-public-caddy-1` / `tunnel-server-1` 容器处于 created（从未启动），保持原样。
除 Brain 自己的历史一次性脚本外，主机没有失败的 systemd 单元。

门户 `https://daoplatform.ai/`：从 Mac 连续 20 次请求全部 200，总耗时 p50 1.13 s、p95 1.14 s、最大 1.38 s
（含跨境网络，只作为同一观测点的对比基线）。

## 3. 回退阈值提案（待 owner 确认）

任何一项触发：只执行 `systemctl stop osborn-brain`（保留数据用于诊断），然后报告。
**绝不**重启 Docker、重启主机或停止共享服务。监控中断本身也视为触发。

| 类别 | 触发条件 |
|---|---|
| 门户可用性 | `daoplatform.ai` 连续 2 次检查出现非 2xx/3xx |
| 门户延迟 | 连续 10 次检查的 p95 超过基线 2 倍（从 Mac 测 > 2.3 s） |
| Keycloak | 健康状态不是 healthy |
| 共享容器 | 任一容器的 ID、启动时间或重启次数发生变化 |
| 主机内存 | 可用内存 < 3 GiB（基线最低 5.8 GiB，Brain 上限 2 GiB） |
| 主机 CPU | 10 分钟均值 > 60% 且持续 30 分钟 |
| 根盘 | 剩余 < 20 GB，或 inode 使用 > 50% |
| Brain 数据卷 | 使用率 > 80%，此时停止领取新任务 |
| 磁盘 IO | await 持续 10 分钟 > 20 ms |

监控方式：主机 sysstat（10 分钟）加上变更窗口内每 5 分钟一次、从 Mac 发起的门户与容器身份检查。
试运行窗口：M2 升级与 M6 切换各自单独确认。

## 4. 本机队列构成（决定 E 的依据）

本机 1744 个 queued 任务 = 289 篇文章各自的 6 个后续阶段（规则评分、语义评分、Curator、
引用校验、提交、导出），289 篇都停在规则评分（第一个加工阶段）之前，付费从语义评分开始。按设计，每批都需 owner 在收件箱手动勾选
才会派发，所以并非故障。本机实际完成全流程的约 5 篇；另有 5 个导出被禁用而阻塞、1 个预算阻塞、
2 个 Curator 引用不一致失败。按决定 E：这些任务不迁移，文章经 M5 连接器进入 PA 后由云端按预算处理。

## 5. `/2` 分布式清单

已填写 20 项有证据的事实，检查器按预期返回 exit 2、`status: blocked`（缺 35 项）。
报告仍固定为 `evidenceVerified: false`、`productionAuthorized: false`。缺失项归属：

- M1/M2：`brain_log_retention`（journald 当前无显式上限，已用 355 MB）、`brain_disk_high_water`
  （尚未配置）、`brain_pack_limits`、`brain_domains`、`brain_network`
- M3：`brain_console_auth`（SSH 隧道）
- M4：备份接收方、地域、加密、保留期、RPO、RTO
- M5：全部 `connector_*`、`mac_mini_connector_identity`、`connector_pa_ingest_auth`
- M6：`brain_writer_cutover_window`、`connector_route_cutover_window`、PA outbox / 传输鉴权 /
  重试幂等 / 回执各项，以及云加工、云复制、PA 展示三项用途授权的证据
- 不在本次范围：Alpha / OSanalyst 三项

## 6. 预算落地说明（M6 使用）

`cloud_machine.budget` 以预算 ID 为单位，并且不可变；同一 runtime 更换预算 ID 会拒绝启动。
“每月 300 元”落地为每月一个新 ID（例如 `deepseek-2026-10`），额度 `limit_micro_cny = 300000000`。
费率与输入上限必须在 M6 当天按 DeepSeek 官方价格核对后填写；每次换月都走一次显式迁移并对账，
不能靠改名清零。

## 7. 结论

主机余量充足，隔离单元已有资源上限；共享 Daoplatform（决定 A）没有发现阻碍。
M0 在 owner 确认第 3 节阈值后完成。M1（部署入库，只写代码）不依赖阈值，可以随即开始。
