# AGENTS.md · 本仓库的 AI Agent 入口说明

> 本文件供**所有后续读取本仓库的 AI Agent / 编码助手**使用。进入仓库先读本文，再读权威文档，不要凭常识推测项目现状或实现。
> 最近更新：2027-01-02（在云服务器当前工作目录 `/opt/arkiv` 重新只读复核并更新部署文档 v1.1：`docs/部署与运维文档_v1.1.md`，**尚未执行部署**；目标 https://arkiv.lskk.cloud；服务器 39.107.36.143：Ubuntu 24.04.5、2 vCPU / 1.7 GiB / 40 GB 无 swap（复核可用约 0.46 GiB）、已有 Nginx 1.24.0 + certbot 2.9.0，主站 `knowledge-blog.service` 占 `127.0.0.1:3000`、系统 Node 现为 **v24.24.0 / npm 11.21.3**（NodeSource `node_24.x`，不满足项目 `>=22 <23`），**未装 MySQL**；仓库已存在于 `/opt/arkiv`（clean，`origin/main` `601bddb`，无依赖/.env/构建），文档采用当前仓库直接部署、独立装 Node 22 到 `/opt/node22`、新装 MySQL 8.0.46、Arkiv 用 3001、独立 `arkiv` 用户（home `/home/arkiv`）；`arkiv.lskk.cloud` DNS 仍 NXDOMAIN；上线前阻塞项「反向代理真实 IP 与登录限流」§8.1 未改造；本次仅修改文档并推送，未动服务器/代码；此前 v1.1 增量 T-16.1：超管可删除子管理员，子管理员无权限；目标有资源/上传任务时 409 数量提示并二次确认强制删除，历史操作日志保留、写 `USER_DELETE`，探针与单测通过，记录 `docs/handoff/records/T-16.1.md`；2026-12-28 阶段 15 全部完成，128 / 128，进入用户验收阶段；T-15.6 性能验收复跑通过（`docs/reports/acceptance-performance-T15.6.md`）、R1～R7 收口并输出 v1.0 定稿（`docs/v1.0_验收与定稿.md`）；文档与代码同步）。

---

## 1. 仓库现状（务必先确认）

