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
同一任务同时最多一个未撤销、未到期授权；不同 ID 的并发提交也不能创建第二份。
有效期取父任务剩余期限与 24 小时的较小值。相同 ID 重放不会延长，撤销记录追加且不可变。
父任务撤销/到期、正文/版本/归属/捕获代际变化均拒绝检查；返回仅含元数据，不含正文。
授权不是计费额度：真实队列还必须使用持久预算预留与未知结果账本。

## Brain 派发

preparePaJevGrant 捕获已验证的 PA source；核对本次 ReviewInput.document 与既有
articleBody(source.body) 完全一致，再通过固定 PA Unix 代理查询，不缓存授权。
返回值必须逐项匹配协议、owner/job/grant/pins、provider/purpose/model。
校验 checked_at 不超过 5 秒，未来偏差最多 1 秒，并以本机单调计时限制整个查询到派发窗口；异常时拒绝。
reviewShadow 的 beforeDispatch 异步 hook 限制为总时限的三分之一且最多 5 秒；余下预算不足一半时不派发。完成后同步检查授权与暂停，再调用 fetch。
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

## 维护边界

关闭 Jev 专用开关不影响会话撤销；关闭整个机器通道仍会拒绝全部路由。全局停用期间如需撤销，
必须走受控服务端维护流程，重新开启前核查撤销结果，不能把失败的 HTTP 请求当作已撤销。
父任务及不可变授权记录会限制账号物理删除，需独立保留/清除决策，不做级联删除。
rollback 保留表，所以不得直接重新执行建表迁移；完成证据核查后，由受控迁移只恢复 RPC 执行权。
后续真实队列接线还必须绑定 Curator 成果摘要和 source_claim 列表；当前 helper 只绑定原文，
不能把它视为对任意 claims 文本的外发授权。

## 持久队列绑定增量（开发 API，未启用云端）

`ShadowQueue` 的可选 `pa` 模式固定 owner，普通 `enqueue` 被拒绝；`enqueuePa`
只收 job/artifact/grant ID，正文、策略与陈述来自受信运行时 resolver 读取的已提交成果。
入队验证完整 artifact、原文 hash、字节数、DeepSeek 模型归属及正文内引用，按八条分片。
队列保存 owner/job/grant、source/artifact 摘要与分片号；派发前重新读取成果并逐项比较，
再执行实时 PA shadow_check。授权和成果 ID 不属于任务去重身份，同一 owner/job/分片的再次绑定必须完全一致，不能借换 ID 重发。
完成或拒绝后清空活动正文和绑定，仅保留摘要、状态、预算与回执。

PA 任务使用独立 shadow_pa_jobs 表，旧本地 worker 查询 shadow_jobs 得不到 PA 任务。
PA 回执按绑定摘要分目录，避免其他 job 或本地回执绕过本次授权检查。数据库增加绑定列和固定模式记录。旧本地队列可兼容升级，但有历史任务的本地队列不能
改成 PA 队列；新实现拒绝切换 owner 或降级到 local。旧版本程序不认识模式记录和 PA 表，部署及回滚仍须固定兼容版本；它不具备 PA 队列恢复能力。

`assertRecoveryReady` 是必需的运行时接口，在登记、预算预留前、证据读取和最终派发时
检查恢复状态；恢复未就绪时不派发。测试证明该接口的拒绝行为，不证明外部恢复账本已经
接通。resolver 也必须使用受控来源/成果存储，不能由文章或模型提供任意文件路径。
本增量仍保留本地精确 hash 授权作为附加门槛；PA grant 不会由这个本地文件签发。

现用 runtime 仍拒绝 cloud_machine/unix-egress 与 shadow_review 的组合。受限 Jev 客户端、
到期时间传播、外部恢复代际和撤销账本、安装包及资源验收仍需完成后才能开放该组合。
恢复 PA 旧备份后，仅重新调用 shadow_check 仍不足以防止旧授权复活。
此次不迁移 PA 数据库、不变更云配置、不启用 Jev，也不影响 DeepSeek 主加工队列。

当前 PA 服务端授权仍按原文 pins 限定，尚不签发 artifact/claims 摘要；该服务端契约扩展也属于云端启用门槛。本地摘要核验不替代远端对衍生成果的精确授权。
