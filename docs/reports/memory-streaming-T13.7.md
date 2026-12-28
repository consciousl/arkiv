# T-13.7 内存与流式核查报告（2GB 合并 / 下载，§5.1 / §6.3 / §8.8）

- 测试时间：2026-12-28
- 测试脚本：`scripts/probe-memory-streaming.mjs`（`node scripts/probe-memory-streaming.mjs`）
- 环境：本机 MySQL 8.0.45（`127.0.0.1:3306`）+ NestJS 后端（端口 3181，隔离 `STORAGE_ROOT` / `STORAGE_TEMP_DIR`，`LOG_LEVEL=warn`，`UPLOAD_CHUNK_SIZE_BYTES = UPLOAD_MAX_CHUNK_SIZE_BYTES = 20MB`）
- 样本：真实 2GB 文件，以 `103 × 20MB` 分片经合并接口（FR-83）流式拼接生成，再对同一合并产物执行下载与预览；探针侧写入使用 1MB 缓冲循环写，不在探针内保留整文件。
- 采样：每约 500ms 读取后端子进程工作集（`WorkingSet64` / `VmRSS`），合并前与下载前各取空闲基线。

## 一、静态核查：无整文件读入 / 无一次性读取

| 检查项 | 结果 |
| --- | --- |
| 服务端业务代码无 `readFile` / `readFileSync`（仅允许 `config/config-loader.ts` 读 YAML 配置） | 通过（0 处违规） |
| `modules/download/download.controller.ts` 以 `stream.pipeline` 流式响应 | 通过 |
| `modules/preview/preview.controller.ts` 以 `stream.pipeline` 流式响应 | 通过 |
| `modules/uploads/upload-chunk.service.ts` 以 `pipeline(request, counter, writable)` 边收边算摘要边写盘 | 通过 |
| `modules/uploads/direct-upload.service.ts` 以 `pipeline(fileStream, counter, writable)` 直传落盘 | 通过 |
| `modules/uploads/upload-merge.service.ts` 以 `pipeline(source, counter, writable)` 串行拼接，源流 `highWaterMark: 1` 逐片惰性打开（同时仅 1 片在途） | 通过 |
| `storage/local-storage.adapter.ts` 读取为 `createReadStream(target, { start, end })`，按 Range 读 | 通过 |
| `storage/storage.interface.ts` 仅暴露流式读取，无 `readFile` 类整文件接口 | 通过 |

## 二、实测结果（代表性两次运行；此后多次复跑均全部断言通过，数值波动区间见文末说明）

### 2.1 2GB 真实合并（103 × 20MB）

| 指标 | 第 1 次 | 第 2 次 |
| --- | ---: | ---: |
| 合并耗时 | 3.2 s | 3.9 s |
| 合并前空闲 RSS 基线 | 120.6 MB | — |
| RSS 采样次数 | 7 | 7 |
| RSS 峰值增量（< 100MB） | **41.1 MB** | **35.0 MB** |
| 合并结束后 RSS 增量 | 15.1 MB | 11.4 MB |
| 最终文件大小 | 2,147,483,648 B | 2,147,483,648 B |
| 整体摘要 / 资源记录 | 与流式 SHA-256 一致 | 一致 |
| 首 / 中 / 尾抽样字节 | 与源分片一致 | 一致 |
| 103 个临时分片目录清理 | 已清空 | 已清空 |

### 2.2 同一 2GB 产物的下载 / Range / 预览

| 指标 | 第 1 次 | 第 2 次 |
| --- | ---: | ---: |
| 全量下载（200）字节数 | 2,147,483,648 B | 2,147,483,648 B |
| 全量下载耗时 | 9.6 s | 9.6 s |
| 下载途中 RSS 采样次数 | 14 | 14 |
| RSS 峰值增量（< 100MB） | **18.3 MB** | **25.8 MB** |
| 下载结束后 RSS 增量 | -4.9 MB | 2.5 MB |
| 首个 512MB 窗口 RSS 峰值增量 | 16.8 MB | 15.0 MB |
| 最后 512MB 窗口 RSS 峰值增量 | 18.3 MB | 17.3 MB |
| 前后 512MB 窗口峰值差（< 64MB） | **1.5 MB** | **2.3 MB** |
| 20 次跨全文件 256KB Range（206） | 20 / 20 字节与磁盘一致 | 20 / 20 一致 |
| 预览 `/content` 2GB 尾部 64KB Range | 206 且字节正确 | 正确 |
| 全量下载头 / 中 / 尾字节 | 与磁盘一致 | 一致 |

### 2.3 文件大小对照（是否线性增长）

| 下载对象 | 文件大小 | RSS 峰值增量（第 1 次 / 第 2 次） |
| --- | ---: | ---: |
| 对照文件 | 64 MB | 17.6 MB / 24.7 MB |
| 合并产物 | 2 GB（放大 32 倍） | 18.3 MB / 25.8 MB |

> 文件放大 32 倍后，RSS 峰值增量几乎不变（差值约 1～10MB，属进程 GC 与采样抖动范围），与「内存占用与文件大小无关」一致；下载过程中按进度分窗的峰值差仅 1.5～2.3MB（多次复跑最大 9.8MB），内存曲线平稳。
>
> 说明：RSS 采样随 GC 时机存在数 MB 波动，表中数据为两次代表性运行；此后连续多次复跑（每次均含 2GB 合并、2GB 下载 + 20 次 Range + 预览 Range、64MB 对照）全部断言通过，峰值增量均远低于 100MB。

## 三、结论与口径说明

- **流式行为**：合并、分片上传、直传、下载、预览全链路均以 `createReadStream` + `stream.pipeline` 背压处理；服务端无整文件 `Buffer` / 一次性读取路径（静态核查 + 运行时抽样字节与摘要校验交叉印证，合并后 103 个分片目录已清空、下载 2GB 头/中/尾字节一致）。
- **内存**：2GB 合并期间 RSS 峰值增量 35.0～41.1MB（多次复跑 31.0～41.1MB），2GB 下载与 Range 拖动期间 18.3～25.8MB（多次复跑 0.8～31.1MB），均 < 100MB；上传结束后无内存滞留；首/末 512MB 窗口峰值差 1.5～2.3MB（多次复跑 0.4～9.8MB）；64MB 与 2GB 对照证明不随文件大小线性增长（§5.1 / §5.6 / §6.3 / §8.8）。
- **口径说明**：服务端空载 RSS 基线约 120MB（Node.js + NestJS + Prisma 引擎固定常驻），沿用 T-5.8 / T-10.3 的判定口径，以**流式处理引入的 RSS 峰值增量 < 100MB** 且**不随文件大小增长**作为验收依据。流式路径本身额外占用 ≤ 41.1MB。
- 无需修改业务代码；T-5.8 合并探针与 T-10.3 下载内存探针继续保留用于各自链路的细粒度回归，本探针作为阶段 13 的统一内存与流式核查入口。
