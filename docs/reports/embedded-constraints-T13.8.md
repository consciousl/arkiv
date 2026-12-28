# T-13.8 §6.5 预埋约束逐条走查报告

- 走查时间：2026-12-28
- 走查脚本：`scripts/probe-embedded-constraints.mjs`（`node scripts/probe-embedded-constraints.mjs`，需先 `npm run build -w @arkiv/server`）
- 走查方式：**静态核查**（依赖清单、源码扫描、配置/schema/文档核对）+ **运行时探针**（端口 3182 启动真实后端，隔离 `STORAGE_ROOT` / `STORAGE_TEMP_DIR`，`UPLOAD_CHUNK_CONCURRENCY=3` 验证配置覆盖，执行直传 + 分片初始化 + 服务重启后旧会话/续传 + 补传合并 + Range 读取）
- 结果：**65 项断言全部通过**（静态 38 项 + 运行时 27 项），无业务代码修改
- 巡检：`npm run check:consistency` 异常数 0（探针结束无 `temp/` 残留，默认 `storage/` 目录全程未变化）

## 一、7 条约束逐条走查表

| # | 约束（§6.5） | 代码位置 | 验证方式（探针断言） | 结论 |
| --- | --- | --- | --- | --- |
| 1 | **轻量**：单进程、低内存；不引入 Office 转换、搜索、消息中间件等常驻重型服务 | 单一入口 `apps/server/src/main.ts` → `dist/main.js`；Office 仅保留空实现接入点 `apps/server/src/modules/preview/office-converter.interface.ts`（`NoopOfficeConverter.isEnabled()` 固定 `return false`）并由 `modules/preview/preview.module.ts` 以 `useClass: NoopOfficeConverter` 绑定；无 Redis/MQ/搜索/Office 转换/SQLite/其他数据库依赖 | 依赖黑名单扫描根与三包 `package.json`（redis/ioredis/bull/bullmq/amqplib/kafkajs/elasticsearch/opensearch/meilisearch/algolia/libreoffice/sqlite3/better-sqlite3/pg/mongodb/mongoose/dockerode 均为 0）；服务端源码无 `cluster`/`worker_threads`/`child_process` 导入；无 `soffice`/`libreoffice`/`unoconv` 调用词；运行时 `GET /health` 成功且子进程采样 0 个 | 通过 |
| 2 | **配置外置**：端口、存储路径、分片目录、MySQL 连接、上传限制、并发与限流全部来自配置，禁止硬编码本机路径 | `config/default.yaml`（9 个分组：server/storage/database/upload/session/rateLimit/admin/logging/security）；`apps/server/src/config/config-loader.ts`（`envOr` 读取全部关键环境变量）；`config.schema.ts` 启动校验；`.env.example`（51 个配置键，含 `CHANGE_ME` 凭据提示） | 配置分组齐全且无 redis/mongo/kafka/rabbit/elastic/minio/s3/sqlite 段；18 个关键键在 `.env.example` 与 `config-loader.ts` 均存在；服务端/前端/共享包源码无盘符绝对路径与 `/Users/`、`/home/`；服务端源码无硬编码 `127.0.0.1`/`localhost`/`3306`/`3000`（唯一豁免 `common/logging/safe-url.ts` 的 URL 解析占位基址）；运行时 `UPLOAD_CHUNK_CONCURRENCY=3` 覆盖默认 4 并在 `/api/uploads/config` 下发 `chunkConcurrency=3`、`chunkSizeBytes=5242880`；直传文件落在隔离 `STORAGE_ROOT`，默认 `storage/` 目录全程未变化 | 通过 |
| 3 | **存储可替换**：文件读写收敛到一层存储适配（本版本地磁盘），换对象存储只替换该层 | `apps/server/src/storage/storage.interface.ts`（`StorageAdapter` 接口 + `STORAGE_ADAPTER` / `TEMP_STORAGE_ADAPTER` 两个注入令牌）；`storage/local-storage.adapter.ts`（唯一 `fs` 业务实现）；`storage/storage.module.ts`（唯一构造点）；`storage/safe-path.ts`（防穿越/拒绝绝对路径/约束根目录） | 全服务端 `node:fs` 导入仅 3 个文件：`local-storage.adapter.ts` + `config-loader.ts`（读 YAML）+ `app-logger.service.ts`（建日志目录）；`LocalStorageAdapter` 仅出现在 `storage/` 内；6 个业务模块（`download.service`、`preview.service`、`orphan-file-sweep.service`、`direct-upload.service`、`uploads/resources.service`、`upload-temp-paths`）通过 `@Inject(STORAGE_ADAPTER/TEMP_STORAGE_ADAPTER)` 依赖接口；运行时直传与分片均经配置目录落盘成功 | 通过 |
| 4 | **相对路径**：数据库只存相对路径 | `prisma/schema.prisma`：`resources.relative_path` / `stored_name`、`upload_tasks.relative_target_path` / `temp_dir`、`upload_chunks.relative_path`（均标注只存相对路径）；`modules/uploads/upload-temp-paths.ts`（`assertNoClientPathFields` 拒绝客户端路径字段）；`upload-init.service.ts` / `upload-merge.service.ts`（服务端生成相对路径） | schema 四个相对路径列齐全；`upload-temp-paths.ts` 拒绝客户端 `tempDir`/`relativePath`；合并落库使用服务端生成相对路径；运行时**全库实查** 6 个路径值（直传 `resources.relative_path/stored_name`、分片 `upload_tasks.temp_dir/relative_target_path`、`upload_chunks.relative_path`、合并产物 `resources.relative_path`）全部满足「非空、非绝对、无盘符、无反斜杠、无 `..`」 | 通过 |
| 5 | **无状态会话**：会话不依赖单机内存业务状态；上传任务状态落 MySQL，便于重启续传 | `apps/server/src/common/session/session.service.ts`（会话创建/校验/续期/删除全经 Prisma 落 `sessions` 表，只存令牌 SHA-256 哈希）；`prisma/schema.prisma` 的 `Session` 模型；`modules/uploads/upload-task-state.ts` 与 `upload_tasks`/`upload_chunks` 表驱动任务状态机 | `session.service.ts` 含 `session.create/findUnique/update/deleteMany`；`auth`/`session` 模块无进程内 `new Map`/`new Set` 会话状态；运行时：登录后 `sessions` 表 ≥1 条 → 分片任务初始化并上传分片 0 → **停止并重启后端**（仅保留 MySQL 与隔离存储）→ 旧 Cookie 调 `/api/auth/me` 仍返回同一账号 → 同 `file_key` 再调 `/api/uploads/init` 命中同一 `uploadId` 且 `uploadedChunkIndexes=[0]` → 补传分片 1～4 后合并成功（20,975,616 B，流式 SHA-256 与客户端一致） | 通过 |
| 6 | **按需读取**：视频 Range、PDF 按页、下载与合并流式，避免小内存机器被大文件拖垮 | 读取层 `storage/local-storage.adapter.ts`（`createReadStream(target, { start, end })`）；`modules/download/download.service.ts` + `download.controller.ts`、`modules/preview/preview.service.ts` + `preview.controller.ts`（`parseRangeHeader` + `stream.pipeline`）；前端 `apps/web/src/components/preview/PdfPreview.tsx`（`disableAutoFetch` + `disableStream` + `rangeChunkSize`）、`VideoPreview.tsx`（`<video preload="metadata">`） | 静态断言：服务端读写均走 Range 参数解析与 `pipeline`，无整文件读取接口（详见 `docs/reports/memory-streaming-T13.7.md` 静态 9 项）；前端 PDF/视频按需加载配置存在；三份实测报告齐备（`preview-performance-T9.10.md`、`download-memory-T10.3.md`、`memory-streaming-T13.7.md`）。运行时：`GET /api/resources/:id/download` 与 `/content` 携带 `Range: bytes=0-15` 均返回 **206**、`Content-Range: bytes 0-15/20975616` 且响应体恰为 16 字节 `0x41` | 通过 |
| 7 | **启动简单**：本地启动流程清晰；除本机直接安装的 MySQL 8.x 外不依赖其他外部服务，不使用 Docker / 容器 | 根 `package.json`（npm workspaces 三包 `packages/shared` / `apps/server` / `apps/web`；脚本 `dev/build/start/verify/migrate/seed/check:db`）；`scripts/dev.mjs`（零第三方依赖一条命令并行拉起前后端）；`README.md`（MySQL 8 前置、建库、`check:db`、`migrate`、`seed`、`dev` 与「不使用 Docker」约定）；`prisma/schema.prisma`（`provider = "mysql"`）；仓库无 Dockerfile / compose / Containerfile | 仓库文件扫描无任何容器文件；workspaces 与 7 个根脚本齐全；`dev.mjs` 仅导入 `node:` 内置模块且含 `spawn/fork`；README 覆盖 6 个关键说明；schema 为 mysql（无 SQLite 兜底）；运行时仅启动本机 MySQL + 单节点后端即通过 `/health`（`{"app":"ok","db":"up"}`，不依赖 Redis/外部搜索等） | 通过 |

