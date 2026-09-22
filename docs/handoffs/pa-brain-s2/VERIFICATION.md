# S2 验收记录

2026-09-22；实现源码 `2be3832d8298d0c237f38c2818e10a10b98ad696`。

| 检查 | 本次实际结果 |
|---|---|
| `bun install --frozen-lockfile` | 退出 0 |
| `bun run bootstrap:gbrain` | 退出 0；固定上游版本未改变 |
| osstack 有限 task_queue，最终 `bun run verify` | 退出 0；654 pass、0 fail、5798 assertions，89 个测试文件 |
| lint / typecheck | 通过；旧测试仍有 37 条非阻断 lint 警告 |
| 初次完整 docs 检查 | 129 Markdown、33 JSON Schema 通过；后加交接文档再独立检查 |
| 固定 golden 防漂移回归 | 追加 2 项测试通过，校验所有冻结文件、包与来源 commit；fixture 仍拒绝进入日常阅读 |
| staged Gitleaks | 未发现凭证泄露；运行数据、SQLite、模型原始回执未纳入提交 |
| 干净源码离线脚本 | 退出 0；两份 S1 包导入并重复回放、现有 WikiRevision、结果包独立校验 |
| 影子翻转 / 全部缺失 | 主线 fingerprint 一致；缺覆盖标 unknown |
| 展示后接受 | 先有 ExposureEvent；接受仅在隔离区；正常 baseline 导出被拒绝 |
| 五标签与控制 | 五标签全部消费，plan_id=null；archive 不生造 read；撤回后 Wiki 不可读 |
| 外部调用 | 离线脚本网络尝试 0、adapter 调用 0、Jev 预算 0 |

最终 osstack run：`run_944cd651-843b-48b4-a9dc-35a538d068d7`，耗时约 174 秒。
早期迭代不是全绿：初次受未完成格式检查影响，随后完整测试发现两个真实安装测试
超过默认 5 秒。只将这两项改为同类使用的 30 秒，保留全部断言；隔离重跑 2/2、
213 断言通过，再完成上述全仓验证。诊断中的真实 PGLite 测试通过，没有跳过或更换依赖。

[固定报告](golden/REPORT.json)含每项产物与失败边界；接受全部注明 synthetic。
代码审查的实际模型与费用见 [AUDIT](AUDIT.md)。
交接 JSON 曾触发 7 个 generic-api-key 命中，逐项确认是脚本生成的请求 SHA-256
或幂等 UUID，随后仅加入这两份固定文件的精确指纹例外；冻结字节由 CI 回归保护。模型回执没有被当作用户判断或
语义验收标签，也没有进入源码仓库。

## 浏览器事实

早期模拟端口的 320/768/1024/1440 浏览器检查通过，仅用于界面基础行为。
最终真实 CLI 启动后的只读 HTTP 检查确认 1 来源、1 待审候选、0 Wiki，原文 hash、
UTF-8 span、普通页面及影子空页均正确。

最终真实浏览器操作未完成：Mac 锁定、内置浏览器不可用，Chrome 对本机页面返回
ERR_BLOCKED_BY_CLIENT。没有绕过浏览器设置，没有用 HTTP 自动接受冒充人工点击。
临时服务和标签已关闭；后续解锁后仍需补验明确接受、刷新持久化和响应式路径。

源码提交和 GitHub CI 不是现场安装验收。此次没有重启现用服务、修改 Vault，
也没有证实真实用户阅读收益或投资结果。


## GitHub CI 路径兼容性修复

实现提交的 GitHub CI 通过；后续交接提交发现两项旧成果存储用例返回 unsafe_path。
本机隔离探针复现：Bun 1.3.13 在 macOS 上偶尔把发布中的文件解析为同目录暂存硬链接
的名字，两个名字的 dev/ino 相同且 nlink=2；`.native` 也有同类结果。

修复没有改变 create-only 发布步骤：仍拒绝每个祖先或末级符号链接，只在同一严格
canonical 父目录内、两个精确目录项均为普通文件且 dev/ino 一致时接受末级硬链接
名称差异。跨目录返回、不同 inode、大小写别名和非规范父路径仍拒绝。原有
O_NOFOLLOW 和读取前后文件身份检查保留，并加入可确定复现该平台行为的回归。


修复后的 GitHub 全仓 CI 通过：657 项测试、5888 断言、134 Markdown、33 JSON Schema。
本机末轮仅有一个既有安装测试以 5115ms 超出默认 5 秒；随后把该文件内实际执行
fixture 构建、Bun 复制或安装而遗漏声明的 13 项统一为单项 30 秒，轻量测试、断言、
生产探针和全局时限均未改变。该失败用例定向复验通过。最后提交再次由同一 GitHub
workflow 完整验证，本地不把首次超时记录改写成通过。
