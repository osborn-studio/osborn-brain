# 本机运行时升级 2026-09-27

目标：本机 launchd 服务 `com.osborn.brain-local`（控制台 `http://127.0.0.1:43127/`）。
依据：用户 2026-09-27 对 OSBORN Brain 生产部署的明确授权（备份先行、逐步回执、失败即停并回滚）。
腾讯云上的桥接生产端 `cloud_machine` 本次未改动，现状见文末。

## 版本

| | release id | 源码 |
|---|---|---|
| 升级前 | `f4c91ffa12dd…` | 2026-09-09 构建 |
| 升级后 | `2c1b5f3ea96f4f1a4cce875afb376f46bf8567629b01a9d9a68d532e38d83750` | `main` @ `a682c2d` |

Curator 固定依赖仍由 `3efa5bd3fc50…` 持有；claude 依赖为 2.1.261（字节级一致的固定副本）。

## 步骤与回执

1. 备份（`_release-backups/osbornbrain/2026-09-27/`，不入库）：`brain.sqlite` 在线备份两次
   （首次与安装前各一次），均 `integrity_check=ok`、`user_version=4`、18 张表；
   `runtime.json` 与 `current-release` 原件。
2. 迁移演练：在数据库副本上运行新 release，schema 不变（4→4，18 表）。
3. 首次安装失败于 `dependency_path_overlap`（claude 位于安装基目录内）→ 改用基目录外的
   字节一致副本；第二次失败于 `release_inventory_mismatch`：安装器不接受缺少
   `src/local-console/article-search.ts` 的历史 release 作为 Curator 持有者，
   任何既有安装都无法升级。两次均在激活前中止，现场服务未受影响（pid 与 current 不变）。
4. 修复：PR #38（`precedingArticleSearch` 仅对已安装依赖放行，激活仍要求完整清单；
   RED→GREEN 测试；`bun run verify` 1030/0；Codex 无发现；CI 5/5）。
   本机实测：Curator 持有者与原 current 均通过；两个 2026-09-06 的最旧 release 因更早的
   文件集变化仍不通过，它们不是 Curator 持有者。
5. 从 `a682c2d` 重新构建并安装：`ok: true`，runtime check 依赖与组合均 `verified`，
   `provider_auth: not_checked`，`model_work: not_started`（未产生模型调用）。

## 回归

- launchd：新 pid 39446，上次退出码 0；`current-release` = `2c1b5f3e…`。
- 控制台 HTTP 200；service.stdout 最后一行 `listening`；新进程启动后 stderr 无新输出。
- 数据库：`integrity_check=ok`、`user_version=4`、18 张表。
- 配置：claude 路径指向 `dependencies/claude-2.1.261-…`（不在临时目录）；IMA inbox 配置保留。

## 回滚

`current-release` 指回 `f4c91ffa12dd…`，恢复 `runtime.json.before`，`launchctl kickstart -k`
重启服务；数据库 schema 未变，无需恢复 sqlite（必要时用 `brain.pre-install.sqlite`）。

## 桥接生产端 `cloud_machine`：已在腾讯云运行（本次未改动）

本次升级只涉及本机服务。桥接生产端早已部署在腾讯云新加坡轻量服务器 Daoplatform
（`osborn-brain.service`，`PrivateNetwork=yes`，DeepSeek 与 PA 各自的固定 Unix 出网 socket），
2026-09-27 只读核对：

- 运行 release `release-scale-1b137206e7fa`，2026-09-25 14:49 CST 启动，未重启；
  `deepseek-flash`，`unix-egress`，`max_jobs=22`。
- 2026-09-25 之后 `src/cloud-machine`、`src/pa-bridge`、`src/pipeline`、DeepSeek 出网与
  `ops/cloud` 无改动，桥接功能与 `main` 一致；之后的 Wiki lint、阅读分拣与安装器修复是本机工具。
- PA 侧：22 次执行（已达上限），17 篇 published，3 篇 validation 失败，1 篇 outcome_unknown，
  1 篇 revoked；owner 反馈 0。

`cloud_machine` 不能与 IMA inbox 同机的约束只针对本机运行时，不影响腾讯云部署。
继续处理更多文章需要提高 `max_jobs`（DeepSeek 付费调用）并单独处理失败/未知结果（不自动重跑），
属于成本决定，需 owner 确认。
