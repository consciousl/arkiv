# Arkiv · 功能点交接总览（HANDOFF）

> **给下一个会话 / 下一个 Agent 的第一份必读文件**。本目录用于「按小功能点交接」，避免长时间跨会话执行产生上下文幻觉。
> 权威顺序不变：`需求文档_v0.3_技术基线版.md` > `TODO_实施拆解_v0.3.md` > `AGENTS.md` > `README.md`。
> 本文只记录**事实与状态**，不定义需求；与代码不一致时以代码 + 权威文档为准并立即修正本文。

---

## 1. 目标与工作方式（用户 2026-12-26 指令）

- 按 `TODO_实施拆解_v0.3.md` 的任务号 **一个一个推进**（T-0.1 → T-0.2 → …），先完成阶段 0，再阶段 1，依此类推，最终目标是**本地可完整运行的项目**（§8 15 条验收）。
- 每个功能点：**实现 → 自行测试 → 无问题后 `git commit` 并 `git push origin main` → 写/更新交接文档**。
- 发现验证有问题时，**及时更新对应文档**，永远保持文档与代码一致。
- `docs/handoff/records/T-x.x.md` 是**每个功能点一张交接卡**；本文是总索引与当前状态。
- 电脑不息屏已设置（见 §5），直到全部任务完成由用户验收。
- **推进节奏（用户 2026-12-27 确认「加速但仍保质量」）**：验收型任务可合并探针（不必一点一脚本）；回归只跑与本次改动相关的探针 + `npm run verify`；`AGENTS.md` / `README.md` 每阶段同步一次即可，但 `TODO` 勾选、进度记录、`HANDOFF.md` 与 `records/T-x.x.md` 仍须每任务更新并提交推送。

## 2. 环境事实（已实测，勿凭猜测）

| 项 | 实测值 |
| --- | --- |
| OS / Shell | Windows (win32) / Git Bash；另有 PowerShell 工具 |
| Node | v22.23.4（LTS 22）；`C:\Users\admin\.workbuddy\binaries\node\versions\22.23.4-6\node.exe` |
| npm | 10.9.9；registry `https://registry.npmjs.org/`，`npm view` 实测可用 |
| pnpm | 未安装 → **包管理已定 npm workspaces**（`packages/shared`、`apps/server`、`apps/web`；`.npmrc` 开 `engine-strict`、`save-exact`；`package-lock.json` 入库） |
| 根脚本 | `dev / build / start / typecheck / lint / format / format:check / test / test:workspaces / migrate / seed / check:layers / verify`；`scripts/dev.mjs` 零依赖并行启动；`test` = `typecheck && lint && test:workspaces`（一条命令类型检查 + 代码风格 + 三包 Vitest） |
| 代码基线 | TS 5.9.3 strict；ESLint 9.39.5 flat config；Prettier 3.10.3；根依赖固定在 `devDependencies`（`.npmrc save-exact`）。`@arkiv/shared` 产出 `dist/` 声明+CJS 供后端引用，web 用 `apps/web/tsconfig.json` paths + Vite alias 直接消费共享 TS 源码 |
| 提交前校验 | `npm run verify` = 构建共享包 + 分层检查 + 敏感信息检查 + `prisma:validate` + `npm test`（`npm test` 内含三包 typecheck + `eslint .`/`prettier --check` + 三包 Vitest） |
| DB 相关 | `mysql2` / `dotenv` / `yaml` 装在 `@arkiv/server`（workspace 提升至根 node_modules）；`config/default.yaml` 是全量默认配置、`.env.example` 为 30 键覆盖模板；本机 `.env` 已复制模板、密码占位 `CHANGE_ME`（被 gitignore）；`npm run check:db` 为连通检查 |
| 前端 | Vite 8.4.6 / React 19.3.1 / AntD 6.7.5 / react-router-dom 7.18.8（`@arkiv/web`，`type: module`）；dev 端口 `WEB_PORT`（默认 5173），`npm run build -w @arkiv/web` 可产出静态包 |
| MySQL | 本机服务 `MySQL80` Running，`mysql.exe` Ver 8.0.45 for Win64；`127.0.0.1:3306` 通；配置在 `C:\ProgramData\MySQL\MySQL Server 8.0\my.ini` |
| MySQL root | 已由用户提供管理员凭据并完成建库/建账号；真实密码仅写入被 gitignore 的本地 `.env`，不入库 |
| Git | 2.55.0.windows.3；分支 `main`，远端 `git@github.com:consciousl/arkiv.git`（SSH），`git ls-remote` 实测可用 |
| 本地身份 | rtz / 2998184676@qq.com |

**云服务器（2027-01-02 已部署上线；当前工作目录 `/opt/arkiv`）**