- **当前阶段：全部任务完成（阶段 0～15，128 / 128），进入用户验收阶段**：部署文档 v1.1 已按 2027-01-02 云服务器只读复核更新（`docs/部署与运维文档_v1.1.md`，**尚未执行部署**；当前服务器 `39.107.36.143`：Ubuntu 24.04.5、2 vCPU / 1.7 GiB / 40 GB 无 swap、复核可用约 0.46 GiB；已有 Nginx 1.24.0 + certbot 2.9.0；主站 `knowledge-blog.service` 占 `127.0.0.1:3000`，系统 Node 为 v24.24.0 / npm 11.21.3；**未装 MySQL**；仓库已在 `/opt/arkiv`（clean，`origin/main` `601bddb`，无依赖/.env/构建）；故直接以 `/opt/arkiv` 为应用目录，独立安装 Node 22 到 `/opt/node22`、新装 MySQL 8.0.46、Arkiv 用 3001、`arkiv` 用户 home `/home/arkiv`，并列明与既有服务共存边界、DNS/HTTPS、systemd、备份恢复、日志监控、升级回滚与故障排查；`arkiv.lskk.cloud` DNS 仍 NXDOMAIN；上线前须先处理该文档 §8.1 反向代理真实 IP 与登录限流改造）；阶段 13 已全部完成（T-13.1～T-13.9）；阶段 14 自动化测试已完成（T-14.1～T-14.7：Vitest 夹具、分片初始化/续传/合并幂等、鉴权越权、下载字节一致性、删除清理一致性、文件校验/秒传/过期清理、根 `npm test` 串联 typecheck + lint + 测试）；阶段 15 已落地 T-15.1 本地启动说明与配置生效验证（`docs/本地启动与配置说明.md`、`scripts/probe-config-override.mjs` 18 项断言、`docs/reports/startup-config-T15.1.md`——端口/存储路径/MySQL 连接/上传上限/分片阈值/分片大小/并发/TTL 改动重启生效，非法配置启动失败）与 T-15.2 主链路演示与账号验收（`scripts/probe-acceptance-main.mjs` 77 项断言、`docs/reports/acceptance-main-T15.2.md`——超管/子管理员登录与登出失效、未登录 19 个受保护接口 + 直传 401 与 5 个受保护页面跳登录页、创建/停用/启用/重置密码与操作日志、PDF/Word/Excel/图片/MP4 上传与 `.exe`/伪装/MIME 不符/超阈值/超 2GB 拒绝、真实 `UploadPanel` 多文件进度/失败重试/非法格式拒绝、真实 `App` 列表页元信息）与 T-15.3 大文件专项验收（`scripts/probe-acceptance-large.mjs` 51 项断言、`docs/reports/acceptance-large-T15.3.md`——2GB 410 片分片上传合并与全量下载 SHA-256 一致及 1GB 偏移 Range、60.06% 中断后同一 `file_key` 续传仅补 164 片无重传、合并 11 次采样 RSS 峰值增量 21.7MB / 下载 18 次采样 18.9MB 均 <100MB、单片错误摘要 `422/1006` 不污染其余片且重传成功、取消与过期重启启动巡检任务/分片/临时目录全清；另复核 `probe-chunk-retry.mjs` 20 项与 `probe-resume-ux.mjs` 14 项全通过）与 T-15.4 预览/下载/删除/日志专项验收（复跑 16 个既有探针全部通过、`docs/reports/acceptance-preview-delete-audit-T15.4.md`——PDF 100MB 首屏 161ms / 2 次 206 合计 66,935 B、图片缩放切换始终 1 个 `<img>`、MP4 90% 拖动 Range 与全屏、不支持格式提示与 `/download` 入口、2GB 流式下载 13s / RSS 峰值增量 35.3MB、删除二次确认/越权 `403` 且磁盘清理、日志筛选分页与 EXPLAIN 走索引、应用日志 `requestId`/堆栈定位异常且不进 `audit_logs`；修正 `probe-unsupported-preview.mjs` 过期 `/content` 断言为 `/download` + attachment）与 T-15.5 安全与配置专项验收（复跑 7 个探针全部通过、`docs/reports/acceptance-security-config-T15.5.md`——19 条猜测 URL 匿名拦截/登录 404、B/C 对 A 上传任务 8 组 `403` 且与不存在任务响应一致零副作用、25 路由鉴权矩阵、伪装/穿越/XSS/CSRF 回归、端口/存储路径/DB/上限/阈值/分片/TTL 配置改动重启生效且默认目录零写入、非法配置 `exit=1`）与 T-15.6 性能验收与收口（复跑 `scripts/probe-perf-hardening.mjs` 全部通过、`docs/reports/acceptance-performance-T15.6.md`——常规接口 P95 4.7～16.1ms、万级列表/筛选/排序 P95 ≤ 50ms、六类查询 EXPLAIN 走索引无 filesort、80 并发 P95 246.7ms 连接峰值 20、慢查询日志不含 params/密码哈希；R1～R7 收口并输出 `docs/v1.0_验收与定稿.md`：§8 验收 15 条逐条通过，R6 用户已确认，R1～R5、R7 按需求 §10 建议结论收口）。阶段 14 已落地 Vitest 测试框架与夹具（T-14.1）、分片初始化/续传/合并幂等测试（T-14.2）、鉴权与越权测试（T-14.3）、下载字节一致性测试（T-14.4：`download.test.ts` + `helpers/chunked.ts`，含 `ARKIV_TEST_LARGE_DOWNLOAD=1` 的 2GB 用例）、删除清理一致性测试（T-14.5：`delete-consistency.test.ts` 5 用例——单条/批量混合/秒传共享引用/`StorageAdapter.delete` 抛 `EACCES` 故障注入后重启启动巡检回收/结尾无孤儿无幽灵核对）、文件校验/秒传/过期清理补充测试（T-14.6：`validation-and-expiry.test.ts` 8 用例——直传白名单/MIME/文件头三重校验与失败零残留、初始化 9 类非法参数、畸形分片与 merge/cancel 路径字段、同名共存与秒传开关 `INSTANT_UPLOAD_ENABLED=false`、过期任务 410 与重新初始化懒回收、`Proxy` 注入 `freeSpace/ensureDir/writeStream` 故障验证 507/1007、重启启动巡检回收过期任务与孤儿目录并保留未过期任务）、测试接入本地流程（T-14.7：根 `test` = `typecheck && lint && test:workspaces`，`verify` 复用 `test`，README 写清干净环境一条命令 `npm test` 与不依赖公网前置）；夹具支持 `startTestServer({runRoot})` 复用目录与 `stop({keepRoot:true})`，`TestClient` CSRF 并发去重）；`vitest@5.1.2` 固定于根 devDependencies，三包 `test` 为真实命令（server = `npm run build && vitest run`），`apps/server/test/helpers/` 提供服务端子进程夹具（空闲端口 + `os.tmpdir()` 隔离 storage/temp + `/health` 就绪）、MySQL 连接与事务回滚夹具、`TestClient`（自动 Cookie + CSRF 双重提交）与 `__test_` 前缀测试账号/清理，样例单测 shared 5 + web 3 + server 3 全绿且可重复、零残留；测试默认复用本机 `arkiv` 库（应用账号不能建库），用唯一前缀 + `cleanupTestUsers` 或事务回滚隔离——前后端与本机 MySQL 可运行，小文件直传、分片上传后端 5 个接口（含 2GB 流式合并）与前端 Web Worker 分块 `file_key` / 逐片摘要 / 初始化续传 / 并发分片池 / 单片指数退避自动重试与断网暂停恢复 / 按字节进度与实时速度剩余时间 / 手动暂停继续与二次确认取消 / 全部分片确认后自动合并与缺失索引自动补传 / 未完成任务续传提示与放弃取消已落地；阶段 7 已完成畸形分片拒绝、合并中断启动恢复与幂等、取消清理复验、过期任务启动与定时回收、上传任务越权验收、磁盘满 1007 清理、秒传判定与引用计数、上传中断无脏数据校验（新增根脚本 `npm run check:consistency` 只读巡检「记录数 / 最终文件数 / 临时分片数」，异常退出码 1；不在 `verify` 中，需本机数据库与存储目录）；阶段 8 已完成资源列表查询 `GET /api/resources`（键集游标分页、类型/上传者/时间筛选、转义模糊搜索、三字段排序与排序感知游标、上传者下拉 `GET /api/resources/uploaders`）、AntD 列表页（类型标签/筛选栏/排序表头/分页/跨页保留多选与批量操作栏/中文空状态与失败重试）及万级性能压测（20,000 条下 P95 ≤ 20.1ms，报告见 `docs/reports/list-performance-T8.8.md`）；阶段 9 已完成在线预览（`GET /api/resources/:id/preview` 鉴权元信息与 `GET /api/resources/:id/content` 流式 + RFC 7233 单段 Range，416 带 `Content-Range: bytes */size`，不暴露静态存储 URL；PDF 经 `pdfjs-dist@5.7.284` 以 `disableAutoFetch + disableStream + 64KB rangeChunkSize` 按 Range 分块分页、图片单 `<img>` 按需加载并切换释放位图、视频 `<video preload=metadata>` 按 Range 拖动、文本 Range 前 256KB 且 UTF-8/BOM/gb18030/big5 解码 + Markdown 消毒 + CSV 表格化、不支持格式与 Office（仅下载，`OFFICE_CONVERTER` 空实现未启用）展示图标与共用下载按钮、预览页上一项/下一项导航；按需读取性能核查报告见 `docs/reports/preview-performance-T9.10.md`，100MB PDF 首屏 637ms 仅 2 次 206 Range 合计 66,935 B、后端 RSS 增量 7.8MB）；阶段 10 已完成鉴权下载 `GET /api/resources/:id/download`（`Content-Disposition: attachment` RFC 5987 还原原始文件名、单段 Range / 206 / 416 / `Content-Range` / ETag / If-Range，多段 Range 忽略按 200 全量返回、`stream.pipeline` 流式；2GB 全量下载 + 20 次 Range 拖动后端 RSS 峰值增量 34.7MB < 100MB；`DOWNLOAD_SUCCESS/FAIL` 审计且 Range 30 秒窗口去重；19 条静态 URL 猜测全部拦截，报告见 `docs/reports/download-memory-T10.3.md`）；阶段 11 已完成资源删除（`DELETE /api/resources/:id` 与 `DELETE /api/resources/batch` 逐条归属校验与逐条结果、单批上限 100 且复用 `upload` 限流桶、引用计数删除与启动孤儿最终文件巡检 `OrphanFileSweepService`、`AUDIT_ACTIONS.RESOURCE_DELETE` 写操作日志含资源名/IP/结果与逐条摘要、前端二次确认 Modal 明确「删除后不可恢复」与三态反馈、他人行不展示删除按钮且复选框禁用；UI 隐藏不算权限控制，服务端 `assertResourceDeleteAccess` 仍是最终防线）；阶段 12 已完成操作日志（`AuditService.audit(action, user, resourceName, ip, result, detail?)` 统一异步埋点覆盖登录/登出、上传完成、下载、删除、账号变更六类事件，六字段完整且 IP 统一取 `clientIpOf(request.socket)` 不信任伪造头；仅超管只读 `GET /api/audit/logs` 支持时间/操作人/操作类型/结果组合筛选与分页，稳定排序 `created_at DESC, id DESC` 走索引；超管 `AuditLogsPage` 中文操作类型文案与只读表格；pino 应用日志落文件、`audit_logs` 落 MySQL，异常堆栈只进应用日志）。功能点进度以 `TODO_实施拆解_v0.3.md` 勾选与 `docs/handoff/HANDOFF.md` §3 为准，跨会话接续先读 `HANDOFF.md` 与最近一张 `records/T-x.x.md`。
- **云服务器当前状态（2027-01-02 只读复核）**：工作目录 `/opt/arkiv`（仓库 clean，HEAD `601bddb`，owner `root:root`，无 `.env`/`node_modules`/`dist`）；未部署、未创建 `arkiv` 用户、`/var/lib/arkiv`、`/var/log/arkiv`、`/etc/arkiv`、`/var/backups/arkiv`、`arkiv-server.service` 或 MySQL；服务器 `39.107.36.143`（Ubuntu 24.04.5 / 2 vCPU / 1.7 GiB / 40 GB 无 swap，复核可用 ~0.46 GiB）、Nginx 1.24.0 + certbot 2.9.0、主站 `knowledge-blog` 占 `127.0.0.1:3000`（系统 Node v24.24.0，需独立装 Node 22）、未装 MySQL、`arkiv.lskk.cloud` DNS 仍 NXDOMAIN、root `authorized_keys` 为空。部署步骤见 `docs/部署与运维文档_v1.1.md`；公网开放前必须先完成 §8.1（建议任务 T-17.1）。本次只更新文档，未修改服务器/代码。
- 已初始化 Git：分支 `main`，远端 `git@github.com:consciousl/arkiv.git`（SSH），首个提交 `22108c5 docs: 添加需求文档 v0.3`。
- T-0.2 已落地：根 `package.json`（npm workspaces：`@arkiv/shared`、`@arkiv/server`、`@arkiv/web`）、`package-lock.json`、`.npmrc`（`engine-strict=true`、固定版本）、`scripts/dev.mjs`（零依赖并行启动前后端）、根脚本 `dev/build/start/typecheck/lint/test/test:workspaces/migrate/seed/check:layers/verify`。子包脚本中 web 的 `dev`/`build`（T-0.5）、server 的 `dev`/`build`/`start`（T-0.6）、`migrate`/`migrate:status`（T-1.6）、`seed`（T-1.7）已换成真实命令，三包 `test` 已由 T-14.1 接入真实 Vitest 命令（server 额外串 `npm run build`，因夹具依赖 `dist/main.js`）；T-14.7 起根 `test` = `npm run typecheck && npm run lint && npm run test:workspaces`（`verify` 复用 `test`，不再重复 typecheck/lint）。
- T-0.3 已落地：`tsconfig.base.json`（strict）、三包 `tsconfig.json`、ESLint 9 flat config、Prettier、`typecheck`/`lint`/`format`/`format:check` 脚本；`npm run verify` 为提交前统一校验。T-0.5 已把 web 的占位 `.ts` 换成真实入口，T-0.6 已把 server 的占位换成 NestJS 入口，T-0.7 已把 `packages/shared/src/index.ts` 换成真实共享导出。
- T-0.5 已落地：`apps/web`（Vite 8 + React 19 + AntD 6 + react-router-dom 7）路由骨架、中文 Layout、AntD 中文 locale、`src/api/client.ts` 统一请求封装（cookie + 统一错误 + 401 跳登录）。前端 dev 端口 `WEB_PORT` 环境变量配置化（默认 5173）。
- T-0.7 已落地：`packages/shared` 共享默认阈值、FR-10 格式白名单/文件类型枚举、基础错误码、`ApiResponse` 与通用 DTO，并产出 `dist/` 声明与 CJS 供后端运行时引用；web 用 TS 路径别名 + Vite alias 直接消费共享 TS 源码，dev proxy 将 `/api` 与 `/health` 转发至 `127.0.0.1:${SERVER_PORT ?? 3000}`，Layout 展示 `/health` 状态。注意：`tsconfig.base.json` 不再设全局 `paths`（避免后端 `rootDir` 报错），`@arkiv/shared` 的 TS 路径别名只配在 `apps/web/tsconfig.json`；后端依赖 `@arkiv/shared` 包声明，故 `verify` 与 `predev/prebuild/prestart/pretypecheck` 会先构建共享包。
- T-0.6 已落地：`apps/server`（NestJS 12）`main.ts` / `app.module.ts`、统一 `api` 前缀（`/health` 排除）、全局 filter/interceptor/pipe 挂载点、`enableShutdownHooks` + `onApplicationShutdown`、`src/database/database-probe.ts` 数据库探测、`src/modules/health/` 健康检查。`SERVER_PORT`（默认 3000）与 `API_PREFIX` 环境变量配置化；`npm run dev` 实测可一条命令起前后端；T-0.4 凭据到位后复验 `/health` 返回 `{"app":"ok","db":"up"}`。
- T-0.4 已完成：本机 MySQL 8.0.45 服务 `MySQL80` 运行，已建 `arkiv` 库（`utf8mb4` / InnoDB）与 `arkiv` 应用账号；`.env.example`（连接模板）、`scripts/check-db.mjs` + `check:db`、README 本机建库步骤、`mysql2` / `dotenv` 依赖到位；`npm run check:db` 实测「MySQL 连接成功」。真实密码只写本地 `.env`（被 gitignore），不入库。仓库无容器相关文件、无 SQLite 兜底。
- T-0.8 已落地：`.gitignore`（`.env` / `/logs/` / `/storage/` / `/temp/` / 上传残片，存储与临时目录仅锚定根目录以免误伤 `apps/server/src/storage/`）、`.env.example` 敏感信息说明、`scripts/check-sensitive.mjs` + `check:sensitive`（纳入 `verify`），禁止静态资源中间件托管存储目录（FR-41）。
- T-1.1 已落地：`config/default.yaml`（附录 E 全量默认值）+ `apps/server/src/config/{config.types,config-loader}.ts`（`.env`/进程环境变量覆盖、存储路径绝对化、数据库连接串组装）+ `.env.example` 全量 30 键覆盖；`main.ts`、`database-probe.ts`、`check-db.mjs` 统一读配置，不再硬编码端口/前缀/连接信息。`config/` 为最底层，不得反向依赖 `database/`、`storage/`、`modules/`。
- T-1.2 已落地：`apps/server/src/config/config.schema.ts`（zod 4）在启动阶段一次性校验类型/范围/枚举与交叉约束（分片 1～20MB、上限 > 阈值、请求体限制 ≥ 上限、存储根与分片临时目录分离不嵌套）；`main.ts` 捕获校验错误打印具体字段并退出 1。`CHANGE_ME` 占位密码仅告警不阻断本地开发启动，凭据到位后复验。
- T-1.3 已落地：全局 `ConfigModule` + `AppConfigService`（只读、深度冻结的 `AppConfig` 与分组 getter），`AppModule` 注册；`database/database-probe.ts` 改为 `@Injectable() DatabaseProbe` 注入配置服务并经 `DatabaseModule` 提供给 `HealthModule`。后续业务模块统一注入 `AppConfigService`，不直接调用 `loadAppConfig()`；`main.ts` 仅保留启动前读取端口/前缀的底层入口。
- T-1.4 已落地：`prisma/schema.prisma` 定义 `users`/`resources`/`audit_logs`/`upload_tasks`/`upload_chunks` 5 表（附录 C 字段 + 附录 §6.1 索引/唯一约束草案，`resources.group_id` 预留不启用，路径字段只存相对路径）；`prisma@6.19.3` / `@prisma/client@6.19.3`；根脚本 `prisma:validate` / `prisma:generate` 与 `scripts/validate-prisma.mjs`（无 `.env` 时用占位 `DATABASE_URL` 做纯 schema 校验，已纳入 `verify`）。T-1.5/T-1.6 已在本机库完成 `SHOW INDEX` 与迁移实测，依赖偏差解除；T-3.2 通过迁移 `20261226020000_audit_actor` 将 `audit_logs.user_id` 改为可空并新增 `actor`，用于记录未知账号的失败登录（索引不变）。
- T-1.5 已落地：`scripts/check-indexes.mjs` + `check:indexes` 逐条核对 §6.1 索引（唯一性、复合列顺序、前缀长度）与 InnoDB/utf8mb4，并以隔离探针做并发重复分片/重复任务 `ER_DUP_ENTRY` 验证；不在 `verify` 中（新克隆无数据库时不阻断）。
- T-1.6 已落地：`prisma/migrations/20261226000000_init/{migration.sql,rollback.sql}` + `migration_lock.toml` 入库；`scripts/run-prisma.mjs` 加载根 `.env` 并组装 `DATABASE_URL`；根脚本 `migrate` / `migrate:status` / `migrate:rollback`（默认 dry-run，`--confirm` 执行，`--all` 全回滚，`--to <迁移名>` 回滚到指定迁移含）/ `migrate:reset`（回滚全部 + 兜底清理 + 重新迁移 + `check:indexes`）。迁移版本由 `_prisma_migrations` 记录；回滚/重建会删除业务数据，仅限本地开发并需显式 `--confirm`。
- T-1.7 已落地：`apps/server/src/database/seed.ts` 用 `bcryptjs` + `config.admin.passwordHashRounds` 创建首个 `SUPER_ADMIN`（`must_change_password=true`），幂等且明文密码不落日志。**依赖偏差**：T-3.1 尚未实现，后续密码哈希/校验须沿用 `bcryptjs` 与同一成本参数，不要引入第二套算法。
- T-1.8 已落地：`apps/server/src/database/database.service.ts`（`DatabaseService` 注入 `connection_limit=DB_POOL_SIZE`、Prisma query 事件慢查询日志 `DB_SLOW_QUERY_MS`、不记录 params、`onSlowQuery` 入口、优雅关闭）与 `transaction.util.ts`（`TransactionRunner.run` 统一事务，超时 `DB_TRANSACTION_TIMEOUT_MS`）；`DatabaseModule` 为 `@Global()` 并挂入 `AppModule`。业务模块一律注入 `DatabaseService`/`TransactionRunner`，不得自建 `PrismaClient` 或写 SQL（分层脚本已强制）。
- T-2.1 已落地：`packages/shared/src/errors.ts` 完整业务错误码与 `getErrorMessage`；`common/errors/app-error.ts` 的 `AppError` + HTTP 状态映射；`common/responses/api-response.ts` 的 `ok()`；`GlobalExceptionFilter` 通过 `APP_FILTER` 注入，响应仅 `{ code, message, data: null }`，堆栈/SQL/路径只写服务端日志。
- T-2.2 已落地：`common/logging/`（`AppLoggerService` 全局 pino JSON 日志、`LoggingModule`、`safeUrl`）；`RequestLogInterceptor` 分配/透传 `requestId`、回写 `X-Request-Id`、写 `req.log`、记录 `http.request`/`http.slow_request`；`LOG_LEVEL` / `LOG_FILE`（默认空=stdout）/ `LOG_SLOW_REQUEST_MS` 配置化；敏感字段由 pino redact 脱敏。应用日志与 `audit_logs` 物理分离。**分片模块约定**：`RequestLogInterceptor` 从路径解析 `upload_id` 绑定 `uploadId`，`AppLoggerService` 通过 `AsyncLocalStorage` 透传 `requestId`，使服务层与访问日志共享同一 `requestId`，可按 `uploadId` 还原完整上传链路（T-5.10）。
- T-2.3 已落地：`sessions` 表（第 6 张表，迁移 `20261226010000_add_sessions`）+ 全局 `SessionService`：随机 256 位令牌仅以 SHA-256 哈希落 MySQL、闲置滑动续期 `SESSION_IDLE_HOURS`、主动撤销/批量撤销/定时清理 `SESSION_CLEANUP_INTERVAL_MINUTES`、校验用户 `ACTIVE`。会话状态不依赖单机内存，进程重启仍有效。
- T-2.4 已落地：`SESSION_SECRET`（≥32 位随机，占位 `CHANGE_ME` 启动失败）+ `SignedCookieService`（HMAC-SHA256、`timingSafeEqual`、`HttpOnly`/`SameSite`）+ `SessionAuthService` + `AuthMiddleware`（Express 应用级覆盖 `/api/*` 含未注册路由）+ `AuthGuard`（`APP_GUARD` + `@Public()`）。**公开 API 路径约定**：新增公开接口须同时在 `SessionAuthService.isPublicApiPath` 登记并加 `@Public()` 装饰器；`/health` 始终公开，`/storage/*` 等非 API 路径保持 404。前端 `client.ts` 收到 401 自动跳登录页。
- T-2.5 已落地：`common/auth/` 提供 `@Roles` / `@SuperAdminOnly` + `RolesGuard`（`APP_GUARD`，在 `AuthGuard` 之后执行）、`@CurrentSession()` 与归属校验纯函数 `assertSuperAdmin` / `assertResourceDeleteAccess`（P04/P05：超管可删任意、子管理员仅删本人）/ `assertUploadTaskOwner`（§3/§5.3：上传任务严格发起人本人，超管也不得越权）/ `assertSelfAccess`。**权限约定**：所有接口服务端口径统一用上述装饰器与工具，前端隐藏按钮不算权限控制；角色来自 `SessionService.validate` 的每次实时查库结果。
- T-2.6 已落地：`common/security/` 提供同源 + 双重提交 CSRF（`GET /api/auth/csrf` 公开下发 `arkiv_csrf` 非 HttpOnly cookie 与 token，变更类请求须带 `X-CSRF-Token`）、安全响应头、Content-Length 预检与 JSON/urlencoded 限额解析；`CSRF_ENABLED` / `JSON_BODY_LIMIT_BYTES` / `FORM_BODY_LIMIT_BYTES` / `CSRF_ALLOWED_ORIGINS` 配置化。**流式约定**：`multipart/form-data` 与 `application/octet-stream` 不经过整包 body-parser，直传与分片由 T-4.3/T-5.3 流式解析；前端 `apps/web/src/utils/sanitize.ts` 提供 `escapeHtml` / `sanitizeHtml` / `renderMarkdownSafe`（DOMPurify + marked），`client.ts` 自动获取并附带 CSRF token，遇 CSRF 403 自动刷新重试一次。
- T-2.7 已落地：`common/rate-limit/` 进程内固定窗口限流（`RateLimitService` + `registerRateLimitMiddleware`，注册在认证中间件之后），按 `login`（未登录按 IP）、`upload`（按用户/IP）、`chunk`（`/api/uploads/:upload_id/chunks` 独立桶）三维隔离，超限返回 `429 / ErrorCode.RATE_LIMITED` 与 `Retry-After`；阈值全部来自 `rateLimit` 配置组，调大重启即生效。`main.ts` 中间件顺序：安全头/CSRF/体限 → 认证 → 限流 → 管道/拦截器。
- T-2.8 已落地：`apps/server/src/storage/` 存储适配层（`StorageAdapter` 接口 + `STORAGE_ADAPTER` / `TEMP_STORAGE_ADAPTER` 令牌 + `LocalStorageAdapter` + `resolveSafePath`）：`writeStream / readStream(含 Range) / stat / exists / delete / ensureDir / freeSpace`，只接受相对路径，拒绝 `..`、绝对路径、盘符与空字节；最终存储根与分片临时目录由两个独立适配器绑定。业务模块一律通过 `@Inject(STORAGE_ADAPTER)` / `@Inject(TEMP_STORAGE_ADAPTER)` 使用，禁止直接调用 `fs`（`check:layers` 已强制）。
- T-2.9 已落地：`common/security/file-safety.ts` 的 `FileSafetyService` 提供三重校验（`validateMeta` 扩展名白名单 + MIME，`validateMagicBytes` 文件头 magic number）、`sanitizeOriginalName`（拒绝路径分隔符）、`generateStoredName`（UUID + 白名单扩展名）与 `assertSafeStoredName`；原始名仅存元数据，上传目录不出现脚本扩展名且不被静态托管（T-0.8 已验 404）。**上传实现约定**：直传（T-4.3）与分片合并（T-5.x）必须先 `validateMeta`、流式读取前若干字节做 `validateMagicBytes`，再写入 `assertSafeStoredName` 生成的相对路径。
- T-3.1 已落地：`common/auth/password.service.ts` + 全局 `PasswordModule`：统一 `bcryptjs`（`PASSWORD_HASH_ROUNDS` 配置化，默认 12；`bcrypt.compare` 恒定时间校验）、`assertStrength`（`PASSWORD_MIN_LENGTH` ≥8，四类字符至少三类，不含空白与账号名）、`generateInitialPassword`（随机合规初始密码）；`database/seed.ts` 已复用同一服务，明文密码绝不落日志。**密码约定**：T-3.2～T-3.8 一律注入 `PasswordService`，不得另写哈希实现。
- T-3.2 已落地：`modules/auth/`（`POST /api/auth/login`，`@Public()` + 200）+ 全局 `AuditModule`（`modules/audit/audit.service.ts`，异步写 `audit_logs`、失败只记应用日志）。账号不存在/停用/密码错统一 `401 / ErrorCode.INVALID_CREDENTIALS /「账号或密码错误」`，账号不存在或停用时走 `PasswordService.verifyDummy`（同成本缓存哑哈希）消除耗时侧信道；`PasswordService` 因此新增 `verifyDummy`。登录限流由 T-2.7 已注册的 `login` 桶按 IP 执行，成功时更新 `last_login_at`、签发会话并写 `HttpOnly`/`SameSite` 签名 cookie。审计表扩展迁移 `20261226020000_audit_actor`：`audit_logs.user_id` 改为可空并新增 `actor`，用于未知账号失败登录记录（索引不变）。**登录约定**：公开路径已在 `SessionAuthService.isPublicApiPath` 登记；新增业务埋点统一注入 `AuditService`；顺带修复 `RequestLogInterceptor` 将 `AppError` 误记为 500 的问题（现按 `httpStatus` 记录）。
- T-3.3 已落地：`POST /api/auth/logout`（受认证守卫与 CSRF 保护）调用 `SessionService.revoke` 立即删除 MySQL 会话并 `SignedCookieService.clear` 清 cookie，写 `AUDIT_ACTIONS.LOGOUT` 操作日志；闲置超时沿用 T-2.3 的 `SESSION_IDLE_HOURS` 滑动续期与过期清理，前端 `apps/web/src/api/client.ts` 收到 401 自动跳登录。**登出约定**：logout 不加入 `SessionAuthService.isPublicApiPath`，必须携带有效会话与 CSRF token；清 cookie 仅清会话 cookie、保留 CSRF cookie 以便登录页提交。
- T-3.4 已落地：`GET /api/auth/me`（`AuthService.me` 复用实时会话身份，返回 `MeResult = { user: AuthUser }`）+ 前端 `api/auth.ts`、`context/AuthContext.tsx`、`router/RequireAuth.tsx`，`MainLayout` 显示用户名、角色标签与可用登出入口。**会话状态约定**：前端不信任本地缓存，挂载时以 `/api/auth/me` 核实；未登录访问任意受保护路由（含预览/日志/未知路由）跳 `/login?redirect=...`，主动登出固定回 `/login` 不带 redirect；`client.ts` 的 401 跳转在已处于 `/login` 时不重复 assign，避免刷新循环。后续页面一律放在 `RequireAuth` 内。
- T-3.5 已落地：`apps/web/src/components/auth/ChangePasswordNotice.tsx` 依据 `user.mustChangePassword` 在 `MainLayout` 持续显示改密警告与「立即修改」按钮，跳转 `/change-password`（表单由 T-3.6 实现）。**取舍记录**：按 §10 🔶 本版默认，仅提示与引导、不强制阻断其他操作。**联动约定**：T-3.6 改密成功清 `users.must_change_password` 后须调用 `AuthContext.refresh()` 刷新用户态，提示随之消失；T-3.6 完成时补跑「改完不再出现」端到端验收。
- T-3.6 已落地：`POST /api/auth/change-password` + `AUDIT_ACTIONS.CHANGE_PASSWORD` + `SessionService.revokeAllForUser(userId, exceptToken)`；事务内更新密码哈希、清 `must_change_password` 并撤销其他会话。**会话续期策略**：改密后保留当前会话（当前设备不掉线），其余会话立即失效；前端 `ChangePasswordPage` 三字段表单 + Modal 二次确认，成功后 `AuthContext.refresh()` 使 T-3.5 引导消失。T-3.5 的「改完不再出现」端到端验收已闭环。
- T-3.7 已落地：`modules/users/`（`AdminUsersController` 类级 `@SuperAdminOnly()` + `AdminUsersService`）提供 `GET/POST /admin/users`、`PATCH /admin/users/:id/status`、`POST /admin/users/:id/reset-password`。**账号约定**：创建仅产出 `SUB_ADMIN`；账号正则 `^[A-Za-z0-9_.-]{3,64}$`；初始密码由 `PasswordService.generateInitialPassword` 生成或可选自定义（须过强度策略），仅响应返回一次、不落日志；停用/重置密码均事务内撤销目标用户全部会话；禁止停用或重置当前登录超管账号。操作日志 `USER_CREATE`/`USER_STATUS_UPDATE`/`USER_PASSWORD_RESET`。
- T-3.8 已落地：`LoginPage`（账号密码表单 + 按 redirect/改密标记跳转）、`AdminUsersPage`（分页/筛选/空状态、创建、停用启用、重置密码与受控 Modal 二次确认、初始密码仅显示一次）、`api/admin-users.ts`，`MainLayout` 按角色显示菜单并新增「修改密码」入口。**前端约定**：`client.ts` 401 保留服务端消息、仅非登录接口触发会话失效跳转；登录页已登录跳转用 `redirectedRef` 避免与提交目标跳转竞态。**阶段 3 完成**（T-3.1～T-3.8）。
- T-4.1 已落地：`GET /api/uploads/config`（受认证保护）由 `modules/uploads/upload-config.*` 下发配置中心的扩展名白名单与上传阈值；`FileSafetyService` 提供 `allowedExtensions()` / `acceptAttribute()` / `allowedExtensionsHint()` / `unsupportedFormatError()`，非法格式提示携带当前允许扩展名，与 `@arkiv/shared` 的生成函数同源；`config.schema.ts` 启动交叉校验白名单扩展名须有 MIME/分类映射；前端 `api/upload-config.ts`、`context/UploadConfigContext.tsx`（登录后拉取、登出清空）、`components/upload/UploadFormatHint.tsx` 复用同一份响应。**上传白名单约定**：`config/default.yaml` / `UPLOAD_ALLOWED_EXTENSIONS` 是扩展名白名单唯一来源，前端 `accept` 与限制说明不得硬编码，一律从 `/api/uploads/config` 获取；新增扩展名须同时在 `@arkiv/shared` 的 `EXTENSION_MIME_MAP` 与分类映射中登记。
- T-4.2 已落地：`@arkiv/shared/src/upload-policy.ts` 的 `resolveUploadStrategy(size, policy)` 与 `formatBytes` 是前后端唯一判定入口；服务端 `UploadConfigService.resolveStrategy` 读配置中心阈值，前端 `useUploadConfig().decide` 读 `/api/uploads/config` 下发阈值，`UploadStrategyHint` 展示当前规则。**上传路径约定**：后续 T-4.3 直传接口、T-4.6 上传组件、T-5.2 分片初始化一律调用 `resolveUploadStrategy` 或 `UploadConfigService.resolveStrategy`，不得各自另写阈值判断；超限拒绝提示必须包含具体上限（可读值 + 精确字节数）。
- T-4.3 已落地：`POST /api/uploads/direct` 使用 `busboy@1.6.0`（显式声明在 `@arkiv/server` 依赖）+ `stream.pipeline` 流式处理；`StorageAdapter` 新增同根 `rename`；直传先写 `direct/<uuid>.part`，边收边算 SHA-256，等 busboy 全部字段与写管线结束后再做三重校验，通过后原子 rename 为 `<uuid>.<ext>`，失败/中断清理 `.part`。**流式上传约定**：`Busboy` 必须带 `defParamCharset: 'utf8'`（中文文件名），必须等 `finish` 与 `pipeline` 双完成（remark 字段可能在 file 之后）；直传接口仅接受 `resolveStrategy` 判为 `direct` 的文件，超限/超阈值提示走分片；本任务尚未写 `resources`，由 T-4.4 补齐。
- T-4.4 已落地：`@arkiv/shared/src/file-identity.ts` 固化 `file_key` 输入串（`sha256(normalizedName|size|lastModified|contentHash)`，规范化名 = trim + toLowerCase，lastModified 缺失记 0）；服务端 `FileIdentityService` + `ResourcesService.createFromDirectUpload` 在直传成功后写 `resources`（只存相对路径、`group_id` 不启用），`file_key` 唯一冲突或落库失败时删除已落盘文件，冲突返回 409；直传表单带 `lastModified` 字段。**资源落库约定**：所有上传链路（直传、后续分片合并）统一用 `FileIdentityService.computeFileKey` 生成 `file_key` 与 `resourcesService` 落库，禁止另写摘要算法或直接写相对路径；探针清理顺序固定为 `resources → audit_logs → sessions → users`（外键约束）。
- T-4.5 已落地：前端 `apps/web/src/utils/file-identity.ts` 用 Web Crypto 实现 `sha256HexAsync` / `sha256BlobAsync` / `computeFileKeyAsync` / `computeIdentityForFile`，与 `FileIdentityService` 共用 `@arkiv/shared` 的 `buildFileKeyInput`（直传范围使用，大文件由 T-5.2 分片摘要链路处理）；`ResourcesService` 按 `INSTANT_UPLOAD_ENABLED` 支持秒传，T-7.10 起语义为：仅命中物理文件存在且大小一致的正常资源，本人已有记录直接复用，他人命中新建独立元数据行共享同一物理文件（`uploader_id + file_key` 唯一），命中后清理本次新落盘文件；关闭或异常候选不命中，本人重复直传返回 409。**标识与删除约定**：前后端 file_key 算法已固化，不得改动拼接顺序或分隔符；大文件分片合并时必须用同一 `FileIdentityService.computeFileKey`；删除资源统一经 `ResourcesService.removeResourceById`，仅当同一 `relative_path` 无其他 `resources` 行引用时才删除物理文件。
- 当前已落地阶段 0～15 全部（128 / 128）及 v1.1 增量 T-16.1（超管删除子管理员，见 `docs/handoff/records/T-16.1.md`）；无下一任务，项目进入用户验收阶段（v1.0 定稿见 `docs/v1.0_验收与定稿.md`；T-15.6 性能验收见 `docs/reports/acceptance-performance-T15.6.md` 与 `docs/handoff/records/T-15.6.md`，T-15.5 安全与配置专项验收见 `docs/reports/acceptance-security-config-T15.5.md` 与 `docs/handoff/records/T-15.5.md`，T-15.4 预览/下载/删除/日志专项验收见 `docs/reports/acceptance-preview-delete-audit-T15.4.md` 与 `docs/handoff/records/T-15.4.md`，T-15.3 大文件专项验收见 `docs/reports/acceptance-large-T15.3.md` 与 `docs/handoff/records/T-15.3.md`，T-15.2 主链路/账号验收见 `docs/reports/acceptance-main-T15.2.md` 与 `docs/handoff/records/T-15.2.md`，T-15.1 启动说明/配置验证见 `docs/本地启动与配置说明.md` 与 `docs/handoff/records/T-15.1.md`，T-14.7 测试接入本地流程见 `docs/handoff/records/T-14.7.md`，T-14.6 文件校验/秒传/过期清理用例见 `docs/handoff/records/T-14.6.md`，T-14.5 删除一致性用例见 `docs/handoff/records/T-14.5.md`，T-14.4 下载测试与样本辅助见 `docs/handoff/records/T-14.4.md`，T-14.3 鉴权越权用例见 `docs/handoff/records/T-14.3.md`，T-14.2 分片测试与夹具增强见 `docs/handoff/records/T-14.2.md`，T-14.1 夹具约定见 `docs/handoff/records/T-14.1.md`）。阶段 14 用例统一复用 `apps/server/test/helpers/` 的 `startTestServer` / `createTestClient` / `createTestUser` / `cleanupTestUsers` 与 `helpers/chunked.ts`；根 `npm test` 已是类型检查 + 代码风格 + 三包测试统一入口（干净环境前置：`npm install`、本机 MySQL 启动、`.env` 配置、`npm run migrate`），保持 `npm run verify` 全绿与测试数据/临时目录可重复清理；阶段 15 验收探针统一使用临时工作目录与 `__probe_*` 账号并在结束时清理，不污染仓库默认 `storage/`、`temp/`（T-15.2 新增 `scripts/probe-acceptance-main.mjs` 固定端口 3281，含真实前端组件渲染与显式 `process.exit` 清理约定；T-15.3 新增 `scripts/probe-acceptance-large.mjs` 固定端口 3282，2GB 场景前置检查临时盘 > 7GB、探针实例需放宽分片限流桶并去掉宿主 `NODE_OPTIONS`/`BASH_ENV`，运行约 1 分钟，结束后删除 2GB 资源并重试清理隔离目录）。
- **预览与下载约定**：预览页与列表页下载入口集中在 `apps/web/src/api/preview.ts` 的 `resourceDownloadUrl`（指向 `/api/resources/:id/download`）；服务端内容读取一律经 `StorageAdapter.readStream`，禁止整文件读入；单段 Range 解析共用 `common/http/range.ts`；`PreviewType` 白名单在 `apps/server/src/modules/preview/preview-policy.ts`，`.csv` 归 `text`、Office 归 `unsupported`；下载审计按 `(userId, resourceId)` 30 秒窗口去重（Range 拖动不刷屏）。
- `.workbuddy/` 是 WorkBuddy 的项目内部记忆目录，已被 `.gitignore` 忽略，**不属于仓库内容、不要读取其中内容作为需求依据、也不要提交**。

