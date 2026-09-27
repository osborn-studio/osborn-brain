# Brain 整体迁云方案

2026-09-27。状态：**方案，待 owner 拍板**。本文不授权任何生产变更；每个阶段的执行仍按
[部署边界](../../deployment/TOPOLOGY.md) 与 [Daoplatform 隔离门槛](../../deployment/LINUX-VERIFICATION.md)
逐项取得确认。

## 一句话结论

把 Brain 的全部加工、Wiki 和阅读能力收拢到腾讯云 **Daoplatform** 上已经在运行的隔离单元里，
Mac 只保留 IMA 同步，再加一个把新文章送进 PA 的轻量连接器。本机 Brain 切换后转为只读归档。
路径是 **Mac（IMA）→ PA 标准入库 → 云端 Brain → PA Reader → 反馈回 Brain**，
与 AGENTS 的“PA 是记忆权威”一致。主机不新增费用；持续费用只有 DeepSeek 调用，须先定预算。

## 1. 现状（2026-09-27 只读核对）

| 部分 | 事实 |
|---|---|
| 本机 Brain | launchd `com.osborn.brain-local`，release `2c1b5f3e…`（`main` @ `a682c2d`）；控制台仅 loopback `127.0.0.1:43127`；数据目录 18 MB（sqlite 6.7 MB）；289 篇文档、327 个结果、owner 判断 0、Wiki 修订 0；**1744 个排队任务**（另有 327 成功、6 阻塞、2 失败）；模型走本机固定版本的 Claude CLI（订阅账号，不能搬上服务器） |
| 本机 IMA 收件 | `com.osborn.ima-kb-sync` 每日从 IMA 开放接口（ima.qq.com）拉到本地目录（743 篇、约 13 MB）；Brain 每 60 秒扫描收件。**这些新文章不经过 PA** |
| 云端 Brain | Daoplatform（新加坡轻量，2C8G，Ubuntu）上的 systemd `osborn-brain.service`：`PrivateNetwork=yes`、内存上限 2 GiB、CPU 0.6 核、64 进程；独立 19 GB 数据卷已用 1.9 GB；DeepSeek 与 PA 各一个固定 Unix 出网 socket；release `release-scale-1b137206e7fa`（2026-09-25 起），`deepseek-flash`，`max_jobs=22` 已用满 |
| 云端产出 | PA 侧 22 次执行：17 篇 published、3 篇 validation 失败、1 篇 outcome_unknown、1 篇 revoked；owner 反馈 0 |
| 主机余量 | 负载 0.00，CPU 约 98% 空闲，可用内存约 6 GB，根盘余 34 GB；同机还有 Daoplatform 门户（Caddy/隧道/前端）、Keycloak 库和账本演练容器 |
| PA | Vercel + Supabase；`saved_urls` 中 `ima` 渠道 1086 篇，**最新一篇 2026-09-21**（历史导入）；已有单篇导入脚本 `apps/web/scripts/import-ima-note.mjs`（走 `/api/knowledge-save`，`channel: "ima"`） |
| 新加坡 PostgreSQL | `postgres-nujo9j7v`，仅用于独立清除账本，预付一个月（CNY 362）、**不自动续费**，约 2026-10-25 到期；与本次迁移无直接依赖 |
| 发现的缺口 | 云端的 `osborn-brain.service` 单元和安装/恢复/扩容脚本只在服务器 `/home/ubuntu/brain-deepseek-20260923/`，**不在仓库**；云端部署目前不可从源码复现 |

## 2. 目标架构

```text
IMA 云 ──(每日同步，凭证留在 Mac)──> Mac 本地目录
Mac 连接器 ──HTTPS，受限令牌──> PA /api/knowledge-save（channel=ima，PA 定 canonical id 与去重）
PA 授权批次 ──> 云端 Brain cloud_machine（已上线）──> ResultPack ──> PA Reader
PA 阅读反馈 ──(pending_feedback)──> 云端 Brain 本地账本
云端控制台（Wiki / 判断 / 阅读计划 / 文章检索）──仅经 SSH 隧道访问
本机 Brain ──> 切换后只读归档
```

