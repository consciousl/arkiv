# T-13.9 兼容性与提示文案打磨走查报告（§6.6 / §8）

- 走查时间：2026-12-28
- 走查脚本：`scripts/probe-ux-copy.mjs`（`npm run build -w @arkiv/web && node scripts/probe-ux-copy.mjs`）
- 浏览器环境：本机 Microsoft Edge **159.0.4402.78**（Chromium 内核，最近大版本；本机未安装 Chrome，脚本支持 `BROWSER_PATH` 指定任意 Chrome/Edge 可执行文件）；jsdom 回归探针覆盖其余页面交互
- 结论：**20 项断言全部通过**（中文基础与兼容配置 3 项 + 14 个页面/状态文案走查 + 真实 Chromium 无头浏览器冒烟 3 项），主要页面无英文、空白或无提示状态；未做移动端适配

## 一、走查范围与结果

| 页面/组件 | 走查状态与提示 | 结果 |
| --- | --- | --- |
| 登录页 `LoginPage` | 中文标题与说明、账号/密码必填校验、登录失败统一中文提示、已登录跳转 | 通过 |
| 路由守卫 `RequireAuth` | 会话校验期间展示「正在验证登录状态…」+ 加载指示（不再只有空白转圈） | 通过（本轮补充） |
| 全局布局 `MainLayout` / 404 / 健康徽标 | 中文菜单（资源列表/修改密码/账号管理/操作日志）、角色中文标签、登出；404 页中文引导返回；健康状态三态中文提示与排障 Tooltip | 通过 |
| 资源列表 `ResourcesPage` | 中文表头/筛选/搜索/排序/分页（共 N 条）；空状态「暂无资源，试试调整筛选条件或上传文件」；加载失败 Alert + 重试；批量选择说明与「删除后不可恢复」二次确认；上传者下拉失败时给出中文失败原因（本轮补充） | 通过（本轮补充） |
| 上传面板 `UploadPanel` | 拖拽/点选区与「单文件上限」提示；备注可选；队列计数与清空已完成；识别/摘要/续传检查各阶段状态；**续传提示「发现未完成任务，已上传 X%，任务将于 … 过期；是否继续？」+「继续上传 / 放弃并取消（二次确认）」**；**实时进度条、百分比、已传/总大小、速度与剩余时间**；断网暂停与恢复提示；手动暂停/继续；取消二次确认；失败原因 + 可重试按钮与「移除」 | 通过 |
| 上传格式与策略提示 `UploadFormatHint` / `UploadStrategyHint` | 支持格式清单来自服务端配置；直传阈值/分片大小/并发/单文件上限全部用配置值渲染；配置失败给出中文重试引导 | 通过 |
| 上传错误与选文件校验 `upload-errors.ts` / `upload-queue.ts` | 大小超限、格式不允许（含允许清单与另存建议）、限流（约 1 分钟后重试）、登录失效、安全策略拒绝、网络异常等均有具体可操作中文提示，不暴露堆栈/SQL/路径 | 通过 |
| 预览容器 `PreviewPage` | 返回列表、上一项/下一项与位置、下载源文件；加载中「正在加载预览信息…」；失败 Alert + 重试 | 通过 |
| PDF / 图片 / 视频 / 文本 / 不支持格式预览 | 翻页/跳页/缩放中文按钮；加载与失败重试提示；图片读取失败提示可重试或下载；视频仅 `.mp4/.webm` 说明与解码失败提示；文本前 256KB 截断说明「完整内容请下载源文件查看」、CSV 行数截断提示；Office 等「暂无预览，可下载源文件」+ 类型图标 | 通过 |
| 修改密码 `ChangePasswordPage` | **具体可操作的密码规则**（8～128 位、四类字符至少三类、不能含空白或账号名）并在表单字段下方即时校验；二次确认弹窗；成功/失败中文提示（本轮补充规则与文案） | 通过（本轮补充） |
| 账号管理 `AdminUsersPage` | 无权限中文提示；空状态「暂无符合条件的账号…」；初始密码留空自动生成说明 + 填写时即时校验规则；停用/启用/重置二次确认含后果说明；初始密码仅展示一次；**新建失败原因改为展示在弹窗内 Alert**（原先显示在弹窗遮罩后的页面顶部，用户看不到）（本轮修复） | 通过（本轮修复） |
| 操作日志 `AuditLogsPage` | 仅超管可见并给无权限说明；时间/操作人/操作类型/结果中文筛选；11 类事件中文标签；空状态「暂无操作日志，试试调整筛选条件」；失败 Alert + 重试 | 通过 |
| 初始密码改密引导 `ChangePasswordNotice` | 持续显示的黄色横幅 +「立即修改」按钮，文案具体可操作 | 通过 |

