# T-15.6 性能验收报告（§8.15 / §6.3）

- 验证时间：2026-12-28
- 验证脚本：`node scripts/probe-perf-hardening.mjs`（自包含：真实后端端口 3180 + 真实本机 MySQL；顺序三轮不同配置）
- 环境：Windows（Git Bash），Node v22.23.4，npm 10.9.9，本机直接安装的 MySQL 8.0.45（服务 `MySQL80`，`127.0.0.1:3306`，库 `arkiv`，`utf8mb4` / InnoDB），未使用 Docker / 容器
- 数据量：**20,000 条资源记录**（共享 1 个物理文件、独立 `file_key`）+ **2,000 条操作日志**
- 测量方式：每个场景连续 30 次真实 HTTP 请求（游标深页连续 50 页），统计 P50 / P95 / Max；全部请求携带真实登录会话；探针结束时清理测试数据与隔离目录
- 结论：**§8.15「常规接口 P95 ≤ 300ms、万级资源列表/搜索 ≤ 500ms」达标**；所有场景 P95 均远低于阈值（常规接口最高 16.1ms、万级列表/搜索最高 39.8ms），索引全覆盖无全表扫描与 filesort，慢查询日志可按阈值定位；`npm run check:consistency` 异常数 0。

## 一、三轮配置

| 轮次 | DB_POOL_SIZE | UPLOAD_CHUNK_CONCURRENCY | DB_SLOW_QUERY_MS | 说明 |
| --- | ---: | ---: | ---: | --- |
| A 轮 | 3 | 1 | 200（默认） | 模拟小规格主机（低连接池 / 低分片并发） |
| B 轮 | 20 | 8 | 200（默认） | 模拟更优机器（高连接池 / 高并发） |
| C 轮 | 默认 | 默认 | 1 | 验证慢查询日志可定位（阈值 1ms 捕获 `db.slow_query`） |

## 二、实测结果（本次复跑）

| 轮次 | 场景 | 样本数 | P50 (ms) | P95 (ms) | Max (ms) | 目标 (ms) | 达标 |
| --- | --- | ---: | ---: | ---: | ---: | ---: | --- |
| A 轮（池=3） | 常规接口 `/health` | 30 | 3.1 | 4.7 | 5.7 | ≤ 300 | 是 |
| A 轮（池=3） | 常规接口 `/auth/me` | 30 | 7.6 | 10.8 | 13.4 | ≤ 300 | 是 |
| A 轮（池=3） | 常规接口 `/uploads/config` | 30 | 7.4 | 12.0 | 12.7 | ≤ 300 | 是 |
| A 轮（池=3） | 常规接口 `/resources/uploaders` | 30 | 8.1 | 8.9 | 10.0 | ≤ 300 | 是 |
| A 轮（池=3） | 常规接口 预览元信息 `/resources/:id/preview` | 30 | 8.7 | 9.5 | 10.5 | ≤ 300 | 是 |
| A 轮（池=3） | 常规接口 鉴权下载 `/resources/:id/download` | 30 | 9.4 | 16.1 | 17.0 | ≤ 300 | 是 |
| A 轮（池=3） | 常规接口 `/audit/logs`（2000 条日志） | 30 | 8.8 | 13.0 | 17.0 | ≤ 300 | 是 |
| A 轮（池=3） | 万级默认列表（createdAt desc, 20/页） | 30 | 33.4 | 37.3 | 39.0 | ≤ 500 | 是 |
| A 轮（池=3） | 万级组合筛选 + 模糊搜索 + 大小排序 | 30 | 25.1 | 39.8 | 66.3 | ≤ 500 | 是 |
| A 轮（池=3） | 万级按文件名排序 | 30 | 32.0 | 35.8 | 39.0 | ≤ 500 | 是 |
| A 轮（池=3） | 万级按大小排序 | 30 | 33.9 | 36.3 | 37.6 | ≤ 500 | 是 |
| A 轮（池=3） | 万级上传者 + 时间范围筛选 | 30 | 9.4 | 11.0 | 11.7 | ≤ 500 | 是 |
| A 轮（池=3） | 万级游标深页连续 50 页（pageSize=20） | 50 | 11.0 | 13.7 | 33.7 | ≤ 500 | 是 |
| B 轮（池=20） | 80 并发列表请求（连接数峰值 20） | 80 | 232.1 | 246.7 | 246.7 | ≤ 500 | 是 |