### 1.1 目录骨架（阶段 0 已落地的部分）

```
apps/
  server/                        NestJS 后端
    src/
      modules/                   auth / users / uploads / chunks / resources / preview / download / audit
      common/                    守卫、拦截器、异常过滤器、错误码、日志接入
      config/                    配置服务与 schema 校验
      database/                  连接池、数据访问层、事务工具
      storage/                   存储适配层（本地磁盘实现）
    test/                        关键路径测试
  web/                           React + TS + Vite + Ant Design
    src/
      pages/                    页面
      components/
        upload/                  直传与分片上传组件
        preview/                 预览组件
      api/                      请求封装
      router/                   路由
    public/                      静态资源
packages/shared/src/             前后端共享 DTO / types / constants
prisma/migrations/               迁移脚本
scripts/                         初始化、巡检等脚本
config/                          配置文件
```

- 骨架内**只有 `.gitkeep` 空占位文件**（共 25 个，仅叶子目录），用于让 Git 跟踪空目录；目录职责以上表与 `TODO_实施拆解_v0.3.md` 的 T-0.1 为准。有真实文件后可删除对应 `.gitkeep`。
- 目录设计遵循 §6.4 分层（路由/控制器 → 服务 → 数据访问 → 存储适配）：`modules/` 内业务模块不得直接写 SQL 或直接操作 `fs`，统一走 `database/` 与 `storage/`；`database/`、`storage/`、`common/`、`config/` 不得反向依赖 `modules/`。该约束由 `scripts/check-layering.mjs` 静态检查固化，运行 `node scripts/check-layering.mjs`（违规退出码 1），每个功能点提交前建议跑一次。
- `docs/handoff/` 是按功能点交接的文档目录：`HANDOFF.md` 为总索引与当前状态，`records/T-x.x.md` 为单任务交接卡。新会话续做时先读 `HANDOFF.md`。
- 运行时的存储根目录与分片临时目录（`storage/`、`temp/`）**不建在仓库内**，路径由配置决定并已在 `.gitignore` 忽略；不要提交任何上传产物与临时分片。

