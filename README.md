# Arkiv · 资源管理系统

多管理员登录的 Web 资源管理系统，把各类文档与媒体文件集中上传、在线预览、下载、删除。本仓库由 AI 辅助维护，需求与实施计划以文档形式先行沉淀。

> **当前状态：阶段 0～15 全部完成（128 / 128；T-15.1 本地启动说明与配置改动生效验证、T-15.2 主链路演示与账号验收、T-15.3 大文件专项验收、T-15.4 预览/下载/删除/日志专项验收、T-15.5 安全与配置专项验收、T-15.6 性能验收与 R1～R7 收口均已落地，v1.0 定稿见 `docs/v1.0_验收与定稿.md`，等待用户验收）；验收期间新增 v1.1 增量 T-16.1：超管可删除子管理员（子管理员无权限；名下有资源或未完成上传任务时提示数量并二次确认强制删除，历史操作日志保留），见 `docs/handoff/records/T-16.1.md`。2027-01-02 在云服务器当前工作目录 `/opt/arkiv` 重新只读复核并更新生产部署与运维文档为 `docs/部署与运维文档_v1.1.md`（目标 https://arkiv.lskk.cloud；**尚未执行部署**；本次仅更新文档并推送，未动服务器/代码；已实测服务器 39.107.36.143：Ubuntu 24.04.5、2 vCPU / 1.7 GiB / 40 GB 无 swap（复核可用 ~0.46 GiB）；已有 Nginx 1.24.0 + certbot 2.9.0，主站 `knowledge-blog` 占用 `127.0.0.1:3000`、系统 Node 现为 v24.24.0 / npm 11.21.3（不满足 `>=22 <23`），**未安装 MySQL**；仓库已在 `/opt/arkiv`（clean，`601bddb`，无依赖/.env/构建）；文档据此采用当前 `/opt/arkiv` 直接部署（勿嵌套 clone）、独立 `arkiv` 用户（home `/home/arkiv`）、Arkiv 端口 3001、独立安装 Node 22 到 `/opt/node22`、新装 MySQL 8.0.46，并列明与既有服务共存边界、DNS/HTTPS、部署步骤、备份/日志/升级回滚/故障排查及上线前阻塞项「反向代理真实 IP 与登录限流」）。阶段 14 自动化测试已完成：T-14.1 测试框架与夹具、T-14.2 分片初始化/续传/合并幂等测试、T-14.3 鉴权与越权测试、T-14.4 下载字节一致性测试、T-14.5 删除清理一致性测试、T-14.6 文件校验/秒传/过期清理补充测试、T-14.7 根 `npm test` 一条命令串联 typecheck + lint + 三包测试。阶段 13 安全、性能与可靠性加固已完成全接口鉴权矩阵、上传目录隔离、组合攻击回归、统一错误响应不泄露、敏感操作确认与日志、性能压测、2GB 合并/下载内存与流式核查、§6.5 预埋约束逐条走查、兼容性与中文提示文案打磨。** 需求范围已收敛到 v0.3 技术基线版，实施计划拆解为 128 个可逐点完成的任务；登录与账号管理、小文件直传、大文件分片上传后端 5 个接口及前端分片识别、逐片摘要、初始化续传、并发池、单片自动重试、实时进度/速度/剩余时间、暂停继续与取消、自动合并与缺失分片自动补传、未完成任务续传提示与放弃取消、异常场景（畸形分片、合并中断恢复幂等、取消清理、过期回收、越权、磁盘满、秒传判定与引用计数、上传中断一致性巡检）、资源列表检索（游标分页/组合筛选/转义模糊搜索/三字段排序/列表页 UI/多选与批量状态/万级性能压测）、在线预览（鉴权流式 + Range、PDF 按页分块、图片按需、视频 Range 拖动、文本编码兜底与消毒、Office 仅下载、按需读取性能核查）、源文件下载（原始文件名还原、单段 Range / ETag / If-Range、2GB 流式内存核查、操作日志与静态 URL 拦截）、资源删除（单条与批量逐条归属校验、启动孤儿文件巡检、二次确认与「不可恢复」提示、权限 UI 收敛、删除写操作日志与三态反馈）、操作日志（六类事件统一异步埋点、六字段完整与可信 IP、仅超管只读查询与筛选分页、中文操作日志页面、应用日志与操作日志物理分离）均已落地并本地实测。功能点交接文档见 `docs/handoff/HANDOFF.md`（新会话续做先读它），进度以 `TODO_实施拆解_v0.3.md` 的勾选为准。