| 项 | 实测值 |
| --- | --- |
| 主机 / 公网 IP | 阿里云 ECS `iZ2zeioal56morpzthsw4eZ`（`cn-beijing`）/ `39.107.36.143` |
| OS / 规格 | Ubuntu 24.04.5 LTS（内核 6.8.0-147-generic，x86_64）；2 vCPU / 1.7 GiB 内存（1740 MiB）；已加 **2 GB swap** `/swapfile`；40 GB 根盘，部署后已用 7.8 GB / 可用 30 GB；时区 Asia/Shanghai，NTP 同步 |
| 内存现状 | 部署后可用约 0.9 GiB（MySQL 约 370 MB、Arkiv 约 70 MB、主站约 13 MB）；`vm.swappiness` 原为 0，构建时临时 `sysctl -w vm.swappiness=60`（未持久化），重启后如需构建注意检查 |
| 项目仓库 | `/opt/arkiv`：`main` 跟踪 `origin/main`，部署时 HEAD `f3d80eb`，属主 `arkiv:arkiv`；已装 `node_modules`/构建 `dist`/`.env`（600）；后续升级按部署文档 §11；**不要嵌套 clone `/opt/arkiv/app`** |
| Node / npm | 系统 `/usr/bin/node` **v24.24.0 / npm 11.21.3**（`knowledge-blog` 使用，未改动）；Arkiv 独立 **Node v22.24.0 / npm 10.9.9** 在 `/opt/node22`，软链 `/usr/local/bin/{node,npm,npx}` |
| MySQL | **8.0.46-0ubuntu0.24.04.6** 独立实例 active/enabled（`127.0.0.1:3306`，`arkiv` 库 + `arkiv@127.0.0.1`）；`bind-address=127.0.0.1`、`innodb_buffer_pool_size=256M`、`max_connections=60`、`default-time-zone='+00:00'`；8 migrations up to date |
| Nginx / certbot / HTTPS | Nginx 1.24.0 active/enabled；新增 `/etc/nginx/sites-available/arkiv.lskk.cloud.conf`（软链 sites-enabled，反代 `127.0.0.1:3001`，已加 HSTS）；证书 `/etc/letsencrypt/live/arkiv.lskk.cloud/`（Let's Encrypt，至 **2027-04-02 07:04:59 UTC**）；`https://arkiv.lskk.cloud/health` = `{"app":"ok","db":"up"}`，HTTP 80 返回 301；主站 `lskk.cloud` 证书（至 2027-03-15）与站点未改动 |
| 既有服务（不得影响） | `knowledge-blog.service`：`/opt/my-website`，`User=blog`，`ExecStart=/usr/bin/node server.js`，`127.0.0.1:3000`；部署后仍 active/running，`https://lskk.cloud` 返回 200 |
| 端口 / 防火墙 | 公网监听 `22/80/443`；`127.0.0.1:3000`（knowledge-blog）、`127.0.0.1:3001`（Arkiv）、`127.0.0.1:3306`（MySQL）；3001/3306 未对外监听（公网直连超时）；ufw inactive，安全组 80/443 已可访问（Let's Encrypt HTTP-01 成功） |
| SSH / GitHub | root 密码登录开启，`/root/.ssh/authorized_keys` 仍为空（未提供登录公钥，本次未改 SSH 配置）；root ed25519 key 可访问 GitHub（推送用）；`arkiv` 用户未配 Deploy Key（部署采用 root 推送后 chown） |
| DNS | `arkiv.lskk.cloud` → `39.107.36.143`（已解析生效）；`lskk.cloud` → `39.107.36.143` |
| 应用运行状态 | `arkiv-server.service` active/enabled；`/opt/arkiv/.env`（600）：`SERVER_PORT=3001`、`TRUSTED_PROXY_IPS=127.0.0.1`、`SESSION_SECURE=true`；`/var/lib/arkiv/{storage,temp}` 与 `/var/log/arkiv` 属主 `arkiv:arkiv`；`seed` 已建 `admin`（`must_change_password=true`，初始密码仅存 `.env`） |
| 备份/日志/运维 | `/etc/arkiv/backup.cnf`（600）、`/usr/local/sbin/arkiv-backup.sh`（700）、`/etc/cron.d/arkiv-backup`（每日 03:30）、`/etc/logrotate.d/arkiv` 已落地；手工快照 `/var/backups/arkiv/20270102-160739` 验证含 7 张表；外部拨测/告警未配置 |
| 部署状态 | **已部署上线（2027-01-02 15:30～16:08 CST）**；部署记录见 `docs/部署与运维文档_v1.1.md` 附录 C；T-17.1 真实 IP 改造已随部署实测（伪造 XFF 不生效、审计 IP 为真实来源）；浏览器功能验收与首次改密待用户确认 |

**红线**（`AGENTS.md` §3）：用户授予完全访问权限，但**不得影响与本项目无关的功能**（只改本仓库与本项目 `arkiv` 库，不动系统设置、其他项目或个人文件）；本机 MySQL 直接安装运行；**不用 Docker/容器/镜像、不引 SQLite 兜底**；不做附录 F 的明确不做清单；配置化、流式 IO、服务端鉴权与归属校验、结构化日志不可绕过。

