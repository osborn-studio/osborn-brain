# OSBORN Brain

**中文** | [English](README.en.md)

OSBORN Brain 是个人知识系统的加工与证据层：把文章快照转为可追溯的评分、Curator 提炼和阅读成果，保存个人判断与 Wiki 修订，并通过 PA 连接阅读与反馈。

**开发预览版。** 本页依据 2026-09-24 已合并源码与仓库内验收记录整理；源码能力、现场安装和真人使用分别验收。首篇真实云端加工已回传 PA，千篇批量尚未开启，连续真人阅读与推荐质量仍待验证。参见[当前状态](docs/local-console/07-发布状态与下一步.md)与[最新正文质量记录](docs/deployment/SOURCE-QUALITY.md)。

## 能做什么

- **收件与来源**：登记既有 IMA producer 产生的稳定本地快照，保存来源身份、版本和哈希，重复输入去重。
- **可恢复加工**：原文快照 → 规则评分 → 语义选读 → Curator → 引用定位 → 成果提交 → 导出；保留失败和结果未知状态。
- **阅读与判断**：按问题、关键词、领域和 60／90／120 分钟预算生成阅读计划；保存读前／读后反馈、个人判断及带版本的 Wiki 修订。
- **证据与恢复**：引用定位回到冻结原文；提供任务控制、备份校验及离线恢复候选。
- **PA 交接**：受控来源包、机器加工任务、结果包与反馈回执。协议和验证见 [PA machine channel](docs/deployment/PA-MACHINE.md)。

规则分不等于文章可信度；引用逐字定位不等于语义支持或外部事实核查。AI 提案与用户本人判断分别保存。

## 系统结构

下图是已确认的职责边界，不代表全量迁移已验收：

```mermaid
flowchart LR
    I[IMA 本地快照] --> M[Mac mini 采集连接器]
    M --> P[PA：接收、阅读、反馈]
    P --> B[腾讯云 Brain：队列、评分、Curator、成果]
    B --> P
    B --> W[Wiki 与检索层]
    B --> E[生成区 Markdown 导出]
```

- **Mac mini**：保留 IMA 快照生产及采集桥梁；快照产生是否依赖客户端常开，需按 producer 实现核实。
- **PA**：网站保留 Vercel，负责规范接收、阅读和反馈；数据库按自身契约管理。
- **Brain**：目标在腾讯云隔离服务与持久存储中加工。Daoplatform 为优先主机，隔离、容量和恢复须有现场证据。
- **Obsidian**：可读取生成区导出；原始 Vault 笔记不被覆盖。GBrain 是可重建的检索投影，不替代原文与事件记录。

Mac 离线只影响新增上传、云端已有内容仍可用，是部署验收目标。公网控制台需要独立鉴权，不能直接暴露本地端口。详见[部署边界](docs/deployment/TOPOLOGY.md)。

## 开发快速开始

需要仓库访问权限、Git、**Bun 1.3.13** 和 PATH 中的 **Python 3.9+**。CI 分别验证 macOS 与 Ubuntu。

```sh
git clone https://github.com/osborn-studio/osborn-brain.git
cd osborn-brain
bun install --frozen-lockfile
bun run bootstrap:gbrain
bun run verify
```

Linux 使用 `bun run verify:linux`，该命令跳过 macOS 安装器测试。`bootstrap:gbrain` 获取固定提交的公开测试依赖，不读取个人 GBrain 数据；运行测试不是迁移现用服务。

仅查看开发健康面板，用不同于现用服务的端口：

```sh
OSBORN_CONSOLE_PORT=43128 bun run console
```

打开 `http://127.0.0.1:43128/`。这是健康面板，不会自动成为完整知识工作台。完整 runtime 需要有效配置、来源目录、Curator 包和 Provider 凭据，按[操作手册](docs/local-console/03-操作与恢复手册.md)设置。不要用开发进程替换现用服务。

## 模型与密钥

源码有 Claude CLI 和独立 DeepSeek API 适配器。模型身份、凭据和任务版本分别管理；更换 Provider 不应改变已登记任务的模型。DeepSeek 的配置和限制见[接入说明](docs/deployment/DEEPSEEK.md)。

当前没有通用的网页 API Key／模型切换配置页，也未把 MiniMax、GLM、Kimi 套餐接入作为已交付能力。接口兼容不等于套餐授权。密钥只进入受控运行配置；未知费用明确标为未知，应用预算不是上游账单硬上限。

## 常用命令

| 命令 | 用途 |
| --- | --- |
| `bun run verify` | lint、类型、测试与文档检查 |
| `bun run verify:linux` | Linux 验证路径 |
| `bun run docs:lint` | Markdown 与 JSON Schema 检查 |
| `bun run brain --help` | CLI 入口 |
| `bun run console` | 本地健康面板 |
| `osstack neat check --all` | 文档契约与链接检查，需另外安装 osstack |

## 文档导航

- [文档总导航／Documentation map](docs/README.md)：状态、操作、部署、交接和历史记录。
- [本地操作与实施包](docs/local-console/README.md)：本地版本的契约与恢复流程。
- [云端部署与门槛](docs/deployment/README.md)：拓扑、Linux、出站调用与验收。
- [PA → Brain S2](docs/handoffs/pa-brain-s2/README.md)：交接契约与影子评测。

## 数据、贡献与使用边界

仓库只承载源码、文档和生成的测试样例。文章、数据库、备份、私人候选目录、模型原始回执与凭据留在独立运行目录，不进入 Git。

修改前阅读 [AGENTS.md](AGENTS.md)，在独立分支验证后提交 PR。源码发布、运行环境安装、生产切换与真人使用分别记录；文档更新不应重启现用 worker。中英文 README 同步维护。

`vendor/osborn-vault-curator` 为仅限 OSBORN 团队使用的私有包，不能因 GitHub 仓库可访问而推定所有内容允许公开再分发。固定依赖的来源与校验边界见[初始源码发布记录](docs/releases/studio-preview-2026-09-07.md)。