## 2. 权威文档与优先级

| 优先级 | 文件 | 作用 |
| --- | --- | --- |
| 1 | `需求文档_v0.3_技术基线版.md` | **需求唯一来源**：FR 编号、§5 分片章节、§6 非功能、§7 选型、§8 验收 15 条 |
| 2 | `TODO_实施拆解_v0.3.md` | **实施顺序与验收口径**：16 阶段、128 个任务点、附录 A/B 覆盖对照、附录 C～G 草案与清单 |
| 3 | `AGENTS.md`（本文件） | Agent 协作规则、红线约定、自检清单 |
| 4 | `README.md` | 面向人的仓库介绍，不承载需求定义 |

冲突时以高优先级文件为准；发现文档间不一致，**先指出并更新需求/TODO，不要静默按自己的理解改代码**。FR 编号沿用 v0.1/v0.2/v0.3（跳号表示被砍/暂缓），**不要重编号、不要复用跳号**。

生产部署与运维以 `docs/部署与运维文档_v1.1.md` 为准（2027-01-02 已按云服务器只读复核更新：Ubuntu 24.04.5 / 2 vCPU / 1.7 GiB / 40 GB 无 swap；Nginx 1.24.0 + certbot 2.9.0；`knowledge-blog` 占 `127.0.0.1:3000`；系统 Node **v24.24.0**/npm 11.21.3；未装 MySQL；仓库已在 `/opt/arkiv` clean `601bddb`；直接以 `/opt/arkiv` 部署，Arkiv 用 3001、Node 22 独立装 `/opt/node22`、新装 MySQL 8.0.46、`arkiv` 用户 home `/home/arkiv`；含与既有服务共存边界、DNS/HTTPS、systemd、备份恢复、日志监控、升级回滚、故障排查）；云服务器上同样不使用 Docker/容器，MySQL 直接安装。该文档**尚未执行部署**，本次仅修改文档，未动服务器/代码。

