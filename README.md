# OSBORN Brain

个人知识库的本地处理与阅读控制台。私有源码开发预览版，发布目标为
[OSBORN Studio](https://github.com/osborn-studio/osborn-brain)。

从文章原文快照开始，提供可恢复的评分与 Curator 任务、引用检查、阅读判断、
Wiki 修订和备份。一个本地服务承载处理队列与 GUI，浏览器关闭后服务仍可运行。

**当前状态：开发预览；真人阅读闭环待验收。** 自动 IMA 收件、经过验证的多模型
切换、可复制的 Dock 安装及独立备份恢复仍有工作。源码发布不表示云端上线，
也不表示可在新 Mac 上一键复现现用安装。

- [当前能力、已知问题与下一步](docs/local-console/07-发布状态与下一步.md)
- [实施包与验收契约](docs/local-console/README.md)
- [本次源码发布边界](docs/releases/studio-preview-2026-09-07.md)

## 开发验证

首版验证环境为 macOS，需要 Git、Bun 1.3.13 和 PATH 中的 Python 3.9+。
在新检出目录依次运行：

```sh
bun install --frozen-lockfile
bun run bootstrap:gbrain
bun run verify
```

`bootstrap:gbrain` 下载固定提交的公开 GBrain 测试依赖，不读取个人 GBrain 数据。
Curator 的固定私有包已纳入 `vendor/osborn-vault-curator`，只允许 OSBORN 团队内部使用；
全部文件与发布 manifest 继续由既有摘要校验，不依赖其他本地源码目录。
`verify` 运行代码检查、类型检查、测试与文档检查，不是实盘迁移或用户验收。

已有服务使用 43127 端口。查看源码中的只读演示时使用另一个端口：

```sh
OSBORN_CONSOLE_PORT=43128 bun run console
```

然后打开 `http://127.0.0.1:43128`。此入口只显示健康状态；完整处理服务需要经过
校验的运行配置、Curator 包及 Provider 登录。先阅读操作手册，不要用演示进程替换
现用服务。当前服务只允许本机访问。

## 数据边界

仓库包含代码、架构文档和生成的测试样本。真实文章、私人候选清单、原始模型回执、
数据库、备份和登录凭证留在独立运行目录。历史候选导入命令现需显式传入
`--batch /absolute/path/catalog.json`，不会读取仓库内置的私人清单。
