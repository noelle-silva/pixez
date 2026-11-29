# cf-adapter（pixez-flutter 最小侵入契约 3 适配器）

面向第三方 Flutter Fork 仓库的最小侵入接入：不改动上游业务源码，复用本空间 `PUB_CACHE` 与既有 Windows 构建及脚本校验。

## 适配器子命令（`node .dev-tools/cf-adapter/index.mjs <子命令>`）

由 `eucli-cf` 注入环境变量后运行，契约子命令（`deps`、`build`、`start`、`health`、`stop`、`seed`、`test`）的 stdout 均保持 `{"status":"ok",...}` 契约。

| 子命令 | 用途 |
|---|---|
| `deps` | 按锁文件准备依赖，命中空间级 pub 快照时秒级恢复 |
| `build` | 正式构建（`verify` 基线，dev / Debug 档），产物写入 `EUCLI_CF_BUILD_DIR` |
| `test` | `verify` 正式回归：产物存在性 + 版本校验 + `scripts/tests/*.test.mjs` |
| `package` | **正式 Release 打包**：独立 `release-flutter-build` / `release-stage` / `release-out` 构建区，经 `scripts/stage-app.mjs --profile release` 完成 Release 编译、产物覆盖校验与装配，再把原始 ZIP 落在当前分支运行区 `release-out/`。stdout 只输出单行回执 JSON（`appId`、`version`、`zipName`、`zipPath`、`sha256`、`sizeBytes`、`stageDir`），构建日志全部走 stderr；失败退出码 `1` |
| `test-app` | 以共享 `PUB_CACHE` 在工作树执行 `flutter test`，成功无 stdout 噪音、失败写 stderr 并退出码 `1` |

`package` 在 `finally` 中无条件拆除工作树中间产物（`build` junction、`dist-app`、`.tmp`、`plugins/rhttp/rhttp/rust/target`）、还原 Flutter 自动生成文件，并清理本次的 `release-stage` 与 `release-flutter-build`，仅保留 `release-out/<zipName>` 供上层发布流程读取。

## 临时分支隔离调度（`node .dev-tools/cf-adapter/run-ephemeral.mjs <子命令>`）

面向 `eucli-run.json` 的极薄调度脚本，仅依赖 Node 内置模块、不落任何磁盘文件。所有编译、装配与测试都在 `eucli-cf` 临时分支内执行，对主源码树与 C 盘零写入。

| 子命令 | 行为 |
|---|---|
| `package` | 开 `000-ephemeral/pkg-<ts>-<pid>` 临时分支 → 分支内执行 `index.mjs package` → 成功时**保留分支**并向 stdout 输出单行 JSON（适配器回执 + `branch` 字段），供发布流程读取 `zipPath`；失败立即退役分支并以退出码 `1` 退出 |
| `package-cleanup [branch]` | 发布收尾：传入 `branch` 时校验其以 `000-ephemeral/pkg-` 开头后退役；未传入时退役 `eucli-cf status` 中全部 `000-ephemeral/pkg-` 临时分支。stdout 输出 `{"status":"ok","retired":[...]}` |
| `test` | 开 `000-ephemeral/test-<ts>-<pid>` 临时分支，在分支内执行 `node --test scripts/tests/*.test.mjs`，`finally` 无条件退役分支并按测试退出码退出 |
| `test-app` | 开临时 `test` 分支，在分支内执行适配器 `test-app`（`flutter test`），`finally` 无条件退役分支并按测试退出码退出 |

发布生命周期约定：`fw-release-protocol publish --app pixez-flutter --build` 读取 `package` 回执中的 `zipPath` 封装商店包，发布结束（无论成败）自动以 `package-cleanup <branch>` 销毁临时分支、工作树与运行区。
