# PA / Brain 云部署：D0 清单检查器

本增量把 2026-09-22《11-部署目标与迁移门槛》D0 的信息要求变成可运行检查。
这是**操作者填写的证据索引**，不会连接主机、读取凭证、修改服务或验证证据真实性。
第 10 号文档的旧工作包映射和第 12 号文档的历史审计不等于部署已经验收。

```sh
bun scripts/check-deployment-inventory.ts --template > /tmp/brain-inventory.json
bun scripts/check-deployment-inventory.ts /tmp/brain-inventory.json
```

每个 fact 默认为 `null`，表示未知。已知项填写 `{ "value": "具体观察及单位", "evidence": "可复查的证据引用" }`。
不填写密钥、文章正文或数据库内容；真实基础设施清单应保存在仓库外的受控位置。
`verification_date`、配额、RPO/RTO 等值目前只检查非空，操作者仍须核实格式、单位、
日期有效性、容量合理性、证据内容及恢复演练结果。禁止用猜测替代观测。

`paHosting` 为 `unknown`、`managed` 或 `self_managed`；`colocationDecision` 为
`pending` 或 `same_host`。托管 PA 或尚未确定同机方案一律保留
`pa_host_decision_required`，即 D0-P 仍待处理。此检查器不接受“迁移已获批准”声明。
`same_host` 只是记录操作者提出的目标，检查器不核对两个 host 字段是否确实指向同一实例。

退出码：0 = 清单结构及非空引用齐全；2 = 缺失信息或主机决策未落实；1 = 输入无效。
`inventory_complete` **不代表 D0 验收通过**：报告始终包含
`evidenceVerified: false` 和 `productionAuthorized: false`。报告不回显事实值或证据路径。
仅读取普通文件；实际读取限制 128 KiB、每个字符串 4096 个 UTF-16 代码单元；仅接受固定字段，防止拼写错误被忽略。

后续仍需真实 D0 盘点与操作者复核、D0-P 主机决策、D1 Linux/权限/传输契约、
D2 隔离演练、D3 连接器、D4 恢复、D5 经确认的切换窗口、D6 现场验收。
S1/S2 冻结契约、现用本地服务及原始材料均未改动。

JSON 使用标准解析器，重复键按最后一个值解释；人工证据复核须使用无重复键的清单。
输入读取、解析和检查异常均以退出码 1 关闭，不回显可能包含私有路径的异常内容。

## Current topology decision

The original D0 checker remains a legacy same-host checklist. For the current
Vercel / Tencent / Mac mini decision and conditional Daoplatform placement, see
[D1 Linux verification and isolation gates](LINUX-VERIFICATION.md). Completing
the legacy checklist alone does not authorize this distributed deployment.
