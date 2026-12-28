# T-15.1 本地启动与配置改动生效验证报告（§8.1 / §8.14 / §6.5）

- 验证时间：2026-12-28
- 验证脚本：`node scripts/probe-config-override.mjs`（`scripts/probe-config-override.mjs`；需先构建 `apps/server/dist`）
- 环境：Windows（Git Bash），Node v22.23.4，npm 10.9.9，本机直接安装的 MySQL 8.0.45（服务 `MySQL80`，`127.0.0.1:3306`，库 `arkiv`，`utf8mb4` / InnoDB），未使用 Docker / 容器
- 结论：**18 项断言全部通过**；端口、存储路径、MySQL 连接、上传上限、分片大小/并发、任务过期时间改动后重启均真实生效；非法配置启动即失败并指出具体字段；探针残留 0，仓库默认 `storage/`、`temp/` 未被触碰。

## 一、被测配置覆盖与验证结果

| 配置项 | 环境变量 | 默认值 | 覆盖值 | 验证方式（重启真实进程） | 结果 |
| --- | --- | --- | --- | --- | --- |
| 后端端口 | `SERVER_PORT` | `3000` | `3271` | `/health` 在 `http://127.0.0.1:3271/health` 返回 `{"app":"ok","db":"up"}` | 通过 |
| 前端端口 | `WEB_PORT` | `5173` | `3272` | 按根级 `npm run dev` 同款配置启动 Vite（`apps/web/vite.config.ts`），`GET http://127.0.0.1:3272/` 返回含 `id="root"` 页面（200） | 通过 |
| 前端代理目标 | `SERVER_PORT` | `3000` | `3271` | `GET http://127.0.0.1:3272/health` 经 Vite 代理返回后端 `{"app":"ok","db":"up"}` | 通过 |
| 存储根目录 | `STORAGE_ROOT` | `./storage` | `<系统临时目录>/arkiv-config-probe-*/storage` | 直传 1KB `.txt` 成功，文件落在覆盖后的 `STORAGE_ROOT/<storedName>`，仓库默认 `storage/<storedName>` 不存在；删除资源后文件同步清理 | 通过 |
| 分片临时目录 | `STORAGE_TEMP_DIR` | `./temp` | `<系统临时目录>/arkiv-config-probe-*/temp` | 分片初始化后临时目录建于覆盖路径 `<tempRoot>/<uploadId>`，仓库默认 `temp/<uploadId>` 不存在；取消任务后目录清理 | 通过 |
| MySQL 连接 | `DB_HOST` / `DB_PORT` / `DB_NAME` / `DB_USER` / `DB_PASSWORD` | `127.0.0.1` / `3306` / `arkiv` / `arkiv` /（`.env`） | 显式传入同一组值（来自 `.env`） | 启动 `/health` 为 `db:"up"`，探针账号登录成功；见下条负向验证 | 通过 |
| MySQL 连接（负向） | `DB_PORT` | `3306` | `1`（不可达） | 进程仍可启动，`/health` 返回 `{"app":"ok","db":"down"}`，证明连接配置被读取而非忽略 | 通过 |
| 单文件上限 | `UPLOAD_MAX_FILE_SIZE_BYTES` | `2147483648`（2GB） | `12582912`（12MB） | `GET /api/uploads/config` 返回 `maxFileSizeBytes=12582912`；`POST /api/uploads/init` 提交 `12MB+1` 字节返回 `413 / 1003`，消息含「超过单文件上限 12 MB（12582912 字节）」 | 通过 |
| 分片触发阈值 | `UPLOAD_CHUNK_THRESHOLD_BYTES` | `20971520`（20MB） | `4194304`（4MB） | `GET /api/uploads/config` 返回 `chunkThresholdBytes=4194304`；直传 `4MB+1` 返回 `400` 且消息含「超过 4 MB，请走分片上传」，无残留 `.part` | 通过 |
| 分片大小 | `UPLOAD_CHUNK_SIZE_BYTES` | `5242880`（5MB） | `2097152`（2MB） | `GET /api/uploads/config` 返回 `chunkSizeBytes=2097152`；初始化使用旧值 5MB 分片返回 `400 / 1008`（分片大小不一致）；按 2MB 分片初始化 4MB+1024B 文件成功（3 片），取消后清理 | 通过 |
| 分片并发 | `UPLOAD_CHUNK_CONCURRENCY` | `4` | `3` | `GET /api/uploads/config` 返回 `chunkConcurrency=3` | 通过 |
| 任务过期时间 | `UPLOAD_TASK_TTL_HOURS` | `24` | `2` | 初始化返回 `expiresAt`，与当前时间差约 `2.00` 小时（断言区间 1.9～2.01h） | 通过 |
| 启动配置校验（负向） | `UPLOAD_MAX_FILE_SIZE_BYTES` | `2147483648` | `1048576`（1MB，小于默认阈值 20MB） | 进程启动退出码 `1`，stderr 包含「配置校验失败」与「单文件上限必须大于分片触发阈值」 | 通过 |