设计规则：连接器只负责忠实采集和回执，不做去重、不决定路径（AGENTS 的采集端规则）；
文章先进 PA 再进 Brain，不允许 Mac 直接写云端 Brain；云端 Brain 仍只通过已有的两个固定出网
socket 对外通信，不开放通用代理或公网端口。

## 3. 需要 owner 拍板的决定

| # | 决定 | 选项 | 推荐与理由 |
|---|---|---|---|
| A | 主机 | 共享 Daoplatform / 新买独立实例 | **共享 Daoplatform**：实测几乎空闲，隔离单元已稳定运行两天且有资源上限；隔离门槛（§4 M0）不过再改独立实例 |
| B | 云端模型 | DeepSeek（已在用）/ Claude API 按量付费 | **DeepSeek-flash** 并启用已有的 `cloud_machine.budget` 预算账本。本机 Claude CLI 是订阅登录，不能部署到服务器 |
| C | IMA 抓取位置 | 留在 Mac / 搬到云端 | **先留在 Mac**：IMA 凭证不离开本机；代价是 Mac 离线时新文章暂停进入（云端已有内容照常可读）。以后若要去掉 Mac 依赖，另做凭证上云授权 |
| D | 控制台访问 | SSH 隧道 / 公网 + 登录鉴权 | **先 SSH 隧道**：零新增暴露面。日常阅读在 PA Reader；公网控制台需要独立鉴权设计（TOPOLOGY 已要求），放到最后 |
| E | 本机历史数据 | 迁到云端 / 本机只读归档 | **只读归档**：本机 289 篇与 327 个结果保留可查；1744 个排队任务**不迁移**，避免付费重跑，需要的文章改由 PA 授权批次在云端处理 |
| F | 月度预算 | 金额（人民币） | 需 owner 给出总额；预算账本要求官方费率和输入上限，没有默认值 |
| G | 云端失败的 4 篇 | 逐篇重做 / 放弃 | 逐篇看原因后决定，不自动重跑（已付费调用） |

## 4. 分阶段计划

每阶段结束都有回执；任何阶段失败即停在当前状态，只回滚 Brain 自己的部分，
不重启 Docker、不重启主机、不动 Daoplatform 门户与共享服务。

### M0 基线与门槛（只读，0 成本）

- 填写 `/2` 分布式清单与 [隔离门槛](../../deployment/LINUX-VERIFICATION.md) 要求的试运行记录：
  门户与 Keycloak 的健康检查、忙时（不只是空闲快照）的 CPU/内存/磁盘/IO 基线，约定回退阈值。
- 盘点本机 1744 个排队任务的构成（阶段、来源、时间），为决定 E 提供数据。
- 验收：清单与阈值经 owner 确认；未知项保持未知，不猜测。

### M1 云端部署入库（代码，0 成本）

- 把服务器上的 `osborn-brain.service`、安装/升级/恢复脚本收进 `ops/cloud/`，补测试，
  与现有 egress 单元同样走 PR 和 CI；服务器上的版本与仓库逐字节对照。
- 做成 Linux 版“构建 → 校验 → 安装 → 回退”的固定流程（对应本机的 `ops/local-console/cli.ts`）。
- 验收：从仓库构建的 release 在一次性 Linux 环境装起来能通过 runtime check；不接触生产。

### M2 云端升级到当前 main（生产变更，0 模型成本）

- 桥接相关代码自 2026-09-25 起无改动；本次升级带上 Wiki lint、阅读分拣、文章检索和
  安装器修复，使云端具备本机控制台的全部能力。
- 流程：停 Brain → 一致性备份 → 安装 → 以 **暂停领取** 状态启动 → 探针核对 → 保持暂停。
- 验收：服务健康、配置字节核对、同机其他容器身份与启动时间不变。回退：切回原 release。

