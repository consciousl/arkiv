-- 回滚秒传引用索引调整（T-7.10）：恢复 resources.file_key 全局唯一
-- 注意：若库中已存在多条共享同一 file_key 的秒传引用行，本回滚会因唯一约束失败，需先人工清理引用行
DROP INDEX `resources_uploader_id_file_key_key` ON `resources`;
DROP INDEX `resources_file_key_idx` ON `resources`;
CREATE UNIQUE INDEX `resources_file_key_key` ON `resources`(`file_key`);
