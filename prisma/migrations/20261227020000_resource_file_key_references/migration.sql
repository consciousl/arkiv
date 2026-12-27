-- 秒传引用共享物理文件（T-7.10 / FR-18 / FR-85）：
-- file_key 由全局唯一改为普通索引用于秒传命中；同一上传者对同一 file_key 唯一，允许不同上传者各持独立元数据行共享同一物理文件
ALTER TABLE `resources` DROP INDEX `resources_file_key_key`;
CREATE INDEX `resources_file_key_idx` ON `resources`(`file_key`);
CREATE UNIQUE INDEX `resources_uploader_id_file_key_key` ON `resources`(`uploader_id`, `file_key`);