### M3 控制台访问（配置，0 成本）

- 通过 SSH 本地端口转发访问云端控制台；不改防火墙、不在公网监听。
- 验收：从 Mac 能打开云端控制台并看到 17 篇已发布成果。

### M4 备份与恢复（D4，0 模型成本）

- 云端 sqlite 与状态目录的定期一致性备份，加密后存到主机之外（沿用 batch-20 已验证的
  CMS 加密 + Mac 私有目录解密方式，或另定对象存储）；量化 RPO/RTO。
- 验收：在独立位置恢复出暂停状态的副本，行数、哈希与完整性一致，恢复后不自动扩量
  （预算账本要求先对账）。

### M5 Mac 连接器（PA 仓库，0 模型成本）

- 在 `import-ima-note.mjs` 基础上做批量连接器：扫描 IMA 同步目录，稳定性判断沿用本机收件
  规则（两次观察、间隔 ≥10 秒），持久暂存、有界重试，逐篇记录“已收到 / 已入库 / 已加工”三种回执；
  PA 决定 canonical id 与 duplicate，连接器只展示状态。
- 首次同步边界从 2026-09-21 之后开始，避免重复导入历史 1086 篇。
- 受限令牌只允许 `channel=ima` 的入库，不给全量权限；令牌只放 Mac 私有配置。
- 验收：演练重复提交、断网、PA 超时后的重放，saved/queued/duplicate 语义不变。

### M6 切换（D5，开始产生模型费用）

- 单一写入者交接：本机 Brain 通过安装器迁移移除 `ima_inbox`，转为只读归档；
  Mac 连接器开始向 PA 送新文章。
- 云端启用 `pending_feedback` 与预算账本，按决定 F 设置 `max_jobs` 与预算，解除暂停。
- 回退：停连接器、恢复本机 `ima_inbox` 配置；云端恢复暂停；已产生的反馈与回执全部保留。

### M7 端到端验收（D6）

- 真实链路：IMA 收藏一篇微信文章 → Mac 同步 → PA 入库 → 云端加工 → PA Reader 阅读 →
  owner 反馈 → 云端 Brain 回执。
- Mac 离线演练：云端已有内容照常可读，恢复联网后连接器补传。
- 至少三次真人阅读反馈（SCALE-READINESS 已列为未验收项）。

## 5. 风险与对策

| 风险 | 对策 |
|---|---|
| 共享内核，Brain 影响门户 | systemd 资源上限已在；M0 定阈值并独立监控；越线即停 Brain；不过门槛就改独立实例 |
| 模型从 Claude 换成 DeepSeek，质量变化 | 云端 17 篇已有产出可对比；先小批量并以 owner 反馈为准再扩量 |
| 费用失控 | 预算账本逐次预留、结果未知不退预留、恢复后强制对账；`max_jobs` 双保险 |
| Mac 离线导致新文章中断 | 连接器持久暂存与补传；云端内容不依赖 Mac |
| 云端部署不可复现 | M1 先把单元与脚本收进仓库 |
| 3 篇 validation 失败的共性原因 | 扩量前逐篇排查；不自动重跑 |

## 6. 工作量与顺序

- 代码：M1（Brain，约 2 个 PR）、M5（PA，约 2–3 个 PR）。
- 生产操作：M2、M3、M4、M6，每步单独回执，其中只有 M6 开始产生模型费用。
- 推荐顺序：M0 → M1 → M2 → M3 → M4 → M5 → M6 → M7。M1 与 M5 可以并行开发。

## 7. 本文不包含

- 公网控制台与账号体系（决定 D 之后另行设计）。
- IMA 抓取上云（决定 C 的第二步）。
- 个人推荐 / 清除账本的生产启用，以及新加坡 PostgreSQL 是否续费。
- Alpha / OSanalyst 的任何改动。