## 3. 硬性约定（红线，任何 Agent 不得绕过）

### 3.0 操作边界（2026-12-27 用户补充）

- 用户授予完全访问权限，但**不得影响与本项目无关的功能**：只改动本仓库（开发机 `E:/workspace/code/arkiv` 或云服务器当前工作目录 `/opt/arkiv`）内的文件，以及本项目运行所需的本机 MySQL `arkiv` 库；不修改系统级配置、其他项目、个人目录或无关服务；云服务器上不得停止/改动既有 `knowledge-blog.service`、`/usr/bin/node`、主站 Nginx/证书。部署/预检动作须按用户当次授权执行（2027-01-02 仅授权只读预检与文档更新）。

### 3.1 本地环境

- ✅ **本机直接安装 MySQL 8.x 并以本地服务运行**，应用连 `127.0.0.1:3306`（端口/账号配置化）。
- ❌ **不使用 Docker / 容器 / 镜像**：仓库不得出现 Dockerfile、compose 文件、容器启动脚本；启动说明只写本机 MySQL 的安装确认与建库步骤。
- ❌ **不引入 SQLite 兜底**（避免与生产库行为不一致）。除本机 MySQL 外不依赖其他外部服务。
- 公网主机部署方案见 `docs/部署与运维文档_v1.1.md`（2027-01-02 按云服务器只读复核更新，尚未执行）：云服务器同样直接安装 MySQL 8.x / Node 22 / Nginx，不使用 Docker / 容器；当前仓库已在 `/opt/arkiv`（勿嵌套 clone），**受既有 `knowledge-blog` 占用 3000 与系统 Node v24.24.0（不满足 `>=22 <23`）限制，Arkiv 用 3001、Node 22 独立装 `/opt/node22`、MySQL 8.0.46 新装**；上线前须先完成该文档 §8.1 的反向代理真实 IP 与登录限流改造（建议 T-17.1）。