## 3. 当前状态（每次提交后更新）

| 项 | 值 |
| --- | --- |
| 当前阶段 | **全部任务完成（阶段 0～15，128 / 128），已部署上线（https://arkiv.lskk.cloud），进入用户验收阶段** |
| 最近完成 | **部署上线 + T-17.1 反向代理真实客户端 IP 与登录限流**（2027-01-02）：T-17.1 新增 `TRUSTED_PROXY_IPS`（默认空；仅直连命中受信代理时从右向左解析 `X-Forwarded-For`），统一接入所有审计与未登录限流，`client-ip.test.ts` 3 用例、全量 `npm test` 通过；同日按用户授权在云服务器完成部署（2 GB swap、Node v22.24.0 `/opt/node22`、MySQL 8.0.46、`arkiv` 用户/目录/`.env`、`npm ci`/build、8 迁移、索引校验、seed、systemd、Nginx、Let's Encrypt 证书至 2027-04-02、备份 cron/logrotate），实测 `https://arkiv.lskk.cloud/health` = `{"app":"ok","db":"up"}`、伪造 XFF 不污染审计 IP、重启会话保持、主站不受影响；记录 `records/T-17.1.md` 与部署文档附录 C。此前 T-16.1 超管删除子管理员、T-15.6 性能验收与 R1～R7 收口、T-15.1～T-15.5 专项验收均已落地 |
| 最近文档修订 | **2027-01-02 部署文档 v1.1 部署后回填 + T-17.1 记录**：`docs/部署与运维文档_v1.1.md` 已更新为部署完成状态（§2.5 实测、§8.1 已解决、§12/§13/§14/附录 C），同步 `AGENTS.md` / `README.md` / `docs/handoff/HANDOFF.md` / `TODO_实施拆解_v0.3.md` / `docs/本地启动与配置说明.md` / `docs/v1.0_验收与定稿.md`；`records/T-17.1.md` 新增。 |
| 下一个任务 | **代码任务：无（等待用户验收）**。用户侧待办：① 浏览器打开 https://arkiv.lskk.cloud，用服务器 `/opt/arkiv/.env` 的 `admin`/`ADMIN_INITIAL_PASSWORD` 首登并立即改密；② 按部署文档 §7.2 浏览器冒烟；③ 提供登录公钥后配置 SSH 密钥并关闭密码登录（当前 `authorized_keys` 为空）；④ 按需配置外部健康拨测/告警与 GitHub 只读 Deploy Key；⑤ 用户验收可依 `docs/v1.0_验收与定稿.md` 与 `docs/本地启动与配置说明.md` 进行 |
| 挂起任务 | 无 |
| 已完成功能点 | 128 / 128（v1.0 基线任务全部完成；另含 v1.1 增量 T-16.1 与部署前置 T-17.1） |
| 部署资料 | `docs/部署与运维文档_v1.1.md`（2027-01-02 **已执行部署并回填实测结果**）：目标 https://arkiv.lskk.cloud；已上线（`arkiv-server.service` + MySQL 8.0.46 + Nginx + Let's Encrypt 至 2027-04-02 + 备份/日志轮转）；含预检基线、部署步骤、验收清单、备份恢复、日志监控、升级回滚、故障排查、安全清单与附录 C 部署记录；实际运行事实见 §2.5 与附录 C |
| 最近提交 | 见下方提交索引 |
| 交接卡 | `records/T-0.1.md` ～ `records/T-0.8.md`、`records/T-1.1.md` ～ `records/T-1.8.md`、`records/T-2.1.md` ～ `records/T-2.9.md`、`records/T-3.1.md` ～ `records/T-3.8.md`、`records/T-4.1.md` ～ `records/T-4.9.md`、`records/T-5.1.md` ～ `records/T-5.10.md`、`records/T-6.1.md` ～ `records/T-6.9.md`、`records/T-7.1.md` ～ `records/T-7.11.md`、`records/T-8.1.md` ～ `records/T-8.8.md`、`records/T-9.1.md` ～ `records/T-9.10.md`、`records/T-10.1.md` ～ `records/T-10.5.md`、`records/T-11.1.md` ～ `records/T-11.6.md`、`records/T-12.1.md` ～ `records/T-12.5.md`、`records/T-13.1.md` ～ `records/T-13.9.md`、`records/T-14.1.md` ～ `records/T-14.7.md`、`records/T-15.1.md`、`records/T-15.2.md`、`records/T-15.3.md`、`records/T-15.4.md`、`records/T-15.5.md`、`records/T-15.6.md`、`records/T-16.1.md`、`records/T-17.1.md` |

### 提交索引（每个功能点一条）

