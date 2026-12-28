# T-15.2 主链路演示与账号验收报告（§8.2 / §8.3 / §8.4 / §8.5）

- 验证时间：2026-12-28
- 验证脚本：`node scripts/probe-acceptance-main.mjs`（新增自包含验收探针；需先构建 `apps/server/dist` 与 `packages/shared/dist`）
- 环境：Windows（Git Bash），Node v22.23.4，npm 10.9.9，本机直接安装的 MySQL 8.0.45（服务 `MySQL80`，`127.0.0.1:3306`，库 `arkiv`，`utf8mb4` / InnoDB），未使用 Docker / 容器
- 隔离方式：探针后端监听 `127.0.0.1:3281`，使用系统临时目录 `arkiv-accept-main-<timestamp>_<pid>/storage|temp` 作为 `STORAGE_ROOT` / `STORAGE_TEMP_DIR`，账号统一 `__probe_accept_*` 前缀；接口与前端均连接真实后端与真实 MySQL，不使用 mock
- 结论：**77 项断言全部通过（0 失败）**；§8.2、§8.3、§8.4、§8.5 四条验收逐条通过；结束时探针账号/资源/任务/审计/会话残留均为 0，`__probe_accept_%` 临时目录 0，仓库默认 `storage/`、`temp/` 未被写入，`npm run check:consistency` 异常数 0。

## 一、验收结论对照（4 条逐条通过）

| 序号 | 验收项（§8） | 结论 | 主要证据 |
| --- | --- | --- | --- |
| 1 | §8.2 超管与子管理员均能登录；未登录访问任何页面或接口均被拦截 | **通过** | API：超管/子管理员登录 `200` 并返回会话 Cookie，`GET /auth/me` 分别返回 `SUPER_ADMIN` / `SUB_ADMIN`；登出后 `/auth/me` 立即 `401`、可重新登录。未登录访问 19 个受保护接口 + 直传接口全部返回统一 `401`（`{ code:401, message, data:null }`）。页面：未登录渲染真实 `App`，访问 `/resources`、`/admin/users`、`/admin/audit-logs`、`/resources/:id/preview`、`/unknown` 全部跳转 `/login?redirect=...` 并展示中文登录页「登录 Arkiv 资源管理系统」，不展示受保护内容 |
| 2 | §8.3 超管可创建、停用子管理员并重置其密码 | **通过** | 超管创建子管理员 `201`（返回一次性 12+ 位随机初始密码、`mustChangePassword=true`）→ 初始密码可登录且要求改密 → 停用 `200`（旧会话立即 `401`、无法登录）→ 启用 `200`（可重新登录）→ 重置密码 `200`（返回新的不同初始密码、旧会话 `401`、旧密码登录 `401`、新密码登录 `200` 且仍需改密）；账号列表可检索到该账号（`ACTIVE` / 改密标记）；三类操作均写入 `audit_logs`（`USER_CREATE`、`USER_STATUS_UPDATE`、`USER_PASSWORD_RESET`）；子管理员访问账号管理接口 `403` |
| 3 | §8.4 PDF、Word、Excel、图片、MP4 视频等常见格式均可上传；非法格式、超限文件被明确拒绝 | **通过** | 5 种格式直传均 `200`、文件落独立存储根、摘要与字节数正确；列表按关键字检索到 5 条且分类/扩展名/MIME/大小/上传者/备注/操作权限正确、不暴露存储路径；PDF 鉴权下载字节与源文件完全一致。拒绝：`.exe` → `400/1002`「文件格式不在允许范围内；当前支持…」；PNG 头改名 `.pdf` → `400/1002`「文件内容与扩展名「.pdf」不匹配」；MIME 与扩展名不符 → `400/1002`；超过 20MB 阈值直传 → `400`「文件大小超过 20 MB，请走分片上传」；超过 2GB 上限初始化 → `413/1003`「文件大小 2.00 GB（2147483649 字节）超过单文件上限 2 GB…」；全部拒绝场景不落盘、无 `.part` 残留、不创建上传任务 |
| 4 | §8.5 多文件上传有进度反馈，失败可重试，上传后列表可见且元信息正确 | **通过** | 真实 `UploadPanel`（jsdom + Vite SSR）一次选择 4 个文件进入队列：进度条/百分比与「上传中」状态实时可见（受控 XHR 进度事件停在 `50%` 时断言）；网络失败条目展示「网络连接失败…」与可点击「重试」按钮；点击「重试」后成功（中间态 `成功 2 · 失败 1`，不阻塞进度中条目）；释放进度后最终 `成功 3 · 失败 1`；峰值并发 3；3 个成功文件均回调 `onUploaded`。非法 `.exe` 前端提示「不支持的文件类型「.exe」…」且不落库。随后真实 `App` 登录态渲染资源列表页：8 个新上传资源全部可见，PDF/Word/Excel/图片/视频标签、大小、上传者、备注正确，非法文件不在列表 |

