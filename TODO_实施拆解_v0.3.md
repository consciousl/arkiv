# Arkiv 资源管理系统 · 实施 TODO 清单

> 依据：`需求文档_v0.3_技术基线版.md`（2026-12-26，v0.3 修订）｜版本：v0.3 对应拆解稿
> 拆解维度：**阶段（工程依赖顺序）→ 功能模块 → 单个可独立完成的任务点**
> 每个任务点都标注：需求编号映射、前置依赖、规模、具体做法、可验证的完成标准。
> **本地环境基线**：MySQL 8.x **直接安装在本机并以本地服务运行**，应用连 `127.0.0.1:3306`（端口配置化）；**不使用 Docker / 容器 / 镜像**，仓库内不出现 Dockerfile、compose 或容器启动脚本。

---

## 使用说明

1. **勾选方式**：`- [ ]` 未开始 → `- [x]` 已完成；进行中可在标题后加 `（进行中）`。建议一次只开一个任务点。
2. **规模**：`S` 半小时～2 小时；`M` 半天左右；`L` 一天以上或需要专项验证（尤其 §5 分片相关）。
3. **依赖**：标注的是「必须先完成」的任务号；同一阶段内任务基本按序号顺序推进。
4. **统一完成定义（DoD）**，每个任务勾 `[x]` 前都应满足：
   - 本地可运行、不破坏已完成的主链路；
   - 配置项走配置中心，不硬编码本机路径、阈值、端口；
   - 涉及接口的：服务端鉴权 + 数据归属校验到位，统一错误响应，结构化日志记录关键异常；
   - 涉及文件 IO 的：流式读写，不整文件读入内存，不产生孤儿文件/脏记录；
   - 对应需求编号的验收点能手工复现通过（自动化测试集中在阶段 14 补齐）。
5. **需求编号 ↔ 任务号**见附录 A，**§8 验收 15 条 ↔ 任务号**见附录 B。做完一个功能点，可在附录里回勾确认没有漏项。
6. **防范围蔓延**：附录 F 列出本版明确不做的内容，实现过程中遇到「顺手加一下」的冲动先对照该表。
7. **待确认项** R1～R7 见附录 G，均不阻塞开工；按文档建议默认值实现即可，定稿前统一答复（R6 已确认：本机直接安装 MySQL 8.x，不使用 Docker / 容器）。

---

## 0. 总览

| 阶段 | 主题 | 任务号 | 主要需求落点 | 阶段完成标志 |
| --- | --- | --- | --- | --- |
| 0 | 工程骨架与开发环境 | T-0.1～T-0.8 | §7 技术选型、§6.5、§6.1 本地运行方式（本机 MySQL，不用容器） | 前后端可启动、本机 MySQL 可连、健康检查通过 |
| 1 | 配置中心与数据模型 | T-1.1～T-1.8 | FR-70、§6.1 | 5 张表可迁移、超管初始化、启动配置校验生效 |
| 2 | 后端横切基础设施 | T-2.1～T-2.9 | §6.2、§6.4、FR-63 | 鉴权/日志/限流/存储适配/文件校验可被业务复用 |
| 3 | 登录与账号管理 | T-3.1～T-3.8 | FR-01～06、P01/P06 | 超管+子管理员可登录，账号管理闭环 |
| 4 | 小文件直传 | T-4.1～T-4.9 | FR-10～16 | ≤20MB 文件多文件上传成功且元信息正确 |
| 5 | 分片上传后端 | T-5.1～T-5.10 | FR-17/80～83、§5.2/5.4/5.5 | 5 个接口可用，2GB 合并流式 |
| 6 | 分片上传前端 | T-6.1～T-6.9 | FR-86、§5.1/5.2 | 并发上传、进度、暂停/继续/取消、续传识别 |
| 7 | 异常、幂等、清理与秒传 | T-7.1～T-7.11（含 T-6.9） | §5.3、FR-18/85 | §5.3 全部 11 类异常场景覆盖 |
| 8 | 资源列表与检索 | T-8.1～T-8.8 | FR-20～24 | 列表/筛选/搜索/排序/多选可用，走索引 |
| 9 | 在线预览 | T-9.1～T-9.10 | FR-30～38 | PDF/图片/视频/文本预览可用 |
| 10 | 下载 | T-10.1～T-10.5 | FR-40/41/43/44 | 原样下载、流式+Range、鉴权、记日志 |
| 11 | 删除 | T-11.1～T-11.6 | FR-50/54/55/56 | 二次确认、权限、批量、一致性清理 |
| 12 | 操作日志 | T-12.1～T-12.5 | FR-60～63 | 超管可筛选查询只读日志 |
| 13 | 安全/性能/可靠性加固 | T-13.1～T-13.9 | §6.2～6.6 | 全量走查通过，性能指标达标 |
| 14 | 自动化测试 | T-14.1～T-14.7 | §6.4 关键路径测试 | 关键路径测试一键运行全绿 |
| 15 | 本地联调与验收 | T-15.1～T-15.6 | §8 验收 15 条、§5.6 | 15 条验收逐条通过 |

**推荐推进顺序**：0 → 1 → 2 → 3 →（4 与 5/6/7 为本版核心，先跑通 4 再攻 5/6/7）→ 8 → 9 → 10 → 11 → 12 → 13 → 14 → 15。
**可以提前的**：阶段 12 的「日志写入服务」建议在阶段 3 登录实现时就顺手接入（否则后续每个功能点都要回头补日志）；若不想回头，把 T-12.1/T-12.2 提前到阶段 3 之后做。

---

## 阶段 0 · 工程骨架与开发环境

**阶段目标**：把 §7 的技术选型变成能跑起来的空壳，确立目录与脚本约定。
**前置**：本机已直接安装 MySQL 8.x 并以本地服务运行（不使用 Docker / 容器，不引入 SQLite 兜底）；需求文档 R6 已确认。
**完成标志**：一条命令启动前后端，健康检查接口返回正常，MySQL 连通。

- [x] **T-0.1 仓库结构与模块划分** · 映射 `§7 / §6.4 代码分层` · 依赖 无 · 规模 M
  - 建 monorepo：`apps/server`（NestJS + TS）、`apps/web`（React + TS + Vite + Ant Design）、`packages/shared`（前后端共享 DTO / 类型 / 常量）、`prisma/`、`scripts/`、`config/`。
  - 后端按 `路由/控制器 → 服务 → 数据访问 → 存储适配` 分层，业务模块按 auth / users / uploads / chunks / resources / preview / download / audit 划分。
  - 📌 进展（2026-12-26）：目录骨架已初始化（25 个 `.gitkeep`，职责见 `AGENTS.md` §1.1）；本功能点新增 `scripts/check-layering.mjs` 静态检查，把「modules 不碰 fs/SQL、底层不反向依赖 modules」固化为可复现校验，并完成正/反例验证，故勾选。阶段 0 工程配置与依赖落地后仍需再跑一次该脚本复核（纳入 T-0.3 校验脚本）。
  - ✅ 完成标准：目录职责清晰，任一层调用方向不反向（路由不直接写 SQL、不直接操作 fs）。

- [x] **T-0.2 运行时、包管理与根脚本** · 映射 `§7 Node.js LTS 20/22` · 依赖 `T-0.1` · 规模 S
  - 固定 Node LTS（20 或 22）+ 包管理器（pnpm/npm），锁文件入库；根 `package.json` 提供 `dev / build / start / typecheck / lint / test / migrate / seed` 脚本。
  - 📌 实现（2026-12-26）：Node 22 LTS + npm 10（`engines` + `.npmrc engine-strict`）；npm workspaces 三包；`package-lock.json` 入库；根脚本 8+3 个，`scripts/dev.mjs` 零依赖并行启动。子包脚本为标注后续任务号的 ASCII 占位，随对应任务替换（避免阶段 0 各任务互相提前实现）。
  - ✅ 完成标准：换一台机器按 README 装依赖后可一键 `dev`（已验：`npm install` → `npm run dev` / `npm run verify` 全通过）。

- [x] **T-0.3 TypeScript / lint / format 基线** · 映射 `§6.4 工程质量` · 依赖 `T-0.2` · 规模 S
  - TS strict、路径别名、ESLint + Prettier、`typecheck` 与 `lint` 脚本；提交前可跑。
  - 📌 实现（2026-12-26）：`tsconfig.base.json`（strict、路径别名 `@arkiv/shared`）+ 三包 tsconfig（server CJS / web & shared Bundler ESM）；ESLint 9 flat config（JS 与 TS 分开配置）、Prettier（`endOfLine: auto` 兼容 Windows CRLF）；根 `lint` = `eslint . && format:check`，新增 `format`/`format:check`；三个子包的 `typecheck`/`lint` 占位替换为真实命令，shared `build` 改为 `tsc -p`。三包各放一个占位 `.ts`（`export {}`）供 tsc 有输入。顺带修掉 T-0.1 分层脚本里未使用常量并统一格式。
  - ✅ 完成标准：空项目 `typecheck`、`lint` 均无错误（已验 `npm run verify` 全绿；并反向探针验证 typecheck 与 eslint 能检出错误）。

- [x] **T-0.4 本机安装 MySQL 8.x 与连通验证** · 映射 `N2 / Q6 / §0.3 / §6.1 本地运行方式 / R6` · 依赖 `T-0.2` · 规模 M
  - **直接在本机安装 MySQL 8.x 并作为本地服务运行**（Windows 用安装包/服务，非 Docker、非容器、非镜像）；应用通过 `127.0.0.1:3306` 连接，端口与账号在 `.env` 配置化。
  - 用本机客户端建库与账号，字符集 `utf8mb4`、引擎 InnoDB；`.env.example` 给全连接信息模板；写一个连通性检查脚本。
  - 仓库内**不提供** Dockerfile、compose 文件或容器启动脚本；启动说明只写本机 MySQL 的安装确认与建库步骤。
  - 📌 实现（2026-12-26）：本机 MySQL 8.0.45 服务 `MySQL80` 已运行、3306 通；已落地 `.env.example`（连接模板）、`scripts/check-db.mjs` + `npm run check:db`、README 本机建库 SQL 步骤、`mysql2`/`dotenv` 依赖。用户给出管理员凭据后创建 `arkiv` 库（`utf8mb4` / `utf8mb4_0900_ai_ci` / InnoDB）与 `arkiv` 应用账号，真实密码仅写入被 gitignore 的本地 `.env`；`npm run check:db` 实测打印 `MySQL 连接成功：8.0.45 / arkiv / utf8mb4 / InnoDB（127.0.0.1:3306）`，`GET /health` 返回 `{"app":"ok","db":"up"}`。仓库无容器相关文件、无 SQLite 兜底。
  - ✅ 完成标准：应用启动时能连上本机 MySQL 并打印连接成功；**不做 SQLite 兜底**，避免与生产库行为不一致；仓库无容器相关文件。

- [x] **T-0.5 前端骨架（Vite + React + AntD）** · 映射 `§7 / §6.6 中文界面` · 依赖 `T-0.1` · 规模 M
  - 路由骨架（登录页 / 资源列表 / 预览 / 账号管理 / 操作日志）、全局 Layout、AntD ConfigProvider 中文 locale、统一请求封装（携带 cookie、统一错误处理、401 跳转）。
  - 📌 实现（2026-12-26）：Vite 8 + React 19 + AntD 6 + react-router-dom 7；`index.html`（zh-CN）、`vite.config.ts`（端口由 `WEB_PORT` 配置化）、`src/main.tsx`（ConfigProvider zhCN）、`src/router/index.tsx`（登录 / 资源列表 / 预览 / 账号管理 / 操作日志 / 404 骨架）、`src/components/layout/MainLayout.tsx`、`src/components/PagePlaceholder.tsx`、5 个中文空壳页、`src/api/client.ts`（cookie + 统一响应/中文错误 + 401 跳登录并带 redirect）。各页面明确标注由哪个后续任务号实现，不提前写业务。
  - ✅ 完成标准：能显示中文空壳布局，401 时自动跳登录页（已验：dev 服务 `/`、`/resources` 返回中文标题；`request()` 401/成功/业务错误/网络失败四条路径通过；`vite build` 与 `npm run verify` 全绿）。

- [x] **T-0.6 后端骨架（NestJS）** · 映射 `§7` · 依赖 `T-0.1, T-0.4` · 规模 M
  - 统一 API 前缀、全局 pipes/filters/interceptors 挂载点、模块注册、优雅关闭（SIGTERM 关闭连接池/释放句柄）、`/health` 健康检查。
  - 📌 实现（2026-12-26）：NestJS 12 + `nest-cli.json` / `tsconfig.build.json`；`main.ts` 统一 `api` 前缀（`/health` 排除以对齐附录 D）、全局 pipes/filters/interceptors 挂载点、优雅关闭；`app.module.ts` 注册 `HealthModule`；`src/database/database-probe.ts` 走数据访问层探测 MySQL，`src/modules/health/` 只调用该层（分层检查通过）；`SERVER_PORT` / `API_PREFIX` 配置化；`dev`/`build`/`start` 占位替换为 `nest start --watch` / `nest build` / `node dist/main.js`，删除 server 占位 `.ts`。
  - ⚠️ **依赖偏差（已记录）**：本任务标注依赖 T-0.4，而 T-0.4 因缺 MySQL 管理员凭据挂起。为不阻塞阶段 0，先行实现骨架，`/health` 设计为 `{ app:'ok', db:'up'|'down' }`：连不上数据库时应用仍启动、如实返回 `db: down`，不做 SQLite 兜底、不假装成功；凭据到位后需复验 `db: up` 并在 `records/T-0.6.md` 补记。
  - ✅ 完成标准：`/health` 返回应用与数据库状态；进程可优雅退出不遗留句柄（已验：`/health` 200 返回 `{"app":"ok","db":"down"}`、统一异常过滤器、构建、`app.close()` 生命周期、停止后端口释放）。

- [x] **T-0.7 前后端联调通道与共享类型** · 映射 `§7` · 依赖 `T-0.5, T-0.6` · 规模 S
  - Vite dev proxy 指向后端；`packages/shared` 放接口 DTO、错误码、格式白名单常量、文件类型枚举，前后端共用。
  - 📌 实现（2026-12-26）：`packages/shared/src/` 新增 `constants.ts`（默认阈值）、`file-types.ts`（FR-10 白名单 / FileCategory / accept 生成）、`errors.ts`（ErrorCode / ERROR_MESSAGES / ApiResponse）、`dto.ts`（HealthStatus / isHealthStatus / 分页 / 5 个分片接口 DTO），由 `index.ts` 统一导出；共享包产出 `dist/` 声明+CJS 供后端运行时引用（server 的 `predev/prebuild/prestart/pretypecheck` 与根 `verify` 先构建共享包），web 用 TS paths + Vite alias 直接消费共享 TS 源码；`vite.config.ts` 配 `/api`、`/health` proxy（`SERVER_PORT` 配置化）；`client.ts` 接入共享错误码并新增 `getHealth()`；`HealthStatusBadge` 在 Layout 渲染 `/health` 结果。
  - ✅ 完成标准：前端能请求 `/health` 并渲染结果；类型改动两端同步编译通过（已验：`npm run build` 与 `npm run verify` 全绿；`curl 5173/health` 经代理返回 `{"app":"ok","db":"down"}`；`getHealth()` 模拟浏览器相对路径通过代理拿到状态；`HealthStatusBadge` 渲染与 `ErrorCode` 导出探针通过）。

- [x] **T-0.8 忽略规则与敏感信息规范** · 映射 `§6.2 / FR-41` · 依赖 `T-0.1` · 规模 S
  - `.gitignore` 排除 `.env`、`storage/`、`temp/`、上传产物、日志；写 `.env.example` 说明；确认存储目录**不被静态资源中间件托管**。
  - 📌 实现（2026-12-26）：`.gitignore` 补充 `/logs/`、`*.part` / `*.chunk` / `*.tmp` 与敏感信息注释（`/storage/`、`/temp/` 仍仅锚定根目录以保护 `apps/server/src/storage/`）；`.env.example` 补全敏感信息规范与配置说明；新增 `scripts/check-sensitive.mjs` + `check:sensitive` 并纳入 `verify`，用 `git check-ignore`、索引扫描、占位值检查与静态托管中间件扫描做自动校验。
  - ✅ 完成标准：猜测静态 URL 访问存储目录返回 404，`.env` 不入库（已验：创建被忽略的 `storage/probe-secret.txt`、`temp/0.part` 后请求 `/storage/probe-secret.txt`、`/temp/0.part`、`/.env`、`/.env.example`、`/uploads/...` 全 404，`/health` 200；`check:sensitive` 正反例通过）。

---

## 阶段 1 · 配置中心与数据模型

**阶段目标**：FR-70 全部配置化 + 5 张表可由迁移脚本管理，为后续所有功能提供地基。
**前置**：阶段 0。
**完成标志**：故意写错/漏写配置时启动直接报错并给出具体缺项；迁移可重复执行、可回滚；初始化脚本产出首个超管。

- [x] **T-1.1 配置项全量清单落地** · 映射 `FR-70` · 依赖 `T-0.6` · 规模 M
  - 落地配置文件（如 `config/default.yaml` + `.env` 覆盖）：服务端口；存储根路径；分片临时目录；MySQL 连接与连接池大小；格式白名单；单文件上限（默认 2GB）；分片阈值（默认 20MB）、分片大小（默认 5MB，1～20MB）、分片并发数（默认 4）、任务过期时间（默认 24h）、单片重试次数（默认 3）；会话闲置时长（默认 8h）；限流阈值；初始超管账号；秒传开关；日志级别。
  - 📌 实现（2026-12-26）：`config/default.yaml` 落地附录 E 全量默认值（含请求体大小限制、密码哈希成本、cookie 参数、秒传开关、登录/上传/分片限流）；`apps/server/src/config/config.types.ts` + `config-loader.ts` 实现 `.env`/进程环境变量覆盖与路径绝对化、数据库连接串组装；`main.ts`、`database-probe.ts`、`scripts/check-db.mjs` 全部改读配置，删除临时 `common/load-env.ts`；`.env.example` 列出全部 30 个覆盖键。范围与交叉约束校验留待 T-1.2，只读配置服务留待 T-1.3。
  - ✅ 完成标准：附录 E 的配置清单每一项都能从配置读出，代码中无对应硬编码（已验：默认配置断言、30 个 env 覆盖键与 .env.example 一一对应、`SERVER_PORT=3102 API_PREFIX=rest` 启动后 `/health` 200 且 `/api/health` 404、`npm run verify` 全绿）。

- [x] **T-1.2 配置 schema 校验与启动校验** · 映射 `FR-70 / §6.4` · 依赖 `T-1.1` · 规模 M
  - 用 zod/joi 定义 schema（类型、范围、必填），启动阶段一次性校验：分片大小 1～20MB、并发数 ≥1、路径合法性、上限 > 分片阈值等交叉约束。
  - 📌 实现（2026-12-26）：新增 `apps/server/src/config/config.schema.ts`（zod 4，类型/范围/枚举 + `superRefine` 交叉约束：分片 1～20MB、阈值 ≥ 分片大小、上限 > 阈值、请求体限制 ≥ 上限、并发/重试 ≥1、存储与临时目录绝对路径且相互分离不嵌套）；`config-loader.ts` 合并原始值后交由 `parseAppConfig()` 一次性校验，空字符串环境变量不再回退默认值；`main.ts` 捕获 `ConfigValidationError` 打印具体字段与原因并 `process.exit(1)`；安装 `zod` 依赖。
  - ✅ 完成标准：缺失/非法配置时启动失败并打印具体字段与原因，不在运行期才崩（已验：14 组正反例全部通过，`SERVER_PORT=0` 启动报 `server.port: Too small: expected number to be >=1` 并退出 1，合法配置启动正常，`npm run verify` 全绿）。

- [x] **T-1.3 类型化配置服务** · 映射 `FR-70 / §6.5 配置外置` · 依赖 `T-1.2` · 规模 S
  - 提供只读、类型安全的配置访问入口；小规格演示机只改配置即可调低连接池/并发/限流。
  - 📌 实现（2026-12-26）：新增 `apps/server/src/config/config.service.ts`（`AppConfigService` 注入即用、深度冻结的只读 `AppConfig` 与 8 个分组 getter）与 `config.module.ts`（`@Global()`）；`app.module.ts` 注册 `ConfigModule`；`database/database-probe.ts` 改为 `@Injectable() DatabaseProbe` 注入 `AppConfigService`，经 `DatabaseModule` 提供给 `HealthModule`/`HealthService`；`main.ts` 保留 `loadAppConfig()` 作为 Nest 启动前的端口/前缀入口。
  - ✅ 完成标准：改端口、存储路径、分片大小后重启即生效（已验：覆盖 `SERVER_PORT`/`STORAGE_ROOT`/`UPLOAD_CHUNK_SIZE_BYTES`/`UPLOAD_CHUNK_CONCURRENCY`/`DB_POOL_SIZE` 后 `AppConfigService` 注入值正确且深度冻结，严格模式写入抛 TypeError；覆盖端口 3108 启动 `/health` 200；`npm run verify` 全绿）。

- [x] **T-1.4 Prisma schema：5 张表** · 映射 `§0.3 数据模型 / §6.1` · 依赖 `T-0.4` · 规模 L
  - `users`、`resources`、`audit_logs`、`upload_tasks`、`upload_chunks`，字段草案见附录 C；`resources` 预留 `group_id`（Q2 模型预留，本版不启用）；数据库只存**相对路径**。
  - 关键字段：`upload_tasks` 含 uploader_id、file_key、状态、目标相对路径、总分片数、chunk_size、整体摘要、expires_at；`upload_chunks` 含 upload_id、chunk_index、size、hash、相对路径、created_at。
  - 📌 实现（2026-12-26）：`prisma/schema.prisma` 落地 5 张表 + 4 个枚举（UserRole / UserStatus / AuditResult / UploadTaskStatus），字段按附录 C 并附 §6.1 索引与唯一约束草案；所有路径字段存相对路径；安装 `prisma@6.19.3` / `@prisma/client@6.19.3`；新增根脚本 `prisma:validate`、`prisma:generate` 与跨环境 `scripts/validate-prisma.mjs`（纳入 `verify`）。2026-12-27（T-5.1）将 `UploadTaskStatus` 由初版自选的 `PENDING/DONE` 统一为 `INIT/COMPLETED`，见迁移 `20261227000000_upload_task_status_enum`。
  - ⚠️ **依赖偏差（已记录）**：T-1.4 标注依赖 T-0.4；缺 MySQL 凭据不影响 schema 定义与校验，本任务先落地并验证 `prisma validate` / `prisma generate`，实际迁移与 `SHOW INDEX` 核对留待凭据到位后（T-1.5/T-1.6）。
  - ✅ 完成标准：`prisma validate` 通过，字段能支撑 §5.5 五个接口与 §5.3 全部异常场景（已验：附录 C 全字段与索引约束核对通过、`prisma validate` 与 `prisma generate` 成功、生成客户端含 5 个模型、`npm run verify` 全绿）。

- [x] **T-1.5 索引与唯一约束** · 映射 `§6.1 索引` · 依赖 `T-1.4` · 规模 M
  - `resources`: uploader_id、created_at、`original_name`(前缀)、`file_key`(唯一，秒传用)；`audit_logs`: created_at、user_id、action；`upload_tasks`: `uploader_id + file_key`(唯一)、expires_at；`upload_chunks`: `upload_id + chunk_index`(唯一)。
  - 📌 实现（2026-12-26）：用 `prisma migrate diff --from-empty --to-schema-datamodel` 生成初始 DDL 并应用到本机 `arkiv` 库；新增 `scripts/check-indexes.mjs` + 根脚本 `check:indexes`，按 §6.1 清单逐条核对 `SHOW INDEX`（唯一性、复合列顺序、前缀长度 64）与 InnoDB/utf8mb4，并用隔离探针数据做并发重复分片与并发重复上传任务插入验证、finally 清理。
  - ✅ 完成标准：`SHOW INDEX` 与需求逐条一致；并发插入重复分片会命中唯一约束而非产生两条记录（已验：10 个索引逐条 OK；并发重复分片 1 成功 / 1 `ER_DUP_ENTRY` 且表中仅 1 条；并发重复任务 1 成功 / 1 `ER_DUP_ENTRY`；探针数据清理干净）。

- [x] **T-1.6 迁移脚本（可重复执行、可回滚）** · 映射 `§6.1 迁移` · 依赖 `T-1.5` · 规模 M
  - 迁移文件入库，`migrate deploy / migrate rollback` 脚本化；记录迁移版本；提供本地重建库的一键流程。
  - 📌 实现（2026-12-26）：`prisma/migrations/20261226000000_init/{migration.sql,rollback.sql}` 与 `migration_lock.toml` 入库；`scripts/run-prisma.mjs` 统一加载 `.env` 并组装 `DATABASE_URL`；根脚本 `migrate` / `migrate:status` / `migrate:rollback`（默认 dry-run，`--confirm` 执行，`--all` 全回滚）/ `migrate:reset`（回滚全部 + 兜底清理 + `migrate deploy` + `check:indexes`）；迁移版本由 Prisma `_prisma_migrations` 表记录。
  - ✅ 完成标准：空库执行两次迁移结果一致；回滚后重建成功，不丢既有表结构定义（已验：`migrate:reset -- --confirm` 重建并 `check:indexes` 全通过；二次 `npm run migrate` 输出 `No pending migrations to apply`；`migrate:rollback -- --confirm` 后仅剩 `_prisma_migrations`，再 `npm run migrate` 重建成功且索引校验全通过）。

- [x] **T-1.7 初始化脚本：首个超管** · 映射 `§3 超管产生方式 / FR-04` · 依赖 `T-1.6, T-3.1` · 规模 M
  - 读取配置中的初始超管账号，密码哈希后入库；打上「初始密码、首次登录需改密」标记；脚本幂等（已有超管不重复创建）。
  - 📌 实现（2026-12-26）：`apps/server/src/database/seed.ts` 读取 `admin.initialUsername` / `initialPassword` / `passwordHashRounds`，用 `bcryptjs` 哈希（`$2b$12$`）写入 `users`，`role=SUPER_ADMIN`、`status=ACTIVE`、`must_change_password=true`；已有超管则跳过，账号冲突但不是超管则报错；占位或过短密码直接失败；明文密码不落日志与入库文件。根/server `seed` 脚本换成真实命令。
  - ⚠️ **依赖偏差（已记录）**：T-3.1（密码不可逆哈希与策略）尚未实现；本任务先用 `bcryptjs` + 配置中的哈希成本落地 seed，T-3.1 沿用同一算法与成本参数并补齐密码强度策略与恒定时间校验，避免两套哈希逻辑。
  - ✅ 完成标准：空库执行 seed 后可用初始账号登录，且被提示修改密码（已验：两次 `npm run seed` 首次创建、二次幂等跳过；库中 `$2b$12$` 哈希且 `bcrypt.compare` 通过、`must_change_password=1`、输出无明文密码；`ADMIN_INITIAL_PASSWORD=CHANGE_ME` 失败退出 1。登录接口与首次登录改密提示待 T-3.2 / T-3.4 接入）。

- [x] **T-1.8 连接池与数据访问层封装** · 映射 `§6.1 连接 / §6.4 代码分层` · 依赖 `T-1.6` · 规模 M
  - 连接池大小配置化、参数化查询 / ORM（禁止字符串拼接 SQL）；提供统一事务工具（合并写 resources + 清理上传任务共用一个事务）。
  - 📌 实现（2026-12-26）：`database/database.service.ts`（`DatabaseService` 全局注入，`withConnectionLimit` 把 `DB_POOL_SIZE` 注入 Prisma `connection_limit`，`$on('query')` 超过 `DB_SLOW_QUERY_MS` 写结构化慢查询日志且不记录绑定参数，提供 `onSlowQuery` 监听入口供 T-2.6 pino 接入，`onApplicationShutdown` 断开连接）；`database/transaction.util.ts`（`TransactionRunner.run` 统一 `ReadCommitted` 事务并应用 `DB_TRANSACTION_TIMEOUT_MS`）；`DatabaseModule` 全局注册并挂入 `AppModule`；`config/default.yaml` 与 `.env.example` 增补 `DB_SLOW_QUERY_MS` / `DB_TRANSACTION_TIMEOUT_MS`；`scripts/check-layering.mjs` 新增禁止 `modules/` 内 `new PrismaClient`。`seed.ts` 复用 `withConnectionLimit`。
  - ✅ 完成标准：业务代码无裸 SQL 拼接；并发下连接池不耗尽，有慢查询日志入口（已验：`DB_POOL_SIZE=3` 下 30 个并发事务全部完成；慢查询监听与结构化日志触发且无密码泄露；事务异常回滚无残留行、合并写 resources + 清理任务原子性通过；`check:layers` 正向与反向探针通过；`npm run verify` 全绿）。

