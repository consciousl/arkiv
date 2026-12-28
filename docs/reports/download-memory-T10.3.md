# T-10.3 下载内存与流式行为核查报告（FR-44 / §6.3）

- 测试时间：2026-12-28
- 测试脚本：`scripts/probe-download-memory.mjs`（`node scripts/probe-download-memory.mjs`，端口 3161）
- 环境：本机 MySQL 8.0.45 + NestJS 后端（独立 `STORAGE_ROOT` / `STORAGE_TEMP_DIR`）；2GB 稀疏文件（仅设置长度并写入头尾标识，避免 2GB 实际落盘）；探针在 `finally` 中清理测试账号、资源行与隔离目录
- 测量口径：后端子进程工作集（Windows `WorkingSet64` / Linux `VmRSS`），在 2GB 全量下载与 Range 拖动期间每 400ms 异步采样一次；探针以流方式消费响应、不缓冲完整文件

## 实测结果

| 核查项 | 实测值 | 目标 | 达标 |
| --- | --- | --- | --- |
| 2GB 全量流式下载（200） | 2,147,483,648 B，11.6s，头尾字节正确 | 字节一致、不整文件加载 | 是 |
| 跨 2GB 的 20 次 256KB Range 拖动（206） | 20 / 20 与磁盘区间字节一致 | 断点续下/拖动正常 | 是 |
| 预览 `/content` 对 2GB 文件尾部 64KB Range | 206，字节正确 | 与下载一致、按需读取 | 是 |
| 后端 RSS 基线 | 113.8MB | — | — |
| 后端 RSS 峰值增量（15 次采样） | **34.7MB** | < 100MB | 是 |
| 请求结束后 RSS 增量 | 10.5MB（无明显泄漏） | < 100MB | 是 |
| 静态核查 | `download.service.ts` / `preview.service.ts` / `local-storage.adapter.ts` 均无 `readFile`/`readFileSync` | 无整文件读入 Buffer 路径 | 是 |

> 数值为单次实测（会随本机负载小幅波动）；判定条件为后端 RSS 峰值增量不超过 100MB 且无持续泄漏。34.7MB 峰值主要来自 Node 流式缓冲与 V8 堆的常规增长，与文件大小 2GB 无关。

## 流式链路说明

- `DownloadService.openDownload` 先 `storage.stat` 获取大小、校验与 DB 记录一致，再按闭区间 `storage.readStream(relativePath, { start, end })` 取得 `fs.createReadStream` 句柄；
- `DownloadController` 通过 `stream.pipeline(result.stream, res)` 输出，背压由 Node 流自动传递；客户端中断记 `download.stream_aborted` 并 `res.destroy()`，避免句柄泄漏；
- 预览 `/content` 与下载 `/download` 共用 `common/http/range.ts` 的单段 Range 解析与 `StorageAdapter.readStream` 区间读取。

## 结论

§6.3「下载与合并流式，内存占用与文件大小无关」与 FR-44 达标：2GB 文件全量下载与跨全文件拖动期间后端内存峰值增量仅 34.7MB，请求结束后回落至 +10.5MB，无整文件读入 Buffer 路径。后续阶段 13（T-13.6）将在最终回归中结合上传/下载/预览/删除链路再次压测。