## 二、账号与权限实测（§8.2 / §8.3）

| 步骤 | 请求 / 操作 | 预期 | 实测 |
| --- | --- | --- | --- |
| 未登录直传 | `POST /api/uploads/direct`（无会话） | `401` 统一错误体 | `401 / code 401 / data null` |
| 未登录接口矩阵 | 19 个受保护路由（`/auth/me`、资源列表/上传者/预览/内容/下载、`/uploads/config`、分片 progress/init/chunks/merge/cancel、删除/批量删除、账号管理四接口、`/audit/logs`） | 全部 `401` 统一错误体 | `19 / 19` 全部 `401` |
| 超管登录 | `POST /api/auth/login` + `GET /api/auth/me` | `200`，`SUPER_ADMIN` | 通过（含会话 Cookie） |
| 子管理员登录 | `POST /api/auth/login` + `GET /api/auth/me` | `200`，`SUB_ADMIN` | 通过（含会话 Cookie） |
| 登出失效 | `POST /api/auth/logout` 后 `GET /api/auth/me` | 登出 `200`，随后 `401`，可再登录 | 通过 |
| 子管理员越权 | `GET /api/admin/users` | `403` | 通过 |
| 创建子管理员 | `POST /api/admin/users` | `201`，返回初始密码与 `mustChangePassword=true` | 通过（初始密码长度 ≥ 12） |
| 初始密码登录 | 新账号 `POST /api/auth/login` + `/auth/me` | `200` 且需改密 | 通过 |
| 停用 | `PATCH /api/admin/users/:id/status {DISABLED}` | `200`；旧会话 `401`、登录 `401` | 通过 |
| 启用 | `PATCH /api/admin/users/:id/status {ACTIVE}` | `200`；原初始密码可重新登录 | 通过 |
| 重置密码 | `POST /api/admin/users/:id/reset-password` | `200`；新初始密码与旧值不同；旧会话 `401`；旧密码 `401`；新密码 `200` 且需改密 | 通过 |
| 账号列表 | `GET /api/admin/users?keyword=<新账号>` | 返回 1 条、`ACTIVE`、`mustChangePassword=true` | 通过 |
| 操作日志 | `audit_logs` 查询超管三类操作 | 三条 `SUCCESS` | 通过（`USER_CREATE`、`USER_STATUS_UPDATE`、`USER_PASSWORD_RESET`） |
| 前端页面拦截 | 未登录 `App` 访问 5 个受保护路由 | 跳登录页并保留 `redirect`，展示中文登录页 | 5 / 5 通过 |

## 三、常见格式上传与拒绝矩阵（§8.4）

### 3.1 上传成功与元信息

| 文件（示例名） | 分类（列表 API） | 扩展名 / MIME | 大小 | 直传结果 | 列表元信息（上传者 / 备注 / 大小 / 分类标签 / 操作） |
| --- | --- | --- | --- | --- | --- |
| `验收-合同-<probeId>.pdf` | `pdf` | `.pdf` / `application/pdf` | 80 B | `200`，落盘、SHA-256 一致 | 正确（列表页标签 `PDF`，PDF 下载与源文件字节一致） |
| `验收-方案-<probeId>.docx` | `word` | `.docx` / `...wordprocessingml.document` | 48 B | `200`，落盘 | 正确（列表页标签 `Word`） |
| `验收-台账-<probeId>.xlsx` | `excel` | `.xlsx` / `...spreadsheetml.sheet` | 48 B | `200`，落盘 | 正确（列表页标签 `Excel`） |
| `验收-图片-<probeId>.png` | `image` | `.png` / `image/png` | 66 B | `200`，落盘 | 正确（列表页标签 `图片`） |
| `验收-演示-<probeId>.mp4` | `video` | `.mp4` / `video/mp4` | 70 B | `200`，落盘 | 正确（列表页标签 `视频`） |

- 列表查询 `GET /api/resources?keyword=<tag>&pageSize=20` 返回 5 条，均包含 `uploaderId` / `uploaderName` / `remark` / `createdAt` 与 `actions.{preview,download,delete}`，不包含 `storedName`、`relativePath` 等存储路径字段。
- 所有上传文件的最终文件均落在独立 `STORAGE_ROOT`，未触碰仓库默认 `storage/`。

### 3.2 明确拒绝场景