### 3.2 功能范围

- 功能范围按 v0.2 **收敛**：主链路为「登录 → 上传 → 列表检索 → 在线预览 → 下载源文件 → 删除」。
- `TODO_实施拆解_v0.3.md` 附录 F 是**明确不做清单**。不要顺手添加回收站、Office 在线预览、转码、目录/标签、缩略图、外链分享、水印、2FA、配额、全文检索、移动端适配、容器编排等。
- 仅有的"预留"是：`group_id` 字段（不启用）、Office 转换器接口（空实现/未启用）。

### 3.3 实现质量（功能收敛 ≠ 实现降级）

- 按**可直接上生产**标准：连接池与参数化查询（禁止拼接 SQL）、索引、事务、流式 IO（禁止整文件读入内存）、统一错误处理、结构化日志、限流、关键路径自动化测试。
- 所有接口**服务端鉴权 + 数据归属校验**（含 5 个分片接口）；前端隐藏按钮不算权限控制。会话状态与上传任务状态**落 MySQL**，无状态可重启续传。
- 数据库只存**相对路径**；文件读写收敛到**存储适配层**（本版本地磁盘实现），便于后续换对象存储；配置全部外置，禁止硬编码本机路径与阈值；单进程轻量、按需读取（Range / 按页）。
- 界面中文，桌面端 Chrome / Edge 最近两个大版本，不做移动端适配。

