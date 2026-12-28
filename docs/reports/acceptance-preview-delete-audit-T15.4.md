# T-15.4 预览 / 下载 / 删除 / 日志专项验收报告（§8.9～§8.12）

- 验证时间：2026-12-28
- 验证方式：复跑既有功能探针（真实后端 + 真实本机 MySQL + jsdom/Vite SSR 渲染真实前端组件），逐条核对 §8.9～§8.12 验收项；本任务未改业务代码，仅修正一处过期探针断言（见 §五）
- 环境：Windows（Git Bash），Node v22.23.4，npm 10.9.9，本机直接安装的 MySQL 8.0.45（服务 `MySQL80`，`127.0.0.1:3306`，库 `arkiv`，`utf8mb4` / InnoDB），未使用 Docker / 容器
- 结论：**§8.9、§8.10、§8.11、§8.12 四条验收逐条通过**；相关 16 个探针全部通过（0 失败）；`npm run check:consistency` 异常数 0，探针数据/临时目录无残留。

## 一、验收结论对照（四条逐条通过）

| 序号 | 验收项（§8） | 结论 | 主要证据 |
| --- | --- | --- | --- |
| 9 | PDF 可分页预览；图片可缩放切换；MP4 可播放、拖动进度、全屏 | **通过** | `probe-pdf-preview.mjs`（14 项）：3 页 PDF 经 pdf.js + Range 加载渲染第一页到 canvas，默认 100% 缩放、下一页/上一页/跳页/边界禁用、缩放/缩小正常；100MB PDF 首屏 161ms ≤ 2000ms，仅 2 次 206 Range 合计 66,935 B，无整文件下载。`probe-image-preview.mjs`（19 项）：12 张图片（过滤 2 个非图片）上一张/下一张仅在图片子集内切换，默认 100%、放大/适应窗口正常；连续切换 10 张始终仅 1 个 `<img>`、无 blob/data URL 堆积、按需加载鉴权内容。`probe-video-preview.mjs`（10 项）：`<video>` 指向鉴权内容、`controls`、`preload=metadata`，音量/静音/取消静音正常，全屏按钮调用 `requestFullscreen`；拖动到 90% 仅发起 206 Range 且尾部字节与源一致（仅读约 10% 数据）；`.mov` 不在白名单时落无预览组件并提示下载 |
| 10 | 不支持预览的格式有明确提示并可直接下载；大文件下载为流式 + Range | **通过** | `probe-unsupported-preview.mjs`（10 项）：`.docx`/`.xlsx`/`.pptx`/`.zip` 均显示类型图标与「暂无预览，可下载源文件」，下载入口 `<a>` 指向 `/api/resources/:id/download` 并带原始文件名 `download` 属性；直接请求返回 `attachment` 且字节与源文件一致。`probe-preview-download.mjs`（12 项）：5 种预览类型共用下载入口均指向当前资源的鉴权下载接口、字节一致，无下载权限时渲染禁用按钮且无可点击链接。`probe-download-range.mjs`（12 项）：完整 200 字节/ETag/`Accept-Ranges` 正确，`bytes=start-end` / `bytes=start-` / `bytes=-suffix` 均 206 + `Content-Range` 且字节一致，越界 416 `bytes */size`、If-Range 命中/不命中/弱 ETag、多段忽略、畸形 400、0 字节 416，静态确认仅 `readStream` 无整文件读入。`probe-download-memory.mjs`（9 项）：2GB 稀疏文件全量流式下载 13s 字节一致，跨 2GB 20 次 256KB Range 与预览尾部 64KB Range 均 206 且字节一致，下载/拖动期间后端 RSS 峰值增量 35.3MB < 100MB、结束后 +8.6MB，无整文件读入 Buffer 路径 |
| 11 | 删除需二次确认；子管理员无法删除他人文件（直接调接口同样被拒）；删除后磁盘文件同步清理 | **通过** | `probe-delete-confirm-ui.mjs`（7 项）：真实 `ResourcesPage` 单条删除弹确认框显示文件名与「删除后不可恢复」，取消不发请求；确认后调用单条 DELETE、刷新列表并同步删库；批量删除弹框显示数量与「删除后不可恢复」，取消不发请求，确认后调用 `/resources/batch` 并按逐条结果处理。`probe-delete-permission-ui.mjs`（20 项）：子管理员直接 `DELETE` 他人资源 `403` 且记录与磁盘文件保留，伪造 `uploaderId` 查询/请求体无法绕过归属校验，混合批量仅删本人（他人 `forbidden`、不存在 `not_found`），未登录 `401`、缺 CSRF `403`，超管可删任意资源；UI 侧子管理员视角他人行不展示删除按钮且复选框禁用、本人行可勾选删除，超管全部可用；隔离目录巡检异常 0。`probe-resource-delete.mjs`（11 项）：超管与本人删除后 DB 记录与磁盘文件同步清理、越权保留、不存在资源 404/1012、秒传共享文件最后一条引用删除才清物理文件。`probe-delete-consistency.mjs`（8 项）：注入 `StorageAdapter.delete` 抛 `EACCES` 后 DB 已删/孤儿残留并记 `upload.cleanup_failed`，共享引用保留，启动/重启巡检回收孤儿 UUID 文件且不误删保留文件与在途 `.part`，最终巡检异常 0 |
| 12 | 关键操作在操作日志中可查询；结构化应用日志可定位异常任务 | **通过** | `probe-audit-query.mjs`（18 项）：未登录 `401`、子管理员 `403`、超管 `200`；默认分页 10 条/总数 26、`created_at DESC, id DESC` 稳定排序；时间范围/操作人/操作类型/结果单条件与任意组合筛选结果与数据库一致；非法参数 `400`、无修改/删除路由（只读 `404`）；默认排序与各单条件筛选 `EXPLAIN` 均走索引无全表扫描。`probe-audit-page.mjs`（11 项）：超管可见标题/筛选栏/中文操作类型文案/六字段/可信 IP/只读无操作列，操作人筛选、空状态、分页向服务端传参正常，子管理员不渲染日志表格。`probe-audit-coverage.mjs`（21 项）：登录成功/失败、登出、账号创建/停用启用/改密/重置、上传完成、下载、删除等事件均落 `audit_logs`（`LOGIN_FAIL`/`LOGIN_SUCCESS`/`LOGOUT`/`UPLOAD_COMPLETE`/`DOWNLOAD_SUCCESS`/`RESOURCE_DELETE`/`USER_CREATE`/`USER_STATUS_UPDATE`/`CHANGE_PASSWORD`/`USER_PASSWORD_RESET` 计数均正确）。`probe-audit-fields.mjs`（9 项）：随机抽查 10 条六字段齐全，`UPLOAD_COMPLETE` 含操作人用户名/原始文件名/可信 IP，伪造 `X-Forwarded-For` 不写入审计 IP，索引覆盖 `created_at`/`user_id`/`action`。`probe-audit-separation.mjs`（12 项）：分片摘要异常 `422/1006` 写入 pino 应用日志（含 `http.exception`、错误堆栈与 `requestId` 串联），未写入 `audit_logs`；正常登录写入 `audit_logs`；`AuditService` 与 `AppLoggerService` 职责分离，操作日志不含堆栈/SQL/磁盘路径 |

