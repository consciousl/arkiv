# T-15.3 大文件专项验收报告（§5.6 四条 / §8.6 / §8.7 / §8.8）

- 验证时间：2026-12-28
- 验证脚本：
  - 主验收探针：`node scripts/probe-acceptance-large.mjs`（新增，自包含，真实后端 + 真实本机 MySQL + 临时隔离存储）
  - 前端交互复核：`node scripts/probe-chunk-retry.mjs`（单片自动重试/手动重试/断网暂停恢复）、`node scripts/probe-resume-ux.mjs`（60% 刷新续传提示与放弃取消）
- 环境：Windows（Git Bash），Node v22.23.4，npm 10.9.9，本机直接安装的 MySQL 8.0.45（服务 `MySQL80`，`127.0.0.1:3306`，库 `arkiv`，`utf8mb4` / InnoDB），未使用 Docker / 容器
- 隔离方式：主探针后端监听 `127.0.0.1:3282`，`STORAGE_ROOT` / `STORAGE_TEMP_DIR` 指向系统临时目录 `arkiv-accept-large-<timestamp>_<pid>/storage|temp`，账号 `__probe_large_*`；仅对探针实例放宽限流桶（`RATE_LIMIT_CHUNK_MAX=5000`、`RATE_LIMIT_UPLOAD_MAX=1000`、`RATE_LIMIT_LOGIN_MAX=1000`）以便在 1 分钟内提交 410 + 若干分片，默认配置未改；子服务去掉宿主注入的 `NODE_OPTIONS`/`BASH_ENV`，合并临时分片清理走生产路径
- 结论：**主探针 51 项断言全部通过（0 失败），四条验收逐条通过**；补充复核 `probe-chunk-retry.mjs` 20 项、`probe-resume-ux.mjs` 14 项断言全部通过；结束时探针账号/资源/任务/分片/审计/会话残留均为 0，临时目录 0，仓库默认 `storage/`、`temp/` 未被写入，`npm run check:consistency` 异常数 0，`npm run verify` 全绿。

## 一、验收结论对照（四条逐条通过）

| 序号 | 验收项（§5.6 / §8） | 结论 | 主要证据 |
| --- | --- | --- | --- |
| 1 | §8.6 2GB 文件上传成功且下载后与源文件字节一致 | **通过** | 真实 HTTP 上传 2,147,483,648 B（410 片 × 5MB，末片 3MB）并合并；合并返回 `size=2147483648`、`sha256` 与源一致；全量流式下载 `2147483648` 字节，边读边算 SHA-256 与源文件完全一致，`Content-Length` / `ETag="<sha256>"` / `Accept-Ranges: bytes` 正确；磁盘最终文件 2,147,483,648 B；1GB 偏移处 80B Range 206 且字节与源一致；下载耗时 12.4s |
| 2 | §8.7 上传到 60% 中断（断网/刷新）后重新选择同一文件续传，不重传已完成部分 | **通过** | 上传 246 / 410 片（1,230 MB，60.06% 字节）后停止并重新提交同一 `file_key` 初始化：返回**同一 `upload_id`**、状态 `UPLOADING`、已上传索引恰为 `0..245`、`upload_chunks` 仍为 246 条（未新建重复任务）；随后仅补传索引 `246..409` 共 164 片，全程分片请求共 410 次且索引全部唯一（无任何重复上传）；合并成功。前端真实 `UploadPanel` 复核（`probe-resume-ux.mjs`）：3 / 5 片（60%）刷新后提示「已上传 60%」，确认前不自动上传，确认后仅请求缺失的 3、4 两片，合并后字节与整体摘要一致、临时分片目录无残留 |
| 3 | §8.8 合并期间服务进程内存稳定在 100MB 量级，不随文件大小线性增长 | **通过** | 合并期间采样 11 次后端 RSS（约 0.3~0.7s 一次）：合并前基线 143.3MB，**峰值增量 21.7MB < 100MB**，结束后增量 -4.4MB（无整文件缓存滞留）；下载期间采样 18 次：**峰值增量 18.9MB < 100MB**，结束后增量 17.1MB；合并耗时 6.5s，下载耗时 12.4s |
| 4 | §8.8 单片失败可自动重试、不影响其他分片；取消与过期任务不留临时分片 | **通过** | 服务端：第 3 片携带错误摘要提交 → `422/1006`「分片校验失败，请重新上传该分片」，`upload_chunks=0`、临时目录无文件（无 `.part`）；其余分片 0/1/3/4 均上传成功不受影响；第 3 片正确摘要重传成功，5 片合并摘要一致、下载字节与源一致、临时目录清理。前端真实 `UploadPanel` 复核（`probe-chunk-retry.mjs`）：第 3 片连续 2 次 500 后第 3 次自动重试成功（300/600ms 指数退避提示），其余 4 片各仅请求 1 次（总计 7 次），合并落库摘要一致；持续失败给出「已重试 2 次」与「重试」按钮，手动重试仅新增 1 个请求；断网暂停后恢复不重传已落库分片。取消与过期：已传 2 片后 `POST /uploads/:id/cancel` → 成功，任务记录 0 / 分片登记 0 / 临时目录删除 / 临时根目录为空；置 `expires_at` 过期后重启同一存储目录，启动巡检回收 → 任务记录 0 / 分片登记 0 / 临时目录删除 / 临时根目录为空 |