## 二、本轮改动（仅前端文案/交互打磨，不改业务逻辑与接口）

1. **移除 AntD 6 弃用属性**（避免控制台弃用告警与后续版本不兼容）：`Alert` 的 `message` → `title`（`LoginPage`、`UploadFormatHint`、`ChangePasswordNotice`、`ChangePasswordPage`、`AdminUsersPage`），`Space` 的 `direction="vertical"` → `orientation="vertical"`（`ChangePasswordPage`、`AdminUsersPage`）。
2. **修改密码页**：页面说明与 `extra` 给出与服务端 `PasswordService` 一致的完整密码策略；`newPassword` 增加前端即时校验（长度、三类字符、无空白、不含账号名）；表单校验未通过时不再把通用「修改密码失败」覆盖到页面顶部。
3. **账号管理页**：初始密码输入框补充规则说明与前端即时校验（留空仍自动生成）；新建失败原因在弹窗内展示，关闭弹窗时清空。
4. **资源列表页**：上传者下拉加载失败时记录中文失败原因并在下拉无数据时展示（`notFoundContent`）。
5. **路由守卫**：会话校验中增加「正在验证登录状态…」文字说明，避免纯空白转圈。

## 三、验证方式与结果

| 验证项 | 命令 | 结果 |
| --- | --- | --- |
| 文案与兼容走查探针 | `node scripts/probe-ux-copy.mjs` | 20 项断言全部通过（3 + 14 + 3） |
| 真实浏览器冒烟 | 探针第 3 部分：以 Edge 159 无头模式（`--headless=new --dump-dom`）加载 `apps/web/dist` 构建产物 | `/login` 渲染中文登录表单且 `<html lang="zh-CN">`；未登录访问 `/resources` 客户端跳回登录页并展示中文引导；前端脚本挂载成功（DOM 218,944 字节） |
| 生产构建 | `npm run build -w @arkiv/web` | 成功（3155 modules，产物在 `apps/web/dist`；仅提示主包 >500KB 的体积告警，不影响功能） |
| 类型与静态检查 | `npm run typecheck -w @arkiv/web`、`npm run verify` | 通过（含 ESLint/Prettier） |
| 关键页面回归探针 | `probe-change-password-web`、`probe-web-account-management`、`probe-change-notice`、`probe-audit-page`、`probe-resources-ui`、`probe-resources-selection` | 全部通过 |

## 四、兼容性与范围说明

- **桌面端 Chrome / Edge 最近两个大版本**：代码仅使用 Chromium 现代标准 API（ES2022 语法由 Vite 8 默认 baseline 目标转译，`fetch`、`AbortController`、Web Worker module、`ReadableStream` 均为近期 Chrome/Edge 原生支持）；已在同内核 Edge 159 的无头模式实测构建产物启动、路由守卫与中文渲染，全部现有 jsdom 渲染探针复跑通过。本机未安装 Chrome，如需在 Chrome 实机复验可执行 `BROWSER_PATH="<chrome 路径>" node scripts/probe-ux-copy.mjs`。
- **不做移动端适配**：布局沿用桌面最小宽度（Sider 200px + 内容区 24px 内边距），未引入移动端断点。
- **界面中文**：AntD `ConfigProvider` 使用 `zh_CN` 语言包，`index.html` 声明 `lang="zh-CN"`；业务侧状态/错误/空状态/按钮/提示均为中文；无英文占位、无空白无提示状态。
- 探针在无浏览器环境下会将真实浏览器冒烟标记为 `SKIP` 而不失败（可用 `BROWSER_PATH` 指定浏览器），静态 17 项与既有 jsdom 探针仍可独立回归。