## 二、复跑探针清单与结果

| 验收项 | 探针脚本 | 端口 | 结果 |
| --- | --- | --- | --- |
| §8.9 | `scripts/probe-pdf-preview.mjs` | 3151 | 14 项通过；100MB PDF 首屏 161ms，2 次 206 合计 66,935 B |
| §8.9 | `scripts/probe-image-preview.mjs` | 3152 | 19 项通过；12 张图片切换，始终 1 个 `<img>`，无 blob/data URL |
| §8.9 | `scripts/probe-video-preview.mjs` | 3153 | 10 项通过；90% 拖动 206 Range 尾部字节一致；全屏/音量/静音正常 |
| §8.10 | `scripts/probe-unsupported-preview.mjs` | 3155 | 10 项通过（修正过期断言后）；4 类 Office/压缩包提示与 `/download` 入口、attachment 字节一致 |
| §8.10 | `scripts/probe-preview-download.mjs` | 3156 | 12 项通过；5 种类型共用下载入口字节一致、无权限禁用 |
| §8.10 | `scripts/probe-download-range.mjs` | 3160 | 12 项通过；200/206/416/If-Range/多段/畸形/0 字节全通过 |
| §8.10 | `scripts/probe-download-memory.mjs` | 3161 | 9 项通过；2GB 全量 13s + 20 次 Range + 预览 Range，RSS 峰值增量 35.3MB |
| §8.11 | `scripts/probe-delete-confirm-ui.mjs` | 3167 | 7 项通过；单条/批量二次确认与「不可恢复」、取消不发请求 |
| §8.11 | `scripts/probe-delete-permission-ui.mjs` | 3168 | 20 项通过；接口越权 403/未登录 401/缺 CSRF 403 与 UI 权限收敛 |
| §8.11 | `scripts/probe-resource-delete.mjs` | 3164 | 11 项通过；DB 与磁盘同步清理、越权保留、共享引用计数 |
| §8.11 | `scripts/probe-delete-consistency.mjs` | 3165 | 8 项通过；删除失败孤儿回收、启动/重启巡检与 `.part` 保留 |
| §8.12 | `scripts/probe-audit-query.mjs` | 3172 | 18 项通过；筛选/分页/稳定排序/索引与只读 |
| §8.12 | `scripts/probe-audit-page.mjs` | 3173 | 11 项通过；超管只读页面、中文文案、筛选与分页、子管理员无表格 |
| §8.12 | `scripts/probe-audit-coverage.mjs` | 3170 | 21 项通过；六类事件埋点覆盖与计数正确 |
| §8.12 | `scripts/probe-audit-fields.mjs` | 3171 | 9 项通过；六字段完整、可信 IP、索引覆盖 |
| §8.12 | `scripts/probe-audit-separation.mjs` | 3174 | 12 项通过；应用日志 requestId/堆栈可定位异常，审计库无异常噪音，两者物理分离 |