- 逐项断言：`OK 常规接口 /health P95 ≤ 300ms（实测 4.7ms，P50 3.1ms）`、`OK 常规接口 /auth/me P95 ≤ 300ms（实测 10.8ms，P50 7.6ms）`、`OK 常规接口 /uploads/config P95 ≤ 300ms（实测 12.0ms，P50 7.4ms）`、`OK 常规接口 /resources/uploaders P95 ≤ 300ms（实测 8.9ms，P50 8.1ms）`、`OK 常规接口 预览元信息 /resources/:id/preview P95 ≤ 300ms（实测 9.5ms，P50 8.7ms）`、`OK 常规接口 鉴权下载 /resources/:id/download P95 ≤ 300ms（实测 16.1ms，P50 9.4ms）`、`OK 常规接口 /audit/logs（2000 条日志） P95 ≤ 300ms（实测 13.0ms，P50 8.8ms）`、`OK 万级默认列表（createdAt desc, 20/页） P95 ≤ 500ms（实测 37.3ms，P50 33.4ms）`、`OK 万级组合筛选 + 模糊搜索 + 大小排序 P95 ≤ 500ms（实测 39.8ms，P50 25.1ms）`、`OK 万级游标深页连续 50 页 P95 ≤ 500ms（实测 13.7ms）`、`OK B 轮 80 并发列表 P95 246.7ms ≤ 500ms（总耗时 253ms）`。

## 三、索引、连接池与慢查询

- EXPLAIN 全部走索引、无全表扫描与 filesort：默认列表 `resources_created_at_idx`（type=index）；键集深页 `resources_created_at_idx`（type=range）；筛选+搜索+大小排序 `resources_size_id_idx`（type=index）；文件名排序 `resources_original_name_id_idx`；大小排序 `resources_size_id_idx`；操作日志查询 `audit_logs_created_at_idx`。
- 连接池/并发阈值配置化：A 轮 `chunkConcurrency=1`、40 并发全部 200、连接数峰值 3 = 池上限；B 轮 `chunkConcurrency=8`、80 并发全部 200、连接数峰值 20 = 池上限。
- 慢查询：A 轮顺序负载在 `DB_SLOW_QUERY_MS=200` 下 0 条 `db.slow_query`；C 轮 `DB_SLOW_QUERY_MS=1` 捕获到 `db.slow_query`（含 `durationMs`、`query` 可定位），日志不含绑定参数或密码哈希。
- 说明：A/B 轮 40/80 并发突发期间偶尔出现的 `db.slow_query` 为连接池排队时间计入 Prisma 查询耗时，属突发过载预期，不判失败；顺序负载为 0 条。

## 四、清理与回归

- 探针 `finally` 清理测试账号、20,000 条资源、2,000 条日志与隔离目录；`npm run check:consistency` 异常数 0（仓库默认 `storage/`、`temp/` 无新增）。
- 复现命令：`node scripts/probe-perf-hardening.mjs`（前置：本机 MySQL 已启动、`.env` 已配置、`npm run build -w @arkiv/server` 已构建）。
- 历史参考：`docs/reports/perf-hardening-T13.6.md`（阶段 13 首次实测，数值相近且全部达标）、`docs/reports/list-performance-T8.8.md`、`docs/reports/preview-performance-T9.10.md`、`docs/reports/download-memory-T10.3.md`。