## 二、探针断言输出（18 项）

```text
OK  SERVER_PORT=3271 启动就绪且 /health db=up
OK  端口配置覆盖默认 3000 → 3271
OK  DB_* 显式连接配置下账号可登录（arkiv）
OK  GET /api/uploads/config 下发覆盖后的上限/阈值/分片大小/并发
OK  超上限初始化返回 413/1003 且提示覆盖后的上限 12 MB
OK  初始化使用 5MB 分片被拒（400/1008 分片大小），覆盖后的分片大小 2MB 生效
OK  UPLOAD_TASK_TTL_HOURS=2 生效（expiresAt 约 2.00 小时后）
OK  分片临时目录落在 STORAGE_TEMP_DIR 覆盖路径，而非仓库默认 temp/
OK  取消任务后覆盖路径下的临时目录被清理
OK  直传超过覆盖阈值 4MB 被拒并引导分片
OK  覆盖配置下小文件直传成功且元信息正确
OK  最终文件落在 STORAGE_ROOT 覆盖路径，而非仓库默认 storage/
OK  直传临时目录 direct/ 无残留 .part
OK  覆盖路径下资源删除后文件同步清理
OK  WEB_PORT=3272 前端开发服务器启动并返回页面
OK  Vite 代理按 SERVER_PORT=3271 转发 /health 成功
OK  DB_PORT=1 不可达时 /health 返回 app=ok、db=down（MySQL 连接配置生效）
OK  非法配置启动失败并打印具体字段原因（exit=1）
T-15.1 本地启动与配置改动生效探针全部通过（§8.1 / §8.14 / §6.5）
```

## 三、启动文档与回归检查

- 启动步骤与配置清单已写入 `docs/本地启动与配置说明.md`（并同步更新 `README.md`）：环境要求（本机直接安装的 MySQL 8.x、不使用 Docker / 容器、除 MySQL 外无其他外部服务）、建库建账号 SQL、`.env` 配置、`npm install` → `check:db` → `migrate` → `check:indexes` → `seed` → `npm run dev`、健康检查与自检命令、常见启动问题、配置来源/生效方式/交叉约束/临时覆盖示例。
- 实测启动前置命令：

| 命令 | 结果 |
| --- | --- |
| `npm run check:db` | `MySQL 连接成功：8.0.45 / arkiv / utf8mb4 / InnoDB（127.0.0.1:3306）` |
| `npm run migrate:status` | `8 migrations found in prisma/migrations`；`Database schema is up to date!` |
| `npm run verify` / `npm test` | 全绿（typecheck → lint → shared 5 + server 27 通过 + 1 skipped + web 3） |

## 四、清理与范围说明

- 探针在系统临时目录 `arkiv-config-probe-<timestamp>_<pid>/` 下创建 `storage`、`temp`，使用唯一测试账号 `__probe_cfg_<timestamp>_<pid>`，结束后停服、删除临时目录并清理该账号的会话/审计/资源/任务记录；实测残留：临时目录 0、`__probe_cfg_%` 用户 0、审计 0。
- 未修改本机 MySQL 系统配置、未启动任何容器、未写入仓库默认 `storage/` 与 `temp/`（`npm run check:consistency` 异常数 0）。
- 本任务只完成启动说明与配置生效验证；§8 其余验收项在 T-15.2～T-15.6 继续逐条实测并记录。