---

## 阶段 2 · 后端横切基础设施

**阶段目标**：把鉴权、日志、限流、存储、文件校验做成可复用能力，避免每个功能点重复造轮子。
**前置**：阶段 1。
**完成标志**：一个临时测试接口能验证守卫、限流、日志、错误响应、存储读写全部生效。

- [x] **T-2.1 统一响应体、错误码与异常过滤器** · 映射 `§6.2 / §6.4` · 依赖 `T-0.6` · 规模 M
  - 统一成功/失败结构、业务错误码（如格式非法、超上限、任务不存在、越权、分片缺失、空间不足）；全局异常过滤器只返回可展示信息，**不泄露堆栈、SQL、磁盘路径**。
  - 📌 实现（2026-12-26）：`packages/shared/src/errors.ts` 补齐业务错误码（保留原码值，新增 `INVALID_CHUNK/TASK_EXPIRED/TASK_CONFLICT/INVALID_CREDENTIALS/RESOURCE_NOT_FOUND/405/409/413/429`）、中文提示与 `getErrorMessage`；`common/errors/app-error.ts` 提供 `AppError` + 错误码→HTTP 状态映射与静态工厂；`common/responses/api-response.ts` 提供 `ok()`；`GlobalExceptionFilter` 处理 `AppError` / `HttpException` / Prisma `P2002`/`P2025` / 未知异常，响应仅 `{ code, message, data: null }`，堆栈与内部原因写 `http.exception` 结构化日志（URL 敏感参数脱敏）。
  - ✅ 完成标准：故意抛异常时前端拿到的是错误码 + 中文提示，日志里才有堆栈（已验：8 类临时测试接口覆盖成功、业务异常、带内部原因异常、普通 Error、413/429/404、Prisma P2002；响应均只含安全文案，无堆栈/SQL/磁盘路径；服务端日志含 `http.exception`、requestId、堆栈与原因）。

- [x] **T-2.2 pino 结构化应用日志** · 映射 `FR-63 / §6.4` · 依赖 `T-0.6` · 规模 M
  - JSON 结构化日志：request id、耗时、状态码、错误、慢请求、上传任务异常；日志级别配置化；与操作日志（`audit_logs`）**物理与用途分离**。
  - 📌 实现（2026-12-26）：安装 `pino@10.4.0`；`common/logging/app-logger.service.ts`（全局 `LoggingModule`，级别 `LOG_LEVEL`、可选 `LOG_FILE` 落盘、`LOG_SLOW_REQUEST_MS` 慢请求阈值、pino redact 脱敏 cookie/password/DATABASE_URL、`forUploadTask(uploadId)` 绑定任务链路）；`RequestLogInterceptor` 分配/透传 requestId 并回写 `X-Request-Id`、写入 `req.log`、记录 `http.request` 与 `http.slow_request`；`GlobalExceptionFilter` 改为注入 `AppLoggerService` 经 `APP_FILTER` 注册，异常日志携带 requestId 与 uploadId；`DatabaseService` 慢查询日志改走 pino（消除 T-1.8 遗留）。配置增补 `LOG_FILE` / `LOG_SLOW_REQUEST_MS`。
  - ✅ 完成标准：制造一次分片异常，可从应用日志按 upload_id 定位完整链路（已验：模拟分片缺失异常，`uploadId` 串联 `upload.chunk_received` / `upload.chunk_missing` / `http.exception`（含堆栈）共 3 条日志，且 requestId 与响应头一致；`/health` 请求日志含状态码、耗时、慢请求告警与敏感 query 脱敏；`LOG_LEVEL=error` 过滤 info 生效；`npm run verify` 全绿）。

- [x] **T-2.3 会话服务（会话状态落 MySQL）** · 映射 `FR-02/03 / §7 会话 / §6.5 无状态会话` · 依赖 `T-1.4, T-1.8` · 规模 L
  - 随机令牌（服务端只存哈希）、可失效、闲置超时默认 8h 配置化、过期会话清理；会话不依赖单机内存业务状态，进程重启后仍可校验；上传任务状态同样落 MySQL 以便重启续传。
  - 📌 实现（2026-12-26）：`prisma/schema.prisma` 增补第 6 张表 `sessions`（`token_hash` 唯一、`user_id`/`expires_at` 索引、外键 `onDelete: Cascade`），新增迁移 `20261226010000_add_sessions/{migration.sql,rollback.sql}` 并同步 `check-indexes`；`common/session/session.service.ts` + 全局 `SessionModule`：256 位随机令牌、服务端只存 SHA-256 哈希、滑动闲置续期（`SESSION_IDLE_HOURS`，默认 8h，下限放宽至 0.01h 便于小规格/测试配置）、`validate` 同时校验用户 `ACTIVE`、`revoke` / `revokeAllForUser` / `cleanupExpired`（`SESSION_CLEANUP_INTERVAL_MINUTES` 定时清理并 `unref`）。
  - ✅ 完成标准：重启服务后未过期会话仍有效；调小闲置时长后超时即失效（已验：创建/校验身份、进程重启后仍有效、改 `SESSION_IDLE_HOURS=0.01` 且到期后拒绝并清理、`revoke`、按用户批量撤销、过期清理、停用用户会话拒绝全部通过；`npm run check:indexes` 与 `npm run verify` 全绿）。

- [x] **T-2.4 认证守卫 + 签名 Cookie** · 映射 `FR-02 / §6.2` · 依赖 `T-2.3` · 规模 M
  - httpOnly + SameSite + 签名 cookie；守卫统一校验会话；未登录访问**任何页面/接口**均被拦截（前端 401 跳登录页）。
  - 📌 实现（2026-12-26）：`config` 与 `.env.example` 增补必填 `SESSION_SECRET`（≥32 位随机值，占位 `CHANGE_ME` 启动即失败）；`SignedCookieService`（HMAC-SHA256 签名 + `timingSafeEqual` 恒定时间比较、`HttpOnly`/`SameSite`/`Path=/`/`Max-Age` 属性与清除）；`SessionAuthService` 统一认证核心；`AuthMiddleware` 在 Express 应用级覆盖全部 `/api/*`（含未注册路由）返回 401，保留 `/health` 公开与 `/storage/*` 404；`AuthGuard` 经 `APP_GUARD` 注册并支持 `@Public()` 元数据（公开 API 路径同时在 `SessionAuthService.isPublicApiPath` 登记）；`/health` 标 `@Public()`。
  - ✅ 完成标准：curl 直接调任意业务接口返回 401；篡改 cookie 签名被拒（已验：`/health` 200、`/api/ping` 与 `/api/unknown-route` 未登录 401、`/storage/probe.txt` 404；有效签名 cookie 200；篡改签名/未签名/错误密钥签名/撤销会话均 401；Set-Cookie 属性检查通过；`SESSION_SECRET=CHANGE_ME` 启动失败并给出具体原因）。

- [x] **T-2.5 角色守卫与数据归属校验工具** · 映射 `§3 P01～P08 / §3 权限实现要求` · 依赖 `T-2.4` · 规模 M
  - 角色守卫（超管/子管理员）；归属校验工具用于「删除他人资源」「操作他人 upload_id」等场景；明确前端隐藏按钮**不算**权限控制。
  - 📌 实现（2026-12-26）：`common/auth/` 增补 `@Roles` / `@SuperAdminOnly` + `RolesGuard`（`APP_GUARD`，顺序在 `AuthGuard` 之后）、`@CurrentSession()` 与归属校验纯函数（`assertSuperAdmin`、`assertResourceDeleteAccess`、`assertUploadTaskOwner`、`assertSelfAccess`）；角色来自会话校验时的实时查库结果。
  - ✅ 完成标准：子管理员直接调删除他人资源、他人上传任务的接口均返回越权错误（已验：真实超管 + 两名子管理员账号经完整认证链路端到端探针，未登录 401、子管理员 `@SuperAdminOnly` 403、删除他人资源 403、超管删他人资源 200、他人上传任务含超管均 403、本人操作 200、`@CurrentSession` 注入正确；`npm run verify` 全绿）。

- [x] **T-2.6 CSRF / XSS 防护与请求体大小限制** · 映射 `§6.2` · 依赖 `T-2.4, T-1.3` · 规模 M
  - 同源 + SameSite + CSRF token/双重校验；输出转义与 md 渲染消毒；全局请求体大小与频率限制（阈值配置化），但**分片上传必须走流式解析，不受整包读入内存的中间件影响**。
  - 📌 实现（2026-12-26）：`common/security/` 落地同源（Origin/Referer）+ 双重提交 CSRF（`GET /api/auth/csrf` 下发 cookie+token，`X-CSRF-Token` 恒定时间比对）、安全响应头、Content-Length 预检与 JSON/urlencoded 限额解析；限流留待 T-2.7。前端 `client.ts` 自动获取/附带/刷新 CSRF token，`utils/sanitize.ts` 提供 `escapeHtml`、`sanitizeHtml`、`renderMarkdownSafe`（DOMPurify + marked，供 T-10 复用）。配置项均进 `security` 配置组与 `.env.example`。
  - ✅ 完成标准：跨域伪造请求被拒；超大直传请求被拒且给出明确提示；分片仍能正常接收（已验：跨 Origin/Referer 与缺失/篡改 token 403、合法 CSRF 通过安全层、超 JSON 与超 Content-Length 413、非法 JSON 400、octet-stream 分片与 multipart 直传绕过整包解析仍抵达认证层；前端消毒与 CSRF 403 自动刷新探针通过；`npm run verify` 全绿）。

- [x] **T-2.7 限流（登录 / 上传 / 分片）** · 映射 `§6.2 / §5.4 / FR-70` · 依赖 `T-1.3` · 规模 M
  - 按用户/IP 维度限流，阈值配置化；分片接口纳入同一套限流，避免并发 4 片被误限；超限返回明确错误码。
  - 📌 实现（2026-12-26）：`common/rate-limit/` 落地 `RateLimitService`（进程内固定窗口 + 定期清理过期桶，单机不引 Redis）与 `registerRateLimitMiddleware`（`main.ts` 中在认证中间件之后注册），按 `login`（IP）/ `upload`（用户，回落 IP）/ `chunk`（`/api/uploads/:upload_id/chunks` 独立桶）三维隔离；超限 429 + `ErrorCode.RATE_LIMITED` + `Retry-After`。
  - ✅ 完成标准：压满阈值时返回 429 且不影响其他用户；调大配置后阈值生效（已验：2/2/3 与 4/4/6 两组配置端到端探针全通过，登录桶、用户维度隔离、分片独立桶与并发放行、公共路径不限流、Retry-After 均通过；`npm run verify` 全绿）。

- [x] **T-2.8 存储适配层（本地磁盘实现）** · 映射 `§6.5 存储可替换 / §6.4 代码分层` · 依赖 `T-1.3` · 规模 L
  - 接口：`writeStream / readStream / stat / delete / exists / ensureDir / freeSpace`；本版实现「本地磁盘」，存储根目录与分片临时目录分离；只接受**相对路径**，拼接时防穿越；将来换对象存储只替换该层。
  - 📌 实现（2026-12-26）：`apps/server/src/storage/` 落地 `StorageAdapter` 接口、`LocalStorageAdapter`、`resolveSafePath` 与全局 `StorageModule`（`STORAGE_ADAPTER` 绑 `storage.root`、`TEMP_STORAGE_ADAPTER` 绑 `storage.tempDir`）；默认 `wx` 不覆盖、Range 读流、幂等删除、`statfs` 可用空间。
  - ✅ 完成标准：业务模块不出现 `fs` 直接调用；传入 `../` 类路径被拒（已验：8 类穿越/绝对路径/空字节全部拒绝、读写流与 Range 字节一致、两目录物理隔离、分层脚本正向通过且 `modules/` 引入 `node:fs` 反向探针命中 3 处违规；`npm run verify` 全绿）。

- [x] **T-2.9 文件安全校验工具** · 映射 `FR-14 / §6.2` · 依赖 `T-1.3, T-2.8` · 规模 M
  - 扩展名白名单 + MIME + **文件头（magic number）** 三重校验；内部存储名由服务端生成唯一名（如随机 ID + 安全扩展名），原始名仅存元数据；上传目录禁脚本执行。
  - 📌 实现（2026-12-26）：`common/security/file-safety.ts` 落地 `FileSafetyService`（`validateMeta` 扩展名白名单+MIME、`validateMagicBytes` 12 类 magic number + 文本 UTF-8/无 NUL/无 shebang 校验、`sanitizeOriginalName` 拒绝路径分隔符、`generateStoredName` UUID+白名单扩展名、`assertSafeStoredName` 写入前兜底），并入 `SecurityModule`。
  - ✅ 完成标准：把 `.exe` 改名成 `.png`、伪造 MIME 均被拒；同名文件上传两次互不覆盖（已验：21 个白名单扩展全覆盖、`.exe`→`.png` 伪造 MIME 被文件头拒绝、伪造 MIME 被拒、合法 PDF/Office/图片/视频/压缩/文本 magic 通过、文本脚本/NUL 拒绝、UUID 存储名唯一且脚本扩展名不可落盘；`npm run verify` 全绿）。

---

## 阶段 3 · 登录与账号管理

**阶段目标**：FR-01～06 闭环，P01/P06 权限成立。
**前置**：阶段 2（尤其 T-2.3/T-2.4/T-2.5）。
**完成标志**：超管与子管理员均可登录；未登录被拦；超管可管理子管理员；所有人可改自己密码。

- [x] **T-3.1 密码不可逆哈希与策略** · 映射 `FR-04` · 依赖 `T-1.8` · 规模 M
  - argon2 或 bcrypt（成本参数配置化），校验用恒定时间比较；密码强度最小策略；明文密码不落日志。
  - 📌 实现（2026-12-26）：`common/auth/password.service.ts` + 全局 `PasswordModule` 统一 bcryptjs（`PASSWORD_HASH_ROUNDS` 默认 12、`bcrypt.compare` 恒定时间）、强度策略（`PASSWORD_MIN_LENGTH` ≥8、四类字符至少三类、不含空白与账号名）、随机初始密码生成；`database/seed.ts` 复用同一实现；`AppConfigService.fromConfig` 供独立脚本复用已加载配置。
  - ✅ 完成标准：库中只有哈希；日志中检索不到明文（已验：随机盐/恒定时间校验、弱密码与含账号名拒绝、库内仅 bcrypt 哈希、pino 日志脱敏、配置覆盖 rounds=4/minLength=12 生效、seed 幂等；`npm run verify` 全绿）。

- [x] **T-3.2 登录接口** · 映射 `FR-01 / FR-60 / §6.2 限流` · 依赖 `T-3.1, T-2.4, T-2.7` · 规模 M
  - 账号 + 密码；**失败提示不泄露账号是否存在**（统一「账号或密码错误」，含账号不存在、停用、密码错）；接入登录限流；写操作日志。
  - 📌 实现（2026-12-27）：`modules/auth/` 落地 `POST /api/auth/login`（`@Public()`、200）与 `AuthService`；失败统一 `401 / ErrorCode.INVALID_CREDENTIALS /「账号或密码错误」`，账号不存在/停用走 `PasswordService.verifyDummy`（同成本缓存哑哈希）消除耗时侧信道；接入 T-2.7 `login` 桶 IP 限流、会话签发与签名 cookie、更新 `last_login_at`。全局 `AuditModule` 提供异步 `AuditService` 写 `audit_logs`；迁移 `20261226020000_audit_actor` 使 `audit_logs.user_id` 可空并新增 `actor` 以记录未知账号失败登录（索引不变）。顺带修复 `RequestLogInterceptor` 对 `AppError` 误记 500 的问题。
  - ✅ 完成标准：不存在的账号与错误密码返回完全相同的提示与耗时量级（已验：`node scripts/probe-login.mjs` 全绿；三类失败响应体逐字节一致、耗时 218.6ms vs 219.1ms 比值 1.00；CSRF 403、429 限流、签名 cookie 认证、成功/失败操作日志与明文不落库均通过；`npm run verify` 与 `npm run check:indexes` 全绿）。

- [x] **T-3.3 登出与闲置超时失效** · 映射 `FR-03` · 依赖 `T-2.3` · 规模 S
  - 主动登出立即使会话失效并清 cookie；闲置超过配置时长（默认 8h）自动失效；前端收到 401 统一跳登录。
  - 📌 实现（2026-12-27）：`POST /api/auth/logout`（受认证守卫与 CSRF 保护）调用 `SessionService.revoke` 立即删除 MySQL 会话记录并通过 `SignedCookieService.clear` 下发 `Max-Age=0` 清 cookie 指令；`AUDIT_ACTIONS.LOGOUT` 写操作日志。闲置滑动续期与过期清理由 T-2.3 `SessionService` 提供（`SESSION_IDLE_HOURS` 默认 8h）；前端 `apps/web/src/api/client.ts` 收到 401 自动跳登录页（T-0.5/T-2.4 已落地，本任务复验）。
  - ✅ 完成标准：登出后旧 cookie 重放无效；调小超时配置可复现自动失效（已验：`SESSION_IDLE_HOURS=0.01 node scripts/probe-logout.mjs --idle` 全绿，含未登录 401、CSRF 403、登出清 cookie、旧 cookie 重放 401、DB 会话删除、LOGOUT 操作日志、36s 闲置后 401 且会话清理；`npm run verify` 全绿）。

- [x] **T-3.4 当前用户信息接口与前端会话状态** · 映射 `FR-02` · 依赖 `T-3.2, T-0.5` · 规模 S
  - `/auth/me` 返回角色、是否需要改密；前端全局状态、路由守卫、Layout 显示用户名与登出入口。
  - 📌 实现（2026-12-27）：`GET /api/auth/me` 复用 `SessionService.validate` 实时查库结果返回 `MeResult`（`id/username/role/mustChangePassword`，不含密码哈希）；前端新增 `api/auth.ts`、`context/AuthContext.tsx`（挂载时 `getMe` 核实会话、401 清空用户态）、`router/RequireAuth.tsx`（未登录访问任意受保护路由含预览/日志/未知路由跳登录页，登出后固定回 `/login` 不带 redirect），`MainLayout` 显示用户名、角色标签与可用登出入口；顺带修复 `client.ts` 登录页 401 重复跳转的循环风险。
  - ✅ 完成标准：未登录访问任何路由（含预览、日志页）都跳登录页（已验：`node scripts/probe-me.mjs` 与 `node scripts/probe-web-auth.mjs` 全绿；`npm run verify`、前后端构建及 T-3.3 登出探针复验全通过）。

- [x] **T-3.5 初始密码首次登录提示修改** · 映射 `FR-04` · 依赖 `T-1.7, T-3.4` · 规模 M
  - 检测到初始密码标记时前端提示/引导改密，改密成功后清标记；未改密时给出持续可见提示（按 🔶 取舍，不强制阻断其他操作需明确记录）。
  - 📌 实现（2026-12-27）：`ChangePasswordNotice` 在 `MainLayout` 内容区顶部根据 `AuthContext.user.mustChangePassword` 持续显示警告提示与「立即修改」按钮，跳转 `/change-password`（占位页由 T-3.6 填充真实改密表单）；**取舍明确记录**：按 §10 🔶 本版默认，仅持续可见提示与引导，不强制阻断其他操作。后端 `seed` 与 `/auth/login`、`/auth/me` 已提供 `mustChangePassword`；改密成功后清标记由 T-3.6 改密接口落库并调用 `AuthContext.refresh()` 生效，本任务通过探针模拟清标记验证提示消失。
  - ✅ 完成标准：seed 账号首次登录后出现改密引导，改完后不再出现（已验：`node scripts/probe-change-notice.mjs` 全绿，含 seed 账号 `must_change_password=1` 只读查库、提示可见且不阻断资源列表、点击引导跳转 `/change-password`、清标记后提示消失；`npm run verify` 与 web 构建全绿。真实改密清标记的端到端验收在 T-3.6 完成时补跑）。

- [x] **T-3.6 修改自己的密码** · 映射 `FR-06 / §6.2 敏感操作二次确认` · 依赖 `T-3.1` · 规模 M
  - 校验原密码 + 新密码二次输入；成功后使其他会话失效（或至少当前会话续期策略明确）；写操作日志；前端表单与错误提示。
  - 📌 实现（2026-12-27）：`POST /api/auth/change-password`（受认证守卫与 CSRF 保护）校验原密码、新密码强度（`PasswordService.assertStrength`）、新旧不同与二次输入一致；事务内更新 `password_hash`、清 `must_change_password` 并撤销该用户**其他全部会话**，**保留当前会话**（续期策略明确：改密后当前设备不掉线）；`CHANGE_PASSWORD` 成功/失败均写操作日志（不含明文密码）。`SessionService.revokeAllForUser` 支持 `exceptToken` 参数；前端 `/change-password` 填充三字段表单 + 敏感操作 Modal 二次确认，成功后 `AuthContext.refresh()` 清标记，T-3.5 改密引导随之消失。
  - ✅ 完成标准：原密码错误被拒；改密成功后旧口令无法登录（已验：`scripts/probe-change-password.mjs` 与 `scripts/probe-change-password-web.mjs` 全绿；CSRF、原密码错、两次不一致、弱密码、新旧相同均被拒，改密后 `must_change_password=0`、旧口令 401/新口令 200、其他会话 401/当前会话 200、操作日志与明文不落库；前端二次确认弹窗与引导消失实测通过；`npm run verify` 与前后端构建全绿）。

- [x] **T-3.7 超管：子管理员管理接口** · 映射 `FR-05 / P06 / §3` · 依赖 `T-2.5` · 规模 L
  - 列表（分页）、创建（账号唯一校验、初始密码/改密标记）、停用/启用（停用即禁止登录并失效会话）、重置密码（生成新初始密码、要求改密）；全部写操作日志；仅超管可调。
  - 📌 实现（2026-12-27）：`modules/users/` 新增 `AdminUsersController`（`@SuperAdminOnly()` 类级守卫）与 `AdminUsersService`：`GET /admin/users`（分页/keyword/status 筛选）、`POST /admin/users`（账号正则 + 唯一 P2002→409、可选自定义或系统生成合规初始密码、`must_change_password=true`、初始密码仅创建响应返回一次）、`PATCH /admin/users/:id/status`（停用即事务内撤销该用户全部会话；禁止变更自己）、`POST /admin/users/:id/reset-password`（生成新初始密码、置改密标记、撤销全部会话；禁止重置自己）；`USER_CREATE`/`USER_STATUS_UPDATE`/`USER_PASSWORD_RESET` 均写操作日志且不含明文密码。
  - ✅ 完成标准：子管理员账号停用后立即无法登录；子管理员调这些接口返回越权（已验：`node scripts/probe-admin-users.mjs` 全绿，含四个接口越权 403、分页筛选、唯一/格式/强度校验、停用后会话 401 与登录 401、启用恢复、重置后旧会话/旧口令失效、三类操作日志与明文不落库；`npm run verify` 与后端构建全绿）。

- [x] **T-3.8 登录页与账号管理页** · 映射 `FR-01/05/06 / §6.6` · 依赖 `T-3.2, T-3.7` · 规模 M
  - AntD 表单：登录、改密弹窗、子管理员表格 + 创建/停用启用/重置二次确认；中文错误与空状态提示具体可操作。
  - 📌 实现（2026-12-27）：`LoginPage` 账号密码表单（登录失败保留服务端「账号或密码错误」提示；按 redirect 参数 / `mustChangePassword` 跳转）；`AdminUsersPage` 子管理员表格（分页/搜索/状态筛选、空状态文案）、创建弹窗（可选自定义初始密码、成功后仅显示一次初始密码）、停用/启用与重置密码受控 Modal 二次确认；`MainLayout` 按角色显示菜单并新增「修改密码」入口；新增 `api/admin-users.ts`。**顺带修复**：`client.ts` 401 分支不再覆盖服务端错误提示且登录接口 401 不触发会话失效跳转；`LoginPage` 已登录跳转与提交目标跳转的竞态。
  - ✅ 完成标准：不调接口 curl，纯界面可完成账号管理全流程（已验：`node scripts/probe-web-account-management.mjs` 全绿，含登录失败提示、登录后改密引导跳转、列表/空状态、创建并展示仅一次初始密码、停用/重置二次确认与接口调用、子管理员无权限提示；`npm run verify` 与前端构建全绿）。**阶段 3 完成**。

---

## 阶段 4 · 小文件直传（≤ 20MB）

**阶段目标**：先跑通「上传 → resources 落库 → 列表可见」的最短链路，为分片链路提供对照和复用。
**前置**：阶段 2、3。
**完成标志**：点选/拖拽多文件上传成功、元信息正确、非法格式与超限被明确拒绝、失败不留孤儿文件。

- [x] **T-4.1 格式白名单配置与前后端提示** · 映射 `FR-10` · 依赖 `T-1.3, T-2.9` · 规模 M
  - 配置化白名单：PDF；Word `.doc/.docx`；Excel `.xls/.xlsx/.csv`；PPT `.ppt/.pptx`；图片 `.jpg/.jpeg/.png/.gif/.webp/.bmp`；视频 `.mp4/.webm`；压缩包 `.zip/.rar/.7z`；文本 `.txt/.md`。前端 `accept` 与限制说明同源生成。
  - 📌 实现（2026-12-27）：后端新增 `GET /api/uploads/config`（受认证保护）下发配置中心白名单与上传阈值，由 `FileSafetyService` 复用 `@arkiv/shared` 的 `buildAcceptAttribute` / `buildAllowedExtensionsHint` 同源生成 `accept` 与中文说明；非法格式错误提示携带当前允许扩展名；`config.schema.ts` 增加白名单扩展名须有 MIME/分类映射的启动交叉校验，避免「配置加白名单但三重校验不认」；前端新增 `api/upload-config.ts`、`context/UploadConfigContext.tsx`（登录后拉取、登出清空）与 `components/upload/UploadFormatHint.tsx`，在资源页展示同源格式提示。
  - ✅ 完成标准：改配置文件增减扩展名后前后端同时生效；`.mov/.avi` 等不在白名单（FR-33 不承诺可播）。（已验：`scripts/probe-upload-config.mjs` 双端口真实服务探针 10 项、`scripts/probe-upload-config-web.mjs` 真实后端响应驱动前端渲染探针 7 项全绿；全部既有前端探针复跑通过。）

- [x] **T-4.2 上传路径判定（直传 / 分片）** · 映射 `FR-12 / §5.1 触发条件` · 依赖 `T-4.1` · 规模 M
  - 服务端与前端统一判定：`size ≤ 分片阈值(20MB)` → 直传；`> 阈值` → 分片；`> 单文件上限(2GB)` 一律拒绝；阈值与上限均配置化。
  - 📌 实现（2026-12-27）：`@arkiv/shared/src/upload-policy.ts` 落地前后端共用纯函数 `resolveUploadStrategy(size, policy)` 与 `formatBytes`；服务端 `UploadConfigService.resolveStrategy` 使用配置中心阈值，前端 `UploadConfigContext.decide` 使用 `/api/uploads/config` 下发阈值；新增 `UploadStrategyHint` 在资源页展示当前直传/分片规则与单文件上限；超限提示包含可读上限与精确字节数。
  - ✅ 完成标准：19MB 走直传、21MB 走分片、2GB+1 被拒且提示具体上限。（已验：`scripts/probe-upload-strategy.mjs` 15 项前后端同源探针全绿，含 20MB 边界、2GB 分片 410 片、覆盖阈值 50MB/10MB/2MB 前后端逐项一致。）

- [x] **T-4.3 直传接口（流式 multipart）** · 映射 `FR-14 / §5.4 流式解析约束` · 依赖 `T-2.8, T-2.9, T-2.6` · 规模 L
  - busboy / 原始 stream 解析，**不把整个请求体读入内存**；边收边算摘要、边写存储；接收完成再三重校验、重命名落盘。
  - 📌 实现（2026-12-27）：`POST /api/uploads/direct` 由 `modules/uploads/direct-upload.*` 实现；`StorageAdapter` 新增同根 `rename`，直传先写 `direct/<uuid>.part` 并边收边算 SHA-256，等 busboy 全部字段与写管线结束后再做扩展名/MIME/magic number 三重校验，通过后原子 rename 为 `<uuid>.<ext>`，失败/中断删除 `.part`；`defParamCharset: 'utf8'` 保证中文原始文件名不乱码；直传接口按 `UploadConfigService.resolveStrategy` 只接受 `direct` 范围，> 阈值提示走分片。本任务不写 `resources`（T-4.4 负责）。
  - ✅ 完成标准：上传 20MB 文件时服务常驻内存无明显增长；中断请求不产生半截最终文件。（已验：`scripts/probe-direct-upload.mjs` 11 项全绿，含 20MB 流式 RSS 峰值增长 < 60MB、中文文件名、三重校验拒绝无残留、中断无半截文件。）