---

## 仓库里有什么

| 文件 | 说明 |
| --- | --- |
| `需求文档_v0.3_技术基线版.md` | **需求唯一来源**：角色权限、FR 编号、§5 大文件分片上传与断点续传、§6 非功能需求、§7 技术选型、§8 验收 15 条 |
| `TODO_实施拆解_v0.3.md` | **实施计划**：16 个阶段、128 个任务点（含依赖、规模、完成标准），附录含需求↔任务对照、验收对照、5 张表字段草案、接口清单、配置清单、明确不做清单、待确认项 |
| `AGENTS.md` | **AI Agent 入口说明**：后续读取本仓库的 Agent 必读，规定权威文档顺序、硬性约定、工作方式与 Git 约定 |
| `docs/handoff/HANDOFF.md` | **功能点交接总览**：环境事实、当前状态、新会话恢复流程；`records/T-x.x.md` 为单任务交接卡 |
| `docs/本地启动与配置说明.md` | **本地启动与配置说明**（T-15.1）：环境要求、首次启动步骤、配置项与交叉约束、改动生效验证（报告见 `docs/reports/startup-config-T15.1.md`） |
| `docs/reports/acceptance-main-T15.2.md` | **主链路与账号验收记录**（T-15.2，§8.2～§8.5）：登录与未登录拦截、子管理员创建/停用/重置密码、PDF/Word/Excel/图片/MP4 上传与非法/超限拒绝、多文件进度与失败重试、列表页元信息；探针 `scripts/probe-acceptance-main.mjs` |
| `docs/reports/acceptance-large-T15.3.md` | **大文件专项验收记录**（T-15.3，§5.6 四条 / §8.6～§8.8）：2GB 上传与下载 SHA-256 一致、60% 中断续传不重传、合并/下载 RSS 增量 < 100MB、单片失败重试与取消/过期无残留；探针 `scripts/probe-acceptance-large.mjs` |
| `docs/reports/acceptance-preview-delete-audit-T15.4.md` | **预览/下载/删除/日志专项验收记录**（T-15.4，§8.9～§8.12）：PDF 分页、图片缩放切换、MP4 拖动/全屏、不支持格式与下载、流式 Range、删除二次确认/越权 403/磁盘清理、操作日志查询与应用日志定位异常；16 个探针复跑结果 |
| `docs/reports/acceptance-security-config-T15.5.md` | **安全与配置专项验收记录**（T-15.5，§8.13/§8.14）：猜测 URL 全拦截、上传任务越权 `403`、路由鉴权矩阵、伪装/穿越/XSS/CSRF 回归、配置改动重启生效与非法配置启动失败 |
| `docs/reports/acceptance-performance-T15.6.md` | **性能验收记录**（T-15.6，§8.15）：常规接口 P95、万级列表/搜索/排序 P95、EXPLAIN 走索引、80 并发连接池峰值、慢查询日志脱敏；探针 `scripts/probe-perf-hardening.mjs` |
| `docs/v1.0_验收与定稿.md` | **v1.0 验收与定稿**（T-15.6）：交付内容、§8 验收 15 条逐条结论与证据、R1～R7 遗留问题收口、范围边界与版本记录 |
| `docs/handoff/records/T-16.1.md` | **超管删除子管理员**（v1.1 增量，2026-12-29 验收期间新增）：权限边界、409 数量提示与 `force=true` 强制删除、资源/文件/上传任务清理、历史操作日志保留与探针验证 |
| `docs/部署与运维文档_v1.1.md` | **生产部署与运维文档**（v1.1，2027-01-02 按云服务器只读复核更新，**尚未执行部署**）：目标 https://arkiv.lskk.cloud；云服务器实测预检与缺口（含仓库已在 `/opt/arkiv` clean `601bddb`、系统 Node v24.24.0/npm 11.21.3、未装 MySQL、复核可用内存 ~0.46 GiB、DNS 仍 NXDOMAIN、root `authorized_keys` 为空）、与既有 `knowledge-blog` 共存边界、DNS/HTTPS、当前 `/opt/arkiv` 直接部署、Node 22 独立安装（`/opt/node22`）/MySQL 8.0.46/Nginx（Arkiv 端口 3001）/systemd/certbot 部署步骤、上线验收清单、备份恢复、日志监控、升级回滚、故障排查与安全清单；含上线前阻塞项「反向代理真实 IP 与登录限流」分析 |
| `scripts/check-layering.mjs` | 分层调用方向静态检查（T-0.1）：`node scripts/check-layering.mjs`，违规退出码 1 |
| `README.md` | 本文件，面向人的仓库说明 |
| `.gitignore` | 忽略 `.workbuddy/`、依赖与构建产物、`.env*`、日志、编辑器文件 |

