# PA → Brain Jev 专用授权契约（源码，未启用）

协议 `pa-brain-jev-grant/1`。本切片新增授权存储、受限查询和派发前 hook，
不启用现用 cloud_machine 队列，不部署数据库迁移，也不自动授权历史文章。

## PA 权限

依赖机器任务既有 owner 身份与启用开关，另加默认关闭的 `BRAIN_JEV_GRANTS_ENABLED=owner`。
用户会话在 `/api/brain-machine` 使用 shadow_authorize / shadow_revoke；集成 token 与 worker
不能签发或撤销。worker 只能在 `/api/brain-machine-worker` 请求 shadow_check。
授权参数为 grant_id、job_id、精确 pins 与 authorize_typesafe=true；撤销/检查仅传两个 ID。
独立 RPC brain_jev_access 保留原机器 RPC 行为；表不能由 anon/authenticated/service_role 直接访问。

每个授权固定 TypeSafe、evidence_shadow、jev-1.13.0，绑定 owner/job/pins。
有效期取父任务剩余期限与 24 小时的较小值。相同 ID 重放不会延长，撤销记录追加且不可变。
父任务撤销/到期、正文/版本/归属/捕获代际变化均拒绝检查；返回仅含元数据，不含正文。
授权不是计费额度：真实队列还必须使用持久预算预留与未知结果账本。

## Brain 派发

preparePaJevGrant 捕获已验证的 PA source；核对本次 ReviewInput.document 与既有
articleBody(source.body) 完全一致，再通过固定 PA Unix 代理查询，不缓存授权。
返回值必须逐项匹配协议、owner/job/grant/pins、provider/purpose/model。
校验 checked_at 不超过 5 秒，未来偏差最多 1 秒；异常时拒绝。
reviewShadow 的 beforeDispatch 异步 hook 受整体期限限制，完成后同步检查授权与暂停，再调用 fetch。
拒绝或超时只清理自己未派发的 pending 标记，不生成虚假的供应商失败回执。

这是派发前快照，不是跨主机原子撤销：PA 检查提交后仍可能发生撤销。
本地核验窗口最多 5 秒，代理排队窗口另有最多 5 秒；已经发出的请求无法追回。
真实接线前必须明确这个窗口，并将授权到期时间传播到代理最晚派发时间，不能把文档中的
“重新核验”宣称为零窗口撤销。

## 启用前剩余门槛

- 将 grant ID 与持久队列任务绑定，安装包闭包、运行时配置与 Jev Unix 客户端接线。
- 将远端授权期限传播到代理；准确映射 rejected/unknown，未知结果不退款或重发。
- 一致性备份和外部撤销账本：只恢复旧 PA 数据库可能复活撤销记录，恢复后必须保持开关关闭，
  先核对账本/重新授权。此次 rollback 只撤回 RPC 执行权，保留授权与撤销证据。
- 先验证 Linux 合计资源隔离，再迁移、显式授权单篇、派发和验证回执。千篇开关保持原状。