- [x] **T-4.4 元信息落库与唯一存储名** · 映射 `FR-15 / FR-16 / Q2` · 依赖 `T-1.4, T-4.3` · 规模 M
  - 记录原始文件名、大小、类型、上传者、上传时间、备注/描述、相对存储路径、整体摘要、file_key；允许同名共存、内部名唯一不覆盖；`group_id` 字段预留不启用。
  - 📌 实现（2026-12-27）：`@arkiv/shared/src/file-identity.ts` 固化 `file_key` 输入串（规范化文件名 + 大小 + lastModified + SHA-256 内容摘要）；服务端 `FileIdentityService` 生成 `contentHash` 与 `fileKey`；`ResourcesService.createFromDirectUpload` 在直传成功后写 `resources`（只存相对路径、`group_id` 不启用），落库失败或 `file_key` 唯一冲突时删除已落盘文件，冲突返回 409（秒传开关留待 T-4.5）；直传表单新增 `lastModified` 字段，`DirectUploadResult` 返回 `id/fileKey/createdAt/uploaderId` 等。
  - ✅ 完成标准：连续上传两个同名文件产生两条记录、两个不同存储文件，下载各自内容正确。（已验：`scripts/probe-resources-meta.mjs` 8 项全绿，含同名不同内容两条记录与两个文件内容校验、元信息完整、lastModified 参与、冲突清理；T-4.3 探针回归通过。）

- [x] **T-4.5 整体摘要与 file_key 生成（服务端）** · 映射 `§2 文件标识 / FR-18 / §5.2` · 依赖 `T-4.3` · 规模 M
  - 定义并固化 `file_key` 算法（文件名 + 大小 + lastModified + 内容摘要）与整体摘要算法，前后端一致；写入 `resources.file_key`（唯一索引，秒传用）。
  - 📌 实现（2026-12-27）：前端 `apps/web/src/utils/file-identity.ts` 用 Web Crypto SHA-256 实现 `sha256HexAsync` / `sha256BlobAsync` / `computeFileKeyAsync` / `computeIdentityForFile`，与服务端 `FileIdentityService` 共用 `@arkiv/shared` 的 `buildFileKeyInput`；`ResourcesService` 按 `INSTANT_UPLOAD_ENABLED` 接入秒传（仅命中同一上传者 + 同一 `file_key`，返回 `instantUpload: true` 并删除新文件，关闭时返回 409；跨用户不泄露他人资源）；`DirectUploadResult` 增加 `instantUpload`。T-4.4 探针显式关闭秒传以保持 409 语义。
  - ✅ 完成标准：同一文件前后端算出的 file_key 完全一致；不同内容必不同。（已验：`scripts/probe-file-identity.mjs` 8 项全绿，含真实前端模块 Web Crypto 与服务端 node:crypto 逐字比对、三类字段变化、秒传开关开/关、跨用户隔离；T-4.3/T-4.4 回归通过。）

- [x] **T-4.6 上传组件：点选 + 拖拽 + 多文件** · 映射 `FR-11` · 依赖 `T-0.5, T-4.2` · 规模 M
  - AntD Upload 或自研拖拽区，支持一次多文件、队列管理、备注填写入口；按 T-4.2 分流到直传/分片两条链路。
  - ✅ 完成标准：拖入 3 个不同类型文件并发上传，全部成功后列表可见。（已验：`scripts/probe-upload-panel.mjs` 15 项全绿，txt/pdf/png 并发峰值 3、备注落库、中文文件名与磁盘落盘、队列统计可见；资源列表页 T-8.1 落地后再接列表刷新）

- [x] **T-4.7 进度、状态、失败重试与明确提示** · 映射 `FR-13 / §6.6` · 依赖 `T-4.6` · 规模 M
  - 每个文件独立进度条、成功/失败状态、失败可重试；超限、非法格式、伪装类型分别给出**具体可操作**的中文提示（含当前上限与允许的扩展名）。
  - ✅ 完成标准：故意上传超限文件与 `.exe` 伪装文件，提示能说明原因与怎么改。（已验：`scripts/probe-upload-errors.mjs` 14 项全绿，超限/非法扩展名/伪装 MIME/伪装 magic/网络失败重试均给出具体原因与操作建议，成功与重试显示 100% 进度）

- [x] **T-4.8 备注填写与上传后列表刷新** · 映射 `FR-15 / §5.2 步骤 7` · 依赖 `T-4.6` · 规模 S
  - 上传前可填备注，随请求提交；上传完成写操作日志（FR-60），前端自动刷新列表。
  - ✅ 完成标准：备注在列表/详情可见，操作日志出现「上传完成」条目。（已验：`scripts/probe-upload-complete.mjs` 18 项全绿，备注落库与最近上传列表可见、连续上传自动刷新且最新置顶、`UPLOAD_COMPLETE` 审计含「上传完成」详情）

- [x] **T-4.9 直传失败清理与脏数据防护** · 映射 `FR-56 / §6.4 / §5.3` · 依赖 `T-4.3` · 规模 M
  - 校验失败/写入异常时删除临时文件、不写 `resources`；不允许「有记录无文件」或「有文件无记录」。
  - ✅ 完成标准：模拟落库失败后，磁盘与数据库都无残留，列表不可见。（已验：`scripts/probe-direct-cleanup.mjs` 13 项全绿，临时重命名 `resources` 表模拟落库失败后返回 500、磁盘无 `.part`/最终文件、无审计记录、恢复表后上传正常）

---

## 阶段 5 · 大文件分片上传后端（本版重点 §5）

**阶段目标**：§5.5 五个接口 + 任务状态机 + 流式合并，满足 §5.4 全部服务端约束。
**前置**：阶段 4（复用校验、存储、摘要、元信息落库能力）。
**完成标志**：不依赖前端页面，用脚本/curl 能完成「初始化 → 传分片 → 查进度 → 合并 → 取消」，2GB 合并内存稳定。

- [x] **T-5.1 上传任务状态机与数据约定** · 映射 `§5.4 / §2 上传任务` · 依赖 `T-1.4` · 规模 M
  - 定义状态：`INIT / UPLOADING / MERGING / COMPLETED / CANCELLED / EXPIRED`；状态流转规则、任务锁字段、expires_at 计算；约定临时分片文件名为 `upload_id + index`（不接受客户端路径）。
  - 📌 实现（2026-12-27）：`apps/server/src/modules/uploads/upload-task-state.ts` 固化状态常量、状态图 `UPLOAD_TASK_TRANSITIONS`（10 条允许边、26 条非法流转一律拒绝）、`lock_at` 合并锁约定、`expires_at` 计算与逻辑过期判定、`buildChunkRelativePath` 的 `<upload_id>/<index>` 命名与路径参数防护；同步将 Prisma `UploadTaskStatus` 与 MySQL 枚举由 T-1.4 自选的 `PENDING/DONE` 统一为 `INIT/COMPLETED`，新增可回滚迁移 `20261227000000_upload_task_status_enum`。
  - ✅ 完成标准：状态图写进代码常量与注释，非法状态流转一律拒绝。（已验：`scripts/probe-upload-task-state.mjs` 全绿——常量/Prisma/MySQL ENUM 三者一致、6×6 全组合流转判定、过期时刻与锁字段、10 类非法 upload_id 与 11 类非法索引/总数被拒、迁移回滚与重放、`npm run verify` 与 `npm run build -w @arkiv/server` 全绿）

- [x] **T-5.2 FR-80 初始化 / 续传查询接口** · 映射 `FR-80 / §5.2 步骤 1-2 / §5.5` · 依赖 `T-5.1, T-2.5, T-2.9` · 规模 L
  - 入参：file_key、name、size、mime、chunk_size、total_chunks、每片摘要；服务端校验登录态、白名单、总大小上限、**磁盘可用空间**；按 `uploader_id + file_key` 查未过期任务：存在→返回同一 upload_id 与**已上传分片索引列表**（续传入口 FR-82），不存在→创建任务与临时目录。
  - 输出：upload_id、已上传索引、是否可秒传、状态、过期时间；接口幂等。
  - 📌 实现（2026-12-27）：新增 `POST /api/uploads/init`（`UploadInitController` + `UploadInitService`），覆盖登录态/CSRF/限流、格式白名单与 MIME、2GB 上限与 >20MB 分片分流、分片大小/总数/每片摘要格式、最终存储与临时目录的可用空间检查；命中同上传者已有 `file_key` 资源时秒传返回且不建任务；按 `uploader_id + file_key` 幂等返回同一 `upload_id`，已上传索引与磁盘实际分片核对并清理失效登记；过期/终态任务回收后重建。同步将状态常量上移到 `@arkiv/shared`（`upload-task-state.ts` 重新导出），修正 `UploadProgressResult.status` 为大写枚举，并为 `StorageAdapter` 增补 `removeDir`（修复 `freeSpace()` 目录不存在时 ENOENT）。
  - ✅ 完成标准：连续两次初始化同一文件返回同一 upload_id；空间不足时直接报错且无任务/目录残留。（已验：`scripts/probe-upload-init.mjs` 全绿——401/403、9 类参数拒绝无残留、24h 过期与 UUID 目标路径、连续 2 次与并发 3 次幂等、续传索引与磁盘一致、过期/终态回收、秒传、归属隔离、空间不足拦截；`npm run verify` 与 T-5.1/T-4.3 回归探针全绿）

- [x] **T-5.3 查询进度接口** · 映射 `§5.5 查询进度 / FR-82` · 依赖 `T-5.2` · 规模 S
  - 入参 upload_id；校验任务归属；返回已上传索引列表、状态、过期时间、总分片数。
  - 📌 实现（2026-12-27）：新增 `GET /api/uploads/:upload_id/progress`（`UploadProgressController` + `UploadProgressService`），查询范围限定当前用户，他人/不存在/路径穿越统一 403 不泄露存在性；本人过期任务返回 410 `TASK_EXPIRED`；把 T-5.2 的分片磁盘核对逻辑抽成公用 `UploadTaskChunkSync`，供初始化与进度查询复用；共享 `UploadProgressResult` 补 `totalChunks`。
  - ✅ 完成标准：他人 upload_id 返回越权；返回的索引与磁盘实际分片一致。（已验：`scripts/probe-upload-progress.mjs` 11 项全绿——401/本人 INIT 与 UPLOADING、索引 `[0,2]` 与磁盘一致并清理失效登记、他人/不存在/穿越响应体逐字一致、过期 410；`npm run verify` 与 T-5.1/T-5.2 回归探针全绿）

- [x] **T-5.4 临时目录与分片命名规则** · 映射 `§5.4 临时目录分离` · 依赖 `T-2.8, T-5.2` · 规模 S
  - 临时目录与最终存储目录分离；目录/文件名全部由服务端依据 upload_id + index 生成；路径拼接走存储适配层。
  - 📌 实现（2026-12-27）：新增 `UploadTempPaths` 统一入口，临时目录绑定 `TEMP_STORAGE_ADAPTER`、最终文件绑定 `STORAGE_ADAPTER`，集中生成 `<upload_id>/<index>` 与 UUID 目标名、分片读写/删除/目录清理与 `minFreeSpace`；`assertNoClientPathFields` 拒绝 13 类客户端路径字段，`assertExpectedChunkPath` 校验登记路径必须由服务端规则生成；`UploadInitService` 与 `UploadTaskChunkSync` 均改走该入口。
  - ✅ 完成标准：客户端传任何路径类参数都被忽略或拒绝；磁盘上分片名形如 `<upload_id>/<index>`。（已验：`scripts/probe-upload-temp-paths.mjs` 45 项全绿——命名与穿越拒绝、13 类路径字段拒绝、wx 不覆盖与读回一致、临时/最终目录分离、初始化携路径字段 1001 且无残留、篡改路径登记被清理；`npm run verify` 与 T-5.1/5.2/5.3 回归探针全绿）

- [x] **T-5.5 FR-81 分片上传接口** · 映射 `FR-81 / §5.2 步骤 4 / §5.4 流式解析` · 依赖 `T-5.4` · 规模 L
  - 入参：upload_id、index、hash、分片字节；校验索引范围、单片大小（末片允许小于 chunk_size）、分片摘要、**任务归属与状态**；流式写入临时分片，不整包入内存。
  - 输出：该分片确认状态。
  - 📌 实现（2026-12-27）：新增 `POST /api/uploads/:upload_id/chunks?index=&hash=`（`UploadChunkController` + `UploadChunkService`），请求体为 `application/octet-stream` 原始二进制流，`pipeline(request, Transform, writable)` 边收边算 SHA-256 边写 `<upload_id>/<index>`（wx 不覆盖）；校验归属、状态（INIT/UPLOADING 且未过期）、索引范围、单片预期大小（末片允许更小）、实际摘要与声明 hash；重复上传且磁盘/登记完好时幂等成功；任一失败清理残留分片；首次写片条件更新 `INIT → UPLOADING` 并用 `upsert` 登记 `upload_chunks`。
  - ✅ 完成标准：单片 5MB 上传时内存平稳；重复上传同一索引幂等成功；他人任务、越界索引、错误摘要被拒。（已验：`scripts/probe-upload-chunk.mjs` 28 项全绿——5MB 分片 RSS 峰值增长 6.4 MB、字节一致、幂等不覆盖 mtime、末片 1MB 合法、7 类非法分片拒绝无残留、他人 403、MERGING 1010、过期 410、进度 `[0,4]`；`npm run verify` 与 T-5.1/5.2/5.3/5.4 回归探针全绿）

- [x] **T-5.6 分片登记与并发一致性** · 映射 `§5.4 事务与唯一约束` · 依赖 `T-5.5, T-1.5` · 规模 M
  - 用 MySQL 事务 + `upload_id + chunk_index` 唯一约束登记 `upload_chunks`；并发 4 片同时到达时状态一致，无重复/漏登记；写盘失败时登记回滚并删分片文件。
  - 📌 实现（2026-12-27）：`UploadTempPaths` 增加 `<index>.part-<uuid>` 写入与原子提交（目标已存在则删自身 part 幂等返回，不覆盖已提交分片）；`UploadChunkService` 用 `TransactionRunner.run` 在同一事务内推进 `INIT → UPLOADING` 与 `upsert` 登记 `upload_chunks`（依赖 `(upload_id, chunk_index)` 唯一约束，并发 P2002 且 hash 相同视为幂等）；写盘/事务失败仅清理本次 part 或已提交分片，不影响他人分片。
  - ✅ 完成标准：并发压测 100 片后，DB 记录数、索引集合、磁盘文件三者完全一致。（已验：`scripts/probe-upload-chunk-concurrency.mjs` 18 项全绿——1MB 分片并发 4 提交 100 片全部成功、DB/磁盘三者一致且 100 片字节逐一校验、并发同索引 4 次幂等、写盘中断无残留、登记事务失败回滚删已提交分片且恢复后可补传；`npm run check:indexes` 与 `npm run verify` 全绿）

- [x] **T-5.7 FR-83 合并接口（状态锁 + 流式拼接）** · 映射 `FR-83 / §5.4 合并约束` · 依赖 `T-5.6` · 规模 L
  - 合并前检查全部分片到齐，缺失则**拒绝并返回缺失索引**；对任务加状态锁（`UPLOADING → MERGING`）防并发重复合并；`stream.pipeline` **按索引顺序**流式拼接到最终路径，控制并发与背压。
  - 📌 实现（2026-12-27）：`POST /api/uploads/:upload_id/merge` 落地 `UploadMergeController`/`UploadMergeService`；校验归属、状态、过期与参数，逐片核对 DB 登记及磁盘大小，缺失返回 `1005 CHUNK_MISSING` 且 `data.missingChunkIndexes` 与中文提示均给出精确索引（`AppError.details` 透出安全业务明细，不泄露堆栈/路径）；`UPLOADING → MERGING` + `lock_at` 条件更新抢锁，并发仅一次生效；`Readable.from(asyncGenerator, { highWaterMark: 1 })` 惰性逐片打开 + `stream.pipeline` 边拼边算整体 SHA-256，内存与文件大小无关；失败删半截最终文件并释放锁回退 `UPLOADING`。沿用 T-5.1 既定状态边界，成功后任务保持 `MERGING`（锁持有），摘要比对、事务写 `resources` 与清理分片由 T-5.8 完成。
  - ✅ 完成标准：2GB 合并全程常驻内存 < 100MB；并发两次合并请求只有一次生效。（已验：`scripts/probe-upload-merge.mjs` 41 项全绿——2GB 真实合并服务端 RSS 峰值增长 2.8 MB、字节抽样一致、并发 1×200 + 1×1010、缺失索引精确、流失败回滚可重试；阶段 5 七个探针与 `npm run verify` 全绿）

- [x] **T-5.8 合并校验、事务落库与清理** · 映射 `§5.2 步骤 6 / §6.1 事务` · 依赖 `T-5.7, T-4.4` · 规模 L
  - 合并过程计算整体摘要并与 `file_key` 比对；**同一事务内**写 `resources`、删除 `upload_chunks`、更新任务状态；事务提交成功后清理临时分片；失败时删除半截最终文件、任务保持可重试；返回资源信息并写操作日志。
  - 📌 实现（2026-12-27）：`UploadMergeService` 在流式拼接后校验字节数、整体 SHA-256 与按 §2 算法重算的 `file_key`（`upload_tasks` 增 `last_modified` 列与可回滚迁移，`UploadInitRequest.lastModified` 可选默认 0）；不符返回 `1006` 并删最终文件、释放锁回退 `UPLOADING`。同一 `TransactionRunner` 事务内写 `resources`、删 `upload_chunks`、置 `COMPLETED` 并清 `lock_at`；提交成功后清理临时目录并写 `UPLOAD_COMPLETE` 审计日志；响应附 `resource` 资源信息；失败均删半截最终文件并释放锁保持可重试。
  - ✅ 完成标准：摘要不符时不产生资源记录与最终文件；事务失败后重新合并可成功。（已验：`scripts/probe-upload-merge.mjs` 54 项全绿——摘要与 file_key 两类不符均 1006 且无资源/最终文件、可逆列约束模拟事务失败后恢复重试成功、2GB 真实合并 RSS 峰值增长 34.3 MB < 100MB、仅 1 条资源记录且临时分片清空；阶段 5 七个探针与 `npm run verify` 全绿）

- [x] **T-5.9 取消接口** · 映射 `§5.5 取消 / §5.3 用户主动取消` · 依赖 `T-5.2` · 规模 M
  - 校验归属与状态；删除任务记录、`upload_chunks` 记录与临时分片目录；`MERGING` 状态下的取消策略明确（拒绝或等待）。
  - 📌 实现（2026-12-27）：`POST /api/uploads/:upload_id/cancel` 落地 `UploadCancelController`/`UploadCancelService`；他人与不存在统一 403，`INIT/UPLOADING` 允许取消，`MERGING` 明确拒绝（1010，避免与合并事务和最终文件写入竞态；状态机 `MERGING -> CANCELLED` 流转保留给服务端过期回收），终态 1010、过期 410；事务内 `deleteMany` 条件删任务并级联删 `upload_chunks`，提交后清理临时分片目录，清理失败记 `upload.cleanup_failed` 不阻塞结果。
  - ✅ 完成标准：取消后磁盘无残留、进度接口查不到任务。（已验：`scripts/probe-upload-cancel.mjs` 27 项全绿——INIT/UPLOADING 取消无残留、进度/合并/分片均拒绝、重新初始化获新任务、MERGING 1010、并发仅一次成功、清理失败日志；阶段 5 八个探针与 `npm run verify` 全绿）

- [x] **T-5.10 分片接口统一接入横切能力** · 映射 `§5.4 统一鉴权、限流、结构化日志` · 依赖 `T-5.2～T-5.9, T-2.2, T-2.7` · 规模 M
  - 5 个接口全部纳入会话鉴权、归属校验、限流、结构化日志；记录慢任务与异常任务（可按 upload_id 检索）。
  - ✅ 完成标准：应用日志能还原一次上传任务的完整生命周期；未登录调任一接口 401。（已验：`scripts/probe-upload-crosscutting.mjs` 34 项全绿——5 接口 401/403、上传桶与分片桶 429、按 `uploadId` 还原 init→chunk_received→merge_completed→task_slow / cancelled→task_exception、所有 uploadId 日志关联 `requestId`；全量 28 个探针 + `npm run verify` 全绿；`migrate:rollback` 增 `--to` 定向回滚修复 T-5.1 探针）

---

## 阶段 6 · 分片上传前端与体验（FR-86）

**阶段目标**：把 §5.1、§5.2、FR-86 的前端体验做成可用组件。
**前置**：阶段 5。
**完成标志**：2GB 文件可并发上传、进度/速度/剩余时间可见、暂停/继续/取消可用、刷新后重新选同一文件能续传。

- [x] **T-6.1 前端 file_key 计算** · 映射 `§2 文件标识 / §5.2 步骤 1` · 依赖 `T-4.5` · 规模 L
  - 用 Web Worker + 流式/分块读文件计算内容摘要，避免卡死主线程；与服务端算法一致；大文件计算期间显示「正在识别文件」进度。
  - ✅ 完成标准：2GB 文件计算期间页面不卡顿，结果与服务端一致；刷新后重算仍命中同一任务。（已验：`scripts/probe-file-key-worker.mjs` 21 项全绿——`@arkiv/shared` 流式 SHA-256 与 `node:crypto` 逐项一致，Worker 协议/主线程降级/取消通过，2GB 工作线程 RSS 增长 11.0 MB、主线程 360 次定时回调持续响应，真实后端刷新重算命中同一 `upload_id` 与已传索引；`UploadPanel` 显示「正在识别文件」进度条）

- [x] **T-6.2 分片切割与每片摘要** · 映射 `§5.2 步骤 1/4` · 依赖 `T-6.1, T-1.3` · 规模 M
  - 按配置的分片大小（默认 5MB）切片，计算每片 hash、索引、总分片数；末片大小正确；不把整个文件读入内存（用 `Blob.slice` 按需取）。
  - ✅ 完成标准：2GB → 正确的分片数与末片大小；每片摘要与服务端校验一致。（已验：`scripts/probe-chunk-plan.mjs` 29 项全绿——2GB/5MB=410 片末片 3MB，Worker/主线程降级逐片摘要与 `node:crypto` 一致，真实后端 5 片上传与合并全链路通过；`UploadPanel` 显示「正在计算分片摘要」进度）

- [x] **T-6.3 初始化 / 续传入口封装** · 映射 `FR-80/82/85 / §5.5` · 依赖 `T-6.2, T-5.2` · 规模 M
  - 携带元数据请求初始化；处理三种响应：新任务、未完成任务（返回已上传索引）、可秒传；把已上传索引从待传队列剔除。
  - ✅ 完成标准：拿到已上传索引后，队列里不再包含这些分片。（已验：`scripts/probe-chunk-init.mjs` 13 项全绿——新任务 INIT、续传命中同一 `upload_id` 且 `[0,2]` 从待传队列剔除为 `[1,3,4]`、UploadPanel 显示「续传就绪」与待传片数、合并后再次初始化命中秒传 `INSTANT`）

- [x] **T-6.4 并发分片池** · 映射 `§5.1 并发分片数 / §5.4 背压` · 依赖 `T-6.3` · 规模 L
  - 默认并发 4（可配置，读取服务端配置或同源常量），任务队列 + 失败回队 + 取消时中止在途请求；避免大文件一次性发几百个请求。
  - ✅ 完成标准：任意时刻在途请求数 ≤ 配置并发数；调低到 1 可串行上传。（已验：`scripts/probe-chunk-pool.mjs` 全绿——纯逻辑并发 4/1/3 在途峰值恰为上限、失败回队与取消通过；真实后端并发 4 峰值 4、并发 1 串行，按字节进度至 100%，前端回归全绿）

- [x] **T-6.5 单片失败自动重试** · 映射 `FR-86 / §5.6` · 依赖 `T-6.4` · 规模 M
  - 单片失败最多 3 次（配置化）+ 指数退避；单片失败不影响其他分片；超过重试次数整体标记失败并允许手动「重试」；网络断开时暂停队列、恢复后继续。
  - 📌 实现（2026-12-27）：`GET /api/uploads/config` 下发 `chunkRetryTimes`；`runChunkPool` 接入 `maxRetries`/`defaultRetryDelayMs`（300/600/1200ms，上限 5s）与 `onFailure` 可重试判定；`UploadPanel` 显示单片重试提示、超次失败后允许手动「重试」、监听 `offline`/`online` 暂停与恢复分片队列（含 `pausedIdsRef` 暂停锁避免 abort 与状态刷新竞态）。
  - ✅ 完成标准：人为让某一片返回 500，该片重试成功且其他片进度不受影响。（已验：`scripts/probe-chunk-retry.mjs` 21 项全绿——纯逻辑退避/上限/取消、真实后端 `UPLOAD_CHUNK_RETRY_TIMES=2` 下第 3 片连续 500 两次后重试成功且其余 4 片各仅传 1 次、超次失败手动「重试」仅补传失败片、断网暂停期间无新请求且恢复后已落库分片不重传；`npm run verify` 与全部既有前端探针回归全绿）

- [x] **T-6.6 进度、速度与剩余时间** · 映射 `FR-86 / FR-13` · 依赖 `T-6.4` · 规模 M
  - 总进度按「**已成功分片字节数 / 总字节数**」计算（不是按请求数），显示速度、已传/总量、剩余时间；多文件任务各自独立显示。
  - 📌 实现（2026-12-27）：新增纯计算模块 `apps/web/src/utils/upload-progress.ts`（5s 滑动窗口速度、剩余秒数向上取整与中文格式化）；`UploadPanel` 为每个分片任务独立维护采样窗口，显示「已传 X / Y · 速度/s · 剩余 N 秒」，修正续传就绪态百分比从 100 改为按已上传字节计算；断网暂停清空样本并归零速度，恢复后从已有字节继续累计。
  - ✅ 完成标准：暂停时进度不虚涨；续传后从已有比例接着走。（已验：`scripts/probe-chunk-speed.mjs` 14 项连续三次全绿——5MB/21MB 首片显示 24%（非 20%）、实测「已传 5 MB / 21 MB · 5.7 MB/s · 剩余 3 秒」、暂停跨采样周期进度保持 5 MB / 24% 且无速度/剩余时间、恢复序列 24→48→71→95；`npm run verify` 与前端探针回归全绿）

- [x] **T-6.7 暂停 / 继续 / 取消交互** · 映射 `FR-86 / §5.5 取消` · 依赖 `T-6.4, T-5.9` · 规模 M
  - 暂停立即停止取新片并中止在途请求（已成功分片保留）；继续重建队列；取消调后端取消接口并清前端状态。
  - 📌 实现（2026-12-27）：`api/chunk-upload.ts` 新增 `cancelChunkUpload`；`UploadPanel` 区分手动暂停（`pauseReason: 'manual'`，网络恢复不自动继续）与断网暂停（恢复后自动继续），新增「暂停 / 继续 / 取消」按钮，取消用 `Popconfirm` 二次确认后调 `POST /api/uploads/:upload_id/cancel` 并移除队列项；修复识别/摘要/初始化三阶段异步响应晚于状态推进时重复发起并覆盖 `uploading` 的竞态（一次性阶段标记）。
  - ✅ 完成标准：暂停 10 分钟后继续，已成功分片不重传；取消后磁盘无临时分片。（已验：`scripts/probe-chunk-controls.mjs` 12 项连续五次全绿——暂停保留 5 MB / 24%、暂停期间无新请求与进度不虚涨、网络恢复不解除手动暂停、继续仅补传未完成分片且已落库分片不重传、初始化仅发起 1 次；取消经二次确认后调一次取消接口，DB 任务与分片登记归零、临时目录无残留、无资源记录；`npm run verify` 与前端探针回归全绿）