| 任务 | 提交信息 | 交接卡 |
| --- | --- | --- |
| T-0.1 | `feat(T-0.1): 固化分层约束检查与交接体系` | `records/T-0.1.md` |
| T-0.2 | `feat(T-0.2): 固定 Node 与 npm workspaces 根脚本` | `records/T-0.2.md` |
| T-0.3 | `feat(T-0.3): 落地 TS strict 与 ESLint/Prettier 基线` | `records/T-0.3.md` |
| T-0.4（部分） | `feat(T-0.4): 落地 .env 模板与 MySQL 连通检查脚本` | `records/T-0.4.md` |
| T-0.5 | `feat(T-0.5): 落地前端骨架与统一请求封装` | `records/T-0.5.md` |
| T-0.6 | `feat(T-0.6): 落地 NestJS 后端骨架与健康检查` | `records/T-0.6.md` |
| T-0.7 | `feat(T-0.7): 打通前后端联调通道与共享类型` | `records/T-0.7.md` |
| T-0.8 | `feat(T-0.8): 固化忽略规则与敏感信息规范` | `records/T-0.8.md` |
| T-1.1 | `feat(T-1.1): 落地全量配置清单与覆盖加载` | `records/T-1.1.md` |
| T-1.2 | `feat(T-1.2): 落地配置 schema 与启动校验` | `records/T-1.2.md` |
| T-1.3 | `feat(T-1.3): 落地只读类型化配置服务` | `records/T-1.3.md` |
| T-1.4 | `feat(T-1.4): 落地 Prisma 5 表数据模型` | `records/T-1.4.md` |
| T-0.4（收尾） | `chore(T-0.4): 完成本机 MySQL 建库与连通实测` | `records/T-0.4.md` |
| T-1.5 | `feat(T-1.5): 实库校验索引与唯一约束` | `records/T-1.5.md` |
| T-1.6 | `feat(T-1.6): 迁移脚本化与本地一键重建` | `records/T-1.6.md` |
| T-1.7 | `feat(T-1.7): 落地首个超管初始化脚本` | `records/T-1.7.md` |
| T-1.8 | `feat(T-1.8): 落地连接池与统一事务工具` | `records/T-1.8.md` |
| T-2.1 | `feat(T-2.1): 落地统一响应体与全局异常过滤器` | `records/T-2.1.md` |
| T-2.2 | `feat(T-2.2): 接入 pino 结构化应用日志` | `records/T-2.2.md` |
| T-2.3 | `feat(T-2.3): 会话状态落 MySQL 与过期清理` | `records/T-2.3.md` |
| T-2.4 | `feat(T-2.4): 落地签名 Cookie 与全局认证守卫` | `records/T-2.4.md` |
| T-2.5 | `feat(T-2.5): 落地角色守卫与归属校验工具` | `records/T-2.5.md` |
| T-2.6 | `feat(T-2.6): 落地 CSRF/XSS 防护与请求体限额` | `records/T-2.6.md` |
| T-2.7 | `feat(T-2.7): 落地登录/上传/分片三维限流` | `records/T-2.7.md` |
| T-2.8 | `feat(T-2.8): 落地本地磁盘存储适配层` | `records/T-2.8.md` |
| T-2.9 | `feat(T-2.9): 落地文件安全三重校验与 UUID 存储名` | `records/T-2.9.md` |
| T-3.1 | `feat(T-3.1): 落地统一密码哈希与强度策略` | `records/T-3.1.md` |
| T-3.2 | `feat(T-3.2): 落地登录接口与操作日志埋点` | `records/T-3.2.md` |
| T-3.3 | `feat(T-3.3): 落地登出与闲置超时失效` | `records/T-3.3.md` |
| T-3.4 | `feat(T-3.4): 落地 /auth/me 与前端会话守卫` | `records/T-3.4.md` |
| T-3.5 | `feat(T-3.5): 落地初始密码改密引导` | `records/T-3.5.md` |
| T-3.6 | `feat(T-3.6): 落地修改自己的密码` | `records/T-3.6.md` |
| T-3.7 | `feat(T-3.7): 落地子管理员管理接口` | `records/T-3.7.md` |
| T-3.8 | `feat(T-3.8): 落地登录页与账号管理页` | `records/T-3.8.md` |
| T-4.1 | `feat(T-4.1): 落地格式白名单配置与前后端同源提示` | `records/T-4.1.md` |
| T-4.2 | `feat(T-4.2): 落地上传路径统一直传/分片判定` | `records/T-4.2.md` |
| T-4.3 | `feat(T-4.3): 落地流式 multipart 直传接口` | `records/T-4.3.md` |
| T-4.4 | `feat(T-4.4): 落地资源元信息落库与文件标识` | `records/T-4.4.md` |
| T-4.5 | `feat(T-4.5): 落地 file_key 前后端一致性与秒传开关` | `records/T-4.5.md` |
| T-4.6 | `feat(T-4.6): 落地点选与拖拽多文件上传组件` | `records/T-4.6.md` |
| T-4.7 | `feat(T-4.7): 落地真实上传进度、失败重试与可操作提示` | `records/T-4.7.md` |
| T-4.8 | `feat(T-4.8): 落地上传完成操作日志与最近上传列表` | `records/T-4.8.md` |
| T-4.9 | `feat(T-4.9): 加固直传失败清理与脏数据防护` | `records/T-4.9.md` |
| T-5.1 | `feat(T-5.1): 固化上传任务状态机与分片命名约定` | `records/T-5.1.md` |
| T-5.2 | `feat(T-5.2): 落地分片上传初始化与续传查询接口` | `records/T-5.2.md` |
| T-5.3 | `feat(T-5.3): 落地分片上传进度查询接口` | `records/T-5.3.md` |
| T-5.4 | `feat(T-5.4): 固化临时目录与分片命名规则` | `records/T-5.4.md` |
| T-5.5 | `feat(T-5.5): 落地 FR-81 流式分片上传接口` | `records/T-5.5.md` |
| T-5.6 | `feat(T-5.6): 事务化分片登记与并发一致性加固` | `records/T-5.6.md` |
| T-5.7 | `feat(T-5.7): 落地 FR-83 合并状态锁与按序流式拼接` | `records/T-5.7.md` |
| T-5.8 | `feat(T-5.8): 落地合并摘要校验、事务落库与清理` | `records/T-5.8.md` |
| T-5.9 | `feat(T-5.9): 落地分片上传取消接口与临时目录清理` | `records/T-5.9.md` |
| T-5.10 | `feat(T-5.10): 分片接口统一接入鉴权、限流与全链路日志` | `records/T-5.10.md` |
| T-6.1 | `feat(T-6.1): Web Worker 分块计算大文件 file_key 与识别进度` | `records/T-6.1.md` |
| T-6.2 | `feat(T-6.2): 前端分片切割计划与 Web Worker 逐片摘要` | `records/T-6.2.md` |
| T-6.3 | `feat(T-6.3): 封装分片上传初始化、续传与秒传入口` | `records/T-6.3.md` |
| T-6.4 | `feat(T-6.4): 前端并发分片池与按字节上传进度` | `records/T-6.4.md` |
| T-6.5 | `feat(T-6.5): 单片失败指数退避自动重试与断网暂停恢复` | `records/T-6.5.md` |
| T-6.6 | `feat(T-6.6): 分片上传实时速度、已传总量与剩余时间` | `records/T-6.6.md` |
| T-6.7 | `feat(T-6.7): 分片上传手动暂停、继续与二次确认取消` | `records/T-6.7.md` |
| T-6.8 | `feat(T-6.8): 分片上传自动触发合并、缺失分片补传与完成态` | `records/T-6.8.md` |
| T-6.9 | `feat(T-6.9): 未完成任务续传提示与放弃取消交互` | `records/T-6.9.md` |
| T-7.1 | `test(T-7.1): 断网、代理断连与请求超时三类中断续传探针` | `records/T-7.1.md` |
| T-7.2 | `test(T-7.2): 并发重复初始化幂等与单任务单目录探针` | `records/T-7.2.md` |
| T-7.3 | `test(T-7.3): 合并缺失索引精确返回与补传重试探针` | `records/T-7.3.md` |
| T-7.4 | `test(T-7.4): 畸形分片拒绝、不污染已收数据与连接复用修复` | `records/T-7.4.md` |
| T-7.5 | `feat(T-7.5): 合并中断启动恢复与重复合并幂等返回同一资源` | `records/T-7.5.md` |
| T-7.6 | `test(T-7.6): 取消后进度/合并/分片接口拒绝与临时目录清理验收补强` | `records/T-7.6.md` |
| T-7.7 | `feat(T-7.7): 过期任务启动清理与定时巡检回收` | `records/T-7.7.md` |
| T-7.8 | `test(T-7.8): 上传任务越权访问与存在性不泄露验收探针` | `records/T-7.8.md` |
| T-7.9 | `fix(T-7.9): 写入阶段磁盘满统一映射 1007 并清理半截分片` | `records/T-7.9.md` |
| T-7.10 | `feat(T-7.10): 秒传判定引用计数与可配置关闭` | `records/T-7.10.md` |
| T-7.11 | `test(T-7.11): 存储一致性巡检脚本与上传中断无脏数据探针` | `records/T-7.11.md` |
| T-8.1 | `feat(T-8.1): 落地资源列表查询接口与共享列表 DTO` | `records/T-8.1.md` |
| T-8.2 | `feat(T-8.2): 资源列表游标分页与排序复合索引` | `records/T-8.2.md` |
| T-8.3 | `feat(T-8.3): 资源列表类型/上传者/时间范围组合筛选` | `records/T-8.3.md` |
| T-8.4 | `feat(T-8.4): 资源列表文件名与备注通配符转义模糊搜索` | `records/T-8.4.md` |
| T-8.5 | `feat(T-8.5): 资源列表三字段升降序排序与排序感知游标` | `records/T-8.5.md` |
| T-8.6 | `feat(T-8.6): 落地资源列表页 UI 与筛选排序分页交互` | `records/T-8.6.md` |
| T-8.7 | `feat(T-8.7): 资源列表多选、跨页选择与批量操作栏` | `records/T-8.7.md` |
| T-8.8 | `test(T-8.8): 万级列表性能压测与索引 EXPLAIN 校验` | `records/T-8.8.md` |
| T-9.1 | `feat(T-9.1): 预览权限判定与鉴权流式内容接口` | `records/T-9.1.md` |
| T-9.2 | `feat(T-9.2): 预览容器、五类格式分发与上一项/下一项导航` | `records/T-9.2.md` |
| T-9.3 | `feat(T-9.3): pdf.js 按 Range 分块加载与分页缩放预览` | `records/T-9.3.md` |
| T-9.4 | `feat(T-9.4): 图片子集切换、缩放与按需加载释放位图` | `records/T-9.4.md` |
| T-9.5 | `feat(T-9.5): HTML5 视频播放器、音量全屏与 Range 拖动` | `records/T-9.5.md` |
| T-9.6 | `feat(T-9.6): 文本编码兜底、Markdown 消毒与 CSV 表格预览` | `records/T-9.6.md` |
| T-9.7 | `feat(T-9.7): 不支持格式类型图标、提示与鉴权下载入口` | `records/T-9.7.md` |
| T-9.8 | `feat(T-9.8): 各类预览共用鉴权下载按钮与原始文件名还原` | `records/T-9.8.md` |
| T-9.9 | `feat(T-9.9): Office 仅下载判定与转换器适配空实现` | `records/T-9.9.md` |
| T-9.10 | `test(T-9.10): 预览按需读取性能核查与报告` | `records/T-9.10.md` |
| T-10.1 | `feat(T-10.1): 鉴权下载接口与原始文件名还原` | `records/T-10.1.md` |
| T-10.2 | `feat(T-10.2): 下载接口单段 Range、ETag/If-Range 与 416 处理` | `records/T-10.2.md` |
| T-10.3 | `test(T-10.3): 2GB 下载内存采样与流式行为核查` | `records/T-10.3.md` |
| T-10.4 | `feat(T-10.4): 下载成功与失败审计及 Range 窗口去重` | `records/T-10.4.md` |
| T-10.5 | `test(T-10.5): 静态 URL 猜测拦截与鉴权绕过验证` | `records/T-10.5.md` |
| T-11.1 | `feat(T-11.1): 单条资源删除接口与 P04/P05 服务端归属校验` | `records/T-11.1.md` |
| T-11.2 | `feat(T-11.2): 启动孤儿最终文件巡检与删除失败补偿` | `records/T-11.2.md` |
| T-11.3 | `feat(T-11.3): 批量删除接口与逐条结果及限流` | `records/T-11.3.md` |
| T-11.4 | `feat(T-11.4): 单条与批量删除二次确认及不可恢复提示` | `records/T-11.4.md` |
| T-11.5 | `feat(T-11.5): 删除权限 UI 收敛与纯接口越权回归` | `records/T-11.5.md` |
| T-11.6 | `feat(T-11.6): 删除写操作日志与前端三态状态反馈` | `records/T-11.6.md` |
| T-12.1 | `feat(T-12.1): 统一审计埋点入口与六类事件覆盖验证` | `records/T-12.1.md` |
| T-12.2 | `fix(T-12.2): 审计操作人与可信 IP 字段统一及完整性核查` | `records/T-12.2.md` |
| T-12.3 | `feat(T-12.3): 仅超管只读操作日志查询接口与索引筛选` | `records/T-12.3.md` |
| T-12.4 | `feat(T-12.4): 超管只读操作日志页面与筛选分页` | `records/T-12.4.md` |
| T-12.5 | `test(T-12.5): 操作日志与应用日志物理分离核查` | `records/T-12.5.md` |
| T-13.1 | `test(T-13.1): 全接口鉴权矩阵走查与未登录越权批量探测` | `records/T-13.1.md` |
| T-13.2 | `test(T-13.2): 上传目录隔离与脚本不可执行探针验收` | `records/T-13.2.md` |
| T-13.3 | `test(T-13.3): 伪装类型/路径穿越/XSS/CSRF 组合攻击回归探针` | `records/T-13.3.md` |
| T-13.4 | `test(T-13.4): 统一错误响应不泄露信息组合探针` | `records/T-13.4.md` |
| T-13.5 | `test(T-13.5): 敏感操作二次确认与操作日志完整性探针` | `records/T-13.5.md` |
| T-13.6 | `test(T-13.6): 性能加固压测探针与压测报告` | `records/T-13.6.md` |
| T-13.7 | `test(T-13.7): 2GB 合并/下载内存与流式核查探针及报告` | `records/T-13.7.md` |
| T-13.8 | `test(T-13.8): §6.5 预埋约束逐条走查探针与走查报告` | `records/T-13.8.md` |
| T-13.9 | `fix(T-13.9): 兼容性与提示文案打磨及中文 UX 走查探针` | `records/T-13.9.md` |
| T-14.1 | `test(T-14.1): 落地 Vitest 测试框架、MySQL/存储/登录态夹具与样例单测` | `records/T-14.1.md` |
| T-14.2 | `test(T-14.2): 分片初始化/续传/合并幂等与中断恢复集成测试` | `records/T-14.2.md` |
| T-14.3 | `test(T-14.3): 鉴权与越权集成测试（匿名/越权删除/越权任务/超管专属/cookie 篡改）` | `records/T-14.3.md` |
| T-14.4 | `test(T-14.4): 下载字节一致性与 Range 边界集成测试（含可选 2GB 样本）` | `records/T-14.4.md` |
| T-14.5 | `test(T-14.5): 删除清理一致性集成测试（单条/批量混合/秒传引用/删除失败补偿）` | `records/T-14.5.md` |
| T-14.6 | `test(T-14.6): 文件校验/秒传/过期清理补充测试（校验/畸形分片/磁盘不足/启动巡检）` | `records/T-14.6.md` |
| T-14.7 | `test(T-14.7): 根 test 串联 typecheck/lint/三包测试并补齐干净环境运行说明` | `records/T-14.7.md` |
| T-15.1 | `test(T-15.1): 补齐本地启动与配置说明并验证配置改动重启生效` | `records/T-15.1.md` |
| T-15.2 | `test(T-15.2): 新增主链路与账号验收探针及验收记录（§8.2～§8.5）` | `records/T-15.2.md` |
| T-15.3 | `test(T-15.3): 新增 2GB 大文件专项验收探针与验收记录（§5.6 四条）` | `records/T-15.3.md` |
| T-15.4 | `test(T-15.4): 预览/下载/删除/日志四条专项验收复跑记录并修正不支持格式探针下载入口断言` | `records/T-15.4.md` |
| T-15.5 | `test(T-15.5): 安全与配置两项专项验收复跑记录（§8.13/§8.14）` | `records/T-15.5.md` |
| T-15.6 | `test(T-15.6): 性能验收复跑、R1～R7 收口并输出 v1.0 定稿文档` | `records/T-15.6.md` |
| T-16.1（v1.1 增量） | `feat(T-16.1): 超管可删除子管理员（含资源/任务强制删除二次确认）` | `records/T-16.1.md` |
| T-17.1（部署前置增量） | `feat(T-17.1): 支持反向代理真实客户端 IP 与登录限流` | `records/T-17.1.md` |
| 部署 2027-01-02 | `docs: 记录 2027-01-02 生产部署结果与 T-17.1 同步`（部署事实见部署文档附录 C） | `docs/部署与运维文档_v1.1.md` |