## 二、静态核查明细（38 项）

| 约束 | 断言数 | 关键检查 |
| --- | ---: | --- |
| C1 轻量 | 5 | 依赖黑名单（4 份 package.json）、无子进程/Worker/集群导入、Office 空实现接入点、无 soffice/libreoffice/unoconv 词、单一入口 `dist/main.js` |
| C2 配置外置 | 6 | 9 配置分组、无外部中间件配置段、`.env.example` 51 键含 18 个关键键、`config-loader.ts` 全量映射、无硬编码盘符/用户目录路径、无硬编码本机地址/端口 |
| C3 存储可替换 | 5 | fs 导入仅 3 文件、`LocalStorageAdapter` 仅在 `storage/`、`StorageAdapter` 接口与两注入令牌、6 个业务模块 `@Inject`、`safe-path.ts` 防穿越 |
| C4 相对路径 | 3 | schema 相对路径列、`assertNoClientPathFields`、合并落库相对路径 |
| C5 无状态会话 | 4 | 会话 CRUD 全走 Prisma、`sessions` 表只存令牌哈希、auth/session 无内存 Map/Set、任务状态机持久化 |
| C6 按需读取 | 6 | 预览/下载 Range 解析、控制器 `pipeline`、存储 `createReadStream(start,end)`、PDF 前端配置、视频 `preload=metadata`、三份实测报告存在 |
| C7 启动简单 | 7 | 无容器文件、三包 workspaces、7 个根脚本、`dev.mjs` 零第三方依赖、README 启动说明、schema 为 mysql、`.env.example` 凭据标注 |