## 二、主探针实测数据

### 2.1 样本与上传/续传

| 指标 | 实测值 |
| --- | --- |
| 文件大小 | 2,147,483,648 B（2GB） |
| 分片大小 / 总分片 | 5,242,880 B（5MB）/ 410 片（末片 3MB） |
| 样本摘要生成（流式逐片，不整文件入内存） | 3.1s，整体 SHA-256 `8fc8321cd4908b15…` |
| 阶段 1：上传 60% 中断点 | 246 片 = 1,230 MB = 60.06% 字节，17.7s |
| 断点续传重新初始化 | 返回同一 `upload_id`、`uploadedChunkIndexes=0..245`、`status=UPLOADING`、`canInstantUpload=false`；初始化耗时 47ms |
| 阶段 2：续传缺失分片 | 仅索引 246..409 共 164 片，11.5s |
| 分片请求总数 / 唯一索引数 | 410 / 410（无重复上传） |

### 2.2 合并与内存

| 指标 | 实测值 |
| --- | --- |
| 合并结果 | `200`，`size=2,147,483,648`，`sha256` 与源一致，耗时 6.5s |
| 合并前 RSS 基线 | 143.3 MB |
| 合并期间采样次数 | 11 次 |
| 合并期间 RSS 峰值增量 | **21.7 MB**（< 100MB） |
| 合并结束后 RSS 增量 | -4.4 MB（< 100MB） |
| 合并后临时分片 | 410 个分片随任务目录全部清理，临时根目录为空 |
| 磁盘最终文件 | 2,147,483,648 B，`content_hash` 与下载/合并摘要一致 |

### 2.3 下载字节一致性与 Range

| 指标 | 实测值 |
| --- | --- |
| 全量下载 | `200`，`Content-Length=2147483648`，`ETag="<整体 SHA-256>"`，`Accept-Ranges: bytes` |
| 全量下载字节 / SHA-256 | 2,147,483,648 B / 与源文件完全一致（耗时 12.4s） |
| 下载期间 RSS | 采样 18 次，峰值增量 **18.9 MB**（< 100MB），结束后增量 17.1 MB |
| 1GB 偏移 80B Range | `206`，`Content-Range: bytes 1073741824-1073741903/2147483648`，字节与确定性源一致 |
| 资源删除与物理清理 | `DELETE /api/resources/:id` 成功，2GB 物理文件同步删除（隔离存储根无残留大文件） |

### 2.4 单片失败、取消与过期清理

| 场景 | 操作 | 实测结果 |
| --- | --- | --- |
| 单片摘要失败 | 5 片小文件中第 3 片（index=2）以错误摘要提交 | `422/1006`「分片校验失败，请重新上传该分片」；`upload_chunks=0`、临时目录 0 文件 |
| 其他分片不受影响 | 上传 index 0/1/3/4 | 4 片均 `200` `accepted=true` |
| 失败片重传 | index=2 以正确摘要重传 | `200` `accepted=true`，5 片合并成功、摘要一致、下载字节与源一致、临时目录清理 |
| 主动取消 | 上传 2 片后 `POST /uploads/:id/cancel` | `200`；任务 0、分片登记 0、临时目录删除、临时根目录为空 |
| 过期回收 | 上传 2 片后置 `expires_at` 过去时间，重启同一存储目录 | 启动巡检后任务 0、分片登记 0、临时目录删除、临时根目录为空 |
| 默认目录隔离 | 全程使用隔离 `STORAGE_ROOT` / `STORAGE_TEMP_DIR` | 仓库 `storage/`、`temp/` 文件列表前后一致（未被写入） |