## 三、关键实测摘录

- PDF：`OK 3 页 PDF 首屏渲染第一页到 canvas`、`OK 下一页翻页正常`、`OK 跳页正常且边界下一页禁用`、`OK 缩放正常`、`OK 100MB PDF 首屏 161ms ≤ 2000ms`、`OK 100MB PDF 仅发起 2 次 206 Range 分块请求（合计 66935 B），无整文件下载`。
- 图片：`OK 图片子集过滤非图片项，共 12 张`、`OK 放大正常`、`OK 适应窗口正常`、`OK 第 10 张切换后仅保留 1 个 img 且无 blob/data URL 堆积`、`OK 全程未创建额外对象 URL`。
- 视频：`OK 全屏按钮调用 requestFullscreen`、`OK 拖动到 90% 的 Range 请求返回 206 与精确 Content-Range`、`OK Range 尾部字节与源文件一致且仅读取约 10% 数据`。
- 不支持格式：`OK .docx 下载入口指向鉴权下载接口并还原原始文件名`（`.xlsx`/`.pptx`/`.zip` 同）、`OK 下载源文件字节与原始文件一致（attachment 响应头）`。
- 2GB 下载：`METRICS {"fileSizeMB":2048,"fullDownloadMs":12658,"fullDownloadBytes":2147483648,"rangeRequests":20,"rangeBytesEach":262144,"rssBaselineMB":122.6,"rssPeakDeltaMB":35.3,"rssFinalDeltaMB":8.6,"samples":16}`。
- 删除：`OK 单条确认框显示文件名与「删除后不可恢复」`、`OK 取消单条删除不发起 DELETE 请求`、`OK 子管理员直接 DELETE 他人资源返回 403`、`OK 越权删除后记录与磁盘文件均保留`、`OK 缺少 CSRF token 的删除请求返回 403`、`OK 超管删除后 DB 记录与磁盘文件同步清理`。
- 日志：`OK 默认按 created_at DESC, id DESC 稳定排序`、`OK 任意组合筛选与数据库直接查询完全一致`、`OK 默认排序 EXPLAIN 走索引（audit_logs_created_at_idx，无 type=ALL）`、`OK 应用日志含 http.exception 与错误堆栈（AppError）`、`OK 应用日志可用 requestId 串联该异常请求`、`OK 分片异常未写入 audit_logs（无异常噪音）`。

## 四、清理与回归检查

- 各探针自带隔离目录、唯一探针账号前缀与 `finally` 清理；本次复跑后按相关前缀核对：资源/任务/审计/会话 0 条，无 `probe-*` 临时工作目录残留。
- `npm run check:consistency`：记录数资源 0 条、临时分片 0 条、任务 0 个、在途 `.part` 0 个、异常数 0。
- 修改文件校验：`npx prettier --check` 与 `npx eslint scripts/probe-unsupported-preview.mjs` 通过。
- 复现命令（逐条）：`node scripts/probe-pdf-preview.mjs`、`node scripts/probe-image-preview.mjs`、`node scripts/probe-video-preview.mjs`、`node scripts/probe-unsupported-preview.mjs`、`node scripts/probe-preview-download.mjs`、`node scripts/probe-download-range.mjs`、`node scripts/probe-download-memory.mjs`、`node scripts/probe-delete-confirm-ui.mjs`、`node scripts/probe-delete-permission-ui.mjs`、`node scripts/probe-resource-delete.mjs`、`node scripts/probe-delete-consistency.mjs`、`node scripts/probe-audit-query.mjs`、`node scripts/probe-audit-page.mjs`、`node scripts/probe-audit-coverage.mjs`、`node scripts/probe-audit-fields.mjs`、`node scripts/probe-audit-separation.mjs`（前置：本机 MySQL 已启动、`.env` 已配置、`npm run build -w @arkiv/server` 已构建）。

## 五、本次发现与修正

- `scripts/probe-unsupported-preview.mjs` 中 T-9.7 时期的断言仍期望下载入口指向 `/api/resources/:id/content`；T-9.8 / T-10.1 已将预览页共用下载入口统一为 `/api/resources/:id/download`（`resourceDownloadUrl`，响应 `Content-Disposition: attachment` 并还原原始文件名），产品行为正确、探针断言过期。已把探针断言更新为 `/download` 并补断言下载响应 `attachment` 且字节一致，复跑 10 项全通过。未改业务代码。
