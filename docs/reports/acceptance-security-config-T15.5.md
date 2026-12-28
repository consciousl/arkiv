# T-15.5 安全与配置专项验收报告（§8.13 / §8.14）

- 验证时间：2026-12-28
- 验证方式：复跑既有安全与配置探针（真实后端 + 真实本机 MySQL + 隔离存储目录/临时目录 + 独立探针账号）；本任务未改业务代码
- 环境：Windows（Git Bash），Node v22.23.4，npm 10.9.9，本机直接安装的 MySQL 8.0.45（服务 `MySQL80`，`127.0.0.1:3306`，库 `arkiv`，`utf8mb4` / InnoDB），未使用 Docker / 容器
- 结论：**§8.13、§8.14 两项验收均通过**；7 个相关探针全部通过（0 失败）；探针残留 0，`npm run check:consistency` 异常数 0。

## 一、验收结论对照（两项逐条通过）

| 序号 | 验收项（§8） | 结论 | 主要证据 |
| --- | --- | --- | --- |
| 13 | 存储文件无法通过猜测 URL 绕过登录直接获取；越权操作他人上传任务被拒 | **通过** | `probe-static-url-deny.mjs`：匿名访问 19 条常见静态/绕过猜测路径（`storage/temp/uploads/files/static/public/assets/media` 等、真实存储名、相对路径、URL 编码穿越）全部拦截，登录后全部 404 且不含文件内容；未登录访问 `/download` 与 `/content` 均 401；源码静态核查未挂载任何静态目录托管中间件。`probe-storage-isolation.mjs`：存储根/临时目录不在 web 根下，白名单不含 `.html/.js/.svg/.php/.exe/.sh` 等脚本扩展名，全局 `nosniff`；含 `<script>` 的 `.txt` 上传后 UUID 重命名落盘，9 条猜测 URL 匿名与登录均 404，鉴权下载返回 `attachment` + `nosniff` + `text/plain` 不执行脚本，脚本扩展名上传全部被拒且无磁盘残留。`probe-task-ownership.mjs`：子管理员 B 与超管 C 携带 A 的 `upload_id` 调 `progress/chunks/merge/cancel` 4 个接口共 8 组全部 `403`，且「他人任务」与「不存在任务」响应完全一致不泄露存在性；越权请求不改变 A 的任务状态/归属、不新增分片登记或临时文件、不产生资源；B 用相同 `fileKey` 初始化只获得自己的新任务（无法接管）；A 补传后合并成功、字节一致、仅一条资源、临时目录清理。`probe-route-auth-matrix.mjs`：25 个路由矩阵——3 个公开路由按设计放行、22 个需登录路由匿名全 401、篡改签名 Cookie 401、5 个超管专属与 5 个归属敏感接口子管理员全部 403、批量删除他人资源逐条 `forbidden` 且 `succeeded=0`、越权探测零数据变更。`probe-attack-regression.mjs`：10 类伪装/畸形/非法格式上传全拒且无残留；6 类路径穿越文件名拒绝/安全规范化且不越界落盘；`<script>` 文件名/备注仅作纯文本存储与渲染，列表页无脚本执行/节点注入；6 类跨站伪造请求（跨 Origin/Referer、缺/错 CSRF、单条/批量删除、直传）全部 403 且 DB/磁盘零变更，同源正确 token 正常删除。`probe-preview-access.mjs`：未登录调 `/preview` 与 `/content` 均 401，猜测存储路径 404，资源不存在或物理文件缺失 1012/404 不泄露磁盘路径 |
| 14 | 端口、存储路径、MySQL 连接、大小上限、分片大小/并发/过期时间等改动配置即可生效 | **通过** | `probe-config-override.mjs`（T-15.1 新增，18 项断言全通过）：`SERVER_PORT=3271` 启动就绪且 `/health db=up`（覆盖默认 3000）；`WEB_PORT=3272` 真实 Vite dev 服务器返回页面且代理 `/health` 按 `SERVER_PORT=3271` 转发；`DB_*` 显式连接登录成功（库 `arkiv`），`DB_PORT=1` 时 `/health` 返回 `app=ok, db=down`；`UPLOAD_MAX_FILE_SIZE_BYTES=12MB` 下 `/api/uploads/config` 下发 12MB，`12MB+1` 初始化 `413/1003` 且提示 12 MB；`UPLOAD_CHUNK_SIZE_BYTES=2MB` 下旧 5MB 分片初始化 `400/1008` 拒绝分片大小、2MB 分片初始化成功；`UPLOAD_CHUNK_THRESHOLD_BYTES=4MB` 下直传 `4MB+1` 被拒并提示「超过 4 MB，请走分片上传」；`UPLOAD_TASK_TTL_HOURS=2` 生效（`expiresAt` 约 2.00 小时后）；`STORAGE_ROOT`/`STORAGE_TEMP_DIR` 覆盖后直传文件、分片临时目录、取消清理与删除清理均落覆盖路径，仓库默认 `storage/`、`temp/` 未被写入；非法配置（单文件上限小于分片阈值）启动退出码 1 并打印字段原因 |

## 二、复跑探针清单与结果