### 2.5 METRICS 原始输出

```json
{
  "fileSizeBytes": 2147483648,
  "totalChunks": 410,
  "chunkSizeBytes": 5242880,
  "resumeChunks": 246,
  "diskFreeGB": 42.7,
  "sampleHashMs": 3110,
  "upload": {
    "phase1Chunks": 246,
    "phase2Chunks": 164,
    "reinitMs": 47,
    "phase1Ms": 17731,
    "phase2Ms": 11516,
    "uploadedPct": 60.06
  },
  "download": {
    "ms": 12428,
    "bytes": 2147483648,
    "samples": 18,
    "peakDeltaMB": 18.9,
    "finalDeltaMB": 17.1
  },
  "merge": {
    "ms": 6531,
    "samples": 11,
    "peakDeltaMB": 21.7,
    "finalDeltaMB": -4.4,
    "baselineMB": 143.3
  }
}
```

## 三、前端交互补充复核（§8.7 / §8.8）

### 3.1 `node scripts/probe-chunk-retry.mjs`（真实 `UploadPanel` + 故障注入，20 项断言全通过）

- 纯逻辑：`defaultRetryDelayMs` 为 300/600/1200 指数退避且上限 5000ms；单片前 3 次失败第 4 次成功、其余片仅尝试 1 次；超过 `maxRetries` 仅该片进入 failed；退避期间取消立即停止取新片。
- 场景 A：第 3 片连续两次 `500` 后第 3 次成功，其余 4 片各仅传 1 次（总请求 7）；界面出现「300ms 后第 1 次重试 / 600ms 后第 2 次重试」提示；5 片合并成功且资源摘要一致。
- 场景 B：第 2 片持续 `500` 超过重试次数 → 提示「分片上传失败（已重试 2 次）」+「重试」按钮；点击后仅新增 1 个请求补齐并合并。
- 场景 C：上传中触发 `offline` → 队列暂停且不再发请求；`online` 后仅补传未完成分片并合并（已落库分片未重传；注：该用例在分片尚未落库时即断网，因此「已落库分片不重传」由主探针 60% 续传与 `probe-resume-ux.mjs` 覆盖）。

### 3.2 `node scripts/probe-resume-ux.mjs`（真实 `UploadPanel` 刷新续传与放弃，14 项断言全通过）

- 场景 A：5 片文件已传 3 片（60%）后「刷新页面」重新选择同一文件：提示「已上传 60%」与过期时间；用户确认前不自动上传任何分片；确认后仅请求剩余 2 片（实际请求 3、4），不重传已完成 60%；续传完成后触发 `onUploaded` 刷新列表；合并后文件字节与整体摘要一致、临时分片目录无残留。
- 场景 B：已传 40% 后选择放弃：要求二次确认；确认后调用一次 `POST /api/uploads/:upload_id/cancel`；后端任务与分片登记归零、临时分片目录无残留、未生成资源记录。

## 四、清理与回归检查

- 探针 `finally`：停止后端子进程（SIGTERM → 4s 超时 SIGKILL）、清理探针账号/资源/任务/分片/审计/会话、重试删除隔离工作目录（含 2GB 大文件场景，最多 40 × 0.5s），最后显式 `process.exit` 防止 keep-alive 句柄挂起。
- 实测残留（按 `__probe_large_%` 查询）：`users=0, resources=0, audits=0, sessions=0, tasks=0, chunks=0`；系统临时目录 `arkiv-accept-large-*` 0 个。
- `npm run check:consistency`：记录数资源 0 条、临时分片 0 条、任务 0 个、异常数 0（仓库默认 `storage/`、`temp/` 无新增）。
- `npm run verify`：全绿（含 `npm test` 三包 typecheck/lint/测试）。
- 复现命令：
  - `node scripts/probe-acceptance-large.mjs`（需约 7GB 临时磁盘余量与约 1 分钟，建议在非静默终端运行以观察进度）
  - `node scripts/probe-chunk-retry.mjs`
  - `node scripts/probe-resume-ux.mjs`
  - 前置：本机 MySQL 已启动、`.env` 已配置、`npm run build -w @arkiv/server` 已构建。