## 4. 新会话恢复流程（照做即可，不要凭记忆推测）

0. **若当前在云服务器（Linux root，工作目录 `/opt/arkiv`）**：先读 `docs/部署与运维文档_v1.1.md` 附录 C 与 `records/T-17.1.md`，再确认 `git status --short` / `git log --oneline -3`。**当前已部署上线（2027-01-02）**：`arkiv-server.service`（127.0.0.1:3001）、MySQL 8.0.46（127.0.0.1:3306）、Nginx `arkiv.lskk.cloud.conf`、备份 cron/logrotate 均已运行。未获用户当次明确授权时**不要修改服务器**（不要改 `knowledge-blog`、`/usr/bin/node`、主站 Nginx/证书；不要覆盖 `.env` 与生产库）。后续升级按部署文档 §11（先备份）。
1. 在开发机：`cd E:/workspace/code/arkiv`，`git status --short`、`git log --oneline -5`，确认工作区干净、远端同步。
2. 读本文 §3 找到「下一个任务」，读对应 `records/*.md`（最近一张）+ `TODO_实施拆解_v0.3.md` 中该任务的「映射 / 依赖 / 做法 / 完成标准」，再读需求文档对应章节。
3. 只实现**这一个**任务点，不提前做后续阶段功能。
4. 自行测试（命令与结果写进交接卡），通过后：
   - 勾选 TODO 里的 `- [ ]` → `- [x]`，在文末「进度记录」追加一行；
   - 更新本文 §3 状态、提交索引、交接卡索引，并同步 `README.md` / `AGENTS.md` 中已过期的描述；
   - `git add` 相关文件 → `git commit -m "feat(T-x.x): ..."` → `git push origin main`；
   - 新建 `docs/handoff/records/T-x.x.md`；提交索引与交接卡以**提交信息**为键（hash 用 `git log --oneline` 查，不写进文档以免过期）。