- [x] **T-6.8 合并触发与完成态** · 映射 `FR-83 / §5.2 步骤 6-7` · 依赖 `T-6.4, T-5.8` · 规模 M
  - 全部分片确认后携带整体摘要与备注请求合并；处理「缺失索引」响应自动补传后重试；成功后展示资源信息、刷新列表、写日志可见。
  - ✅ 完成标准：合并返回缺失索引时前端能自动补齐并成功，不报错卡死。

- [x] **T-6.9 续传识别 UX** · 映射 `§5.1 续传识别 / §5.3 刷新页面、关闭浏览器后重开` · 依赖 `T-6.3` · 规模 M
  - 刷新页面/重开浏览器后重新选择同一文件，命中未完成任务时提示「发现未完成任务，已上传 X%，是否继续」，展示过期时间；可放弃并取消任务。
  - ✅ 完成标准：上传到 60% 刷新页面，重选同文件后只传剩余 40%（§8.7）。

---

## 阶段 7 · 异常场景、幂等、清理与秒传

**阶段目标**：逐条覆盖 §5.3 表格的 11 类场景（第 2 行「刷新/重开浏览器续传」已在 T-6.9 实现，此处按行号对照验收）+ FR-18/FR-85 秒传。建议「一条场景 = 一个任务 = 一次可复现验证」。
**前置**：阶段 5、6。
**完成标志**：§5.3 每一行都能手工复现出期望行为，且无脏数据。

- [x] **T-7.1 网络中断 / 请求超时** · 映射 `§5.3 第 1 行 / FR-86` · 依赖 `T-6.5` · 规模 M
  - 已成功分片保留，仅重试失败/在途分片；用断网、代理断连、超时三种方式验证。
  - ✅ 完成标准：恢复后网络请求数≈剩余分片数，不重传已完成部分。

- [x] **T-7.2 重复初始化幂等** · 映射 `§5.3 第 3 行 / FR-80` · 依赖 `T-5.2` · 规模 S
  - 同一文件（含多标签页同时初始化）返回同一 upload_id 与已上传分片，不创建重复任务/目录。
  - ✅ 完成标准：并发初始化 5 次，DB 只有一条任务记录、一个临时目录。

- [x] **T-7.3 分片缺失时请求合并** · 映射 `§5.3 第 4 行 / FR-83` · 依赖 `T-5.7, T-6.8` · 规模 S
  - 后端拒绝合并并返回缺失索引；前端补传后自动重试合并。
  - ✅ 完成标准：故意删掉一个分片后合并，返回明确缺失索引列表，补传后成功。

- [x] **T-7.4 摘要不符 / 索引越界 / 大小异常** · 映射 `§5.3 第 5 行` · 依赖 `T-5.5` · 规模 M
  - 拒绝该分片、记录结构化日志、**不污染已收数据**（不写 DB 记录、不留临时文件、不覆盖已有分片）。
  - ✅ 完成标准：三类畸形请求都被拒，且已上传索引集合前后不变。

- [x] **T-7.5 合并异常 / 进程重启可重新合并，合并幂等** · 映射 `§5.3 第 6 行 / FR-83` · 依赖 `T-5.8` · 规模 L
  - 合并中途 kill 进程：任务状态与分片仍在，重启后可重新发起合并；不产生重复资源或半截最终文件；重复合并请求返回同一资源。
  - ✅ 完成标准：kill -9 后重启，重新合并成功；`resources` 只有一条，下载字节一致。

- [x] **T-7.6 用户主动取消清理** · 映射 `§5.3 第 7 行 / §5.5 取消` · 依赖 `T-5.9, T-6.7` · 规模 S
  - 删除任务记录与临时分片；取消后进度/合并接口均拒绝。
  - ✅ 完成标准：取消后临时目录为空、任务不可查。

- [x] **T-7.7 任务长期未完成：过期清理** · 映射 `§5.3 第 8 行 / FR-70 任务过期时间` · 依赖 `T-5.1, T-1.3` · 规模 M
  - 默认 24h（可配置）；**启动时清理** + 定时任务回收临时分片与任务记录；清理写应用日志；用调小过期时间验证。
  - ✅ 完成标准：过期任务被回收，磁盘无残留，未过期任务不受影响。

- [x] **T-7.8 越权操作他人上传任务** · 映射 `§3 权限实现要求 / §5.3 第 9 行` · 依赖 `T-2.5, T-5.10` · 规模 M
  - 初始化之外，**查询进度、传分片、合并、取消**全部校验 `uploader_id`；禁止靠猜测 upload_id 操作他人任务；返回统一越权错误不泄露任务是否存在。
  - ✅ 完成标准：用子管理员 B 的 cookie 对 A 的 upload_id 调 5 个接口，全部被拒。

- [x] **T-7.9 磁盘空间不足** · 映射 `§5.3 第 10 行` · 依赖 `T-5.2, T-2.8` · 规模 M
  - 初始化阶段与分片写入阶段即报错（明确中文提示），不产生孤儿文件/半截分片；写入中失败要回滚登记。
  - ✅ 完成标准：用限额目录/小分区模拟空间不足，两阶段均给出明确错误且磁盘干净。

- [x] **T-7.10 FR-85 / FR-18 秒传判定** · 映射 `FR-18 / FR-85 / §5.2 步骤 3 / §6.1 file_key 唯一` · 依赖 `T-5.2, T-4.5` · 规模 L
  - 命中已有**正常**资源（file_key 唯一索引）时直接返回「已存在」并生成资源记录引用（可复用同一物理文件、独立元数据行），跳过全部传输；**可配置关闭**；引用计数/删除策略要明确（避免删一个资源导致另一个下载失败）。
  - ✅ 完成标准：秒传零分片传输、列表立刻可见、下载字节一致；关闭开关后走正常分片流程。

- [x] **T-7.11 上传中断不产生脏数据** · 映射 `§5.3 第 11 行 / §6.4` · 依赖 `T-5.8` · 规模 M
  - 未合并完成前**不写 `resources`**、列表不可见；临时分片可追踪、可清理；做一次「记录数 / 最终文件数 / 临时分片数」一致性巡检脚本。
  - ✅ 完成标准：中断任意阶段后巡检脚本无孤儿、无幽灵记录。

---

## 阶段 8 · 资源列表与检索

**阶段目标**：FR-20～24 + 万级数据性能目标。
**前置**：阶段 4（有数据）、阶段 7（数据可靠）。
**完成标志**：列表、筛选、搜索、排序、多选可用；万级资源下列表/搜索 ≤ 500ms。

- [x] **T-8.1 列表查询接口** · 映射 `FR-20` · 依赖 `T-1.8, T-4.4` · 规模 M
  - 返回名称、类型、大小、上传者、上传时间、备注、可用操作（按角色与归属计算）；DDTO 与前端共享类型。
  - ✅ 完成标准：字段与 §4.3 表格一致，子管理员看到的操作列不含「删除他人资源」。

- [x] **T-8.2 分页（索引排序 + 游标/优化分页）** · 映射 `FR-20 / §6.1 分页` · 依赖 `T-8.1` · 规模 M
  - 避免大 offset 全表扫描；稳定排序键 + 游标或键集分页；返回总数/是否有下一页。
  - ✅ 完成标准：翻到第 1000 页耗时与第 1 页同量级；`EXPLAIN` 走索引。

- [x] **T-8.3 筛选：类型 / 上传者 / 时间范围** · 映射 `FR-21` · 依赖 `T-8.1` · 规模 M
  - 组合筛选条件、参数化查询；上传者下拉来自 users；时间范围用 `created_at` 索引。
  - ✅ 完成标准：三条件任意组合结果正确，慢查询日志无全表扫描。

- [x] **T-8.4 模糊搜索：文件名 / 备注** · 映射 `FR-22 / §6.1 original_name 前缀索引` · 依赖 `T-8.1` · 规模 M
  - 关键字 LIKE/前缀策略与索引配合，转义通配符防注入；与筛选条件可叠加。
  - ✅ 完成标准：万级数据下搜索 ≤ 500ms；输入 `%`、`_` 等字符不报错、不越权。

- [x] **T-8.5 排序：上传时间 / 文件名 / 大小** · 映射 `FR-23` · 依赖 `T-8.1` · 规模 S
  - 三字段升降序，与游标分页兼容；索引排序避免 filesort 全表。
  - ✅ 完成标准：三种排序结果与数据库一致且分页不重复/不漏项。

- [x] **T-8.6 列表页 UI** · 映射 `FR-20 / §6.6` · 依赖 `T-8.1～T-8.5, T-0.5` · 规模 M
  - AntD Table：类型图标、大小人性化格式、时间、上传者、操作列（预览 / 下载 / 删除）、分页器、筛选栏、搜索框、排序表头；中文空状态与失败重试。
  - ✅ 完成标准：不调 curl 即可完成筛选、搜索、排序、翻页。

- [x] **T-8.7 多选与批量选择状态** · 映射 `FR-24 / FR-55` · 依赖 `T-8.6` · 规模 S
  - 行选择、跨页选择策略（明确是否跨页保留）、已选数量与清空、批量操作栏；删除按钮按权限与归属禁用。
  - ✅ 完成标准：选中 3 个文件后批量操作栏显示数量，含他人文件时删除被禁用/过滤。

- [x] **T-8.8 列表性能校验与索引调优** · 映射 `§6.3 / §8.15` · 依赖 `T-8.2～T-8.5, T-1.5` · 规模 M
  - 造万级测试数据，测列表/搜索 P95 ≤ 500ms、常规接口 P95 ≤ 300ms；按 `EXPLAIN` 结果补索引或调整分页策略。
  - ✅ 完成标准：压测报告数值达标，慢查询日志无全表扫描。

---

## 阶段 9 · 在线预览

**阶段目标**：FR-30～38 全量可用，Office 仅下载且预留转换器接口。
**前置**：阶段 8、阶段 10 的下载接口（FR-38 预览页下载入口依赖它，可与 T-10.1 并行约定接口）。
**完成标志**：PDF/图片/视频/文本可在站内预览，不支持格式有明确提示与下载入口。

- [x] **T-9.1 预览权限与统一预览数据接口** · 映射 `FR-38 / FR-41 / §6.2` · 依赖 `T-2.4, T-2.8` · 规模 M
  - 预览走鉴权接口流式读取，不暴露静态 URL；返回资源元信息与预览类型判定；权限校验与列表页一致。
  - ✅ 完成标准：未登录调预览接口 401；猜测存储路径无法获取文件。

- [x] **T-9.2 预览框架与格式分发** · 映射 `FR-36 / §4.4` · 依赖 `T-9.1` · 规模 M
  - 预览路由/弹窗容器，按类型分发到 PDF / 图片 / 视频 / 文本 / 无预览组件；支持上一项/下一项导航（供 FR-31 使用）。
  - ✅ 完成标准：任意白名单格式点「预览」都落到正确组件，不白屏。

- [x] **T-9.3 PDF 预览（pdf.js 按页加载）** · 映射 `FR-30 / §6.3 PDF 首屏 ≤ 2s` · 依赖 `T-9.2` · 规模 L
  - 分页预览、翻页、缩放、跳页；按需（按页/Range）加载，不整文件下载到前端；首屏 ≤ 2s。
  - ✅ 完成标准：100MB PDF 首屏 2s 内出第一页，翻页/跳页/缩放正常。

- [x] **T-9.4 图片预览** · 映射 `FR-31` · 依赖 `T-9.2` · 规模 M
  - 浏览器内查看、缩放、上一张/下一张（在当前列表/筛选结果的图片子集中切换）；按需加载。
  - ✅ 完成标准：连续切换 10 张图片无内存持续上涨，缩放正常。

- [x] **T-9.5 视频预览（HTML5 + Range）** · 映射 `FR-32 / §6.3 视频起播与拖动` · 依赖 `T-9.2, T-10.2` · 规模 L
  - `<video>` 播放、进度拖动、音量、全屏；服务端支持 HTTP Range，不整文件加载；仅 `.mp4/.webm` 承诺可播（FR-33 不承诺 mov/avi）。
  - ✅ 完成标准：拖动到 90% 时只发起 Range 请求，起播快且内存平稳。

- [x] **T-9.6 文本预览 `.txt/.md/.csv`** · 映射 `FR-35 / §6.2 防 XSS` · 依赖 `T-9.2` · 规模 M
  - 纯文本展示、编码处理（UTF-8 / BOM / 常见中文编码兜底）、md 渲染消毒防 XSS、csv 表格化展示；大文本按需/截断读取。
  - ✅ 完成标准：含 `<script>` 的 md 文件不会执行脚本；100MB 文本不卡死浏览器。

- [x] **T-9.7 不支持预览的格式** · 映射 `FR-36` · 依赖 `T-9.2` · 规模 S
  - 显示类型图标 + 「暂无预览，可下载源文件」；Office、压缩包等统一走此分支。
  - ✅ 完成标准：Word / Excel / PPT / zip 均显示该提示且能直接下载。

- [x] **T-9.8 预览页「下载源文件」入口** · 映射 `FR-38` · 依赖 `T-9.2, T-10.1` · 规模 S
  - 各类预览组件共用下载按钮，走同一鉴权下载接口，权限校验与列表页一致。
  - ✅ 完成标准：预览页与列表页下载行为、日志、鉴权完全一致。

- [x] **T-9.9 Office 仅下载 + 预留转换器接口** · 映射 `FR-34 / §9 暂缓` · 依赖 `T-9.1` · 规模 S
  - 定义转换器适配接口（空实现/未启用），代码里留出接入点，**本版不实现转换、不引入常驻重型服务**（§6.5 轻量）。
  - ✅ 完成标准：接口存在且未被调用；进程不加载 Office 转换相关依赖。

- [x] **T-9.10 预览性能核查** · 映射 `§6.3 / §6.5 按需读取` · 依赖 `T-9.3～T-9.6` · 规模 M
  - PDF 按页、图片按需、视频 Range 三项逐一核查：不整文件加载、内存与文件大小无关、首屏 ≤ 2s。
  - ✅ 完成标准：网络面板可见分片/按页请求，无一次性全量下载。

---

## 阶段 10 · 下载源文件

**阶段目标**：FR-40/41/43/44，核心链路的「原样还原」。
**前置**：阶段 2、4（有资源数据）。
**完成标志**：下载文件与源文件字节完全一致，鉴权不可绕过，流式 + Range，写日志。

- [x] **T-10.1 下载接口与原始文件名还原** · 映射 `FR-40 / FR-41` · 依赖 `T-2.4, T-2.8, T-4.4` · 规模 M
  - 服务端鉴权后按 DB 相对路径流式读取；`Content-Disposition` 还原**原始文件名**（中文/特殊字符正确编码）、`Content-Type` 正确。
  - ✅ 完成标准：下载后文件名与上传时完全一致，字节与源文件一致（hash 比对）。

- [x] **T-10.2 流式输出 + HTTP Range** · 映射 `FR-44 / FR-32 / §6.3` · 依赖 `T-10.1` · 规模 L
  - `stream.pipeline` 输出；正确处理 `Range`、`206 / 416`、`Content-Range`、`Accept-Ranges`、`ETag`/`If-Range`；多段 Range 策略明确；内存占用与文件大小无关。
  - ✅ 完成标准：2GB 文件下载与拖动时服务内存 < 100MB 量级；断点续下/视频拖动正常。

- [x] **T-10.3 内存与流式行为验证** · 映射 `FR-44 / §6.3 下载/合并流式` · 依赖 `T-10.2` · 规模 M
  - 用大文件 + 内存采样验证；检查无「整文件读入 Buffer」代码路径。
  - ✅ 完成标准：内存曲线平稳，不随文件大小线性增长。

- [x] **T-10.4 下载行为写操作日志** · 映射 `FR-43 / FR-60` · 依赖 `T-10.1, T-12.1` · 规模 S
  - 成功/失败均记录（操作人、资源名、IP、结果）；Range 请求不重复刷日志（同一资源短时间内合并或按策略记录，需明确取舍）。
  - ✅ 完成标准：下载一次后操作日志出现对应条目，视频拖动不产生成百上千条日志。

- [x] **T-10.5 静态 URL 不可访问验证** · 映射 `FR-41 / §8.13` · 依赖 `T-10.1, T-0.8` · 规模 S
  - 遍历常见静态路径猜测，确认存储根目录与临时目录都不对外暴露；未登录下载接口 401。
  - ✅ 完成标准：所有猜测 URL 均 404/401，无法绕过登录取到文件。

---

## 阶段 11 · 删除

**阶段目标**：FR-50/54/55/56，直接删除不可恢复，一致性清理。
**前置**：阶段 8（列表/多选）、阶段 10（下载验证过归属）。
**完成标志**：二次确认、越权被拒、批量可用、磁盘与 DB 同步清理。

- [x] **T-11.1 单条删除接口** · 映射 `FR-54 / §3 P04/P05` · 依赖 `T-2.5, T-8.1` · 规模 M
  - 超管可删全部；子管理员仅删本人上传；**服务端归属校验**，直接调接口同样被拒；返回统一越权错误。
  - ✅ 完成标准：子管理员 curl 删他人资源返回越权，资源仍在。

- [x] **T-11.2 事务与文件一致性清理** · 映射 `FR-56 / §6.1 事务 / §6.4` · 依赖 `T-11.1, T-1.8, T-2.8` · 规模 L
  - DB 记录删除 + 磁盘文件删除的一致性策略（事务提交后删文件、失败补偿/启动巡检清理孤儿文件）；秒传引用的物理文件按 T-7.10 的引用策略处理，避免误删。
  - ✅ 完成标准：模拟文件删除失败后，启动巡检能回收孤儿文件；不出现「有记录无文件」或「有文件无记录」。

- [x] **T-11.3 批量删除接口** · 映射 `FR-55` · 依赖 `T-11.1` · 规模 M
  - 一次请求多条 ID，逐条归属校验；部分成功/部分拒绝时返回明确逐条结果；上限与限流明确。
  - ✅ 完成标准：混合本人/他人 ID 的批量请求只删本人的，返回逐条原因。

- [x] **T-11.4 二次确认 UI 与「不可恢复」提示** · 映射 `FR-50 / §6.2 敏感操作二次确认` · 依赖 `T-11.1, T-8.7` · 规模 M
  - 单条与批量均弹出确认，明确提示「删除后不可恢复」并显示文件名/数量；确认后删除并刷新列表。
  - ✅ 完成标准：不确认不发起删除请求；文案含不可恢复说明。

- [x] **T-11.5 权限 UI 收敛与越权验证** · 映射 `FR-54 / §6.2 前端隐藏不算权限控制` · 依赖 `T-11.1, T-8.6` · 规模 S
  - 他人资源行不展示/禁用删除；批量选择时过滤无权项；同时做一次纯接口越权回归。
  - ✅ 完成标准：UI 与接口两侧都无法删除他人文件（§8.11）。

- [x] **T-11.6 删除写操作日志与状态反馈** · 映射 `FR-60 / §6.6` · 依赖 `T-11.3, T-12.1` · 规模 S
  - 记录删除动作（含资源名、结果）；前端成功/失败/部分成功提示具体可操作。
  - ✅ 完成标准：操作日志可查到删除记录，界面反馈与逐条结果一致。

---

## 阶段 12 · 操作日志

**阶段目标**：FR-60～63，只读流水 + 与应用日志分离。
**前置**：阶段 3～11 已产生各类事件（若提前做了 T-12.1/12.2 则本阶段只剩查询与页面）。
**完成标志**：超管可按时间/操作人/操作类型筛选查看，日志只读。

- [x] **T-12.1 日志写入服务（统一埋点）** · 映射 `FR-60` · 依赖 `T-1.4, T-2.4` · 规模 M
  - 统一 `audit(action, user, resourceName, ip, result)` 服务，覆盖：登录/登出、上传完成、下载、删除、账号变更（创建/停用启用/重置密码/改密）；异步/不阻塞主链路、失败不影响业务但记应用日志。
  - ✅ 完成标准：逐个触发 6 类事件，`audit_logs` 均有对应记录。

- [x] **T-12.2 日志字段完整性** · 映射 `FR-61` · 依赖 `T-12.1` · 规模 S
  - 时间、操作人、操作类型、资源名、IP、结果；IP 取可信来源（不盲目信任可伪造头）；字段命名与索引一致（§6.1）。
  - ✅ 完成标准：随机抽查 10 条记录，6 个字段齐全且值正确。

- [x] **T-12.3 日志查询接口** · 映射 `FR-62 / P07` · 依赖 `T-12.1, T-2.5` · 规模 M
  - 仅超管；按时间范围、操作人、操作类型筛选 + 分页；**只读**（不提供修改/删除接口）。
  - ✅ 完成标准：子管理员调用返回越权；任意组合筛选结果正确且走索引。

- [x] **T-12.4 操作日志页面** · 映射 `FR-62 / §6.6` · 依赖 `T-12.3, T-0.5` · 规模 M
  - AntD Table + 筛选栏 + 分页；中文操作类型文案；空状态提示；只读无操作列。
  - ✅ 完成标准：超管可在界面查到阶段 3～11 产生的各类日志。

- [x] **T-12.5 操作日志与应用日志分离核查** · 映射 `FR-63 / §6.4` · 依赖 `T-12.1, T-2.2` · 规模 S
  - 确认 `audit_logs` 只存业务动作，pino 应用日志只存错误/慢请求/上传任务异常；两者的检索入口不混用。
  - ✅ 完成标准：制造一次分片异常，应用日志有堆栈、操作日志无噪音记录。

---

## 阶段 13 · 安全、性能与可靠性加固

**阶段目标**：把 §6.2～6.6 的横切要求做一次全量走查与调优，避免上公网时返工。
**前置**：阶段 3～12 功能齐备。
**完成标志**：安全走查单逐项通过，性能指标实测达标，§6.5 预埋约束无踩坑。

- [x] **T-13.1 全接口鉴权与归属校验走查** · 映射 `§6.2 / §3 / §8.13` · 依赖 阶段 3～12 · 规模 M
  - 列出全部接口（含 5 个分片接口、预览、下载、删除、日志）逐项核对守卫与归属校验；补漏并做一次未登录/越权批量探测。
  - ✅ 完成标准：检查表无遗漏项，探测结果全部 401/越权。

- [x] **T-13.2 上传目录不可执行脚本与目录隔离** · 映射 `§6.2 / §5.4 / §6.5` · 依赖 `T-2.8` · 规模 S
  - 存储根/临时目录不在 web 根下、无静态托管、权限最小化；上传文件统一重命名 + 安全扩展名，不作为脚本执行。
  - ✅ 完成标准：上传一个含脚本内容的文件后，任何 URL 都只触发下载/预览，不执行。
  - 📌 实现（2026-12-28）：新增 `scripts/probe-storage-isolation.mjs`（隔离 `STORAGE_ROOT`/`STORAGE_TEMP_DIR`，端口 3176）12 项全绿——默认存储根/临时目录不在 `apps/web` 下、白名单不含 `.html/.js/.svg/.php/.exe/.sh` 等脚本扩展名、全局 `X-Content-Type-Options: nosniff` 且源码无 `express.static`/`useStaticAssets`/`serveStatic` 静态托管；含 `<script>` 的 `.txt` 上传后落盘为 UUID 重命名（`<uuid>.txt`），9 条静态/猜测 URL 匿名与登录均 404 且响应不含脚本；鉴权下载返回 `attachment` + `nosniff` + `text/plain`、预览内容接口带 `nosniff`；`.html/.js/.svg/.php` 上传全部被拒且无磁盘残留。无需改业务代码，源码已满足目录隔离与脚本不可执行要求。

- [x] **T-13.3 防伪装类型 / 路径穿越 / XSS / CSRF 回归** · 映射 `§6.2 / FR-14` · 依赖 `T-2.6, T-2.9` · 规模 M
  - 组合攻击用例回归：伪装 MIME、magic number 不符、`../` 文件名、备注/文件名含 `<script>`、跨站伪造删除请求。
  - ✅ 完成标准：全部被拦截且不产生脏数据，页面无脚本执行。
  - 📌 实现（2026-12-28）：新增 `scripts/probe-attack-regression.mjs`（隔离存储，端口 3177）17 项全绿（连续两次）——10 类伪装/畸形/非法格式（`.png` 文本、`.pdf` MZ、`.jpg` 内含 PDF、`.docx` 非 zip、`.txt` NUL/shebang、`.exe`/`.html`、声明 MIME 不符）全部 400 统一错误体且响应无堆栈/SQL/路径、无资源记录/文件/`.part` 残留；6 类路径穿越文件名（`../`、`..\\`、绝对路径、子目录、编码穿越）被 busboy 规范化为无分隔符基名或安全落盘，存储根外无 `evil.txt`/`passwd.txt`，DB 全为 UUID 存储名；含 `<script>`/`<img onerror>` 的文件名清洗、备注原文入库，列表以 `application/json` 返回，jsdom + Vite SSR 真实渲染列表页无脚本执行/无注入节点/事件属性，页面以 `&lt;script&gt;` 字面展示，`renderMarkdownSafe`/`escapeHtml` 消毒通过；6 类跨站伪造（跨 Origin/Referer、缺/错 token 的单条与批量删除及直传）全部 403 且 DB/磁盘零变更，同源正确 token 删除成功自证。无需改业务代码。

- [x] **T-13.4 统一错误响应不泄露信息** · 映射 `§6.2 / §6.4` · 依赖 `T-2.1` · 规模 S
  - 覆盖参数校验失败、DB 异常、存储异常、合并异常；确认无堆栈/SQL/磁盘路径外泄。
  - ✅ 完成标准：逐类异常返回统一错误码 + 中文提示，敏感信息只在应用日志中。
  - 📌 实现（2026-12-28）：新增 `scripts/probe-error-response.mjs`（隔离存储，端口 3178）19 项全绿（连续两次）——参数校验失败（非法 `pageSize`/`sortBy`、畸形 JSON、初始化缺字段、合并非法摘要）均 400 统一错误体；未知路由 404、未登录 401 统一错误体；临时 `RENAME TABLE resources` 触发 DB 异常 → 500「服务器内部错误，请稍后重试」且响应仅三字段无 SQL/表名/堆栈，`http.exception` 堆栈仅出现在 pino 应用日志（stdout 实测含 `event`/`stack`/表名）；存储异常（物理文件缺失下载/预览、路径被目录占位）→ 404 `1012`「文件不存在或已被删除」无磁盘路径；合并异常（任务不存在 403、缺失分片 409 `1005` 且 `data` 仅 `missingChunkIndexes: [1,2,3,4]`、中文提示含精确索引）无资源新增。通用断言逐条核对响应严格 `{code,message,data}`、中文文案、无绝对路径/堆栈/SQL/`ENOENT` 等内部错误标识。无需改业务代码。

- [x] **T-13.5 敏感操作二次确认与日志** · 映射 `§6.2` · 依赖 `T-3.7, T-11.4` · 规模 S
  - 删除、重置密码、停用账号等操作核对二次确认与操作日志完整性。
  - ✅ 完成标准：每个敏感操作都有确认与对应日志条目。
  - 📌 实现（2026-12-28）：新增 `scripts/probe-sensitive-confirm-audit.mjs`（真实后端 3179 + jsdom/Vite SSR 真实渲染）16 项全绿（连续两次）——删除资源二次确认框含文件名与「删除后不可恢复」，取消无 DELETE 请求且记录保留，确认后 DB 清理并写完整 `RESOURCE_DELETE` 日志（资源名/操作人/时间/IP/结果）；停用/启用账号二次确认框含账号名与后果说明，取消无 PATCH 且状态不变，确认后状态落库并各写一条 `USER_STATUS_UPDATE` 日志；重置密码二次确认框含旧密码与会话失效及初始密码仅显示一次说明，取消不改哈希，确认后哈希变化、`must_change_password=1`、界面一次性展示初始密码并写 `USER_PASSWORD_RESET` 日志且不含明文密码；修改本人密码写 `CHANGE_PASSWORD` 日志且不含新旧密码明文。**顺带修复**：4 个渲染 `App.tsx` 的既有探针（`probe-change-notice`、`probe-change-password-web`、`probe-web-account-management`、`probe-web-auth`）因 T-9.3 引入 pdf.js 后缺少 `DOMMatrix` polyfill 而无法运行，统一引入 `probe-dom-polyfills.mjs` 的 `installPdfjsNodePolyfills(window)` 后 4 个探针复跑全部通过。

