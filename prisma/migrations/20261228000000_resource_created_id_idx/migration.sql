-- T-8.2 / §6.1 分页：稳定排序键 (created_at DESC, id DESC) 的复合索引
-- MySQL 8 可反向扫描 (created_at, id) 升序 B-Tree，避免 ORDER BY filesort 与大 offset 全表扫描
CREATE INDEX `resources_created_at_id_idx` ON `resources`(`created_at`, `id`);