## 三、运行时核查明细（27 项）

1. **配置覆盖与单进程**：`UPLOAD_CHUNK_CONCURRENCY=3` 经 `/api/uploads/config` 生效；`/health` 仅应用 + MySQL 两项；子进程采样 0 个（单进程）。
2. **直传与路径**：`.txt` 直传成功返回 UUID 存储名；DB 行仅相对路径；文件落在隔离 `STORAGE_ROOT`；默认 `storage/` 不变。
3. **跨重启续传**：20,975,616 B（`5MB×4 + 4KB`，5 片）分片任务初始化 → 上传分片 0 → 停止/重启服务 → 旧会话仍有效 → 同 `file_key` 初始化命中同一 `uploadId` 且返回已传 `[0]` → 补传分片 1～4 → 合并成功且 SHA-256 一致。
4. **全库相对路径**：6 个路径值全部为相对路径，违规 0。
5. **Range 读取**：下载与预览 `/content` 各 16 字节 Range 均 206 且 `Content-Range` 正确。

## 四、结论

- §6.5 的 7 条预埋约束全部满足：代码位置明确、静态可核查、关键行为有真实服务探针复验；**无硬编码本机路径/地址/端口**（唯一豁免为日志脱敏用的 URL 解析占位基址 `common/logging/safe-url.ts`，不发起网络请求）。
- 本次走查未发现需整改项，未修改业务代码；探针可作为阶段 13 及后续 T-15.x 验收的回归入口保留。