- [x] **T-13.6 性能压测与索引/慢查询优化** · 映射 `§6.3 / §8.15` · 依赖 `T-8.8` · 规模 L
  - 常规接口 P95 ≤ 300ms（本地、千级资源）；万级资源列表/搜索 ≤ 500ms；连接池/并发阈值配置化验证（调低模拟小规格主机、调高验证可承载更优机器）。
  - ✅ 完成标准：压测记录数值达标，慢查询日志可定位并已优化。
  - 📌 实现（2026-12-28）：新增 `scripts/probe-perf-hardening.mjs` 与 `docs/reports/perf-hardening-T13.6.md`（端口 3180，20,000 资源 + 2,000 操作日志，三轮不同配置顺序启动）——A 轮 `DB_POOL_SIZE=3 / UPLOAD_CHUNK_CONCURRENCY=1`：7 个常规接口（`/health`、`/auth/me`、`/uploads/config`、`/resources/uploaders`、预览元信息、鉴权下载、`/audit/logs`）P95 4.0～13.9ms ≤ 300ms，万级列表/筛选搜索/排序/深页 P95 8.9～20.1ms ≤ 500ms，40 并发连接峰值 3 ≤ 池上限 3；B 轮 `DB_POOL_SIZE=20 / UPLOAD_CHUNK_CONCURRENCY=8`：`/uploads/config` 下发 `chunkConcurrency=8`，80 并发全部 200 且连接峰值 20（>3 且 ≤20）证明配置放大承载；C 轮 `DB_SLOW_QUERY_MS=1` 捕获 `db.slow_query`（含 at/durationMs/target/query、无 params/密码哈希）；顺序负载 200ms 阈值 0 条慢查询；6 类 EXPLAIN 全走索引无 filesort/全表扫描。未改业务代码（无需新增索引）。

- [x] **T-13.7 内存与流式核查（2GB 合并 / 下载）** · 映射 `§5.1 内存约束 / §6.3` · 依赖 `T-5.7, T-10.3` · 规模 L
  - 2GB 合并与下载期间内存采样，常驻 < 100MB；检查无整文件 Buffer、无一次性读取。
  - ✅ 完成标准：内存曲线平稳，不随文件大小线性增长（§8.8）。
  - 📌 实现（2026-12-28）：新增 `scripts/probe-memory-streaming.mjs`（隔离存储，端口 3181）与 `docs/reports/memory-streaming-T13.7.md`，两次连续运行全部断言通过——静态核查服务端业务代码（除 `config-loader.ts`）无 `readFile/readFileSync`，下载/预览/分片/直传/合并均以 `createReadStream` + `stream.pipeline` 流式处理（合并 `highWaterMark: 1` 逐片惰性打开、存储读取带 `start/end`）；真实 2GB（103 × 20MB 分片）合并全程 RSS 峰值增量 35.0～41.1MB（多次复跑 31.0～41.1MB）< 100MB、结束后 11.4～17.9MB、103 个临时分片清空、最终文件首/中/尾字节与 SHA-256 一致；同一 2GB 产物全量下载（9.6～10.7s、字节/头中尾一致）+ 20 次 256KB Range + 预览尾部 64KB Range 期间 RSS 峰值增量 18.3～25.8MB（复跑 0.8～31.1MB）< 100MB、首/末 512MB 窗口峰值差 1.5～2.3MB（复跑最大 9.8MB）；64MB 对照下载峰值增量 17.6～24.7MB（复跑 0.8～29.0MB），文件放大 32 倍后内存不线性增长。口径说明：空载基线约 120MB 为 Node/Nest/Prisma 固定常驻，沿用 T-5.8/T-10.3 以流式峰值增量 < 100MB 判定。未改业务代码。

- [x] **T-13.8 §6.5 预埋约束逐条走查** · 映射 `§6.5 全部 7 条` · 依赖 阶段 0～12 · 规模 M
  - 轻量（单进程、无 Office 转换/搜索/消息中间件常驻）、配置外置、存储可替换、DB 只存相对路径、无状态会话、按需读取、启动简单（除 MySQL 外无外部服务）。
  - ✅ 完成标准：7 条逐条给出代码位置与验证方式，无硬编码本机路径。
  - 📌 实现（2026-12-28）：新增 `scripts/probe-embedded-constraints.mjs`（端口 3182，隔离存储/临时目录，`UPLOAD_CHUNK_CONCURRENCY=3` 验证配置覆盖）与 `docs/reports/embedded-constraints-T13.8.md` 走查表（7 条约束 × 代码位置 × 验证方式 × 结论），**65 项断言全部通过**（静态 38 + 运行时 27）——C1 依赖黑名单 0 违规、无子进程/Worker/集群导入、Office 仅 `NoopOfficeConverter` 空实现、单一入口 `dist/main.js`；C2 `config/default.yaml` 9 分组、`.env.example` 51 键、`config-loader.ts` 全量映射、三包源码无盘符/`/Users/`/`/home/` 硬编码路径、服务端无硬编码地址端口（唯一豁免 `safe-url.ts` 占位基址），运行时 `chunkConcurrency=3` 生效且默认 `storage/` 不变；C3 `node:fs` 仅 3 文件（适配器 + 配置读取 + 日志目录）、`LocalStorageAdapter` 仅在 `storage/`、6 个业务模块 `@Inject(STORAGE_ADAPTER/TEMP_STORAGE_ADAPTER)`；C4 schema 相对路径列 + 运行时全库 6 个路径值实查均相对路径；C5 会话/任务落 MySQL，停止并重启后端后旧 Cookie `/auth/me` 有效、同 `file_key` 初始化返回同一 `uploadId` 与已传 `[0]`、补传分片 1～4 合并成功（20,975,616 B，SHA-256 一致）；C6 下载与 `/content` 16 字节 Range 均 206 且 `Content-Range` 正确，PDF/视频按需配置与三份实测报告齐备；C7 无容器文件、三包 workspaces + 7 个根脚本、`dev.mjs` 零第三方依赖、README 启动与「不使用 Docker」约定、schema 为 mysql，仅 MySQL + 单节点后端 `/health` 返回 `{"app":"ok","db":"up"}`。无硬编码本机路径，未发现需整改项，未改业务代码。

- [x] **T-13.9 兼容性与提示文案打磨** · 映射 `§6.6 / §8` · 依赖 阶段 8～12 · 规模 M
  - 桌面端 Chrome/Edge 最近两个大版本验证；界面中文；空状态、失败原因、格式/大小限制、上传进度与**续传状态**提示具体可操作；不做移动端适配。
  - ✅ 完成标准：走查主要页面无英文/空白/无提示状态。
  - 📌 实现（2026-12-28）：新增 `scripts/probe-ux-copy.mjs` 与 `docs/reports/ux-compat-T13.9.md`，**20 项断言全部通过**（中文基础与兼容配置 3 + 14 个页面/状态文案走查 + 真实 Chromium 冒烟 3）——`index.html` `lang="zh-CN"` 与中文标题、`ConfigProvider locale={zhCN}`、无 AntD 6 弃用属性（`Alert.message`/`Space.direction` 已统一替换）；逐页核对登录/路由守卫/资源列表/上传面板（格式大小限制、直传分片策略、进度速度剩余时间、断网暂停恢复、续传「发现未完成任务，已上传 X%…是否继续？」、放弃取消二次确认）/各格式预览/修改密码/账号管理/操作日志/404/健康徽标的空状态、失败原因与可操作提示；用本机 Edge 159.0.4402.78 无头模式加载 `apps/web/dist` 构建产物实测 `/login` 中文渲染与未登录访问 `/resources` 跳回登录页；6 个既有 jsdom 页面探针回归通过。本轮打磨：替换 AntD 6 弃用属性；修改密码页补充与 `PasswordService` 一致的完整规则说明与即时校验，表单校验失败不再误报通用失败；账号管理初始密码增加规则说明与即时校验，新建失败原因改为弹窗内 Alert 展示（原页面顶部被弹窗遮挡）；资源列表上传者下拉加载失败展示中文原因；路由守卫加载态增加「正在验证登录状态…」。未改业务接口与逻辑；不做移动端适配；本机未装 Chrome，已在同内核 Edge 实测并支持 `BROWSER_PATH` 指定 Chrome。

---

## 阶段 14 · 自动化测试（关键路径）

**阶段目标**：§6.4 要求的关键路径测试可一键运行。
**前置**：阶段 13（功能稳定）。
**完成标志**：`test` 脚本全绿，覆盖 §6.4 明确要求的四类。

- [x] **T-14.1 测试框架与夹具** · 映射 `§6.4 / §7 测试` · 依赖 `T-1.6` · 规模 M
  - Vitest/Jest + 测试用 MySQL 库/事务回滚夹具 + 临时存储目录 + 登录态辅助函数；`test` 脚本一键运行。
  - ✅ 完成标准：测试之间互不污染，可重复运行。
  - 📌 实现（2026-12-28）：根 devDependencies 固定 `vitest@5.1.2`；三包 `vitest.config`（shared/server 为 `.mts`，web 为 `.ts`，node 环境，server `fileParallelism:false`）与真实 `test` 脚本（server = `npm run build && vitest run`，shared/web 直接 `vitest run`）；server 新增 `tsconfig.test.json` 单独类型检查 `test/`（`typecheck` 串行跑 `tsconfig.json` 与 `tsconfig.test.json`），`tsconfig.build.json` 不受影响；`apps/server/test/helpers/`：`config.ts`（读根 `.env`，`TEST_DB_NAME` 可覆盖库名）、`db.ts`（`connectTestDb` / `queryRows` / `executeSql` / `withRollbackTransaction` 事务回滚 / `createTestUser`（bcryptjs rounds 6）/ `cleanupTestUsers` 按 `__test_` 前缀逆序清理）、`http.ts`（`TestClient` 自动维护 Cookie，写请求先取 `GET /api/auth/csrf` 再带 `X-CSRF-Token` 双重提交，含 `loginAs`/`me`/`postForm`/`postBinary`/`download`）、`server.ts`（`startTestServer` 空闲端口 + `os.tmpdir()/arkiv-test-*` 隔离 storage/temp + 子进程跑 `dist/main.js` + `/health` 就绪轮询 + 停止进程与清理目录）；样例单测 shared `upload-policy.test.ts` 5 项、web `chunk-plan.test.ts` 3 项、server `fixtures.test.ts` 3 项（事务回滚不落库、按前缀只清自己、服务端夹具隔离目录 + 健康检查 + 登录态 + 清理 + 二次启动）；连续运行两次全绿，`__test_` 用户/审计残留 0、临时目录残留 0、`check:consistency` 异常数 0。

- [x] **T-14.2 分片初始化 / 续传 / 合并幂等测试** · 映射 `§6.4 / §5.3` · 依赖 `T-14.1, T-7.5` · 规模 L
  - 覆盖重复初始化、缺失分片拒绝、并发合并、合并中途重启、摘要校验、清理。
  - ✅ 完成标准：用例全绿，断言包含「resources 只有一条、临时目录为空」。
  - 📌 实现（2026-12-28）：新增 `apps/server/test/chunk-upload.test.ts`（4 个用例，复用 T-14.1 夹具，5MB×4+4KB = 20,975,616 B / 5 片样本）：① 初始化与续传——重复初始化复用同一 `uploadId`、已传分片索引回传 `[0,2]` 且 `UPLOADING`、同分片同摘要重复上传幂等、同 `file_key` 不同文件名 `409/1010`、缺失分片合并 `409/1005` 且 `missingChunkIndexes=[1,3,4]`、取消后任务/分片登记/临时目录全清；② 摘要与大小校验——分片摘要错 `422/1006`、分片大小错 `400/1008` 均不登记无残留，整体摘要错合并 `422/1006` 不落库不产文件、任务回退 `UPLOADING` 且 `lock_at` 释放可重试，重试成功；③ 并发合并——5 片并行上传均 200，三路并发合并仅一次落库（其余为 `409/1010` 或同资源幂等重放），成功响应资源 id 唯一，`resources` 仅 1 条、`COMPLETED`、分片登记清空、最终文件 SHA-256 与源一致；完成后重复合并返回同一资源不新增记录，摘要不一致的重复合并 `409/1010`；④ 合并中途重启——构造 `MERGING + lock_at + 半截最终文件` 后 `stop({keepRoot:true})` + `startTestServer({runRoot})`，启动恢复回退 `UPLOADING`、清锁、删半截文件且保留分片，重启后重新合并成功、`resources` 仅 1 条、`tempRoot` 为空（`TestClient` 补并发 CSRF 去重、`startTestServer` 支持 `runRoot` 复用与 `stop({keepRoot:true})`）。实测 `npm test -w @arkiv/server` 7 项全绿（含 T-14.1 3 项）、`__test_` 与临时目录残留 0、`verify` 与 `check:consistency` 全绿。

- [x] **T-14.3 鉴权与越权测试** · 映射 `§6.4 / §3 / §5.3 第 9 行` · 依赖 `T-14.1` · 规模 M
  - 未登录、子管理员删他人资源、子管理员操作他人 upload_id、子管理员查日志、cookie 篡改。
  - ✅ 完成标准：全部断言为 401/越权错误且数据未变更。
  - 📌 实现（2026-12-28）：新增 `apps/server/test/authz.test.ts`（5 个用例，超管/两个子管理员账号）：① 未登录——`/health`、`GET /auth/csrf` 200 与错误凭据登录 `401/1011` 之外，22 个受保护路由（auth、resources 全部、uploads 全部、audit、admin users 4 个）匿名请求一律 `401/401` 且 `data:null`，资源/文件/任务/分片零变更；② 子管理员删他人资源——单条 `DELETE /resources/:id` `403/403`，批量 `DELETE /resources/batch` 逐条 `forbidden`、`succeeded=0`、`failed=1`，资源记录与磁盘文件仍在且归属人 `/content` 原文一致；③ 子管理员操作他人 `upload_id`——分片、合并、取消、进度全部 `403/403`，任务归属/状态/`lock_at` 不变、分片登记 0、临时目录仍在且归属人进度查询 200；④ 子管理员访问超管专属接口——`GET /audit/logs`、`GET/POST /admin/users`、`PATCH /admin/users/:id/status`、`POST /admin/users/:id/reset-password` 全部 `403/403`，未建新账号、目标账号仍 `ACTIVE` 且原密码可登录，对照组超管访问日志与账号列表 200；⑤ 会话 cookie 篡改——篡改签名尾部与伪造 `arkiv_session` 后 `me`/列表/删除均 `401/401` 且资源与文件未变更（`TestClient` 增加 `setCookie` 供篡改场景）。实测 `npm test -w @arkiv/server` 12 项全绿、残留 0、`verify` 与 `check:consistency` 全绿。

- [x] **T-14.4 下载字节一致性测试** · 映射 `§6.4 / §8.6` · 依赖 `T-14.1, T-10.1` · 规模 M
  - 直传与分片两条链路上传后下载，hash 与源文件一致；Range 边界（首/中/尾/越界）正确；原文件名一致。
  - ✅ 完成标准：含 2GB 或可配置缩比大样本的一致性断言通过。
  - 📌 实现（2026-12-28）：新增 `apps/server/test/download.test.ts`（2 个默认用例 + 1 个 `ARKIV_TEST_LARGE_DOWNLOAD=1` 启用的 2GB 用例）与公共样本辅助 `apps/server/test/helpers/chunked.ts`（5MB 分片样本构造、`fileKey` §2 算法、初始化/全量上传/合并请求封装）：① 直传链路——`归档 报告 (最终版).txt` 下载 200 字节与源一致（SHA-256 与库/磁盘文件一致）、`Content-Disposition` 含 `filename*=UTF-8''` 编码原名、`Content-Length`/`ETag`/`Accept-Ranges`/`Cache-Control: private, no-store`/`nosniff`；Range 8 种边界（首字节、头部、中部、尾部 128B、末字节、open-ended 末 64B、后缀 `-32`、结束位超长截断）均 206 + `Content-Range` + 字节一致；越界两种 416 + `Content-Range: bytes */size` + 空体；格式非法两种 400 统一错误体；多段 Range 忽略返回 200 全量；If-Range 命中 206、错/弱 ETag 200 全量；重复下载稳定。② 分片链路——以 ZIP 头开头的 20,975,616 B（5MB×4+4KB）样本完成 init→5 片上传→合并→下载：全量字节与源一致、中文原名还原、`application/zip`、`ETag` 一致；跨分片边界（`5MB-16 .. 5MB+15`）、头部、尾部、open-ended 末字节 206 正确；越界 416 `bytes */20975616`；合并临时目录已清。③ 2GB 用例（`ARKIV_TEST_LARGE_DOWNLOAD=1`，410 片、每片确定性生成不整文件入内存）：初始化→逐片上传→合并→流式下载边读边算 SHA-256 与源一致、`Content-Length`/`ETag` 正确、1GB 偏移处 80 字节 Range 与按块重建期望一致；实测单独运行通过（41.3s，需 ≥4GB 临时磁盘空间）。默认 `npm test -w @arkiv/server` 15 项（14 通过 + 1 skipped）、`verify` 与 `check:consistency` 全绿。

- [x] **T-14.5 删除清理一致性测试** · 映射 `§6.4 / FR-56` · 依赖 `T-14.1, T-11.2` · 规模 M
  - 单条/批量/部分越权/文件删除失败补偿；断言 DB 与磁盘状态一致、秒传引用不被误删。
  - ✅ 完成标准：用例结束后磁盘无孤儿文件、DB 无幽灵记录。
  - 📌 实现（2026-12-28）：新增 `apps/server/test/delete-consistency.test.ts`（5 个用例，两个子管理员 + 直接上传 `.txt` 资源）：① 单条删除——`DELETE /resources/:id` 返回 `{deleted:true,fileDeleted:true}`，记录/文件/引用计数清零，重复删除 `404/1012`；② 批量混合——`DELETE /resources/batch` 4 条（本人 2 + 他人的 1 + 不存在 UUID）返回 `total=4、succeeded=2、failed=2`，逐条 `deleted/forbidden/not_found/deleted`，成功项记录与文件均清，越权项记录/文件/内容完好，随后他人自行删除收尾；③ 秒传共享引用——另一账号上传同文件秒传命中（`instantUpload:true`、不同 `id`、同 `storedName`，引用计数 2），归属人删除 `fileDeleted:false` 保留文件且另一方可正常下载原字节，最后一方删除 `fileDeleted:true` 清理物理文件；④ 文件删除失败补偿——加载构建产物真实 `ResourcesService` 并把 `StorageAdapter.delete` 替换为恒抛 `EACCES`，`removeResourceById` 返回 `{deleted:true,fileDeleted:false}`（DB 已删、孤儿 UUID 文件残留），`stop({keepRoot:true})` + `startTestServer({runRoot})` 重启后启动孤儿巡检回收该文件、不误删仍被引用文件，保留资源可下载并在删除后清理；⑤ 结束后核对——测试账号资源数 0、所有跟踪路径文件不存在且引用计数 0、存储根最终文件集合与基线一致（无孤儿）、`tempRoot` 为空（无幽灵）。实测 `npm test -w @arkiv/server` 19 通过 + 1 skipped、残留 0、`verify` 与 `check:consistency` 全绿。

- [x] **T-14.6 文件校验 / 秒传 / 过期清理补充测试** · 映射 `FR-14/18 / §5.3` · 依赖 `T-14.1` · 规模 M
  - 白名单与文件头校验、同名共存、秒传开关、过期任务回收、磁盘空间不足、畸形分片。
  - ✅ 完成标准：全部边界用例通过，错误码符合约定。
  - 📌 实现（2026-12-28）：新增 `apps/server/test/validation-and-expiry.test.ts`（8 个用例）：① 文件校验——直传 `.exe` 白名单 `400/1002`、声明 MIME 与扩展名不符 `400/1002`、非 PNG 内容伪装 `.png` 文件头校验 `400/1002`、缺 `file` 字段与非 multipart `400/1001`、合法 PNG 通过；分片初始化侧 `.exe`/`bad/name.zip`/小文件走分片/`>2GB`/`chunkSize` 与 `totalChunks` 不匹配/摘要数量不符/非法 `fileKey`/`tempDir` 路径字段分别返回约定的 `1002/1001/1003/1008`；全部失败无任务、无记录、无直传残留文件；② 畸形分片与非法请求——索引非数字/越界/负数/缺失 `400/1008`、摘要格式非法与 JSON 体 `400/1001`、末片超预期大小 `400/1008`、非法 `upload_id`、整体摘要格式非法与 merge/cancel 携带路径字段均拒绝且任务/分片登记/临时目录不变、无 `.part` 残留，取消后目录清理；③ 同名共存与秒传开启——同名不同内容独立物理文件与下载字节一致，本人重复上传命中秒传复用同记录同文件，另一账号命中秒传新建独立记录共享物理文件；④ 秒传开关关闭（`INSTANT_UPLOAD_ENABLED=false` 独立子进程）——不命中秒传、独立落盘，同账号重复上传同文件 `409/409` 且新写文件已清理、记录唯一，删除后物理文件清理；⑤ 过期任务接口拒绝——用 `DATE_SUB(UTC_TIMESTAMP(3), INTERVAL 1 HOUR)` 置过期（避免 MySQL `NOW()` 会时区与 Prisma UTC 错位），progress/分片/merge/cancel 均 `410/1009` 且数据不变；同 `file_key` 重新初始化懒回收旧任务（记录/分片/目录）并建新任务；⑥ 磁盘空间不足——加载 dist 服务并 Proxy 注入 `freeSpace`/`ensureDir`/`writeStream` 故障：初始化预检 `507/1007`、建临时目录 ENOSPC `507/1007`、分片写入中途 ENOSPC `507/1007` 且 `.part` 清理不登记、分片预检不足 `507/1007`；⑦ 启动过期回收——过期任务 + 未过期任务 + 孤儿临时目录，`stop({keepRoot:true})` + `startTestServer({runRoot})` 重启后过期任务记录/分片/目录与孤儿目录被回收，未过期任务保留且可续传合并（合并后 `COMPLETED` 记录显式清理）；⑧ 清理核对——测试账号任务数 0、`tempRoot` 为空。实测 `npm test -w @arkiv/server` 6 文件 **27 通过 + 1 skipped**、残留 0、`verify` 与 `check:consistency` 全绿。

- [x] **T-14.7 测试接入本地流程** · 映射 `§6.4` · 依赖 `T-14.2～T-14.6` · 规模 S
  - 根脚本 `test` 串联 typecheck/lint/test；说明文档写清如何跑；测试不依赖公网服务。
  - ✅ 完成标准：干净环境一条命令全绿。
  - 📌 实现（2026-12-28）：根 `package.json` 将原三包测试命令改名为 `test:workspaces`（`npm run test --workspaces --if-present`），根 `test` 改为 `npm run typecheck && npm run lint && npm run test:workspaces`（三包 TS strict 类型检查 → ESLint + Prettier 格式检查 → 三包 Vitest；server 先 `nest build` 再跑集成测试），任一步失败即非零退出；`verify` 收敛为 `shared build + check:layers + check:sensitive + prisma:validate + npm test`，不再重复 typecheck/lint。`README.md` 重写「如何运行自动化测试」：一条命令 `npm test`、干净环境前置（Node 22 / npm 10、`npm install`、本机 MySQL 8.x 已启动、`.env` 配置并 `npm run check:db` 通过、`npm run migrate` 建表）、测试仅连本机 MySQL 与系统临时目录不依赖公网、分层与单包运行方式、`TEST_DB_NAME`、`verify`/`check:consistency` 与 2GB 可选用例说明；同步更新 `AGENTS.md`/`HANDOFF.md`/README 状态。实测删除 `packages/shared/dist`、`apps/server/dist` 后干净构建状态执行 `npm test` 全绿（typecheck → lint → shared 5 + server 27 通过 + 1 skipped + web 3；耗时约 40s），`npm run verify` 全绿、测试残留 0、`check:consistency` 异常数 0。

---

## 阶段 15 · 本地联调与验收

**阶段目标**：按 §8 的 15 条逐条验收，收口待确认项，具备输出 v1.0 定稿的条件。
**前置**：阶段 14。
**完成标志**：15 条验收项全部可复现通过，并留有验证记录。

- [x] **T-15.1 本地启动说明与配置生效验证** · 映射 `§8.1/8.14 / §6.5 启动简单` · 依赖 阶段 13 · 规模 M
  - 写清启动步骤（本机直接安装的 MySQL 8.x 已运行、不使用 Docker / 容器，除 MySQL 外无需其他服务）；逐项改动端口、存储路径、MySQL 连接、大小上限、分片大小/并发/过期时间并重启验证生效。
  - ✅ 完成标准：新环境按说明可完整启动；配置改动生效（§8.14）。
  - 📌 实现（2026-12-28）：新增 `docs/本地启动与配置说明.md`（环境要求、建库建账号 SQL、`.env` 配置、`npm install → check:db → migrate → check:indexes → seed → npm run dev`、健康检查与自检、常见问题、配置来源/生效方式/常用配置项表/交叉约束/临时覆盖示例）；新增 `scripts/probe-config-override.mjs`（18 项断言全通过）：覆盖 `SERVER_PORT`（3271）、`WEB_PORT`（3272，真实 Vite 页面 + 代理 `/health` 指向新后端）、`STORAGE_ROOT`、`STORAGE_TEMP_DIR`（直传文件与分片临时目录落新路径、取消/删除清理、未触碰仓库默认目录）、显式 `DB_HOST/PORT/NAME/USER/PASSWORD` 登录成功且 `DB_PORT=1` 时 `/health` `db:"down"`、`UPLOAD_MAX_FILE_SIZE_BYTES=12MB`（`/api/uploads/config` + `12MB+1` 初始化 `413/1003` 提示 12 MB）、`UPLOAD_CHUNK_THRESHOLD_BYTES=4MB`（直传 `4MB+1` 拒并引导分片）、`UPLOAD_CHUNK_SIZE_BYTES=2MB`（旧 5MB 分片初始化 `400/1008`，2MB 初始化成功）、`UPLOAD_CHUNK_CONCURRENCY=3`、`UPLOAD_TASK_TTL_HOURS=2`（`expiresAt` 约 2.00h）、非法配置（上限小于阈值）启动退出码 1 且输出字段原因；验证报告见 `docs/reports/startup-config-T15.1.md`；`npm run check:db`、`npm run migrate:status`（8 migrations up to date）、`npm run verify` 全绿，探针临时目录/账号/审计残留 0、`check:consistency` 异常 0。

- [x] **T-15.2 主链路演示与账号验收** · 映射 `§8.2/8.3/8.4/8.5` · 依赖 阶段 3～11 · 规模 M
  - 超管与子管理员登录、未登录拦截、超管创建停用子管理员并重置密码；PDF/Word/Excel/图片/MP4 上传；非法格式与超限明确拒绝；多文件进度、失败重试、列表可见且元信息正确。
  - ✅ 完成标准：上述 4 条验收逐条通过并记录结果。
  - 📌 实现（2026-12-28）：新增 `scripts/probe-acceptance-main.mjs`（77 项断言全通过，真实后端端口 3281 + 独立临时 `STORAGE_ROOT/STORAGE_TEMP_DIR` + jsdom/Vite 真实前端组件）：§8.2 超管/子管理员登录与 `/auth/me` 角色、登出会话失效、未登录 19 个受保护接口 + 直传统一 401、未登录访问 5 个受保护页面跳登录页并保留 `redirect`；§8.3 超管创建子管理员（`mustChangePassword=true`）、初始密码登录、停用（旧会话 401 且禁登）、启用、重置密码（旧会话/旧密码失效、新密码可登）、账号列表与三类操作日志、子管理员越权 403；§8.4 PDF/Word/Excel/图片/MP4 直传落盘与摘要一致、列表元信息正确、PDF 下载字节一致，`.exe`/伪装 `.pdf`/MIME 不符 `400/1002`、超 20MB 阈值直传 `400` 引导分片、超 2GB 上限初始化 `413/1003`，拒绝零落盘零任务；§8.5 真实 `UploadPanel` 多文件队列 4 项（进度 50% + 上传中 + 进度条、网络失败提示与点击「重试」、失败不影响其他项、非法 `.exe` 前端拒绝、峰值并发 3、`成功 3 · 失败 1`）、真实 `App` 列表页 8 条资源元信息（标签/大小/上传者/备注）正确；验证报告见 `docs/reports/acceptance-main-T15.2.md`；探针残留 0（`__probe_accept_%` 用户/资源/审计/会话/任务 + 临时目录），仓库默认 `storage/`/`temp/` 未写入，`npm run check:consistency` 异常 0。

