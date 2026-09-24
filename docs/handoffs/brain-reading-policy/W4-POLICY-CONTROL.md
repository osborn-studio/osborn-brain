# W4a：固定版本、影子比较与人工控制

状态：源码实现；未迁移生产数据库，未安装或重启现用服务，未启用真实个人推荐。
W4b（曝光/viewable/outcome、收益评估、自动晋升和自动回滚）尚未实现。

## 边界与产物

PA 保存生效版本、policy generation、独立删除账本 runtime generation 和操作回执。
Brain 提供管理 GUI；PA 保留独立紧急暂停入口。PA 仍在 Vercel，Brain 目标为腾讯云，
Mac mini 仅采集。当前 GUI 使用 loopback 与 SSH 隧道，不具备公网登录保护。

| 包 | 固定 tar SHA-256 | 行为 |
| --- | --- | --- |
| baseline 1.0.0 | `a11fc45829358ffb3af8d9ff883c8a5ec6ac7db84b07ab1da05fddb135bc4b02` | 原有策略 |
| candidate 1.1.0 | `3d291fe24f326b9919f94d491daad0ed7e95ea968c68a461ca88528811f793ae` | 仅在已选集合、同优先级/时限/已服务条件的相邻平局段中交替来源 |

候选不改变集合、阅读预算、质量判定或探索位置，不能据此宣称提高阅读价值。
`bun run scripts/build-reading-policy.ts --candidate` 构建独立候选包；PA 同时打包两个版本，
不在请求时下载包。worker 核对 bundle 哈希后导入已验证字节，空环境，256 MiB/5 秒限制。
切换前两个版本均执行 golden 并核对输入 schema、taxonomy、Unicode、retrieval 兼容性。

## 操作流程

1. PA 新迁移必须在已有 reading-loop 迁移之后执行；默认暂停，operator 未登记。
2. 维护者登记唯一 owner、数据类别和专用控制 token 的 SHA-256，完成独立账本验收。
3. Brain 服务端配置 `BRAIN_POLICY_CONTROL_URL=https://<PA-host>/api/brain-policy-control`
   和专用 `BRAIN_POLICY_CONTROL_TOKEN`（至少 32 字符；不复用 worker、inbox、cron 凭据）。
4. `bun run src/cli/brain-policy-console.ts`，默认 `127.0.0.1:43219/reading-policy`。
   云端用 `ssh -L 43219:127.0.0.1:43219 <brain-host>` 后访问本地地址。
5. 刷新状态 → 运行 60/90/120 分钟预算的影子比较 → 查看版本/结果 → 勾选确认 → 手动切换。
6. 回滚固定指向 baseline，不在两个版本间往返。暂停、切换、回滚都有持久幂等回执。
   切换/回滚均保持暂停状态；GUI 不提供解除暂停。

控制 bearer 只用于服务间请求；PA 拒绝带 Cookie/Origin 的控制请求，actor 从配置获取。
浏览器使用 Brain session、同源和 CSRF；控制 token 不进入浏览器。
PA `/knowledge/today` 的紧急暂停使用 owner session，可在 Brain/独立账本不可用时执行。
服务端异常或代次冲突不会自动刷新并重发新操作。回执未知时用同一 request_id 重试。

## 影子统计及恢复

同一次受权快照最多 100 条候选，两个版本使用同一输入。只保存九个汇总数字：
两版数量、重合数量、位置变化数、已知质量数、两版耗时、模型调用数与模型费用。
后两者为零；保存不含文章 ID、正文、引用或个人画像。数据类别由数据库指定，
不得把 synthetic 结果当作 personal 收益。每个 epoch 最多 200 次，30 天后不可见，
下次写入清理过期记录；清除及恢复到新 epoch 删除旧汇总。

写回检查 epoch、write_revision、policy generation、runtime generation 与所有候选当前权限。
影子比较不写正式计划、不更新偏好。汇总比较没有展示具体推荐内容，也没有 outcome 学习。

恢复前先暂停并排空 PA，在独立账本推进 runtime generation，再恢复 PA 数据及配置；
第一条成功 restore 会暂停策略并推进 policy generation。禁止恢复后直接放流。
未宣布的同代次数据库回滚不在此保护保证内。双包 manifest 变动也需受控暂停迁移；
不声称支持不中断的蓝绿部署。不得用 API 改 manifest 或任意包地址。

## 验收与后续

本地：真实 PostgreSQL 所有权/CAS/回执/清除/pg_dump 恢复测试、两个隔离包 golden、
生产构建及干净目录 trace、控制台三档浏览器测试、OSStack 一次有限验证。
完整回归：Brain 767 项（之后另加 100 条候选不变量测试通过），PA 4,986 项。
所有数据均为合成；实际云端、真实材料、备份域隔离和推荐收益需另验收。

下一站由 PA 完成受控迁移、owner 登记与合成线上演练；之后才考虑真实个人启用。
W4b 必须先定义曝光/有效阅读/结果契约、收集足够反馈，再讨论自动策略晋升。