| 场景 | 请求 | 预期 | 实测 |
| --- | --- | --- | --- |
| 非法扩展名 | 直传 `恶意脚本-<id>.exe` | `400/1002`，提示仅允许格式 | 通过：`400/1002`「文件格式不在允许范围内；当前支持：PDF / D…」 |
| 扩展名伪装 | PNG 文件头改名 `.pdf`（声明 `application/pdf`） | `400/1002`，提示文件内容与扩展名不符 | 通过：`400/1002`「文件内容与扩展名「.pdf」不匹配…」 |
| MIME 不符 | PDF 内容声明 `image/png` | `400/1002`，提示声明类型不匹配 | 通过：`400/1002` 消息含「不匹配」 |
| 直传超阈值 | 直传 `20MB + 1B` 文本 | `400`，引导走分片上传 | 通过：`400`「文件大小超过 20 MB，请走分片上传」 |
| 超过单文件上限 | `POST /uploads/init` 提交 `2GB + 1B`（410 片摘要） | `413/1003`，提示 2 GB 上限 | 通过：`413/1003`「文件大小 2.00 GB（2147483649 字节）超过单文件上限 2 GB…」 |
| 拒绝后一致性 | 上述拒绝后核对存储根 / `direct/` / `upload_tasks` | 不新增最终文件、无 `.part`、不创建任务 | 通过：文件列表前后一致、`direct/` 为空、任务数 0 |

## 四、前端多文件上传与列表页实测（§8.5）

- 真实组件渲染：Vite SSR 加载 `UploadPanel` / `App` / `AuthProvider` / `UploadConfigProvider`，jsdom 环境挂载真实 React 19 与 AntD 6；接口请求经桥接转发到 `127.0.0.1:3281` 真实后端并携带真实会话与 CSRF Cookie（XHR 直传使用 jsdom CookieJar）。
- 多文件队列（一次点选 4 个文件）：

| 队列文件 | 构造场景 | 实测结果 |
| --- | --- | --- |
| `进度观察-<id>.pdf` | 注入 XHR 进度事件（`loaded=50, total=100`）并保持请求未完成 | 队列实时展示进度条、`50%` 与状态「上传中」；释放后上传成功 |
| `失败重试-<id>.txt` | 首次直传注入网络错误 | 展示「网络连接失败，请检查网络后重试」与「重试」按钮；点击后上传成功 |
| `多文件-<id>.png` | 正常直传 | 与上述文件并发完成上传 |
| `非法-<id>.exe` | 客户端扩展名预检 | 展示「不支持的文件类型「.exe」，仅允许 …」且不落库 |

- 队列中间态与最终态：重试成功后页面显示 `成功 2 · 失败 1`（此时进度项仍在传、非法项失败），释放进度门后显示 `成功 3 · 失败 1`；峰值并发 `3`；`onUploaded` 触发 3 次。数据库核对：`resources` 新增 3 条（备注均为 `多文件备注 accept_<id>`），非法 `.exe` 0 条，子管理员名下资源总数 8 条（5 种常见格式 + 3 个面板上传）。
- 列表页：已登录渲染真实 `App` 进入 `/resources`，表格可见全部 8 个新上传资源；逐行核对类型标签（`PDF`/`Word`/`Excel`/`图片`/`视频`）、大小（如 `80 B`）、上传者账号、备注；非法 `.exe` 不出现在列表中。

## 五、断言统计与关键输出

- 探针输出：`OK` 77 项、`FAIL` 0 项，末行汇总：
  `T-15.2 主链路演示与账号验收探针全部通过（§8.2 / §8.3 / §8.4 / §8.5，77 项断言）`
- 关键拒绝文案（实跑摘录）：
  - `400/1002`：`文件格式不在允许范围内；当前支持：PDF / DOC / DOCX / …；请将文件另存为上述格式后重试`
  - `400/1002`：`文件内容与扩展名「.pdf」不匹配（可能是伪装格式或文件已损坏）…`
  - `400`：`文件大小超过 20 MB，请走分片上传`
  - `413/1003`：`文件大小 2.00 GB（2147483649 字节）超过单文件上限 2 GB（2147483648 字节），请拆分或压缩后再上传`
- 前端关键状态（实跑摘录）：`上传队列（4）` → 进度项 `50%` + `上传中` + 进度条 → 失败项「网络连接失败…」+「重试」→ `成功 2 · 失败 1` → 释放后 `成功 3 · 失败 1`。

## 六、清理与回归检查

- 探针 `finally`：释放进度门、卸载 React 根节点、关闭 Vite SSR、停止后端子进程、删除探针账号/资源/任务/分片/审计/会话并移除临时工作目录；结束后显式退出避免 jsdom/Vite 句柄挂起。
- 实测残留（按 `__probe_accept_%` 查询）：`users=0, resources=0, audits=0, sessions=0, tasks=0`；系统临时目录 `arkiv-accept-main-*` 0 个。
- `npm run check:consistency`：记录数资源 0 条、临时分片 0 条、任务 0 个、异常数 0（仓库默认 `storage/`、`temp/` 无新增）。
- 复现命令：`node scripts/probe-acceptance-main.mjs`（需本机 MySQL 已启动、`.env` 已配置、`npm run build -w @arkiv/server` ≥ 已构建）。