`.workbuddy/` 为 WorkBuddy 项目内部记忆目录，已忽略、不入库。

## 代码目录骨架

```
apps/
  server/src/{modules,common,config,database,storage}/   NestJS 后端（分层 + 8 个业务模块）
  server/test/                                           关键路径测试
  web/src/{pages,components,api,router}/                 React + Vite 前端
  web/public/                                           静态资源
packages/shared/src/{dto,types,constants}/               前后端共享类型与常量
prisma/migrations/                                      迁移脚本
scripts/                                                初始化与巡检脚本
config/                                                 配置文件
```

- `apps/server`、`apps/web`、`packages/shared`、`prisma`、`scripts`、`config` 已按分层约束落地源码与配置；职责与分层约束详见 `AGENTS.md` §1.1。
- 业务模块（`apps/server/src/modules/*`）不直接写 SQL 或直接操作文件，统一走 `database/` 与 `storage/` 适配层（需求 §6.4）。
- 运行时存储根目录与分片临时目录（`storage/`、`temp/`）由配置决定、不放在仓库里，已在 `.gitignore` 中以 `/storage/`、`/temp/` **仅忽略仓库根目录**（避免误伤 `apps/server/src/storage/` 源码目录）。

## 本版目标与范围

**主链路**：登录 → 上传 → 列表检索 → 在线预览 → 下载源文件 → 删除。

- 超管 + 若干子管理员；完全共享资源池；子管理员不可删他人文件；关闭自助注册。
- PDF / 图片 / 视频 / 文本可站内预览，Office 类仅下载。
- **本版重点**：大文件分片上传与断点续传（>20MB 走分片、分片 5MB、并发 4、单文件上限 2GB、任务 24h 过期、合并内存 <100MB），支持刷新页面/关闭浏览器后重新选同一文件续传。
- 功能范围收敛，但实现质量按**可直接上生产**要求：MySQL 连接池与索引、流式 IO、事务、结构化日志、限流、服务端鉴权、关键路径测试。
- 明确不做：回收站、Office 在线预览、转码、目录/标签、缩略图、外链分享、水印、2FA、配额、全文检索、移动端适配、容器编排与多机部署等（完整清单见 TODO 附录 F）。
- 公网部署方案后续单独出，本版不涉及 HTTPS、域名、反向代理、备份与监控。

## 技术栈（需求 §7）

