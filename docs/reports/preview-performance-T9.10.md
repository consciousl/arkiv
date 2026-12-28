# T-9.10 预览性能核查报告（§6.3 / §6.5 按需读取）

- 测试时间：2026-12-28
- 测试脚本：`scripts/probe-preview-performance.mjs`（`node scripts/probe-preview-performance.mjs`，端口 3158）
- 环境：本机 MySQL 8.0.45 + NestJS 后端（独立 `STORAGE_ROOT` / `STORAGE_TEMP_DIR`）+ jsdom / Vite SSR 加载真实 `PreviewPage` 与预览组件；探针在 `finally` 中清理测试账号、资源行与隔离目录
- 测试数据：100MB 合法 3 页 PDF（未引用 100MB 流对象、xref 连续）、10 张约 64KB 图片、100MB MP4，共 12 条 `siblingItems` 预览上下文
- 测量口径：探针强制关闭整文件流式下载（`disableStream: true`），以真实 fetch 桥接统计 `/api/resources/:id/content` 的请求次数与响应字节；后端内存以子进程工作集（Windows `WorkingSet64` / Linux `VmRSS`）前后差值衡量，排除探针自身测试框架开销

## 实测结果

| 核查项 | 实测值 | 目标 | 达标 |
| --- | --- | --- | --- |
| A. 100MB PDF 首屏渲染 | 637ms | ≤ 2000ms | 是 |
| A. PDF 首屏 206 Range 请求 | 2 次，合计 66,935 B（占文件 0.064%） | 分片/按页请求，无全量下载 | 是 |
| B. 进入图片预览 | DOM 仅 1 个 `<img>`，仅请求当前 1 张 65,572 B | 不预加载其余 9 张 | 是 |
| B. 连续切换 10 张图片 | 10 次按需请求、10 个不同 `/content` URL、DOM 始终仅 1 个 `<img>` | 单图按需、无 blob/data URL 堆积 | 是 |
| C. 100MB 视频 90% 拖动 | 64KB 206 Range，11ms，字节与源文件一致 | 首屏/起播 ≤ 2s，无整文件下载 | 是 |
| C. 视频元数据加载 | `/content` 请求数 0（未触发整文件下载） | 不整文件加载 | 是 |
| D. 后端服务 RSS 增量 | 7.8MB（100MB PDF + 100MB 视频核查全程） | < 50MB，内存与文件大小无关 | 是 |
| D. 服务端实现 | `PreviewService.openContent` 仅用 `readStream` | 无整文件读入路径 | 是 |

> 数值为单次实测（会随本机负载小幅波动）。探针自身 RSS 增量约 235MB，来自 Vite SSR + jsdom + pdf.js + `@napi-rs/canvas` 测试框架，不代表服务端内存，故不作为判定口径。

## 按需读取链路核查

- **PDF**：`PdfPreview` 设置 `disableAutoFetch: true`、`disableStream: true`、`rangeChunkSize: 64KB`、`useSystemFonts: true`；pdf.js 先探测 `Accept-Ranges` 再按 Range 分块取 xref 与当前页对象，网络面板可见少量 206 分片请求；翻页仅追加当前页所需 Range。
- **图片**：`ImagePreview` 按 `category === 'image'` 构建图片子集，DOM 始终只保留 1 个 `<img>` 指向当前资源的鉴权 `/content`；切换时 `removeAttribute('src')` 释放旧位图引用，不构造 blob/data URL。
- **视频**：`VideoPreview` 原生 `<video controls preload="metadata">` 指向鉴权 `/content`，服务端 `parseRangeHeader` 支持 RFC 7233 单段 Range，拖动到 90% 仅返回 64KB 区间；不支持 Range 的浏览器不承诺秒开，但不会整文件下载。
- **文本**（T-9.6 已核查）：仅请求前 256KB Range 并主动 `reader.cancel()`，100MB 文本首屏 108ms、单次 256KB Range。

## 结论

§6.3「首屏 ≤ 2s」与 §6.5「按需读取、内存与文件大小无关」在 PDF、图片、视频三类预览上全部达标；网络与磁盘读取均为分片/按页/按 Range，无一次性全量下载。后续阶段 13 的最终回归（T-13.6）将结合上传、下载、预览与删除链路再次压测。
