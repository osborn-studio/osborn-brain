# S2 → S3 交接

2026-09-22。源码开发预览已推送至私有仓库 `osborn-studio/osborn-brain`，分支
`codex/pa-brain-s2`，[PR #4](https://github.com/osborn-studio/osborn-brain/pull/4)。
S2 离线工程闭环已通过。PR #4 已合并；后续真实浏览器接受、刷新、重启恢复与响应式补验见
[操作验收](OPERATOR-VERIFICATION.md)。未部署或重启现用服务，未启动 S3。

## 固定版本与输入

生成本次交接包的源码 commit：`2be3832d8298d0c237f38c2818e10a10b98ad696`。
脚本在该 commit 的干净工作树运行，报告 `source_tree_dirty=false`。后续交接文档提交
不改变此生产者版本。源码 tar 由 `git archive --format=tar` 生成，SHA-256 为
`4aa6a12fbb737c8466647d6777eee2ef1545893ee754549c7de381d0720b5f85`。

| 固定输入或输出 | 内容摘要 |
|---|---|
| S1 契约 | `0332392777529977ded8d4bb7aa7726b1709cd3215f7c5a59933349b89109a35` |
| S1 golden payload | `524988b7bfba31bc22c6e066f8c9c8f7519c53a5c66370da8330a413b2cca47e` |
| S1 persisted sample payload | `aaafbf77b13d7bcd657aeaa0d5e721359232f3e8e117ed69ecae83ac44857a06` |
| S2 ResultPack 契约 | `f787e385e81274eec7b6a89b99b1ee0a459196482bc06d608b63399adf4d8388` |
| 本次 result payload | `aef6e5a6689ac62924ba2c2527f65107954fb471cf78aaa732653bf3a96cdf0c` |
| 主线 fingerprint | `830268686a0399d2ee55f8ad2a5d6b47695d01f40346e052aa938155a54c558f` |

S1 生产者源码为 `182e384e61e527ee31750bebcc30cf85676b7ef2`。样例是新编工程内容，
并非私人文章；读取使用已有本机加工 grant，外部模型 deny。没有把包内自报权限
当成操作者授权。原始 S1 文件按字节冻结，CRLF 保留，不能格式化后沿用旧摘要。

## 已交付与操作入口

- [README](README.md)：启动隔离 GUI、限制与退出方法。
- [可查看的 Wiki 工程样例](WIKI-SAMPLE.md)：实际 WikiRevision 及可打开的原文引用。
- [独立结果包](golden/result-pack/manifest.json)：不依赖 Brain 数据库读取。
- [固定文件清单](golden/FREEZE.json)：18 份 golden 文件的大小和 SHA-256。
- [离线运行报告](golden/REPORT.md)、[回执](golden/receipts.json)、
  [五标签输入](golden/feedback-golden.json)、[曝光记录](golden/exposure-log.json)。
- [设计决定](ADR-001.md)、[审查处理](AUDIT.md)、[实际验收](VERIFICATION.md)。

固定文件清单自身 SHA-256：
`c6b30f2b15f4aad020a957d88c620089f8235d251ffa2ee6f37fc35d7efa56f8`。
包内 UUID 代表具体运行；重新执行会创建新的动作和修订 ID。应检查各次运行的重放、
翻转与缺失不变量，不把跨运行包字节完全相同作为成功条件。

源码根目录的独立验证命令（将绝对路径替换为自己的 checkout）：

```bash
bun --no-env-file src/cli/brain-pa-bridge.ts verify-result \
  --pack /absolute/checkout/docs/handoffs/pa-brain-s2/golden/result-pack
```

完整复跑：检出生产者 commit、安装固定依赖，然后执行：

```bash
bun --no-env-file scripts/run-pa-brain-s2-demo.ts \
  --output /private/tmp/brain-s2-new-verification \
  --producer-commit 2be3832d8298d0c237f38c2818e10a10b98ad696
```

输出目录必须不存在；运行库和快照仅留在临时私有目录。复跑脚本会执行明确标注的
合成接受，不代表用户操作。GUI demo 默认只创建待审候选。

## 下一站先做什么

S3 首先独立验证 result-pack schema 和 golden，然后接收 metadata-only 样例。
本次没有 PA 展示正文授权，且 `evaluation_mode=fixture`；日常阅读入口必须拒绝它，
只能放在工程验收界面。不能改字段或自行追加 grant 将其升级为真实 baseline。

真正日常结果需要非 fixture 的授权材料、当前有效的 `pa_reader_display` / `pa-reader`
配置、人工接受、独立曝光覆盖及引用校验。PA importer 必须用自身受信配置复核，
继续处理 withdrawn/revoked/rights.changed 来失效缓存，不能只相信包中的旧 grant。

反馈按冻结信封交给 `FeedbackConsumer.consumeBatch`，在逐事件事务提交后接受回执。
使用连续 cursor；同 idempotency key 不同内容冲突，乱序不倒退状态。五种价值标签
全部支持；既有每日计划统计不会被这些外部反馈改变。网络同步由 S3 选择受控文件
传输或正式鉴权接口，不共享数据库或整个 Vault。

## 停止、恢复与未完成项

目前无需生产回滚：没有安装新服务、没有迁移现用库。隔离 GUI 用 Ctrl-C 退出，
保留运行目录后可用相同命令恢复；锁若因强制结束残留，先确认对应进程已退出，再
由操作人员清理仅属于该隔离目录的锁，不能自动抢占现用写入者。

连续真人阅读、模型语义质量、正式 PA 展示、
控制事件之后的重新授权 GUI，以及文件发布与数据库提交间的强制结束恢复，均未
宣称通过。原始来源、既有 Wiki 和现用服务保持原状；本交接不授权进入下一站。