| 层 | 选型 |
| --- | --- |
| 运行时 / 语言 | Node.js LTS（20 或 22）+ TypeScript |
| 后端 | NestJS |
| 数据库 | MySQL 8.x + Prisma（或 TypeORM），迁移脚本管理 |
| 前端 | React + TypeScript + Vite + Ant Design |
| 预览 | pdf.js、原生 `<video>` + HTTP Range、轻量图片查看 |
| 文件处理 | Node `stream` / `stream.pipeline`、busboy |
| 配置 / 日志 / 测试 | dotenv + zod/joi、pino、Vitest/Jest |
| 会话 | httpOnly + SameSite 签名 cookie，会话状态落 MySQL（不引 Redis） |

> 具体组合仍待确认（R5），但 **Node.js 体系** 与 **MySQL** 不变。

## 本地环境前提

- ✅ **本机直接安装 MySQL 8.x 并以本地服务运行**，应用连 `127.0.0.1:3306`，连接信息与端口配置化。
- ❌ **不使用 Docker / 容器 / 镜像**，仓库不提供 Dockerfile、compose 或容器启动脚本。
- ❌ 不引入 SQLite 兜底，保持与生产库行为一致。
- 除本机 MySQL 外不依赖其他外部服务；单进程、低内存，参数（连接池、分片并发、限流阈值）可配置，便于后续部署到小规格演示云主机。
- 公网部署方案见 `docs/部署与运维文档_v1.1.md`（2027-01-02 按云服务器只读复核更新，尚未执行）：云服务器上同样直接安装 MySQL 8.x / Node 22 / Nginx，不使用 Docker / 容器；当前仓库已在 `/opt/arkiv`（clean `601bddb`，勿嵌套 clone），受既有 `knowledge-blog` 占用 3000 与系统 Node v24.24.0（不满足 `>=22 <23`）限制，Arkiv 用 3001、Node 22 独立装 `/opt/node22`、MySQL 8.0.46 新装；上线前须先完成部署文档 §8.1 反向代理真实 IP 与登录限流改造（建议 T-17.1），并先添加 `arkiv.lskk.cloud` DNS 解析。

## 快速开始

**现阶段（阶段 0～15 全部完成，128 / 128，等待用户验收）**：已有 npm workspaces、TS strict / ESLint / Prettier 基线、`config/default.yaml` + `.env.example` 全量配置清单、MySQL 连通与索引校验脚本、存储一致性巡检脚本、忽略规则与敏感信息检查、**Vite + React + AntD 中文前端**（登录 / 改密 / 账号管理 / 上传面板与直传 / 上传配置）、**NestJS 后端**（会话鉴权与 CSRF、三维限流、pino 结构化日志、子管理员管理、小文件流式直传、大文件分片上传 5 个接口与 2GB 流式合并、异常场景与幂等/清理/秒传）、**`@arkiv/shared` 共享类型与常量**，以及 **Prisma 数据模型与可重复执行/可回滚的迁移脚本**。`npm install` 后可用 `npm run dev`（一条命令并行拉起前后端：后端 3000、前端 5173；Vite proxy 转发 `/api` 与 `/health`）、`npm run verify`、`npm run build`、`npm run migrate`、`npm run check:db`、`npm run check:indexes`、`npm run check:consistency`（只读巡检资源记录 / 最终文件 / 临时分片一致性，异常退出码 1）、`npm run seed`、`npm test`（类型检查 + 代码风格 + Vitest 三包测试，一条命令，见下节）。typecheck / lint / 格式检查、分层与敏感信息检查、三包构建、`/health`、`check:db`、`check:indexes`、迁移与首个超管 seed、三包 Vitest 测试及各功能点探针均为真实校验；阶段 14 自动化测试已完成，阶段 15 本地联调与验收全部完成（T-15.1 本地启动说明与配置生效验证、T-15.2 主链路与账号验收、T-15.3 大文件专项验收、T-15.4 预览/下载/删除/日志专项验收、T-15.5 安全与配置专项验收、T-15.6 性能验收与 R1～R7 收口，均已完成并留报告；v1.0 定稿见 `docs/v1.0_验收与定稿.md`，等待用户验收）。