### 3.4 技术基线（§7，未获确认前不要擅自更换）

Node.js LTS 20/22 + TypeScript ｜ NestJS ｜ MySQL 8.x + Prisma（或 TypeORM）｜ React + TS + Vite + Ant Design ｜ pdf.js ｜ 原生 `<video>` + HTTP Range ｜ busboy + `stream.pipeline` ｜ dotenv + zod/joi ｜ httpOnly + SameSite 签名 cookie（不引 Redis）｜ pino ｜ Vitest/Jest。
> R5 待用户确认选型组合；`Node.js 体系` 与 `MySQL` 两条不可变。

### 3.5 本版重点：大文件分片上传与断点续传（需求 §5、FR-17/FR-80～86）

- 阈值 >20MB 走分片（≤20MB 直传）、分片 5MB（1～20MB）、并发 4、单文件上限 2GB、任务 24h 过期，全部可配置。
- `file_key` = 文件名 + 大小 + 最后修改时间 + 内容摘要，用于续传识别与秒传（FR-18，可配置关闭）。
- 合并必须流式 `stream.pipeline` 按序拼接 + 状态锁 + 事务内写 `resources` 与清理，**2GB 合并常驻内存 < 100MB**。
- 5 个接口：初始化 / 上传分片 / 查询进度 / 合并 / 取消；§5.3 的 **11 类异常场景**必须逐条覆盖（TODO 阶段 5/6/7 + T-15.3）。
- 未合并完成前**不写 `resources`**、列表不可见，不允许孤儿文件或脏记录。