| 验收项 | 探针脚本 | 端口 | 结果 |
| --- | --- | --- | --- |
| §8.13 | `scripts/probe-static-url-deny.mjs` | 3163 | 6 项通过；19 条猜测路径匿名/登录均拦截，未登录 `/download` `/content` 401，无静态托管 |
| §8.13 | `scripts/probe-storage-isolation.mjs` | 3176 | 12 项通过；目录隔离、UUID 重命名、nosniff、脚本扩展名拒绝、9 条猜测 URL 404 |
| §8.13 | `scripts/probe-task-ownership.mjs` | — | 23 项通过；B/C 对 A 任务 4 个接口共 8 组 403、响应一致、零副作用、A 正常合并 |
| §8.13 | `scripts/probe-route-auth-matrix.mjs` | 3175 | 10 项通过；25 路由矩阵、Cookie 篡改 401、超管专属/归属敏感 403、批量逐条 forbidden |
| §8.13 | `scripts/probe-attack-regression.mjs` | 3177 | 16 项通过；伪装上传/路径穿越/XSS/CSRF 组合回归全拒且零变更 |
| §8.13 | `scripts/probe-preview-access.mjs` | 3149 | 22 项通过；预览与内容 401、猜测路径 404、8 类格式、Range 与 1012 |
| §8.14 | `scripts/probe-config-override.mjs` | 3271～3274 | 18 项通过；端口/前端代理/MySQL/上限/阈值/分片/并发/TTL/存储路径改动重启即生效，非法配置启动失败 |

## 三、关键实测摘录

- 静态 URL：`OK 匿名访问 19 条静态/绕过猜测路径全部拦截`、`OK 已登录访问 19 条猜测路径全部 404 且不泄露文件内容`、`OK 未登录访问 /download 与 /content 均 401`、`OK 服务端未挂载任何静态目录托管中间件`。
- 上传目录隔离：`OK 落盘文件 UUID 重命名（c218ead2-...-ffe80869c832.txt）`、`OK 9 条静态/猜测 URL 匿名与登录均 404 且不含脚本内容`、`OK 鉴权下载返回 attachment + nosniff + text/plain，脚本文本不被执行`。
- 越权任务：`OK B（子管理员） 对 A 的任务调用 cancel 返回 403`、`OK C（超管） 对 A 的任务调用 progress 返回 403`、`OK B 用相同 fileKey 初始化获得独立新任务（不接管 A 的 upload_id）`、`OK 越权请求不改变 A 的任务状态与归属`、`OK B 对 A 已完成任务取消仍返回 403`。
- 鉴权矩阵：`OK 公开 /health 放行`、`OK 22 个需登录路由匿名请求全部 401`、`OK 篡改签名 cookie 返回 401`、`OK 5 个超管专属接口子管理员全部 403`、`OK 5 个归属敏感接口子管理员全部 403`、`OK 越权探测未修改任何资源、任务与磁盘文件`。
- 组合攻击回归：`OK 10 类伪装/畸形/非法格式上传全部被拒（统一错误体）`、`OK 6 类路径穿越文件名被拒绝或安全规范化`、`OK 列表页真实渲染：无脚本执行、无 <script>/事件属性节点注入`、`OK 6 类跨站伪造请求（单条/批量删除、直传上传；跨 Origin/Referer、缺/错 token）全部 403 且响应不泄露`、`OK 伪造请求后目标资源 DB 记录、磁盘文件与资源总数零变更`。
- 配置生效：`OK 端口配置覆盖默认 3000 → 3271`、`OK 超上限初始化返回 413/1003 且提示覆盖后的上限 12 MB`、`OK 初始化使用 5MB 分片被拒（400/1008 分片大小），覆盖后的分片大小 2MB 生效`、`OK UPLOAD_TASK_TTL_HOURS=2 生效（expiresAt 约 2.00 小时后）`、`OK 最终文件落在 STORAGE_ROOT 覆盖路径，而非仓库默认 storage/`、`OK Vite 代理按 SERVER_PORT=3271 转发 /health 成功`、`OK DB_PORT=1 不可达时 /health 返回 app=ok、db=down`、`OK 非法配置启动失败并打印具体字段原因（exit=1）`。

## 四、清理与回归检查

- 各探针均使用独立临时存储/临时目录与 `__probe_*` 账号并在 `finally` 清理；本次复跑后相关前缀账号/资源/任务/审计/会话残留 0（库中仅存在早期任务遗留的旧 `__probe_*` 测试账号，无关联资源/任务/日志/会话）。
- `npm run check:consistency`：记录数资源 0 条、临时分片 0 条、任务 0 个、在途 `.part` 0 个、异常数 0。
- 本次未改业务代码与脚本（仅新增验收报告与交接文档）；复现命令：`node scripts/probe-static-url-deny.mjs`、`node scripts/probe-storage-isolation.mjs`、`node scripts/probe-task-ownership.mjs`、`node scripts/probe-route-auth-matrix.mjs`、`node scripts/probe-attack-regression.mjs`、`node scripts/probe-preview-access.mjs`、`node scripts/probe-config-override.mjs`（前置：本机 MySQL 已启动、`.env` 已配置、`npm run build -w @arkiv/server` 已构建）。
