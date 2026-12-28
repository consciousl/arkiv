-- T-8.5 / FR-23：按文件名、大小排序并配合键集游标的复合索引
-- created_at 排序已由 resources_created_at_id_idx 覆盖
CREATE INDEX `resources_original_name_id_idx` ON `resources`(`original_name`, `id`);
CREATE INDEX `resources_size_id_idx` ON `resources`(`size`, `id`);
