# D0 开发验证记录（2026-09-23）

基线：`b8f510d`（Studio main，PR #5 已合并）。独立工作树和分支：
`Osborn-brain-cloud-d0` / `codex/cloud-d0-inventory`。

## 独立审计与处置

使用 gstack-claude 的无工具、禁用 slash commands、空 MCP 配置模式调用 Claude CLI；
实际模型为 `claude-opus-5-5`。只提交本增量源码、测试和说明文档，未提交基础设施
真实清单、正文、数据库或凭证。原始模型回执保留在仓库外。

- M1：原实现只检查 stat 大小，理论上无法约束后续实际读取。改为非阻塞打开、
  fstat 普通文件检查、最多读取 128 KiB + 1 字节，然后严格 UTF-8 解码与 JSON 解析。
  审计提出的 FIFO 和 `/dev/zero` 复现在 Bun 1.3.13 上原先也被拒绝，未声称已复现 OOM。
- L1：只有控制字符/格式字符/空白的值不再计作已填写。
- L2：报告的证据核实和生产授权类型固定为字面量 `false`。
- L3：文档明确标准 JSON 重复键最后值生效；重复键检测未纳入此清单工具。
- L4：保留统一失败码和脱敏错误，避免输入/文件系统异常泄漏。
  这是本地 CLI 的已知诊断限制，内部错误与坏输入目前不区分。
- 没有添加占位词禁用表：字符串完整性检查无法证明事实正确，仍须操作者核实。

## 有限 Loop

遵照仓库 AGENTS，使用隔离 `OSSTACK_HOME` 执行有限 task_queue。
系统 osstack 的 stable-serving 防护拒绝隔离 home；开发版初次运行存在 Node ABI
不匹配，切换匹配的 Node 22 后通过。没有修改 stable-serving 配置或打开现用控制库。
首次任务 `task_08fa5810`、审计修复复验任务 `task_ef9696b2` 均为本地确定性测试命令，
执行专项测试并以 TypeScript 类型检查验证，未委派模型修改代码。

## 可重放命令

```sh
bun install --frozen-lockfile
bun run bootstrap:gbrain
bun test tests/deployment
bun run verify
```

初始测试先于实现运行，因缺少模块失败；实现后通过。
专项测试覆盖模板回放、未知字段、枚举、长度、隐私输出、特殊文件、实际字节上限、
完整清单仍无部署授权以及非法 UTF-8。

## 最终源码指纹

- `src/deployment/inventory.ts`: `d1c55a44fc01ab7b58765ff3085783846a747295037b357a6f9f57aefd7f91cc`
- `scripts/check-deployment-inventory.ts`: `c19a5082937931c20158357f707a08d07c0dcaa0d3e83f72355865e66dedad3a`
- `tests/deployment/inventory.test.ts`: `a4da9ac4ccdc2ccc7ea504d1e92c39bd2e4ecaca7ebc30e26063754a8dd36485`
- `tests/deployment/inventory-cli.test.ts`: `6cd82f69703ec4405e028d4cb6805ca88a9cf4a707516093bd23b00b58d5731a`

## 验证结果

- `bun install --frozen-lockfile` 和固定 gbrain `f72de979` bootstrap 通过。
- 审计修复后的 `bun run verify` 通过：676 项测试，0 失败；lint、类型检查和
  138 篇 Markdown / 33 份 Schema 文档检查通过。既有 lint warnings 未改动。
- 全量运行开始后补充了 3 个 CLI 用例；最终专项测试 18 项全部通过，类型检查复验通过。
- 未知模板 CLI 回放退出 2，33 项事实保持缺失，生产授权为 false。
- 本轮没有真实主机盘点、网络连接、模型加工、服务安装或数据迁移。

## 第二轮复核

Opus 5.5 确认 M1/L1/L2 关闭，无剩余 Medium 或以上问题；接受 L3/L4 的已记录限制。
随后按其低级别建议将特殊文件测试超时提高到 5 秒，补齐报告字面量类型，
扩大不可见字符识别，修正 UTF-16 长度说明。最终专项 18 项、类型和文档检查再次通过。
复核猜测的测试类型错误并未发生：仓库严格 tsc 已包含 tests 且通过。
第二轮审计输入早于最后新增的 3 个 CLI 测试；这些用例随后单独实测通过。
第二轮后的微调没有再做第三轮模型审计或第三次全量回归。

- brain-d0-review: model `claude-opus-5-5`, cost USD `0.1778342`, prompt SHA-256 `07cd66279fe4e444c2505d4f9688c862ce0bfa8b055623970c1a3cf05f7fc835`.

- brain-d0-review-followup: model `claude-opus-5-5`, cost USD `0.2059902`, prompt SHA-256 `a2838e3f6e201f331dbf9bb7d44e8549a99bf57ee12eaa740c267148ab6a9444`.
