# 部署边界决策：Vercel + 腾讯云 + Mac mini

2026-09-23，用户已确认。此决策替代 2026-09-22 部署方案中 PA/Brain 必须同机及
PA 必须迁出托管平台的前提；不改变 S1/S2 冻结数据契约，不表示已启用云端加工。

| 组件 | 确认的目标 | 职责 |
|---|---|---|
| PA | Vercel | canonical ingest、Reader、用户反馈和可靠 outbox |
| Alpha + OSanalyst | 同一个 Alpha Vercel 项目 | 手工模拟组合、归属/建议/采纳记录、评价和短时回放 |
| Brain | 腾讯云内隔离的 Brain 服务和持久存储 | 评分、Curator、Wiki、检索、任务、成果与回执 |
| Mac mini | 轻量采集连接器 | 复用现有 IMA producer、持久暂存、受限上传、重试、回执 |

OSanalyst 是 Alpha 内部组件，不要求用户使用 DSH；耗时批量回放未来可另设执行
worker，入口与结果仍在 Alpha。Brain 不整体迁入 Vercel Functions。腾讯云 Daoplatform 是优先候选主机，
须通过 [隔离门槛](LINUX-VERIFICATION.md)；共享主机隔离不足则使用独立实例。
此处“独立服务”不表示已分配独立云实例；容量、备份、Linux 依赖和授权需实测。数据库/存储归属按各产品现有契约，
网站运行在 Vercel 不等于其数据库也在 Vercel。

## 跨主机交接

Mac mini → PA canonical ingest → Brain 受控 SourcePack/Feedback → PA ResultPack/receipt。
PA → Alpha 研究候选，Alpha 内部调用 OSanalyst。不得通过共享数据库或跨主机共享
SQLite 文件绕过契约。Mac mini 离线只影响新增上传；云端已有内容仍应可用。

D1 必须明确 HTTPS、服务身份、scope、grant、请求/包大小、超时、幂等和持久回执。
服务凭证只放服务端受控运行配置，不能进入前端或 connector 获得全量权限。
Brain console 公网访问仍需独立鉴权设计，原 loopback 信任不适用于公网。
本决策文档仅建立决策和证据检查项，尚未实现/冻结这些网络协议。

## 门槛调整

- D0：分别盘点 Vercel 项目限制、Brain 目标主机、Mac mini 连接器与备份；不再要求 PA VM 配额。
- D0-P：取消 PA 为同机目标而迁移的要求。未来若主动迁 PA，另做迁移决策。
- D1：Brain Linux 适配、独立身份与持久卷、跨主机传输鉴权和云用途授权。
- D2：隔离合成样例、拒绝路径、重复请求、超时、断线和回执重放。
- D3：Mac mini 连接器；收到字节回执、export_ready 和加工完成必须分别记录。
- D4：Brain 一致性备份和独立位置恢复，量化 RPO/RTO；PA/Alpha 托管数据仍各自验证备份。
- D5：只切换经确认的 Brain 写入者/连接器路由；保留增量、回退与在途调用账本。
- D6：真实授权材料端到端验收，包括 Mac mini 离线时云端已有内容可用。

云复制、PA 展示、外部模型调用仍是不同用途授权；已有本地 grant 不自动获得云授权。
地域、配额、费用、恢复和真人验收未知时继续标未知。选定拓扑不等于批准生产切换。