**本地 MySQL 与初始化步骤**（完整版与配置清单见 [`docs/本地启动与配置说明.md`](docs/本地启动与配置说明.md)，配置改动实测见 [`docs/reports/startup-config-T15.1.md`](docs/reports/startup-config-T15.1.md)）：

1. 确认本机 MySQL 8.x 已安装并运行（Windows：`Get-Service MySQL80` 为 Running；`mysql --version` 为 8.x）。
2. 用本机客户端以管理员账号建库与账号（`utf8mb4` / InnoDB），`<你的密码>` 自行设定：

   ```sql
   CREATE DATABASE IF NOT EXISTS arkiv CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci;
   CREATE USER IF NOT EXISTS 'arkiv'@'127.0.0.1' IDENTIFIED BY '<你的密码>';
   GRANT ALL PRIVILEGES ON arkiv.* TO 'arkiv'@'127.0.0.1';
   FLUSH PRIVILEGES;
   ```

3. 复制 `.env.example` 为 `.env`，填写 `DB_PASSWORD`（`DATABASE_URL` 留空时自动由连接字段组装）与 `SESSION_SECRET`（用 `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"` 生成 ≥32 位随机值，占位 `CHANGE_ME` 会导致启动失败）；其余可覆盖项见 `.env.example`，默认值在 `config/default.yaml`（`.env` 不入库）。
4. `npm install` → `npm run check:db`（打印 MySQL 版本、库、字符集与引擎，即连通成功）→ `npm run migrate`（应用 Prisma 迁移，可重复执行）→ `npm run check:indexes`（核对索引与唯一约束）→ `npm run seed`（创建首个超管，账号与密码来自本地 `.env` 的 `ADMIN_INITIAL_USERNAME` / `ADMIN_INITIAL_PASSWORD`，幂等）→ `npm run dev`。
5. 迁移管理：`npm run migrate:status` 查看版本；`npm run migrate:rollback -- --confirm` 回滚最近一次迁移（默认 dry-run，会删除表内数据），`--to <迁移名>` 回滚到指定迁移（含），`npm run migrate:reset -- --confirm` 一键重建本地库（回滚全部 + 重新迁移 + 索引校验）。
6. 按 `TODO_实施拆解_v0.3.md` 的任务号推进，逐个勾选并完成文末进度记录表；跨会话续做先读 `docs/handoff/HANDOFF.md`。

> `npm run dev` 会同时启动后端（默认 `SERVER_PORT=3000`，`/health` 无前缀）与前端（默认 `WEB_PORT=5173`）；端口均由环境变量配置化，`SERVER_PORT` 同时决定 Vite dev proxy 的后端目标。`curl http://127.0.0.1:3000/health` 与 `curl http://127.0.0.1:5173/health` 均返回 `{"app":"ok","db":"up|down"}`，前端 Layout 头部实时展示该状态。

### 如何运行自动化测试

**一条命令（类型检查 + 代码风格 + 三包测试）：**

```bash
npm test
```

