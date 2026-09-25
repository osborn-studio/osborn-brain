# Jev 云端受限出网：代理层开发预览

本切片提供可独立验收的 Unix socket 代理与客户端，尚未接入运行时或启用服务。
[本地队列](JEV-QUEUE.md) 对 cloud_machine / unix-egress 的拒绝保持有效。
代理通过合成数据测试不等于 PA 真实文章已有 Jev 用途授权。

## 固定权限与调用边界

- 独立用户 osborn-brain-jev-egress；独立 socket `/run/osborn-brain-jev-egress/jev.sock`。
- systemd LoadCredential 读取 typesafe.json；worker 只发送非凭证占位值，客户端剥离全部调用方 headers。
- 固定 HTTPS `api.typesafe.ai/v1/systemone`，模型 jev-1.13.0；请求不能选择地址、凭证或用途。
- 仅接受既有 evidence-shadow-v2 的固定选择题模板与三种判定，不允许追加工具、流式输出或任意问题。
- 正文最多 100 KB，1–8 条 claim、每条最多 2 KB；JSON 编码请求最多 750 KB，响应最多 64 KiB。
- 每个 socket 激活进程只处理一次连接；校验 worker UID，5 秒请求派发有效期，25 秒上游期限，35 秒进程期限。
- 无自动重试、无重定向、无请求正文或凭证日志；客户端继续核验返回模型和判定结构。
- 代理专有 X-Osborn-Egress-Stage 区分 rejected/dispatched/unknown；缺失或无效值视为 unknown。
  不能从 HTTP 状态码推断免费重试；未来接入队列时必须保留未知调用预留，不能仅凭错误重发。
- socket 每分钟最多 10 次激活，backlog=4；触发限流后需要核查并显式恢复，不是付费预算替代品。
- Jev 凭证限定为 20–512 位字母、数字、点、下划线与短横线；当前验证过的 key 格式在此集合内。

单服务模板限制为 96 MiB、CPUQuota=5%（单核份额）、禁用 swap。此值不等于整机 CPU 5%。
部署时必须将该代理与 Brain、DeepSeek、PA 代理放进同一受控父 slice，验证所有子服务合计
仍不超过已批准的 2 GiB 与整机 CPU 30%，不能把独立子服务限额视为总量证明。
目前没有安装或修改 Daoplatform 的服务、网络、存储和 cgroup。

## 启用前仍需完成

1. [PA 专用授权源码](JEV-PA-GRANTS.md) 已建立，尚未部署；PA 签发独立 TypeSafe/evidence_shadow 授权，绑定 owner、原文 hash、版本、用途与期限；
   不能继承 DeepSeek grant。定义撤销/过期及备份恢复后的失效规则。
2. Brain 在入队及派发前核验该授权，队列重启后重新核验；暂停、未知结果和消费账本保留现有约束。
3. 接入安装包与运行时，继续隔离 API Key；验证 socket UID/GID/路径及错误回执。
4. 将旁路私有正文、队列与回执纳入一致性备份和撤销清理，再对一篇获准文章试跑。
5. Linux 主机上验证父 slice、socket 激活、期限、停止、回滚及其他服务基线。通过后再提高批量上限。

本次仅提交源码；不通过移除原有配置拒绝来冒充完整云端闭环。

## 2026-09-24 派发期限与预算接线（源码，未启用）

PA 授权 fence 携带绝对 `notAfterMs`，取授权到期、checked_at 新鲜期和本机单调计时
剩余窗口的最小值。新的 relay transport 要求此期限；不能在客户端重新给过期授权续五秒。
固定 Unix 客户端逐次检查 socket 身份，剥离调用方凭证和 headers，再把原期限交给代理。
代理读取/校验后检查期限，TLS 建连前后、发送 HTTP 正文前检查 wall clock 和 monotonic 期限；
到期或 DNS/TCP/TLS 建连失败直接返回 rejected。开始发送之后仍存在不可消除的调度/撤销窗口，不声称跨主机原子撤销。

只有固定 relay transport 的阶段元数据参与预算判断；普通 HTTPS fetch 的同名 header 不构成证明。
- 客户端明确发送前校验失败、或 rejected 且 HTTP 非成功：删除本次 pending 标记，队列转 blocked，释放本次预留；不自动重试。
- unknown、断线、缺失/异常阶段，或 rejected 与成功状态矛盾：保留 pending 和 running 预留，
  队列要求人工核对且不派发下一项；不伪造“供应商已失败”的回执。
- dispatched：验证成功或明确 HTTP 错误都保留预留；成功状态但响应无效、读取失败等仍视为结果未知。
  同一有效回执只本地重放，不产生新调用。

该批次提供队列 transport 接口、客户端安装闭包和合成拒绝/过期/重启验收。现用 runtime 的
cloud_machine/unix-egress 与 shadow_review 组合仍被拒绝；尚未完成 PA 成果/陈述授权、
外部恢复账本、云端配置和父 slice 合计资源验收，因此不启用云端 Jev。DeepSeek 主队列不依赖本功能。