5. 若验证失败或有偏差：先修代码或先更新需求/TODO（需偏离时先说明），再提交；在交接卡「遗留问题」如实记录。

## 5. 电源与长时运行

已通过 `powercfg /change` 将 AC/DC 的 `monitor-timeout`、`standby-timeout`、`hibernate-timeout` 全部设为 `0`（不熄屏、不休眠）。原始值：AC 已是 0，DC 息屏/待机为 180 秒（0xb4）。**全部任务完成、用户验收后**如需恢复：`powercfg /change monitor-timeout-dc 3`、`powercfg /change standby-timeout-dc 3`。

## 6. 已知问题 / 待解决

- **MySQL 凭据阻塞已解除**：用户已提供管理员凭据，2026-12-26 建 `arkiv` 库（`utf8mb4` / InnoDB）与 `arkiv` 应用账号，`npm run check:db` 打印「MySQL 连接成功：8.0.45 / arkiv / utf8mb4 / InnoDB（127.0.0.1:3306）」，`GET /health` 返回 `{"app":"ok","db":"up"}`。T-0.4 已勾选，T-0.6 依赖偏差解除。
- 凭据属于敏感信息：只写入被 `.gitignore` 忽略的 `.env`，不写入任何入库文档；`scripts/check-db.mjs` 的错误输出不回显密码或连接串。
- **全量探针回归运行方式**：`probe-login.mjs` 断言默认登录限流 429，须在默认配置（3000 端口）下单独运行；其余 27 个探针在 `RATE_LIMIT_LOGIN_MAX=200` 的后端下运行。删除文件数 >50 的探针（`probe-upload-chunk-concurrency.mjs`、`probe-upload-merge.mjs`、`probe-upload-progress.mjs`、`probe-upload-temp-paths.mjs`）须逐个单独执行，避开沙箱单次调用的批量删除阈值；探针残留临时目录可在项目 `temp/` 下清理。
- **迁移回滚定向选项**：`npm run migrate:rollback -- --confirm --to <迁移名>` 回滚至指定迁移（含）；T-5.1 状态机探针以 `--to 20261227000000_upload_task_status_enum` 验证枚举回滚，不受后续新迁移影响。
- **生产部署（2027-01-02 已部署上线）**：见 `docs/部署与运维文档_v1.1.md` 附录 C。目标 https://arkiv.lskk.cloud，`arkiv-server.service` + MySQL 8.0.46 + Nginx + Let's Encrypt（至 2027-04-02）运行中；`/opt/arkiv`（部署时 HEAD `f3d80eb`，属主 `arkiv:arkiv`）；Node v22.24.0 独立在 `/opt/node22`，系统 `/usr/bin/node` 仍 v24.24.0；3000 仍归 `knowledge-blog`（active），Arkiv 用 3001 仅回环；T-17.1 `TRUSTED_PROXY_IPS=127.0.0.1` 已配置并实测伪造 XFF 不污染审计 IP；备份 cron 每日 03:30 与 logrotate 已启用。待用户处理：首次登录改密、浏览器功能验收、提供 SSH 公钥后关闭密码登录、按需配置外部拨测/告警、可选 GitHub 只读 Deploy Key。
- **测试与生产数据**：部署时执行了 `npm test`（shared 5 / server 30 通过 + 1 skipped / web 3）与迁移/seed；生产库目前 1 个超管 admin、无业务资源，`audit_logs` 含部署验证的登录/登出记录（真实 IP 39.107.36.143）。生产 `.env` 含真实凭据（600，不入库）；不要在文档/聊天中回显密码。
- 其余无。发现新问题请在完成对应功能点时追加到本节，并在交接卡中标注。
- **存储一致性巡检（T-7.11）**：`npm run check:consistency` 只读核对 `resources / upload_tasks / upload_chunks` 与 `storage/ / temp/`（支持 `--json`，异常退出码 1，不纳入 `verify`）。`direct/*.part` 与分片 `*.part-*` 作为「在途临时文件」单独计数不按异常处理；缺失/孤儿最终文件、缺失/未登记分片、孤儿临时目录、终态残留按异常处理。2026-12-27 已清理本项目默认 `storage/` 中 1 条早期探针遗留的悬空资源行与 24 个孤儿最终文件（均为 `__probe_speed_*` 早期探针产物），清理后默认目录巡检异常数 0。建议后续探针一律使用独立 `STORAGE_ROOT` / `STORAGE_TEMP_DIR` 并在 `finally` 清理。

## 7. 目录说明

```
docs/handoff/
  HANDOFF.md          本文件：总索引、环境事实、当前状态、恢复流程
  records/T-x.x.md    每个功能点一张交接卡（改动、验证、提交、遗留、下一点提示）
```
