# T-8.8 列表性能压测报告（§6.3 / §8.15）

- 测试时间：2026-12-28
- 测试脚本：`scripts/probe-list-performance.mjs`（`node scripts/probe-list-performance.mjs`）
- 环境：本机 MySQL 8.0.45（InnoDB / utf8mb4，`127.0.0.1:3306`）+ NestJS 后端（端口 3148，独立 `STORAGE_ROOT` / `STORAGE_TEMP_DIR`），`DB_SLOW_QUERY_MS=50`、`LOG_LEVEL=warn`
- 数据量：**20,000 条资源记录**（共享 1 个物理文件、独立 `file_key`、名称/备注/大小/类型/时间交错分布），远超 §6.3「万级资源」目标
- 测量方式：每个场景连续 30 次真实 HTTP 请求（游标深页为连续 50 次随游标翻页），统计 P50 / P95 / Max；全部请求携带真实登录会话；探针在 `finally` 中清理测试账号、资源行与隔离目录

## 实测结果

| 场景 | P50 (ms) | P95 (ms) | Max (ms) | 目标 (ms) | 达标 |
| --- | ---: | ---: | ---: | ---: | --- |
| 默认列表（createdAt desc, 20/页） | 9.3 | 13.4 | 13.6 | ≤ 500 | 是 |
| 组合筛选 + 模糊搜索 + 大小排序 | 15.5 | 16.6 | 35.3 | ≤ 500 | 是 |
| 按文件名排序 | 9.2 | 10.2 | 10.9 | ≤ 500 | 是 |
| 按大小排序 | 9.2 | 14.7 | 41.4 | ≤ 500 | 是 |
| 常规接口 `/auth/me` | 5.6 | 7.0 | 7.3 | ≤ 300 | 是 |
| 常规接口 `/resources/uploaders` | 6.9 | 8.4 | 9.9 | ≤ 300 | 是 |
| 常规接口 `/uploads/config` | 5.7 | 7.4 | 8.9 | ≤ 300 | 是 |
| 游标深页连续 50 页（pageSize=20） | 9.1 | 12.5 | 13.3 | ≤ 500 | 是 |

> 数值为单次实测（会随本机负载小幅波动）；判定条件为 P95 不超过目标值。另有 `probe-resources-pagination.mjs` 单独验证第 1000 页（10,050 条数据）与首页同量级（首页 P95 11.0ms，深页 P95 9.9ms）。

## EXPLAIN 索引校验

| 查询形态 | 命中索引 | type | filesort | 全表扫描 |
| --- | --- | --- | --- | --- |
| 默认列表 `ORDER BY created_at DESC, id DESC` | `resources_created_at_idx` | index | 无 | 无 |
| 键集深页 `created_at < ? OR (created_at = ? AND id < ?)` | `resources_created_at_idx` | range | 无 | 无 |
| 筛选 + 模糊搜索 + 大小排序 | `resources_size_id_idx` | index | 无 | 无 |
| 文件名排序 `ORDER BY original_name ASC, id ASC` | `resources_original_name_id_idx` | index | 无 | 无 |
| 大小排序 `ORDER BY size DESC, id DESC` | `resources_size_id_idx` | index | 无 | 无 |

- 关键索引（已由 `npm run check:indexes` 实库校验）：
  - `resources_created_at_id_idx (created_at, id)`：稳定排序键与键集游标
  - `resources_original_name_id_idx (original_name, id)`：文件名排序与游标
  - `resources_size_id_idx (size, id)`：大小排序与游标
  - `resources_original_name_idx (original_name(64))`、`resources_created_at_idx`、`resources_file_key_idx`、`resources_uploader_id_file_key_key`
- **无需追加索引**：T-8.2 / T-8.5 新增的复合索引已覆盖所有排序与游标路径；MySQL 优化器在取 `(id, created_at)` 时会选择覆盖索引 `resources_created_at_idx`，均无 filesort 与 `type=ALL`。

## 慢查询日志

压测期间设置 `DB_SLOW_QUERY_MS=50`（严格于默认 200ms），捕获后端 stdout/stderr 中的 `db.slow_query` 结构化日志：**0 条**。

## 结论

§6.3「常规接口 P95 ≤ 300ms、万级资源列表/搜索 ≤ 500ms」与 §8.15 全部达标；大 offset 已由 T-8.2 键集游标替代，翻页耗时与页码无关。后续阶段 13 的最终回归（T-13.6）将结合上传/下载/预览链路再次压测。