- [x] **T-15.3 大文件专项验收** · 映射 `§5.6 四条 / §8.6/8.7/8.8` · 依赖 阶段 5～7 · 规模 L
  - 2GB 上传成功且下载字节一致；上传到 60% 断网/刷新后续传不重传已完成部分；合并期间内存稳定在 100MB 量级；单片失败自动重试不影响其他片、取消与过期任务不残留临时分片。
  - ✅ 完成标准：四条全部实测通过（这是本版重点，建议留截图/日志）。
  - 📌 实现（2026-12-28）：新增 `scripts/probe-acceptance-large.mjs`（51 项断言全通过，真实后端端口 3282 + 独立临时 `STORAGE_ROOT/STORAGE_TEMP_DIR` + `__probe_large_*` 账号 + 启动前磁盘余量检查；仅探针实例放宽限流桶以便 1 分钟内提交 410 片）：§8.6 真实 HTTP 分片上传 2GB（410 × 5MB，末片 3MB）→ 合并 `size=2147483648` 且整体 SHA-256 与源一致 → 全量流式下载 2,147,483,648 字节边读边算 SHA-256 与源完全一致（12.4s）、`Content-Length`/`ETag`/`Accept-Ranges` 正确、1GB 偏移 80B Range `206` 字节一致、磁盘最终文件一致、删除资源后物理清理；§8.7 上传 246/410 片（60.06%）中断后同一 `file_key` 重新初始化返回同一 `upload_id` 与已传索引 `0..245`、`upload_chunks` 仍 246 条，仅补传 `246..409` 共 164 片，全程 410 次分片请求索引唯一无重传；§8.8 合并期间采样 11 次 RSS 峰值增量 21.7MB < 100MB、结束后增量 -4.4MB，下载期间 18 次采样峰值增量 18.9MB < 100MB，合并后 410 个临时分片清空；§8.8 第 3 片错误摘要 `422/1006` 不登记无 `.part`、其余片不受影响、正确摘要重传后合并下载一致，取消与置过期重启启动巡检均任务/分片登记/临时目录清空无残留；另复核 `probe-chunk-retry.mjs`（20 项：300/600/1200ms 退避、单片重试不影响其他片、手动重试仅补失败片、断网暂停恢复）与 `probe-resume-ux.mjs`（14 项：60% 刷新提示、确认后仅补剩余 2 片、放弃二次确认取消无残留）；验证报告见 `docs/reports/acceptance-large-T15.3.md`；探针残留 0、仓库默认 `storage/`/`temp/` 未写入、`npm run check:consistency` 异常 0、`npm run verify` 全绿。

- [x] **T-15.4 预览 / 下载 / 删除 / 日志专项验收** · 映射 `§8.9～8.12` · 依赖 阶段 9～12 · 规模 M
  - PDF 分页预览、图片缩放切换、MP4 播放拖动全屏；不支持格式提示与下载、大文件流式 + Range；删除二次确认、子管理员越权被拒（含直接调接口）、磁盘同步清理；关键操作可查日志、应用日志可定位异常任务。
  - ✅ 完成标准：上述 4 条验收逐条通过。
  - 📌 实现（2026-12-28）：复跑并汇总 16 个既有功能探针（未改业务代码），新增 `docs/reports/acceptance-preview-delete-audit-T15.4.md`：§8.9 PDF（`probe-pdf-preview` 14 项：3 页渲染/翻页/跳页/缩放，100MB 首屏 161ms、2 次 206 合计 66,935 B）、图片（`probe-image-preview` 19 项：12 张子集切换/放大/适应窗口/始终 1 个 `<img>` 无 blob 堆积）、视频（`probe-video-preview` 10 项：controls + preload=metadata、全屏 `requestFullscreen`、90% 拖动 206 Range 尾部字节一致、`.mov` 无预览提示）；§8.10 不支持格式（`probe-unsupported-preview` 10 项：`.docx/.xlsx/.pptx/.zip` 图标+提示+`/download` 入口+attachment 字节一致）、预览共用下载入口（`probe-preview-download` 12 项：5 类资源入口一致/无权限禁用）、流式与 Range（`probe-download-range` 12 项：200/206/416/If-Range/多段/畸形/0 字节；`probe-download-memory` 9 项：2GB 下载 13s、20 次 Range 字节一致、RSS 峰值增量 35.3MB < 100MB）；§8.11 删除二次确认（`probe-delete-confirm-ui` 7 项）、越权与权限 UI（`probe-delete-permission-ui` 20 项：直接 DELETE 他人 403 且保留、伪造 uploaderId 无效、未登录 401、缺 CSRF 403、他人行按钮/复选框禁用）、接口与磁盘同步清理（`probe-resource-delete` 11 项、`probe-delete-consistency` 8 项：故障注入孤儿启动巡检回收）；§8.12 日志查询（`probe-audit-query` 18 项：筛选/分页/稳定排序/EXPLAIN 走索引）、页面（`probe-audit-page` 11 项）、埋点覆盖（`probe-audit-coverage` 21 项）、字段完整（`probe-audit-fields` 9 项）、应用日志定位异常（`probe-audit-separation` 12 项：`http.exception` + 堆栈 + requestId 串联，不进 `audit_logs`）；同时修正 `scripts/probe-unsupported-preview.mjs` 过期断言（`/content` → `/download` + attachment 校验后 10 项全通过）；`npm run check:consistency` 异常 0，探针残留 0。

- [x] **T-15.5 安全与配置专项验收** · 映射 `§8.13/8.14` · 依赖 `T-13.1, T-15.1` · 规模 M
  - 猜测 URL 绕过登录、越权操作他人上传任务均被拒；配置项改动生效。
  - ✅ 完成标准：两项验收通过。
  - 📌 实现（2026-12-28）：复跑 7 个既有探针（未改业务代码），新增 `docs/reports/acceptance-security-config-T15.5.md`：§8.13 静态 URL（`probe-static-url-deny` 6 项：匿名 19 条猜测路径全拦截、登录后全 404 不泄露内容、未登录 `/download` `/content` 401、无静态托管中间件；`probe-storage-isolation` 12 项：存储根不在 web 根下、脚本扩展名白名单拒绝、UUID 重命名落盘、9 条猜测 URL 404、下载 `attachment`+`nosniff`+`text/plain`；`probe-preview-access` 22 项：未登录预览/内容 401、猜测路径 404、8 类格式与 Range/1012）、上传任务越权（`probe-task-ownership` 23 项：B/C 对 A 任务的 progress/chunks/merge/cancel 8 组全 403 且与不存在任务响应一致、零副作用、同 fileKey 不接管、A 正常合并；`probe-route-auth-matrix` 10 项：25 路由矩阵、22 登录路由匿名 401、篡改 Cookie 401、超管专属/归属敏感 403、批量逐条 forbidden）、组合攻击回归（`probe-attack-regression` 16 项：10 类伪装上传拒绝零残留、6 类路径穿越安全化、XSS 纯文本、6 类跨站伪造 403 零变更）；§8.14 配置生效（`probe-config-override` 18 项：端口 3271/`WEB_PORT=3272` 与代理转发、`DB_*` 登录成功与 `DB_PORT=1` 时 `/health db=down`、12MB 上限 `413/1003`、4MB 阈值引导分片、2MB 分片旧 5MB `400/1008`、TTL 2.00h、覆盖存储路径读写清理且默认目录零写入、非法配置 exit=1）；`npm run check:consistency` 异常 0，探针残留 0。

- [x] **T-15.6 性能验收与 R1～R7 收口** · 映射 `§8.15 / §10` · 依赖 `T-13.6, T-15.1～T-15.5` · 规模 M
  - 记录常规接口 P95 ≤ 300ms、万级资源列表/搜索 ≤ 500ms；汇总 R1～R7 答复（删除不可恢复、日志保留、2GB/5MB/4/24h、名称与界面风格、技术选型、**本地 MySQL 直接本机安装、不使用 Docker / 容器（R6 已确认）**、秒传保留可关闭），确认后输出 v1.0 定稿。
  - ✅ 完成标准：验收表 15 条全绿，待确认项有结论。
  - 📌 实现（2026-12-28）：复跑 `scripts/probe-perf-hardening.mjs`（20,000 条资源 + 2,000 条操作日志，三轮配置）全部断言通过并新增 `docs/reports/acceptance-performance-T15.6.md`：常规接口 P95 实测 4.7～16.1ms（≤300ms），万级默认列表 37.3ms / 组合筛选+模糊搜索+大小排序 39.8ms / 文件名 35.8ms / 大小 36.3ms / 上传者+时间 11.0ms / 游标深页 50 页 13.7ms（≤500ms），B 轮 80 并发 246.7ms、连接数峰值 20=池上限；EXPLAIN 六类查询全走索引无全表扫描与 filesort；200ms 阈值顺序负载 0 条慢查询、1ms 阈值可捕获 `db.slow_query`（不含 params/密码哈希）；R1～R7 结论收口为 R1 接受直接删除不可恢复、R2 保留操作日志、R3 默认 2GB/5MB/并发4/24h 均可配置、R4「Arkiv 资源管理系统」简洁中文、R5 推荐技术组合、R6 用户已确认本机 MySQL 无 Docker/容器/无 SQLite、R7 秒传保留可关闭（R1～R5、R7 按需求 §10 建议结论采纳）；输出 `docs/v1.0_验收与定稿.md`（§8 验收 15 条全部通过 + 证据链接 + 范围边界 + 版本记录），项目 128/128 全部完成，进入用户验收；`npm run check:consistency` 异常 0。

---

## 增量需求（v1.1 · 2026-12-29 用户验收期间新增）

- [x] **T-16.1 超管删除子管理员（含强制删除确认）** · 映射 `FR-05 / P06 / §8.3 / §11 v1.1` · 依赖 `T-3.7, T-11.1` · 规模 M
  - 超管可删除子管理员，子管理员无此权限；目标名下有资源或未完成上传任务时须提示数量并由超管二次确认强制删除。
  - ✅ 完成标准：权限矩阵、空账号删除、强制删除清理与历史日志保留、前端二次确认均实测通过。
  - 📌 实现（2026-12-29）：新增 `DELETE /api/admin/users/:id`（`@SuperAdminOnly`，`?force=true`），目标有资源/任务时未带 force 返回 `409` + `{requiresForce,resourceCount,uploadTaskCount}`；强制删除清理会话/资源与物理文件（秒传引用计数保留共享文件）/上传任务与临时目录，事务内将历史 `audit_logs.user_id` 置空保留 `actor` 并物理删除账号，写 `USER_DELETE` 操作日志；不能删自己或超管（`400/403`）。前端账号管理页新增危险「删除」按钮与两段确认（含数量提示），操作日志新增中文文案。新增/更新探针：`probe-admin-users`（空账号删除、409 提示、强制清理、同名重建、权限边界）、`probe-web-account-management`（删除与强制删除 UI 流程）、`probe-route-auth-matrix`（26 路由）、`authz.test.ts`；三包 typecheck/lint/build 与一致性巡检通过。记录见 `docs/handoff/records/T-16.1.md`。

### 部署前置增量（2027-01-02）

- [x] **T-17.1 反向代理真实客户端 IP 与登录限流** · 映射 `部署文档 §8.1 / FR-61 / T-12.2` · 依赖 `T-2.7, T-12.2` · 规模 S
  - 反向代理环境下审计日志与未登录限流使用真实客户端 IP；直连伪造 `X-Forwarded-For` 不生效；默认关闭受信代理解析。
  - ✅ 完成标准：纯函数/集成测试通过；生产 Nginx 反代下审计 IP 为真实来源且伪造头不生效。
  - 📌 实现（2027-01-02）：新增 `TRUSTED_PROXY_IPS`（默认空，仅当 TCP 直连地址命中受信代理列表时从右向左解析 `X-Forwarded-For` 取第一个非受信地址，空值/畸形/全受信降级直连地址）；`request-ip.ts` 提供 `normalizeIp`/`resolveClientIp`，统一接入登录/改密/登出/下载/删除/直传/合并/账号管理审计及未登录限流；新增 `apps/server/test/client-ip.test.ts` 3 用例；`npm test` 全绿；生产部署实测伪造 XFF 不污染审计 IP、真实来源记录正确。记录见 `docs/handoff/records/T-17.1.md`。

---

# 附录

## 附录 A · 需求编号 → 任务号对照表（本版范围全覆盖）

| 需求编号 | 对应任务 |
| --- | --- |
| FR-01 登录、失败不泄露账号 | T-3.2, T-3.8 |
| FR-02 会话维持、未登录跳转 | T-2.3, T-2.4, T-3.4, T-0.5 |
| FR-03 登出、闲置超时 | T-3.3 |
| FR-04 密码哈希、首次登录改密 | T-3.1, T-1.7, T-3.5 |
| FR-05 超管管理子管理员 | T-3.7, T-3.8 |
| FR-06 修改自己密码 | T-3.6 |
| FR-10 格式白名单 | T-4.1, T-2.9 |
| FR-11 点选 + 拖拽、多文件 | T-4.6 |
| FR-12 上限 2GB、阈值分流 | T-4.2, T-1.1 |
| FR-13 进度/状态/重试/提示 | T-4.7, T-6.6, T-13.9 |
| FR-14 三重校验、重命名、防穿越 | T-2.9, T-4.3, T-13.3 |
| FR-15 备注与元信息 | T-4.4, T-4.8 |
| FR-16 同名共存、内部名唯一 | T-4.4 |
| **FR-17 分片上传与断点续传** | **T-5.1～T-5.10, T-6.1～T-6.9, T-7.1～T-7.11, T-15.3** |
| FR-18 秒传/去重 | T-4.5, T-7.10, T-14.6 |
| FR-20 列表视图 + 分页 | T-8.1, T-8.2, T-8.6 |
| FR-21 筛选 | T-8.3 |
| FR-22 模糊搜索 | T-8.4 |
| FR-23 排序 | T-8.5 |
| FR-24 多选批量删除 | T-8.7, T-11.3 |
| FR-30 PDF 预览 | T-9.3 |
| FR-31 图片预览 | T-9.4 |
| FR-32 视频预览 + Range | T-9.5, T-10.2 |
| FR-34 Office 仅下载、预留转换器 | T-9.9, T-9.7 |
| FR-35 文本预览 | T-9.6 |
| FR-36 不支持预览的提示 | T-9.2, T-9.7 |
| FR-38 预览页下载入口 | T-9.1, T-9.8 |
| FR-40 下载源文件原样 | T-10.1, T-14.4 |
| FR-41 下载鉴权、禁静态 URL | T-10.1, T-10.5, T-9.1, T-0.8 |
| FR-43 下载写日志 | T-10.4 |
| FR-44 流式 + Range | T-10.2, T-10.3 |
| FR-50 二次确认、不可恢复 | T-11.4 |
| FR-54 删除权限 | T-11.1, T-11.5 |
| FR-55 批量删除 | T-11.3 |
| FR-56 一致性清理 | T-4.9, T-11.2, T-14.5 |
| FR-60 操作日志记录范围 | T-12.1（及 T-3.2/4.8/10.4/11.6 埋点） |
| FR-61 日志字段 | T-12.2 |
| FR-62 超管筛选查看、只读 | T-12.3, T-12.4 |
| FR-63 结构化应用日志分离 | T-2.2, T-12.5 |
| FR-70 配置化 + 启动校验 | T-1.1, T-1.2, T-1.3, T-15.1 |
| FR-80 初始化任务 | T-5.2, T-6.3 |
| FR-81 分片上传 | T-5.5, T-5.6, T-6.2, T-6.4 |
| FR-82 续传查询 | T-5.2, T-5.3, T-6.9 |
| FR-83 合并 | T-5.7, T-5.8, T-6.8 |
| FR-85 秒传判定 | T-7.10, T-6.3 |
| FR-86 前端体验 | T-6.4～T-6.8 |
| §5.3 全部异常场景（11 行） | T-7.1～T-7.11，其中第 2 行由 T-6.9 承担 |
| §5.4 服务端实现约束 | T-5.4～T-5.10, T-13.7 |
| §5.5 五个接口边界 | T-5.2, T-5.3, T-5.5, T-5.7, T-5.9 |
| §5.6 验收要点 | T-15.3 |
| §6.1 MySQL/本地运行方式/索引/分页/事务/迁移 | T-0.4（本机直接安装、不用 Docker/容器）, T-1.4～T-1.8, T-8.2, T-5.8 |
| §6.2 安全底线 | T-2.4～T-2.9, T-13.1～T-13.5 |
| §6.3 性能目标 | T-8.8, T-9.10, T-13.6, T-13.7 |
| §6.4 可靠性与工程质量 | T-0.1, T-0.3, T-2.1, T-2.2, T-14.1～T-14.7 |
| §6.5 预埋约束 | T-13.8（并分散于 T-1.3/T-2.3/T-2.8/T-15.1） |
| §6.6 兼容性 | T-0.5, T-4.7, T-8.6, T-13.9 |
| §7 技术选型 | 阶段 0 全部任务 |

## 附录 B · §8 验收 15 条 → 任务号

| # | 验收项 | 主要任务 |
| --- | --- | --- |
| 1 | 本机直接安装的 MySQL（不用 Docker/容器）下即可完整演示主链路 | T-0.4, T-15.1, T-15.2 |
| 2 | 超管/子管理员登录、未登录拦截 | T-3.2, T-2.4, T-15.2 |
| 3 | 超管创建停用子管理员、重置密码 | T-3.7, T-15.2 |
| 4 | 常见格式可传、非法格式/超限被拒 | T-4.1, T-4.2, T-4.7, T-15.2 |
| 5 | 多文件进度、失败重试、列表可见 | T-4.6～T-4.8, T-8.6, T-15.2 |
| 6 | **2GB 分片上传、下载字节一致** | T-5.7, T-10.1, T-14.4, T-15.3 |
| 7 | **中断后续传不重传已完成部分** | T-6.9, T-7.1, T-15.3 |
| 8 | **单片重试、取消/过期无残留、内存稳定** | T-6.5, T-7.6, T-7.7, T-13.7, T-15.3 |
| 9 | PDF/图片/MP4 预览 | T-9.3～T-9.5, T-15.4 |
| 10 | 不支持格式提示 + 大文件流式 Range 下载 | T-9.7, T-10.2, T-15.4 |
| 11 | 删除二次确认、越权被拒、磁盘清理 | T-11.1, T-11.2, T-11.4, T-15.4 |
| 12 | 操作日志可查、应用日志可定位异常 | T-12.3, T-12.4, T-2.2, T-15.4 |
| 13 | 静态 URL 不可绕过、越权任务被拒 | T-10.5, T-7.8, T-13.1, T-15.5 |
| 14 | 配置改动即生效 | T-1.3, T-15.1, T-15.5 |
| 15 | P95 ≤ 300ms、万级列表/搜索 ≤ 500ms | T-8.8, T-13.6, T-15.6 |

## 附录 C · 5 张表字段草案（供 T-1.4 直接开工）

| 表 | 建议字段 |
| --- | --- |
| `users` | id, username(唯一), password_hash, role(SUPER_ADMIN/SUB_ADMIN), status(ACTIVE/DISABLED), must_change_password, created_at, updated_at, last_login_at |
| `resources` | id, original_name, stored_name, relative_path, size, mime, extension, file_key(唯一), content_hash, remark, uploader_id, group_id(预留, null), created_at, deleted_at 不用（本版直接删除） |
| `audit_logs` | id, created_at, user_id(可空，T-3.2 迁移), actor(可选，未知账号尝试名), action, resource_name, ip, result(SUCCESS/FAIL), detail(可选) |
| `upload_tasks` | id(upload_id), uploader_id, file_key, original_name, size, mime, chunk_size, total_chunks, content_hash(整体摘要), relative_target_path, temp_dir, status, lock_at/expires_at, remark, created_at, updated_at；唯一 `(uploader_id, file_key)` |
| `upload_chunks` | id, upload_id, chunk_index, size, hash, relative_path, created_at；唯一 `(upload_id, chunk_index)` |

> `resources` 与上传任务状态都落 MySQL；数据库只存**相对路径**（§6.5）。秒传引用同一物理文件时，需额外明确引用计数或「仅当无其他 resources 引用才删物理文件」策略（T-7.10 / T-11.2）。

## 附录 D · 接口清单建议（供阶段 5、8～12 复用）

| 分组 | 接口（逻辑名） | 任务 |
| --- | --- | --- |
| 认证 | `POST /auth/login`、`POST /auth/logout`、`GET /auth/me`、`POST /auth/change-password` | T-3.2～T-3.6 |
| 账号 | `GET/POST /admin/users`、`PATCH /admin/users/:id/status`、`POST /admin/users/:id/reset-password` | T-3.7 |
| 直传 | `GET /uploads/config`（配置化白名单与上传约束下发）、`POST /uploads/direct`（流式 multipart，携带 remark） | T-4.1, T-4.3 |
| 分片 | `POST /uploads/init`、`POST /uploads/:upload_id/chunks`、`GET /uploads/:upload_id/progress`、`POST /uploads/:upload_id/merge`、`POST /uploads/:upload_id/cancel` | T-5.2～T-5.9 |
| 资源 | `GET /resources`（分页/筛选/搜索/排序）、`GET /resources/:id` | T-8.1～T-8.5 |
| 预览/读取 | `GET /resources/:id/content`（鉴权 + Range + 按需）、`GET /resources/:id/preview-meta` | T-9.1, T-10.1, T-10.2 |
| 下载 | `GET /resources/:id/download`（原文件名 + 流式 + Range） | T-10.1, T-10.2 |
| 删除 | `DELETE /resources/:id`、`POST /resources/batch-delete` | T-11.1, T-11.3 |
| 日志 | `GET /admin/audit-logs`（超管、筛选、分页、只读） | T-12.3 |
| 运维 | `GET /health` | T-0.6 |

> 具体路径不约束框架，但**所有接口必须过 T-2.4 认证守卫与 T-2.5 归属校验**。

## 附录 E · 配置项清单（T-1.1 核对用）

服务端口｜存储根路径｜分片临时目录｜MySQL 连接（host/port/db/user/password；本机直接安装实例，默认 `127.0.0.1:3306`）｜连接池大小｜格式白名单｜单文件大小上限 2GB｜分片触发阈值 20MB｜分片大小 5MB（1～20MB）｜分片并发数 4｜单片重试次数 3｜任务过期时间 24h｜会话闲置时长 8h｜限流阈值（登录/上传/分片）｜请求体大小限制｜初始超管账号与初始密码｜秒传开关｜日志级别｜密码哈希成本参数。

## 附录 F · 明确不做（本版防范围蔓延）

回收站与恢复、Office 在线预览（仅预留接口）、视频转码、分组/部门隔离（仅预留 `group_id`）、目录层级、标签体系、版本管理与覆盖更新、批量打包 zip 下载、缩略图、外链分享与免登录访问、水印、验证码/2FA/IP 白名单、病毒扫描、按人配额、全文检索/OCR、移动端适配、多租户、在线协同编辑与审批流、容器编排与多机部署；以及 §9 全部部署阶段事项：HTTPS/反向代理/域名、登录失败限制/验证码、限流阈值调优、备份、容量与磁盘监控、日志留存、对象存储替换、初始数据准备、**公网主机上**的 MySQL 运行与备份方式；**不使用 Docker / 容器 / 镜像**（本地 MySQL 直接本机安装，仓库不提供 Dockerfile、compose 或容器启动脚本）；**不做 SQLite 兜底**。

## 附录 G · 待确认项与阻塞关系（均不阻塞开工）

| # | 问题 | 建议默认值 | 影响任务 |
| --- | --- | --- | --- |
| R1 | 直接删除不可恢复是否接受 | 接受 | T-11.x |
| R2 | 操作日志保留吗 | 保留 | T-12.x |
| R3 | 2GB / 5MB / 并发 4 / 24h 是否合适 | 按默认值、均可配置 | T-1.1, T-5.x, T-6.x |
| R4 | 系统名称 / 界面风格 | 「Arkiv 资源管理系统」、简洁中文 | T-0.5, T-13.9 |
| R5 | §7 选型是否认可 | NestJS + React + Vite + AntD + Prisma | 阶段 0（越早定越好） |
| R6 | ✅ 本地 MySQL 直接本机安装、不使用 Docker / 容器、无 SQLite 兜底 | 用户已确认，按此执行 | T-0.4 |
| R7 | 秒传是否保留 | 保留，可配置关闭 | T-7.10 |

---

## 任务总数与进度记录

- 任务总数：**128 个**（阶段 0～15），其中**分片相关（阶段 5 的 10 个 + 阶段 6 的 9 个 + 阶段 7 的 11 个 + T-15.3 验收）共 31 个**，对应本版重点 §5；另有用户验收期间新增的 v1.1 增量任务 **T-16.1**（超管删除子管理员）与部署前置增量 **T-17.1**（反向代理真实 IP 与登录限流），均已完成，不计入 128 个基线任务。
- 建议每完成一个任务点，在下方追加一行简短进度记录（任务号 + 完成日期 + 关键结论/遗留问题），便于跨会话续做：

