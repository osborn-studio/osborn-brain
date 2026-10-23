# PA / Brain 分布式部署：D0 清单检查器

推荐阅读的独立清除与恢复边界见 [独立清除账本](deletion-ledger/README.md)（源码预览，生产未启用）。

当前决策见 [部署边界](TOPOLOGY.md)：PA 与 Alpha＋OSanalyst 在 Vercel，Brain 在腾讯云，
Mac mini 负责采集。当前使用 `/2` 清单：

```sh
bun scripts/check-deployment-inventory.ts --distributed-template > /tmp/brain-inventory-v2.json
bun scripts/check-deployment-inventory.ts /tmp/brain-inventory-v2.json
```

`topology=vercel_tencent_mac_mini` 表示已选架构，所有事实值仍为 null。
新增托管平台限制、Alpha/OSanalyst 部署归属、Mac mini 身份、跨主机鉴权、云加工 grant、
幂等/回执和离线重放证据项。`/2` 不再要求 PA VM CPU/内存配额，改为托管平台限制。
Brain 写入者切换窗口保留为 `brain_writer_cutover_window`，与 connector 故障恢复窗口分别记录。字段完整性不验证实际服务地址、协议或证据真实性。
报告使用 `/2` 标识，始终 `evidenceVerified=false`、`productionAuthorized=false`。
不要只替换旧 JSON 的版本号：显式生成新模板，仅在语义一致时人工转录可核实的证据。

以下包含 `/1` 历史背景和两版通用输入规则。只有同机决策要求属于旧版，不再代表当前目标；
null、证据格式、大小限制、退出码、脱敏与重复键规则适用于两版。旧模板、验证规则及报告保持不变。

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

两版均仍需真实 D0 盘点与操作者复核、D1 Linux/权限/传输契约、
D2 隔离演练、D3 连接器、D4 恢复、D5 经确认的切换窗口、D6 现场验收。
D0-P 同机主机决策仅适用于历史 `/1`；当前 D0–D6 门槛以 [部署边界](TOPOLOGY.md) 为准。
S1/S2 冻结契约、现用本地服务及原始材料均未改动。

JSON 使用标准解析器，重复键按最后一个值解释；人工证据复核须使用无重复键的清单。
输入读取、解析和检查异常均以退出码 1 关闭，不回显可能包含私有路径的异常内容。

## 当前部署决策与上线门槛

`/1` 保留旧版同机部署清单的兼容行为；当前 Vercel / 腾讯云 / Mac mini 方案使用
`/2` 分布式清单。Daoplatform 是 Brain 的优先候选主机，须通过
[D1 Linux 验证与隔离门槛](LINUX-VERIFICATION.md)；清单完整不等于授权部署，
也不证明对现有服务的隔离有效。

## /2 字段归属

`brain_*` 资源、队列、日志、存储、备份和 RPO/RTO 都属于 Brain。
`connector_*` 磁盘/队列高水位、日志保留、恢复窗口和离线重放属于 Mac mini；
`mac_mini_connector_identity` 绑定其受限身份。PA、Alpha 的托管限制及数据归属/备份
独立记录，不能用 Brain 的备份代替。

三个交接边（connector→PA、PA↔Brain、PA→Alpha）各自记录授权证据；服务凭证存储/
轮换和 PA outbox 在 Vercel 的实际触发方式另列。`brain_network` 必须覆盖两端实际
地域的连通性、延迟与允许的入口；不能仅填写“有网络”。云用途授权依然独立核实。
这些字段是人工证据索引，不是服务配置，也没有声明某个 API 协议版本已冻结。
CLI 错误帮助文本新增 `/2` 提示；`/1` 输入、报告和退出码兼容，不承诺 stderr 文案不变。

`cloud_processing_grant`、`cloud_replication_grant`、`pa_display_grant`、`external_model_grant`
分别索引云加工、云复制、PA 展示、外部模型用途的证据；模型用途禁用时应记录禁用控制
及其验证，不能为了填表而开启外部调用。Brain 写入者与 Mac mini 路由分别记录
`brain_writer_cutover_window` 和 `connector_route_cutover_window`。

`transport_retry_idempotency/result_feedback_receipts` 为整套交接的证据目录，必须逐边
列出 connector→PA、PA↔Brain、PA→Alpha 的适用协议和回执，不允许用一个边替代其他边。
`responsible_actor/verification_date` 是报告汇总责任人/日期，每项证据仍需自身执行者/时间。
`alpha_osanalyst_deployment` 应包含 Alpha 托管地域；`brain_network` 指 PA↔Brain，并在
`connector_offline_replay` 的证据中覆盖 Mac mini→PA 网络恢复。

## D0 本机只读观测

在待核查机器上使用现有 Bun 运行（不安装或重启服务）：

```sh
bun scripts/probe-deployment-host.ts --path /existing/data/directory
```

若目标主机没有 Bun，不为此安装宿主机软件；探针标记为未执行，使用现有系统工具
进行只读观测并记录来源。上传探针或其他文件同样须遵守部署变更门槛。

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

- [打包发布 CLI 测试（W8）](PACKAGED-CLI-TESTS.md)：新 CLI 的打包目录 `--help`、清单与无副作用子命令测试。
- [阅读梗概 v8](READING-DIGEST.md)：DeepSeek 编辑目标、历史 revision 和安装边界。