## 4. 工作方式约定

1. **按任务号逐点实现**：用户会"一个功能点一个功能点"推进。开工前必读该任务在 `TODO_实施拆解_v0.3.md` 中的「映射 / 依赖 / 做法 / 完成标准」，并用附录 A 反查需求编号、附录 B 反查验收条目。
2. **遵守统一 DoD**（TODO 使用说明第 4 条）：不破坏已完成主链路、配置化、鉴权与日志、流式 IO、可手工复现验收点。
3. 一次只推进一个任务点，完成后把对应 `- [ ]` 勾成 `- [x]`，并在文末「进度记录」表追加一行（任务号 + 日期 + 关键结论/遗留问题）。
4. 需要偏离需求时：**先向用户说明并更新需求文档/TODO**，再动代码；不要制造"文档说 A、代码做 B"的长期偏差。
5. 不要提前实现后续阶段的功能；测试可集中在阶段 14，但关键路径（分片幂等、鉴权越权、下载字节一致性、删除清理）不可省。

## 5. Git 与文件约定

- 分支 `main`，远端 SSH；**commit 信息简短精要**（沿用 `docs: 添加需求文档 v0.3` 这类风格），本次会话的本地 git 身份为 rtz / 2998184676@qq.com。
- 不提交：`.workbuddy/`、`.env` 及 `.env.*`（`!.env.example` 保留）、`node_modules/`、`dist/`、`build/`、`*.log`、`/storage/` 与 `/temp/`（仅仓库根目录的运行时上传产物与临时分片，勿写成无斜杠前缀以免误伤 `apps/server/src/storage/`）、编辑器文件。
- 不做 force push、不跳过 hooks、不擅自改写提交历史；文档类改动优先单独提交。

## 6. 开工前自检清单

- [ ] 已读 `需求文档_v0.3_技术基线版.md` 的相关章节（尤其 §5、§6、§8）与 TODO 对应任务。
- [ ] 确认没有引入 Docker / 容器 / SQLite 兜底，没有新增附录 F 中的功能。
- [ ] 确认配置化、流式 IO、服务端鉴权与归属校验、结构化日志都没有被绕过。
- [ ] 确认本次改动只对应**一个任务号**，且完成标准可复现。
- [ ] 完成后已勾选 TODO、追加进度记录，并同步相关附录（如接口/配置清单有变化）。

## 7. 待确认项（不阻塞开工）

R1 删除不可恢复、R2 操作日志保留、R3 2GB/5MB/4/24h、R4 名称与界面风格、R5 选型组合、R7 秒传开关——按需求文档 §10 建议默认值执行，定稿前统一答复。**R6 已确认：本机直接安装 MySQL 8.x，不使用 Docker / 容器。**
