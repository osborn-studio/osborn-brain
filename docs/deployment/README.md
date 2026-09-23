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

## D0 本机只读观测

在待核查机器上使用现有 Bun 运行（不安装或重启服务）：

```sh
bun scripts/probe-deployment-host.ts --path /existing/data/directory
```

必须显式指定已存在的绝对目录。输出只来自执行机器的 OS API 与该目录所在文件系统：
内核、架构、OS 可见 CPU 数、内存字节数、磁盘总量/空闲/可用字节数、Bun 版本、
观测时间和主机自行报告的 hostname。容量以十进制字符串保存，避免大整数精度丢失。
目录符号链接会解析，输出同时列出请求路径与解析路径；不读取目录内文件内容。

退出 0 仅表示观测成功；错误退出 1 且不回显路径。输出含基础设施信息，应保存于
仓库外受控位置。它不自动填充 D0 清单，也不签署证据或证明云实例身份。
操作者须把腾讯云控制台实例/地域证据与执行机器对应，再将适当值和观测文件引用
填入清单；Mac 上的测试只证明探针可执行，不能充当云服务器验收。

CPU/内存受虚拟化和容器环境影响，不等于容器配额或可分配额度；磁盘观测不是目录
占用量，也不证明备份。网络文件系统的元数据调用可能等待挂载恢复，应选择已知
本地目录。服务配额、地域、数据库、代理、进程管理、备份、RPO/RTO 与切换窗口
均留在 `unmeasured`，不会根据硬件容量或 hostname 猜测。

探针版本由 `probeVersion` 标识；OS 无法枚举 CPU 时计数为 null，并列入未测项。
`osReportedFreeBytes` 的语义随 OS/runtime 变化，不用于跨平台比较空闲率。
文件系统字节按 Node/Bun statfs 暴露的 bsize 计算；仅适用于该计数单位与分配块单位
一致的文件系统（应在目标 ext4/APFS 等本地盘复核），不宣称支持任意 FUSE/网络挂载。
探针不是原子快照；采样期间重挂载或路径被替换会影响对应关系，盘点期间须保持目录稳定。
上线盘点时必须用 `df -B1 <directory>` 与探针输出交叉核对块单位；未核对前不得把
磁盘字节结果视为已验证容量证据。开发验证见 [探针验证记录](HOST-PROBE-VERIFICATION.md)。