- 根脚本 `npm test` 依次运行：`npm run typecheck`（三包 TypeScript strict 类型检查，server 含 `tsconfig.test.json`）→ `npm run lint`（`eslint .` + `prettier --check`）→ `npm run test:workspaces`（三包 Vitest：`@arkiv/shared`、`@arkiv/web`、`@arkiv/server`；server 会先 `nest build` 再跑 `test/**/*.test.ts`）。任何一步失败即非零退出。
- **干净环境前置**：Node 22 / npm 10（执行一次 `npm install`）；本机 MySQL 8.x 直接安装并已启动；按 `.env.example` 配置根 `.env`（`npm run check:db` 可先确认连通）；执行 `npm run migrate` 建表。之后 `npm test` 无需其他操作。
- **不依赖公网服务**：测试运行时只访问本机 MySQL（`127.0.0.1:3306`）与本机临时目录，不调用任何外部服务（仅首次 `npm install` 需要拉取依赖）。
- 服务端测试复用根 `.env` 配置的 `arkiv` 库（应用账号只需 `arkiv.*` 权限，不需要建库权限），通过 `__test_` 唯一前缀账号 + `afterAll` 清理或事务回滚隔离数据，不会改动开发数据；如需指向独立测试库可设置 `TEST_DB_NAME`。
- 服务端集成测试用 `startTestServer()` 在空闲端口启动真实后端进程，并把 `storage`/`temp` 指向系统临时目录下的独立目录（不触碰仓库根 `storage/`、`temp/`），结束后自动停止进程并清理目录。
- 服务端关键路径用例覆盖：测试夹具与隔离目录、分片初始化/续传/合并幂等与中断恢复、鉴权与越权、下载字节一致性与 Range 边界、删除清理一致性与故障补偿、文件校验/秒传开关/过期任务懒回收与启动巡检/磁盘空间不足/畸形分片。
- 分层运行：只跑类型检查 `npm run typecheck`、只跑风格 `npm run lint`、只跑三包测试 `npm run test:workspaces`；单独运行某包：`npm test -w @arkiv/shared`、`npm test -w @arkiv/web`、`npm test -w @arkiv/server`。
- 提交前统一校验仍可用 `npm run verify`（等价于共享包构建 + 分层检查 + 敏感信息检查 + `prisma:validate` + `npm test`）；存储一致性只读巡检为单独的 `npm run check:consistency`（需本机数据库与存储目录，不包含在 `npm test` 内）。
- 可选 2GB 下载一致性用例默认跳过，需要约 4GB 临时磁盘空间与约 40s：`ARKIV_TEST_LARGE_DOWNLOAD=1 npm test -w @arkiv/server`（在 WorkBuddy 沙箱中建议前置 `NODE_OPTIONS=` 清空注入，避免临时文件被转入回收站）。

验收口径见需求文档 §8 的 15 条，其中大文件专项为 §5.6 / §8.6～8.8。

## 开发流程约定

- 一次只推进**一个任务点**（编号形如 `T-5.7`），开工前读该任务的「映射 / 依赖 / 做法 / 完成标准」及需求对应章节。
- 完成后勾选 TODO 中的 `- [ ]` → `- [x]`，并在「进度记录」表追加一行（任务号 + 日期 + 关键结论/遗留问题）。
- 不擅自扩大功能范围；与需求有偏离时先更新需求文档/TODO 再改代码。
- 所有接口服务端鉴权与数据归属校验；配置外置、流式 IO、结构化日志为统一完成标准（详见 TODO 使用说明与 `AGENTS.md`）。

## Git 仓库信息

- 默认分支：`main`；远端：`git@github.com:consciousl/arkiv.git`（SSH）。
- 首个提交：`22108c5 docs: 添加需求文档 v0.3`。
- Commit 信息简短精要（如 `docs: ...`、`feat: ...`）；不做 force push、不跳过 hooks。
- 忽略规则：`.workbuddy/`、`.env` 与 `.env.*`（保留 `!.env.example`）、`node_modules/`、`dist/`、`build/`、`*.log`、编辑器与系统文件；后续上传产物与临时分片也不入库。

## 待确认项

需求文档 §10 列出 R1～R7，均不阻塞开工，定稿前统一答复即可。其中 **R6 已确认：本地 MySQL 直接本机安装、不使用 Docker / 容器**；其余按建议默认值执行（删除不可恢复、操作日志保留、2GB/5MB/并发4/24h、名称「Arkiv 资源管理系统」、推荐选型组合、秒传保留可配置关闭）。