| 任务号 | 完成日期 | 关键结论 / 遗留问题 |
| --- | --- | --- |
| T-0.1（部分） | 2026-12-26 | 代码目录骨架已初始化（apps/server、apps/web、packages/shared、prisma、scripts、config，25 个 .gitkeep）；**未写源码、未勾选任务**，剩余：工程配置/依赖落地后验证分层调用方向 |
| T-0.1 | 2026-12-26 | 新增 `scripts/check-layering.mjs` 分层静态检查并正反例验证通过；建立 `docs/handoff/` 按功能点交接体系；同步 AGENTS/README/TODO。遗留：阶段 0 配置依赖落地后复跑分层检查（T-0.3） |
| T-0.2 | 2026-12-26 | Node 22 + npm workspaces + 锁文件 + 根脚本 + 零依赖 dev.mjs；`npm install`/`npm run dev`/`npm run verify` 实测通过。子包占位脚本按任务号逐步替换 |
| T-0.3 | 2026-12-26 | TS strict + 路径别名 + ESLint 9 flat + Prettier 落地，`npm run verify` 全绿并做反向探针；子包 typecheck/lint 与 shared build 已由占位换成真实命令。遗留：应用源码仍是三处占位 `.ts` |
| T-0.4（部分） | 2026-12-26 | 本机 MySQL 8.0.45 服务确认；`.env.example`、`scripts/check-db.mjs`、`check:db`、README 建库步骤落地，脚本三条失败路径实测通过，`npm run verify` 全绿。**未勾选**：缺管理员凭据，建库与「连接成功」实测待用户补凭据后完成 |
| T-0.5 | 2026-12-26 | 前端骨架落地（Vite/React/AntD/路由/Layout/中文 locale/统一请求封装），dev 服务与构建实测通过，401 跳转四条路径通过。遗留：Layout 用户名/登出与前路由守卫待 T-3.4；dev proxy 待 T-0.7；Vite 构建提示单 chunk >500kB（骨架期可接受） |
| T-0.6 | 2026-12-26 | NestJS 骨架 + 全局挂载点 + 优雅关闭 + `/health` 落地，`npm run dev` 实测一键起前后端。**依赖偏差**：T-0.4 凭据挂起期间先行实现，`/health` 现返回 `db: down`，凭据到位后需复验 `db: up` |
| T-0.7 | 2026-12-26 | `@arkiv/shared` 共享阈值/白名单/错误码/DTO + 双端构建解析 + Vite `/api`、`/health` proxy + Layout 健康状态展示；构建、校验、代理与渲染探针全通过 |
| T-0.8 | 2026-12-26 | 忽略规则与敏感信息规范落地：`check:sensitive` 纳入 `verify`，`.env`/存储/日志/残片不入库，静态 URL 猜测实测 404，阶段 0 全部可验任务完成 |
| T-1.1 | 2026-12-26 | `config/default.yaml` + 类型化 `config-loader` + `.env.example` 全量覆盖（30 键），主程序/探测/检查脚本统一读配置；默认与覆盖探针通过。范围校验待 T-1.2，只读服务待 T-1.3 |
| T-1.2 | 2026-12-26 | zod 4 配置 schema + 启动阶段一次性校验（含 6 类交叉约束），14 组正反例与非法启动探针通过；`CHANGE_ME` 占位密码暂为告警不阻断本地启动 |
| T-1.3 | 2026-12-26 | 全局 `ConfigModule` + 深度冻结只读 `AppConfigService`，`DatabaseProbe` 改为注入配置服务；覆盖重启与只读探针通过 |
| T-1.4 | 2026-12-26 | `prisma/schema.prisma` 5 表 + 4 枚举落地，`prisma validate` / `prisma generate` 与 `verify` 全绿。**依赖偏差**：当时 T-0.4 凭据未到位，实库迁移与 `SHOW INDEX` 待补 |
| T-0.4（收尾） | 2026-12-26 | 凭据到位后建 `arkiv` 库与账号，`npm run check:db` 实测连接成功，`/health` 返回 `db: up`；解除 T-0.4 挂起与 T-0.6 依赖偏差 |
| T-1.5 | 2026-12-26 | 初始 DDL 应用到本机库，`npm run check:indexes` 逐条核对 10 个索引与并发唯一约束探针全通过；迁移文件与回滚留给 T-1.6 |
| T-1.6 | 2026-12-26 | 迁移入库 + deploy/status/rollback/reset 脚本化；重复迁移幂等、回滚后重建与索引校验全通过 |
| T-1.7 | 2026-12-26 | `seed.ts` 落地首个超管（bcrypt `$2b$12$` + `must_change_password=true`），幂等与失败路径实测通过。**依赖偏差**：T-3.1 未做，bcrypt 算法/成本与后续 T-3.1 保持一致 |
| T-1.8 | 2026-12-26 | `DatabaseService` + `TransactionRunner` 落地，连接池/慢查询/事务原子性探针通过；`check:layers` 增补禁止 `new PrismaClient`；阶段 1 完成 |
| T-2.1 | 2026-12-26 | 共享业务错误码扩展 + `AppError` + `ok()` + 全局异常过滤器（含 Prisma 错误映射与日志/响应分离）；8 类异常端到端探针全通过 |
| T-2.2 | 2026-12-26 | pino 结构化应用日志 + requestId 贯穿 + 脱敏 + 慢请求/慢查询 + upload_id 链路追踪；`APP_FILTER` 注入化，`DatabaseService` 慢查询接入 pino |
| T-2.3 | 2026-12-26 | 新增 `sessions` 表与迁移；`SessionService` 落 MySQL、只存令牌哈希、滑动续期、重启有效与过期清理全通过 |
| T-2.4 | 2026-12-26 | `SESSION_SECRET` 必填校验 + HMAC 签名 cookie + Express 应用级认证中间件 + 全局 `AuthGuard`；未登录/篡改/撤销全链路 401 实测通过 |
| T-2.5 | 2026-12-26 | `RolesGuard` + `@Roles`/`@SuperAdminOnly` + `@CurrentSession` + 归属校验工具落地；P04/P05 与上传任务发起人严格校验端到端通过 |
| T-2.6 | 2026-12-26 | 同源 + 双重提交 CSRF、安全响应头、JSON/表单限额与流式上传豁免；前端 DOMPurify 消毒与自动 CSRF 刷新探针通过 |
| T-2.7 | 2026-12-26 | 登录/上传/分片三维限流与 `Retry-After`，用户/IP 隔离与两组阈值配置生效探针通过 |
| T-2.8 | 2026-12-26 | `StorageAdapter` + `LocalStorageAdapter` + 防穿越路径解析 + 双目录 DI；读写流/Range/8 类非法路径/分层正反例全通过 |
| T-2.9 | 2026-12-26 | `FileSafetyService` 三重校验（白名单/MIME/magic number）+ UUID 存储名 + 禁脚本落盘；阶段 2 完成 |
| T-3.1 | 2026-12-26 | `PasswordService` 统一 bcrypt 哈希/强度策略/初始密码生成，seed 复用；配置覆盖与日志脱敏实测通过 |
| T-3.2 | 2026-12-27 | `POST /api/auth/login` + `AuditService` + `audit_logs` 可空 user_id/actor 迁移；Dummy 哈希消除耗时侧信道，三类失败响应体逐字节一致（耗时比值 1.00）；CSRF、429、cookie 与操作日志探针全通过；修复请求日志误记 500 |
| T-3.3 | 2026-12-27 | `POST /api/auth/logout` 立即撤销 MySQL 会话并清 cookie、写 LOGOUT 操作日志；`SESSION_IDLE_HOURS=0.01` 复现 36s 闲置自动失效；`scripts/probe-logout.mjs --idle` 全绿 |
| T-3.4 | 2026-12-27 | `GET /api/auth/me` + 前端 `AuthContext`/`RequireAuth`/Layout 用户名与登出入口；修复 401 重复跳转循环；后端 `/auth/me` 与前端 jsdom 渲染探针全通过 |
| T-3.5 | 2026-12-27 | `ChangePasswordNotice` 持续可见改密引导 + `/change-password` 路由；明确按 🔶 默认不强制阻断；seed 标记与提示/清标记联动探针全绿 |
| T-3.6 | 2026-12-27 | `POST /api/auth/change-password` + 事务内清改密标记/撤销其他会话（保留当前）+ 前端三字段表单与 Modal 二次确认；前后端探针全绿，T-3.5 端到端联动闭环 |
| T-3.7 | 2026-12-27 | `modules/users/` 四个超管子管理员接口 + 初始密码生成/改密标记/会话撤销/操作日志；越权 403 与停用即失效等 16 项探针全绿 |
| T-3.8 | 2026-12-27 | 登录页与子管理员管理页全流程界面；修复 401 错误提示覆盖与登录跳转竞态；前端 9 项交互探针全绿，阶段 3 完成 |
| T-4.1 | 2026-12-27 | `GET /api/uploads/config` 下发配置白名单与共享生成的 accept/提示；配置 schema 交叉校验映射完整性；前后端同源与配置增减双探针全绿，阶段 4 开始 |
| T-4.2 | 2026-12-27 | 共享 `resolveUploadStrategy` + 服务端 `UploadConfigService.resolveStrategy` + 前端 `useUploadConfig().decide` 统一判定；19MB/20MB 直传、21MB/2GB 分片、2GB+1 拒收并提示上限；覆盖配置前后端逐项一致 |
| T-4.3 | 2026-12-27 | `POST /api/uploads/direct` busboy 流式解析 + 边收边算 SHA-256 + `.part` 临时文件 + 三重校验后 `StorageAdapter.rename` 原子落盘；修复中文文件名乱码与 remark 竞态；20MB 内存与中断清理探针全绿 |
| T-4.4 | 2026-12-27 | `FileIdentityService` + `ResourcesService` 落库 `resources` 完整元信息；`file_key` 共享算法固化；同名共存、唯一存储名、冲突清理全绿；统一探针外键清理顺序并清理历史 __probe_ 遗留 |
| T-4.5 | 2026-12-27 | 前端 Web Crypto `computeIdentityForFile` 与服务端 `FileIdentityService` 逐字一致；`INSTANT_UPLOAD_ENABLED` 秒传开关与本人归属隔离；8 项前后端一致性探针全绿 |
| T-4.6 | 2026-12-27 | `UploadPanel` 自研点选+拖拽多文件队列、备注入口、并发 4 直传与 T-4.2 分流；修复 `client.ts` FormData 误设 JSON Content-Type；真实后端 15 项端到端探针全绿 |
| T-4.7 | 2026-12-27 | 直传改用 XHR 获取真实上传进度；`upload-errors.ts` 按错误码生成可操作中文提示；`FileSafetyService` 补充 MIME/伪装格式建议；仅可恢复失败显示「重试」；14 项专项探针全绿 |
| T-4.8 | 2026-12-27 | 直传完成写 `UPLOAD_COMPLETE` 操作日志（含「上传完成」详情）；`ResourcesPage` 最近上传列表随 `onUploaded` 自动刷新并展示备注；18 项端到端探针全绿 |
| T-4.9 | 2026-12-27 | 直传链路全程兜底清理（`.part`→最终名异常删最终文件、落库/审计异常删已落盘文件）；清理失败记 `upload.cleanup_failed` 结构化日志；13 项落库失败模拟探针全绿，阶段 4 完成 |
| T-5.1 | 2026-12-27 | `upload-task-state.ts` 固化 6 状态图与 10/26 合法非法流转、合并锁与过期时刻约定、`<upload_id>/<index>` 分片命名和路径参数防护；同步 Prisma/MySQL 枚举为 `INIT/COMPLETED` 并补可回滚迁移；状态机探针全绿 |
| T-5.2 | 2026-12-27 | `POST /api/uploads/init` 落地 FR-80 初始化/续传与秒传判定；幂等、磁盘核对、过期回收、归属隔离与空间不足拦截全通过；状态常量上移共享包，`StorageAdapter` 补 `removeDir` 并修复 `freeSpace` 首启 ENOENT；41 项端到端探针全绿 |
| T-5.3 | 2026-12-27 | `GET /api/uploads/:upload_id/progress` 落地 FR-82 进度查询；抽出 `UploadTaskChunkSync` 统一磁盘核对，越权/不存在统一 403 不泄露存在性；11 项端到端探针全绿 |
| T-5.4 | 2026-12-27 | `UploadTempPaths` 统一临时/最终路径与 IO 入口，拒绝 13 类客户端路径字段与篡改登记路径；45 项路径与端到端探针全绿 |
| T-5.5 | 2026-12-27 | `POST /api/uploads/:upload_id/chunks` 流式接收分片并边收边算摘要；幂等、越界/摘要/大小/归属/状态校验与失败清理全通过；28 项探针全绿，5MB 分片 RSS 增长 6.4 MB |
| T-5.6 | 2026-12-27 | `.part-<uuid>` 原子提交 + `TransactionRunner` 事务化状态推进与分片登记；并发 4 片压测 100 片 DB/磁盘三者一致，写盘中断与登记事务失败均回滚清理；18 项探针全绿 |
| T-5.7 | 2026-12-27 | `POST /api/uploads/:upload_id/merge` 落地 FR-83 状态锁与按序流式拼接；缺失索引精确返回、并发仅一次生效、失败删半截文件并回退 UPLOADING；2GB 真实合并 RSS 峰值增长 2.8 MB（<100MB）；41 项探针全绿 |
| T-5.8 | 2026-12-27 | 合并校验（整体摘要 + `file_key` 重算比对，`upload_tasks` 增 `last_modified` 可回滚迁移）、单事务写 `resources`/删 `upload_chunks`/置 `COMPLETED` 清锁、临时目录清理与 `UPLOAD_COMPLETE` 审计；54 项探针全绿，2GB RSS 增长 34.3 MB |
| T-5.9 | 2026-12-27 | `POST /api/uploads/:upload_id/cancel` 落地取消接口；MERGING 明确拒绝 1010、事务删任务级联删分片登记、临时目录清理与失败日志；27 项探针全绿；阶段 5 后端 9/10，仅剩 T-5.10 横切收尾 |
| T-5.10 | 2026-12-27 | 5 个分片接口统一鉴权/归属/限流/结构化日志；`AsyncLocalStorage` 透传 `requestId`、按 `uploadId` 绑定并输出 `upload.task_slow`/`upload.task_exception`；横切探针 34 项全绿，全量 28 个探针与 `npm run verify` 全绿；`migrate:rollback` 增 `--to` 定向回滚修复 T-5.1 探针；**阶段 5 完成（52 / 128）** |
| T-6.1 | 2026-12-27 | `@arkiv/shared` 流式增量 SHA-256 + Web Worker 分块读文件计算 `file_key`，主线程降级与取消、队列「正在识别文件」进度；2GB 工作线程 RSS 增长 11.0 MB、主线程 360 次定时回调，前后端摘要与刷新续传命中一致；21 项探针与前端回归全绿 |
| T-6.2 | 2026-12-27 | `chunk-plan` + Worker `chunkHashes` 逐片 `Blob.slice` 摘要与主线程降级/取消；2GB/5MB=410 片末片 3MB，前端算出的 `chunkHashes` 通过服务端初始化、5 片上传与合并整体摘要校验；29 项探针与前端回归全绿 |
| T-6.3 | 2026-12-27 | `api/chunk-upload.ts` 封装 `POST /api/uploads/init` 与 `pendingChunkIndexes`；UploadPanel 处理新任务/续传/秒传三类响应并显示「续传就绪」与待传片数；13 项探针与前端回归全绿 |
| T-6.4 | 2026-12-27 | `uploadChunk` + `runChunkPool` 并发池（按 `chunkConcurrency`、失败回队、取消中止）；按已成功分片字节计算进度；真实后端并发 4 峰值 4、并发 1 串行；探针与前端回归全绿 |
| T-6.5 | 2026-12-27 | `/api/uploads/config` 下发 `chunkRetryTimes`；`runChunkPool` 指数退避自动重试；单片 500 重试成功且其他片不受影响、超次失败手动「重试」仅补传失败片、断网暂停/恢复不重传已落库分片（含暂停锁修复竞态）；21 项探针与前端回归全绿 |
| T-6.6 | 2026-12-27 | `upload-progress` 滑动窗口速度与剩余时间；按已成功分片字节显示百分比/已传总量/速度/剩余时间，修正续传就绪百分比；暂停清空采样不虚涨、续传从已有比例继续；14 项探针连续三次全绿与前端回归全绿 |
| T-6.7 | 2026-12-27 | `cancelChunkUpload` + 手动暂停/继续/取消（取消二次确认）；区分手动与断网暂停；修复识别/摘要/初始化阶段一次性标记消除重复初始化覆盖 `uploading` 的竞态；12 项探针连续五次全绿与前端回归全绿 |
| T-6.8 | 2026-12-27 | `ApiError.details` 透传业务明细 + `mergeChunkUpload` / `missingChunkIndexesOf`；全部分片确认后自动触发合并，成功展示资源信息并回调 `onUploaded`；`CHUNK_MISSING` 自动补传缺失索引并重合并（最多 3 轮），其他合并失败可重试且不重传分片；20 项探针与前端全量回归全绿 |
| T-6.9 | 2026-12-27 | `resume_confirm` 状态 + `formatExpiryTime`；命中未完成任务先提示已上传百分比与过期时间，确认后仅补传剩余分片；「放弃并取消」二次确认后调后端取消接口并清前端队列；15 项探针与前端全量回归全绿；**阶段 6 完成（61 / 128）** |
| T-7.1 | 2026-12-27 | 断网、代理断连、请求超时三类中断端到端探针；已成功分片保留，恢复后仅补传/重试失败或在途分片（请求数 ≈ 总片数 + 重试次数），合并落库、摘要一致、无脏记录与临时分片残留；19 项探针连续两次全绿 |
| T-7.2 | 2026-12-27 | 并发 5 次初始化与上传 2 片后再次并发 5 次初始化探针；全部返回同一 upload_id、过期时间与已上传索引 [0,2]，DB 仅一条任务、临时目录仅一个；9 项探针连续两次全绿 |
| T-7.3 | 2026-12-27 | 磁盘分片与 DB 登记缺失的合并探针：返回 1005 与精确升序索引、不落库不留半截文件且任务保持 UPLOADING；仅补传缺失索引后合并成功、字节一致；10 项探针与 T-6.8 回归全绿 |
| T-7.4 | 2026-12-27 | 摘要不符/索引越界/大小异常三类畸形请求探针；修复两处服务端缺口：已上传索引摘要不符时不再删除原分片、超长分片排空请求体不销毁连接（避免 keep-alive 复用 ECONNRESET）；13 项探针与相关回归全绿 |
| T-7.5 | 2026-12-27 | 新增启动恢复服务：残留 `MERGING` 任务重启时清理半截最终文件并回退 `UPLOADING`（已有资源则收敛 `COMPLETED`）；合并接口对已完成任务幂等返回同一资源（摘要不一致返回 1010 且不重复审计）；19 项探针（确定性残留 + 300MB 真实合并中途 kill -9 + 幂等）与合并回归全绿 |
| T-7.6 | 2026-12-27 | 补强 `probe-upload-cancel.mjs`：修正原「合并接口拒绝」断言实际调用取消接口的问题，改为真实调用进度/合并/分片接口均返回 403，且再次请求不重建临时目录或分片；取消后任务与分片登记删除、临时目录为空、不产生资源；25 项探针全绿 |
| T-7.7 | 2026-12-27 | 新增 `UploadExpireSweepService`：启动清理 + 可配置间隔定时巡检，过期 `INIT/UPLOADING` 事务收敛 `EXPIRED`、清理临时目录后删记录，回收孤儿临时目录，全程结构化日志，进行中 `MERGING` 不误删；新增 `UPLOAD_EXPIRE_SWEEP_INTERVAL_MINUTES` 并可调小 TTL；13 项探针（启动清理/定时回收/未过期保护）连续两次全绿与相关回归全绿 |
| T-7.8 | 2026-12-27 | 新增 `probe-task-ownership.mjs`：B（子管理员）与 C（超管）对 A 的 `upload_id` 调进度/分片/合并/取消均 403，且与不存在任务响应体一致不泄露存在性；B 同 fileKey 初始化只得独立新任务；越权无任何 DB/磁盘副作用；A 正常补传合并成功；24 项探针连续两次全绿与相关回归全绿 |
| T-7.9 | 2026-12-27 | 新增 `disk-error.ts` 将 ENOSPC/EDQUOT 统一映射 1007/507 中文提示；初始化建目录/建任务与分片写入阶段磁盘满均清理临时目录、`.part`、已提交分片并回滚登记，记 `upload.disk_full`；新增 `probe-disk-space.mjs` 以存储适配器故障注入模拟限额目录，18 项探针连续两次全绿与相关回归全绿 |
| T-7.10 | 2026-12-27 | `file_key` 唯一约束改为 `(uploader_id, file_key)` 唯一 + 普通索引（可回滚迁移 + `check:indexes`）；`ResourcesService.resolveInstantUpload` 判定物理文件存在的正常资源：本人复用、他人新建独立元数据行共享同一物理文件；秒传命中清理本次落盘文件；新增 `removeResourceById` 引用计数删除（无引用才删物理文件）；`INSTANT_UPLOAD_ENABLED` 可关闭；新增 `probe-instant-upload.mjs` 29 项全绿与 `probe-upload-init`/`probe-file-identity`/`probe-resources-meta`/`probe-upload-merge`/`probe-disk-space` 等回归全绿；列表/下载 HTTP 验收留待 T-8.1/T-10.1 |
| T-7.11 | 2026-12-27 | 新增只读巡检 `scripts/check-consistency.mjs`（`npm run check:consistency`，核对资源记录/最终文件/临时分片/在途 .part，异常退出码 1，实测检出并清理 25 项历史探针遗留后默认目录为 0 异常）；新增 `probe-no-dirty-data.mjs` 24 项全绿（直传中断、分片中断、合并崩溃恢复、取消清理各阶段巡检干净，未合并前不写 `resources`）；AGENTS/README 同步阶段 7 完成；**阶段 7 完成（72 / 128）** |
| T-8.1 | 2026-12-28 | 共享 DTO 新增 `ResourceListItem / ResourceListQuery / ResourceListResult`；新增 `apps/server/src/modules/resources/`（`GET /api/resources`，稳定排序 `createdAt DESC, id DESC`、基础分页、按角色与归属计算 `actions`，不泄露存储路径/摘要）；新增 `probe-resources-list.mjs` 20 项全绿与 `npm run verify`、`check:consistency` 全绿 |
| T-8.2 | 2026-12-28 | 新增 `resources_created_at_id_idx` 复合索引迁移与 `check-indexes` 期望；列表服务支持 base64url 键集游标（`nextCursor / hasMore / total`）并兼容 `page/pageSize`；新增 `probe-resources-pagination.mjs` 13 项全绿（10050 条数据、EXPLAIN 无 filesort、第 1000 页 P95 9.9ms 与首页 11.0ms 同量级、1005 页全覆盖） |
| T-8.3 | 2026-12-28 | 新增 `category / uploaderId / from / to` 参数化组合筛选与 `GET /api/resources/uploaders`（仅 id/username），筛选与游标 `AND` 叠加且 `total` 一致；共享 `getExtensionsByCategory`；新增 `probe-resources-filters.mjs` 15 项全绿（含 EXPLAIN 时间范围索引与非法参数 400），T-8.1/T-8.2 回归全绿 |
| T-8.4 | 2026-12-28 | 新增 `keyword` 文件名/备注模糊搜索，`escapeLike` 转义 `\`、`%`、`_` 修复 Prisma `contains` 不转义通配符问题，与筛选/游标叠加；新增 `probe-resources-search.mjs` 10 项全绿（10006 条数据、特殊字符字面量命中、EXPLAIN 无 filesort、万级搜索 P95 14.6ms ≤ 500ms） |
| T-8.5 | 2026-12-28 | 新增 `resources_original_name_id_idx`、`resources_size_id_idx` 复合索引迁移；`sortBy/order` 三字段升降序 + id 稳定 tie-break，游标绑定排序字段与方向（兼容旧格式，跨排序复用 400）；新增 `probe-resources-sort.mjs` 17 项全绿（6 种排序与数据库一致、EXPLAIN 无 filesort） |
| T-8.6 | 2026-12-28 | 新增 `apps/web/src/api/resources.ts` 与完整 AntD `ResourcesPage`：类型标签/大小/时间/上传者/备注/操作列、筛选栏、三字段排序表头、游标分页、中文空状态与失败重试（精确恢复失败页）；新增 `probe-resources-ui.mjs` 12 项全绿（jsdom + Vite SSR 真实渲染） |
| T-8.7 | 2026-12-28 | 列表页接入 `rowSelection` 跨页保留多选、`selectedRowsMap` 权限缓存、批量操作栏（已选数量/清空/批量删除按权限与归属禁用）与筛选排序切换清空；新增 `probe-resources-selection.mjs` 10 项全绿（含超管视角验证） |
| T-8.8 | 2026-12-28 | 新增 `probe-list-performance.mjs` 与 `docs/reports/list-performance-T8.8.md`：20000 条数据下默认列表 P95 13.4ms、组合筛选+搜索+大小排序 16.6ms、常规接口 ≤ 8.4ms、游标深页 12.5ms，EXPLAIN 5 种形态全走索引无 filesort/全表扫描，`DB_SLOW_QUERY_MS=50` 下慢查询 0 条；**阶段 8 完成（80 / 128）** |
| T-9.1 | 2026-12-28 | 共享 DTO 新增 `ResourcePreviewInfo`；新增 `apps/server/src/modules/preview/`（`resolvePreviewType` 白名单判定、`GET /api/resources/:id/preview` 元信息与权限、`GET /api/resources/:id/content` 鉴权流式与 RFC 7233 单段 Range，416 带 `Content-Range: bytes */size`，无静态存储 URL）；新增 `probe-preview-access.mjs` 22 项全绿与 `npm run verify`、`check:consistency` 全绿 |
| T-9.2 | 2026-12-28 | 新增 `apps/web/src/api/preview.ts` 与 `apps/web/src/components/preview/`（五类组件 + `PREVIEW_VIEWERS` 分发注册表与 `PreviewViewerProps`）；重写 `PreviewPage.tsx` 为预览容器（元信息、上一项/下一项、返回列表、加载/错误重试、直接链接回退构建兄弟集），列表页预览按钮传入 `siblingIds`；新增 `probe-preview-dispatch.mjs` 13 项全绿与相关 UI 探针、`npm run verify`、`check:consistency` 全绿 |
| T-9.3 | 2026-12-28 | 安装 `pdfjs-dist@5.7.284`；`PdfPreview` 使用 `disableAutoFetch + disableStream + 64KB rangeChunkSize` 按 Range 分块读取，只渲染当前页，支持翻页/跳页/缩放（50%～250%）与文档销毁；新增 `probe-pdf-preview.mjs` 13 项全绿（100MB PDF 首屏 141ms ≤ 2s、仅 2 次 206 Range 合计 66,935 B）与共享 `probe-dom-polyfills.mjs`；相关 UI 探针、`npm run verify`、`check:consistency` 全绿 |
| T-9.4 | 2026-12-28 | 预览上下文扩展 `siblingItems`（列表/筛选结果条目）；`ImagePreview` 按 `category === 'image'` 过滤图片子集，支持上一张/下一张、缩放 25%～400% 与适应窗口，切换时清空旧 `src` 释放位图且仅按需加载当前图片；新增 `probe-image-preview.mjs` 24 项全绿（连续切换 10 张始终 1 个 img、无 blob/data URL 堆积）与相关回归全绿 |
| T-9.5 | 2026-12-28 | `VideoPreview` 落地 HTML5 `<video controls preload=metadata>` + 鉴权 `/content` Range、音量滑块/静音/取消静音/全屏与加载失败重试，明确仅 .mp4/.webm 承诺可播；新增 `probe-video-preview.mjs` 11 项全绿（90% 拖动仅取 206 Range 尾部约 10% 字节且字节一致、.mov 落无预览）与相关回归全绿 |
| T-9.6 | 2026-12-28 | 新增 `text-decode.ts`（UTF-8/BOM/gb18030/big5 解码兜底 + RFC4180 风格 CSV 解析）；`TextPreview` 仅 Range 读取前 256KB 并流式截断、`.md` 经 `renderMarkdownSafe` 消毒、`.csv` 表格化、大文本截断提示；新增 `probe-text-preview.mjs` 11 项全绿（XSS 无脚本执行、100MB 文本首屏 108ms 仅 1 次 256KB Range）与全部预览回归全绿 |
| T-9.7 | 2026-12-28 | `UnsupportedPreview` 按类别展示 Word/Excel/PPT/压缩包图标 +「暂无预览，可下载源文件」与鉴权下载链接（还原原始文件名）；`@ant-design/icons@6.3.4` 显式声明；新增 `probe-unsupported-preview.mjs` 9 项全绿与相关回归全绿 |
| T-9.8 | 2026-12-28 | 新增 `PreviewDownloadButton` 与 `resourceDownloadUrl` 集中入口，预览页头部各类格式共用同一鉴权下载按钮，`UnsupportedPreview` 移除重复按钮；新增 `probe-preview-download.mjs` 11 项全绿（5 类格式下载链接/文件名/字节一致、禁用态无链接）与相关回归全绿；T-10.1 后切换集中 URL 即可 |
| T-9.9 | 2026-12-28 | 新增 `office-converter.interface.ts`（`OFFICE_CONVERTER` / `OfficeConverter` / `NoopOfficeConverter` / `isOfficeDownloadOnly`）并在 `PreviewModule` 注册未启用接入点；6 种 Office 格式均 `unsupported` + 仅下载；新增 `probe-office-converter.mjs` 19 项全绿（静态校验 `convert` 未被请求路径调用、无 Office 转换依赖） |
| T-9.10 | 2026-12-28 | 新增 `probe-preview-performance.mjs` 与 `docs/reports/preview-performance-T9.10.md`：流式生成 100MB PDF / 10 张图片 / 100MB MP4，PDF 首屏 637ms 仅 2 次 206 Range（66,935 B）、图片进入仅当前 1 张且连续切换 10 次按需请求 DOM 始终 1 个 img、100MB 视频 90% 拖动 64KB Range 11ms 字节一致、后端 RSS 增量 7.8MB < 50MB 且仅 `readStream`；29 项探针全绿与 `npm run verify`、`check:consistency` 全绿；**阶段 9 完成（90 / 128）** |
| T-10.1 | 2026-12-28 | 新增 `apps/server/src/modules/download/`（`GET /api/resources/:id/download`，DB 相对路径经 `StorageAdapter.readStream` 流式输出，`Content-Disposition: attachment` RFC 5987 编码原始文件名 + ASCII 回退防注入，`Content-Type / Content-Length / Accept-Ranges / Cache-Control / ETag` 齐全，大小不一致 409）；前端 `resourceDownloadUrl` 与列表页下载按钮切换至 `/download`；新增 `probe-download-filename.mjs` 22 项全绿（中文/空格/特殊字符/emoji 文件名、SHA-256 一致、401/404/409），`probe-preview-download.mjs` 与 `probe-resources-ui.mjs` 回归全绿 |
| T-10.2 | 2026-12-28 | 抽取 `common/http/range.ts`（`parseRangeHeader` / `isMultiRangeHeader` / `ifRangeMatches`，预览服务改导入并再导出）；`DownloadService.openDownload` 扩展单段 Range / 206 / 416 / `Content-Range` / ETag / If-Range，控制器 416 带 `Content-Range: bytes */size`；多段 Range 策略明确为忽略 Range 返回 200 全量；新增 `probe-download-range.mjs` 13 项全绿（32MB 文件三类 Range、越界 416、If-Range 匹配/不匹配/弱 ETag、多段与畸形 Range、0 字节文件、无整文件读入路径），T-10.1 / T-9.1 回归全绿 |
| T-10.3 | 2026-12-28 | 新增 `probe-download-memory.mjs` 与 `docs/reports/download-memory-T10.3.md`：2GB 稀疏文件全量流式下载 11.6s 字节一致、20 次 256KB Range 拖动字节一致、预览 2GB 尾部 64KB Range 正确；后端 RSS 基线 113.8MB、15 次采样峰值增量 34.7MB < 100MB、结束后 +10.5MB；下载/预览/存储适配层均无整文件读入路径；11 项探针全绿与 `npm run verify`、`check:consistency` 全绿 |
| T-10.4 | 2026-12-28 | `AUDIT_ACTIONS` 新增 `DOWNLOAD_SUCCESS / DOWNLOAD_FAIL`；新增 `DownloadAuditService`（完整下载每次记录、Range 拖动按 `(userId, resourceId)` 30 秒窗口合并、失败按 `(userId, resourceId, FAIL)` 30 秒合并，内存表超限清理）；`DownloadLookupError` 携带资源名供失败审计；新增 `probe-download-audit.mjs` 11 项全绿（成功字段、20 次 Range 仅 1 条、416/404 失败与去重、跨用户独立记录），T-10.1/T-10.2 回归与 `npm run verify`、`check:consistency` 全绿 |
| T-10.5 | 2026-12-28 | 新增 `probe-static-url-deny.mjs` 6 项全绿：19 条静态/绕过猜测路径（storage/temp/uploads/files/static/public/assets/media、真实存储名、URL 编码穿越等）在匿名与登录态均 404 且响应体不含文件特征；未登录 `/download` 与 `/content` 均 401，仅鉴权 `/download` 可取字节；源码静态核查无静态目录托管中间件；AGENTS/README 同步阶段 10 完成；**阶段 10 完成（95 / 128）** |
| T-11.1 | 2026-12-28 | 新增 `apps/server/src/modules/resources/resources-delete.{service,controller}.ts`（`DELETE /api/resources/:id`）：服务端 `assertResourceDeleteAccess` 归属校验（超管全删、子管理员仅删本人）、复用 `ResourcesService.removeResourceById` 的引用计数删除；`ResourcesModule` 导入 `UploadConfigModule`；新增 `probe-resource-delete.mjs` 11 项全绿（401/CSRF 403/越权 403/超管删除/本人删除/404 及秒传共享引用计数） |
| T-11.2 | 2026-12-28 | `StorageAdapter` 新增 `listFiles(relativeDir)`；新增 `OrphanFileSweepService`（`OnModuleInit` 启动巡检，仅回收符合 UUID 命名且无 `resources.relative_path` 引用的根级最终文件，保护共享引用/在途 `.part`/非 UUID 文件，异常只记日志不阻断启动）；新增 `probe-delete-consistency.mjs` 8 项全绿（EACCES 故障注入后 DB 已删/孤儿残留、`upload.cleanup_failed`、共享引用保留、sweep 回收、后端重启自动巡检、隔离目录 `check-consistency` 异常数 0），T-11.1 回归全绿 |
| T-11.3 | 2026-12-28 | 新增 `DELETE /api/resources/batch`（路由先于 `:id`）：`MAX_BATCH_DELETE_IDS=100`、ID 去重与参数校验、逐条归属校验并执行 `deleteOne`，返回 `{total,succeeded,failed,items}` 含逐条 `deleted/forbidden/not_found/failed` 与中文原因；批量接口复用 `upload` 限流桶（429 + Retry-After）；新增 `probe-batch-delete.mjs` 12 项全绿（混合逐条结果、超管批量、共享引用计数、限流），T-11.1 回归全绿 |
| T-11.4 | 2026-12-28 | 新增 `apps/web/src/api/resources-delete.ts`；`ResourcesPage` 单条与批量删除按钮改为打开 AntD `Modal` 二次确认，显示文件名/数量与红色「删除后不可恢复」，确认后按 `succeeded/failed` 与 `items[].message` 反馈并刷新列表；新增 `probe-delete-confirm-ui.mjs` 7 项全绿（取消不发请求、确认后 DB 同步清理），同步 `probe-resources-selection.mjs` 到真实确认弹窗；`npm run verify` 与 `check:consistency` 全绿 |
| T-11.5 | 2026-12-28 | `ResourcesPage` 权限 UI 收敛：他人行不渲染删除按钮、`getCheckboxProps` 禁用无权行复选框（依据服务端 `actions.delete`），批量栏保留纵深防御；新增 `probe-delete-permission-ui.mjs` 20 项全绿（子管理员 UI 与单条/批量/伪造参数纯接口越权 403、超管全删、共享引用与隔离巡检）；同步 `probe-resources-selection.mjs` 与 `probe-resources-ui.mjs` 断言；相关回归、`npm run verify`、`check:consistency` 全绿 |
| T-11.6 | 2026-12-28 | `AUDIT_ACTIONS` 新增 `RESOURCE_DELETE`；`ResourcesDeleteService` 注入 `AuditService` 并在控制器传 `request.ip`，单条删除写 1 条含资源名/IP/结果的日志（成功区分物理文件清理与仅移除引用），批量删除写 1 条含成功/失败计数与逐条 `id=status` 摘要的汇总日志；`ResourcesPage.confirmDelete` 补齐成功/部分成功/全部失败三态反馈；新增 `probe-delete-audit.mjs` 10 项全绿与相关回归、`npm run verify`、`check:consistency` 全绿；**阶段 11 完成（101 / 128）** |
| T-12.1 | 2026-12-28 | `AuditService` 新增统一入口 `audit(action, user, resourceName, ip, result, detail?)` 并迁移删除埋点；走查确认登录/登出、上传完成、下载、删除、账号变更六类事件全部覆盖；新增 `probe-audit-coverage.mjs` 20 项全绿（逐个触发 10 个 action 并轮询校验覆盖），`probe-delete-audit.mjs`、`probe-download-audit.mjs`、`npm run verify`、`check:consistency` 全绿 |
| T-12.2 | 2026-12-28 | 补齐 `UPLOAD_COMPLETE` 的 `actor` 用户名（直传与分片合并），下载/删除/直传/合并控制器统一改用 `clientIpOf(request.socket)` 不信任伪造头；新增 `probe-audit-fields.mjs` 9 项全绿（抽样 10 条六字段齐全且值正确、伪造 `X-Forwarded-For` 不污染 IP、`SHOW INDEX` 核对 §6.1 索引），相关审计回归、`npm run verify`、`check:consistency` 全绿 |
| T-12.3 | 2026-12-28 | 共享 DTO 新增 `AuditLogItem`/`AuditLogListResult`；新增 `GET /api/audit/logs`（`@SuperAdminOnly()` 只读，`from/to/actor/userId/action/result` 参数化组合筛选 + 分页 + `created_at DESC, id DESC` 稳定排序）；新增 `probe-audit-query.mjs` 18 项全绿（401/403、筛选与 DB 一致、非法参数 400、写入 404、4 类 EXPLAIN 全走索引），清理 39 条早期探针遗留审计日志；阶段 12 回归、`npm run verify`、`check:consistency` 全绿 |
| T-12.4 | 2026-12-28 | 新增 `apps/web/src/api/audit.ts` 并重写 `AuditLogsPage`（时间范围/操作人/操作类型/结果筛选、11 类中文操作文案、六字段只读表格无操作列、分页与空状态、子管理员无权限提示）；新增 `probe-audit-page.mjs` 11 项全绿（jsdom + Vite SSR 真实渲染），T-12.3 回归、`npm run verify`、`check:consistency` 全绿 |
| T-12.5 | 2026-12-28 | 新增 `probe-audit-separation.mjs` 12 项全绿：制造 25MB 分片摘要异常（422 / 1006），验证 pino 应用日志含 `http.exception` / `AppError` 堆栈与 `requestId`，`audit_logs` 无异常噪音且无堆栈/SQL/路径，静态核查两服务职责与检索入口物理分离；同步 AGENTS/README；`npm run verify`、`check:consistency` 全绿；**阶段 12 完成（106 / 128）** |
| T-13.1 | 2026-12-28 | 静态枚举全部 25 个路由并输出 `docs/reports/route-auth-matrix-T13.1.md` 检查表（守卫、归属/角色、探测结论无遗漏项）；新增 `probe-route-auth-matrix.mjs` 11 项全绿（3 公开放行、22 需登录匿名全 401、签名 cookie 篡改 401、5 超管专属与 5 归属敏感接口子管理员全 403、批量删除逐条 forbidden 且数据零变更），无需补漏 |
| T-13.2 | 2026-12-28 | 新增 `probe-storage-isolation.mjs` 12 项全绿：存储/临时目录不在 web 根下、白名单不含脚本扩展名、全局 `nosniff` 且无静态托管、含 `<script>` 的 `.txt` 落盘 UUID 重命名、9 条静态/猜测 URL 匿名与登录均 404、鉴权下载 `attachment`+`nosniff`+`text/plain`、预览内容 `nosniff`、`.html/.js/.svg/.php` 上传被拒无残留；未改业务代码 |
| T-13.3 | 2026-12-28 | 新增 `probe-attack-regression.mjs` 17 项全绿（连续两次）：10 类伪装/畸形/非法格式全拒且统一错误体无泄露、零残留；6 类路径穿越文件名规范化安全落盘、存储根外无越界文件、DB 仅 UUID 名；含 `<script>`/`<img onerror>` 的文件名清洗与备注原文入库，列表 JSON + jsdom 真实渲染无脚本执行/无注入节点，`renderMarkdownSafe`/`escapeHtml` 通过；6 类跨站伪造删除/批量删除/直传全 403 零变更，同源正确 token 删除成功；未改业务代码 |
| T-13.4 | 2026-12-28 | 新增 `probe-error-response.mjs` 19 项全绿（连续两次）：参数校验失败 400、未知路由 404、未登录 401 均统一三字段错误体；临时重命名 `resources` 表触发 DB 异常 → 500 固定中文文案且堆栈/SQL 仅入 pino 应用日志；物理文件缺失/目录占位下载与预览 → 404 `1012` 无磁盘路径；合并任务不存在 403、缺失分片 409 `1005` 且 `data` 仅 `missingChunkIndexes`；通用断言无绝对路径/堆栈/SQL/`ENOENT` 泄露；未改业务代码 |
| T-13.5 | 2026-12-28 | 新增 `probe-sensitive-confirm-audit.mjs` 16 项全绿（真实后端 + jsdom 真实渲染）：删除/停用/启用/重置密码均弹出含对象名与后果说明的二次确认框，取消不产生请求与数据变更；确认后分别写 `RESOURCE_DELETE`/`USER_STATUS_UPDATE`/`USER_PASSWORD_RESET`/`CHANGE_PASSWORD` 操作日志，字段齐全、IP 为可信 socket 地址、重置与改密日志不含明文密码；重置后 `must_change_password=1` 且新初始密码仅界面展示一次。**顺带修复** 4 个既有 App 渲染探针缺少 `DOMMatrix` polyfill（T-9.3 引入 pdf.js 后回归），全部复跑通过 |
| T-13.6 | 2026-12-28 | 新增 `probe-perf-hardening.mjs` 与 `docs/reports/perf-hardening-T13.6.md`：20,000 资源 + 2,000 日志下 A 轮（池=3/分片并发=1）常规接口 P95 ≤ 13.9ms、万级列表/搜索/排序/深页 P95 ≤ 20.1ms、40 并发连接峰值 3；B 轮（池=20/分片并发=8）`chunkConcurrency=8` 下发且 80 并发连接峰值 20 全部 200；C 轮 `DB_SLOW_QUERY_MS=1` 捕获 `db.slow_query`（可定位、无 params）；6 类 EXPLAIN 全走索引无 filesort；未改业务代码 |
| T-13.7 | 2026-12-28 | 新增 `probe-memory-streaming.mjs` 与 `docs/reports/memory-streaming-T13.7.md`（多次运行全绿）：静态核查业务代码无整文件读入，合并/下载/预览全链路 `createReadStream` + `pipeline`；真实 2GB 合并（103×20MB）RSS 峰值增量 35.0～41.1MB、下载 + 20 次 Range + 预览尾部 Range 峰值增量 18.3～25.8MB（均 < 100MB），首/末 512MB 窗口峰值差 ≤ 2.3MB，64MB 对照峰值增量 17.6～24.7MB 证明不随文件大小线性增长；未改业务代码 |
| T-13.8 | 2026-12-28 | 新增 `probe-embedded-constraints.mjs` 与 `docs/reports/embedded-constraints-T13.8.md`（65 项断言全绿 = 静态 38 + 运行时 27）：§6.5 七条约束逐条给出代码位置与验证方式——C1 依赖黑名单 0 违规、无子进程/Worker、Office 仅空实现、单入口；C2 9 配置分组 + `.env.example` 51 键 + 无硬编码路径/地址（唯一豁免 `safe-url.ts`），运行时 `UPLOAD_CHUNK_CONCURRENCY=3` 生效；C3 `node:fs` 仅 3 文件、6 模块 `@Inject` 适配器；C4 schema 相对路径列 + 运行时全库 6 个路径值实查通过；C5 重启后端后旧会话有效且同 `file_key` 续传命中（补传 4 片合并 20,975,616 B 摘要一致）；C6 下载与 `/content` 16 字节 Range 均 206；C7 无容器文件、schema 为 mysql、仅 MySQL 即 `/health` 正常；未改业务代码 |
| T-13.9 | 2026-12-28 | 新增 `probe-ux-copy.mjs` 与 `docs/reports/ux-compat-T13.9.md`（20 项断言全绿）：中文基础/兼容配置 3 项（`lang="zh-CN"`、AntD `zhCN`、无 `Alert.message`/`Space.direction` 弃用属性）+ 14 个页面/状态文案走查（登录、路由守卫、列表空状态与失败重试、上传格式/大小/策略/进度/断网暂停/续传/取消确认、各格式预览、改密规则、账号管理、操作日志、404、健康徽标）+ Edge 159 无头模式加载构建产物实测 `/login` 中文渲染与 `/resources` 守卫跳转；打磨：替换弃用属性、改密规则完整说明与即时校验、账号管理初始密码校验与弹窗内失败提示、上传者下拉失败原因、守卫加载文案；6 个既有 jsdom 探针回归通过；未改业务接口 |
| T-14.1 | 2026-12-28 | 固定 `vitest@5.1.2` 并接入三包真实 `test` 脚本（server = `npm run build && vitest run`，shared/web 直接 `vitest run`；shared/server 的配置为 `.mts` 消除 ESM/CJS 告警；server 新增 `tsconfig.test.json` 单独类型检查 `test/`，`typecheck` 串行跑两份 tsconfig）；新增 `apps/server/test/helpers/{config,db,http,server,index}.ts`：读根 `.env` + `TEST_DB_NAME` 覆盖、独立连接 `queryRows/executeSql`、`withRollbackTransaction` 事务回滚、`createTestUser/cleanupTestUsers`（`__test_` 前缀逆序清理、不碰开发数据）、`TestClient`（Cookie 自动维护 + 写请求先取 `GET /api/auth/csrf` 再带 `X-CSRF-Token` 双重提交）、`startTestServer`（空闲端口 + `os.tmpdir()/arkiv-test-*` 隔离 storage/temp + `/health` 就绪轮询 + 停进程与目录清理）；样例单测 shared 5 项 / web 3 项 / server 3 项全绿，连续运行两次可重复、`__test_` 与临时目录残留 0、`npm run verify` 与 `check:consistency` 全绿 |
| T-14.2 | 2026-12-28 | 新增 `apps/server/test/chunk-upload.test.ts`（4 用例，5MB×4+4KB 样本）：重复初始化复用同一 `uploadId` 与已传分片回传、分片幂等重传、参数不一致 `409/1010`、缺失分片 `409/1005` 带 `missingChunkIndexes`、取消清理；分片摘要 `422/1006` 与大小 `400/1008` 被拒不登记不残留、整体摘要不符 `422/1006` 不落库且任务回退可重试；分片并行上传 + 三路并发合并仅一次落库（其余冲突或同资源幂等重放）、`resources` 仅 1 条且文件 SHA-256 一致、完成后重复合并返回同一资源、摘要不一致重复合并 `409/1010`；`MERGING + lock_at + 半截文件` 重启后启动恢复回退 `UPLOADING` 并清半截文件、重新合并成功、`tempRoot` 为空；夹具增强：`startTestServer({ runRoot })` 复用隔离目录、`stop({ keepRoot: true })` 保留目录供重启，`TestClient` 并发 CSRF 获取去重；`npm test -w @arkiv/server` 7 项全绿、残留 0、`verify`/`check:consistency` 全绿 |
| T-14.3 | 2026-12-28 | 新增 `apps/server/test/authz.test.ts`（5 用例）：22 个受保护路由匿名全 `401`（公开 `/health`、`/auth/csrf` 与错误凭据登录 `401/1011` 正常）；子管理员单条删他人资源 `403`、批量逐条 `forbidden` 且 `succeeded=0`，资源与文件未变；子管理员分片/合并/取消/进度他人 `upload_id` 全 `403` 且任务/分片/临时目录未变；子管理员查日志与账号管理 4 接口全 `403` 且账号数据未变（超管对照 200）；会话 cookie 篡改/伪造 `401` 且数据未变；`TestClient` 增 `setCookie`；服务端测试 12 项全绿、残留 0、`verify`/`check:consistency` 全绿 |
| T-14.4 | 2026-12-28 | 新增 `apps/server/test/download.test.ts` 与 `test/helpers/chunked.ts`：直传 `.txt`（中文原名）全量下载字节/SHA-256/ETag/RFC 5987 文件名与磁盘文件一致，Range 首/中/尾/open-ended/后缀/截断 206、越界 416 `bytes */size`、非法 400、多段 200、If-Range 命中与失效均正确；分片 20,975,616 B 合并后下载字节、中文原名、跨分片边界 Range 与越界 416 正确；可选 2GB 用例（`ARKIV_TEST_LARGE_DOWNLOAD=1`，410 片确定性生成、流式下载边读边摘要、1GB 偏移 Range）实测通过（41.3s）；服务端测试 14 通过 + 1 skipped、`verify`/`check:consistency` 全绿 |
| T-14.5 | 2026-12-28 | 新增 `apps/server/test/delete-consistency.test.ts`（5 用例）：单条删除记录与文件同清、重复删除 404；批量混合逐条结果 `deleted/forbidden/not_found/deleted` 且 DB/磁盘一致；秒传共享引用删除一方 `fileDeleted:false` 保留文件、另一方仍可下载，最后一方删除才清理物理文件；注入 `StorageAdapter.delete` 恒抛 `EACCES` 验证 DB 已删/孤儿残留，重启启动巡检回收且不误删仍被引用文件；结束核对测试资源 0、跟踪路径无文件无引用、存储根与基线一致、`tempRoot` 为空；服务端测试 19 通过 + 1 skipped、残留 0、`verify`/`check:consistency` 全绿 |
| T-14.6 | 2026-12-28 | 新增 `apps/server/test/validation-and-expiry.test.ts`（8 用例）：直传白名单/MIME/文件头三重校验与失败零残留（1002/1001）及合法 PNG 通过、初始化侧 9 类非法参数错误码（1002/1001/1003/1008）；畸形分片索引/摘要/JSON 体/末片超长、非法 `upload_id`、整体摘要与 merge/cancel 路径字段均拒绝且任务/登记/目录不变；同名不同内容独立落盘与下载一致、本人秒传复用记录与文件、他人秒传共享物理文件；`INSTANT_UPLOAD_ENABLED=false` 不命中秒传、重复上传 `409/409` 且新文件清理；过期任务 progress/分片/合并/取消 `410/1009`（`UTC_TIMESTAMP` 置过期）与重新初始化懒回收旧任务；dist 服务 Proxy 注入 `freeSpace/ensureDir/writeStream` 故障验证初始化/建目录/写入中途/分片预检空间不足 `507/1007` 并清半截文件；重启启动巡检回收过期任务与孤儿临时目录、保留未过期任务可续传合并；结尾任务数 0 且 `tempRoot` 为空；服务端测试 27 通过 + 1 skipped、残留 0、`verify`/`check:consistency` 全绿 |
| T-14.7 | 2026-12-28 | 根 `package.json`：新增 `test:workspaces`（`npm run test --workspaces --if-present`），`test` 改为 `npm run typecheck && npm run lint && npm run test:workspaces`，`verify` 收敛为 `shared build + check:layers + check:sensitive + prisma:validate + npm test`；README「如何运行自动化测试」写清一条命令 `npm test`、干净环境前置（Node 22/npm 10、本机 MySQL 8.x、`.env` 配置 + `npm run migrate`）、不依赖公网说明、分层/单包运行、`verify`/`check:consistency`/2GB 可选用例；删除 `packages/shared/dist`、`apps/server/dist` 后 `npm test` 从干净构建状态全绿（shared 5 + server 27 通过 + 1 skipped + web 3），`npm run verify` 与残留核对全绿 |
| T-15.1 | 2026-12-28 | 新增 `docs/本地启动与配置说明.md`（启动步骤、配置项表/交叉约束/生效方式、常见问题）与 `docs/reports/startup-config-T15.1.md`；新增 `scripts/probe-config-override.mjs`（18 项断言全通过）：覆盖端口 `SERVER_PORT/WEB_PORT`（含真实 Vite 页面与代理转发）、存储路径 `STORAGE_ROOT/STORAGE_TEMP_DIR`（文件/分片临时目录落新路径并清理）、MySQL 连接（显式连接登录成功、`DB_PORT=1` 时 `/health` `db:"down"`）、上传上限 12MB（`413/1003`）、分片阈值 4MB（直传拒绝引导分片）、分片大小 2MB（旧 5MB 初始化 `400/1008`）、分片并发 3、任务过期 2h（`expiresAt` 约 2.00h）、非法配置启动退出码 1 打印字段原因；`check:db`、`migrate:status`（8 migrations up to date）、`verify` 全绿，探针残留 0、`check:consistency` 异常 0 |
| T-15.2 | 2026-12-28 | 新增 `scripts/probe-acceptance-main.mjs`（77 项断言全通过）与 `docs/reports/acceptance-main-T15.2.md`：§8.2 超管/子管理员登录、登出失效、未登录 19 个受保护接口 + 直传 `401`、未登录 5 个页面跳登录页保留 `redirect`；§8.3 超管创建（初始密码/改密标记）、停用（旧会话失效禁登）、启用、重置密码（旧会话/旧密码失效新密码可登）、账号列表与三类操作日志、子管理员越权 `403`；§8.4 PDF/Word/Excel/图片/MP4 直传落盘、摘要/列表元信息/PDF 下载字节一致，`.exe`/伪装 `.pdf`/MIME 不符 `400/1002`、超 20MB 阈值直传 `400` 引导分片、超 2GB 上限初始化 `413/1003` 且拒绝零落盘零任务；§8.5 真实 `UploadPanel` 多文件队列（进度条 + `50%` +「上传中」、网络失败提示与「重试」不影响其他项、非法 `.exe` 前端拒绝、峰值并发 3、`成功 3 · 失败 1`）及真实 `App` 列表页 8 条资源元信息正确；探针残留 0、默认 `storage/`/`temp/` 未写入、`check:consistency` 异常 0、`npm run verify` 全绿 |
| T-15.3 | 2026-12-28 | 新增 `scripts/probe-acceptance-large.mjs`（51 项断言全通过）与 `docs/reports/acceptance-large-T15.3.md`：§8.6 真实 HTTP 2GB（410×5MB）分片上传合并（`size=2147483648`、摘要一致）→ 全量流式下载 SHA-256 与源一致（12.4s，1GB 偏移 Range 206 一致）；§8.7 上传 60.06%（246/410 片）中断后同一 `file_key` 续传返回同一 `upload_id` 与 `0..245`、仅补传 164 片、全程 410 次请求无重复；§8.8 合并 11 次采样 RSS 峰值增量 21.7MB < 100MB、结束后 -4.4MB，下载 18 次采样峰值增量 18.9MB < 100MB，410 个临时分片清空；§8.8 单片错误摘要 `422/1006` 不污染、其余片正常、重传合并下载一致，取消与过期重启巡检任务/分片/临时目录全清无残留；复核 `probe-chunk-retry.mjs`（20 项）与 `probe-resume-ux.mjs`（14 项）全通过；探针残留 0、默认 `storage/`/`temp/` 未写入、`check:consistency` 异常 0、`verify` 全绿 |
| T-15.4 | 2026-12-28 | 复跑 16 个既有探针并新增 `docs/reports/acceptance-preview-delete-audit-T15.4.md`：§8.9 PDF 14 项（100MB 首屏 161ms、2 次 206 共 66,935 B）、图片 19 项（12 张切换/缩放/1 个 `<img>`）、视频 10 项（全屏/90% 拖动 206 Range）；§8.10 不支持格式 10 项（图标+提示+`/download`+attachment）、预览下载入口 12 项、Range 12 项、2GB 下载内存 9 项（13s、20 次 Range、RSS 峰值增量 35.3MB）；§8.11 删除确认 7 项、越权/权限 UI 20 项（直接 DELETE 403 保留、未登录 401、缺 CSRF 403）、接口与磁盘清理 11 项、故障巡检 8 项；§8.12 日志查询 18 项（EXPLAIN 走索引）、页面 11 项、埋点覆盖 21 项、字段完整 9 项、应用日志定位异常 12 项；修正 `probe-unsupported-preview.mjs` 过期 `/content` 断言为 `/download` + attachment 后全通过；`check:consistency` 异常 0、探针残留 0 |
| T-15.5 | 2026-12-28 | 复跑 7 个安全/配置探针并新增 `docs/reports/acceptance-security-config-T15.5.md`：§8.13 静态 URL 6 项（19 条猜测路径匿名拦截/登录 404、未登录下载内容 401）、目录隔离 12 项（UUID 重命名/9 条猜测 404/nosniff/脚本扩展名拒绝）、预览权限 22 项、越权任务 23 项（B/C 8 组 403 响应一致零副作用）、鉴权矩阵 10 项（25 路由、22 匿名 401、篡改 Cookie 401、批量 forbidden）、组合攻击回归 16 项（伪装上传/路径穿越/XSS/CSRF 403 零变更）；§8.14 配置 `probe-config-override` 18 项（端口 3271/3272+代理、DB 连接与 DB_PORT=1 down、12MB 上限 413/1003、4MB 阈值、2MB 分片、2h TTL、存储路径覆盖清理、非法配置 exit=1）；`check:consistency` 异常 0、探针残留 0 |
| T-15.6 | 2026-12-28 | 复跑 `probe-perf-hardening.mjs` 全部通过并新增 `docs/reports/acceptance-performance-T15.6.md`：常规接口 P95 4.7～16.1ms ≤ 300ms；万级 20,000 条资源下列表 37.3ms / 组合搜索排序 39.8ms / 文件名 35.8ms / 大小 36.3ms / 上传者+时间 11.0ms / 深页 13.7ms ≤ 500ms；80 并发 246.7ms、连接数峰值 20；EXPLAIN 全走索引无 filesort/全表扫描；慢查询 1ms 可捕获不含参数；R1～R7 收口（R6 用户已确认，其余按建议）并输出 `docs/v1.0_验收与定稿.md`（§8 15 条全绿、证据索引、范围边界、版本记录）；128/128 全部完成，进入用户验收；`check:consistency` 异常 0 |
| T-16.1 | 2026-12-29 | v1.1 增量（验收期间用户新增）：超管删除子管理员。新增 `DELETE /api/admin/users/:id`（仅超管；子管理员 403、匿名 401、不能删自己/超管）；目标有资源或未完成上传任务时未带 `force=true` 返回 `409` + `{requiresForce,resourceCount,uploadTaskCount}`，前端展示数量并二次确认强制删除；强制删除清理会话/资源与物理文件（秒传按引用计数保留共享文件）/上传任务与临时分片，历史 `audit_logs.user_id` 置空且 `actor` 保留，写 `USER_DELETE` 操作日志；`probe-admin-users` 扩展、`probe-web-account-management` 删除/强制删除 UI 断言、`probe-route-auth-matrix` 26 路由、`authz.test.ts` 均通过，typecheck/lint/build/`check:consistency` 通过；交接卡 `docs/handoff/records/T-16.1.md` |
| T-17.1 | 2027-01-02 | 部署前置增量：反向代理真实客户端 IP 与登录限流。新增 `TRUSTED_PROXY_IPS`（默认空；仅直连命中受信代理时从右向左解析 `X-Forwarded-For`），`normalizeIp`/`resolveClientIp` 统一接入所有审计埋点与未登录限流；新增 `client-ip.test.ts` 3 用例，`npm test` 全绿（shared 5 / server 30 通过+1 skipped / web 3）；生产 Nginx 反代下伪造 XFF 不生效、审计 IP 记录真实来源 `39.107.36.143`；交接卡 `docs/handoff/records/T-17.1.md` |
