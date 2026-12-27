-- 统一上传任务状态枚举命名（T-5.1）：PENDING -> INIT，DONE -> COMPLETED
-- 先扩展枚举再迁移既有值，最后收窄到目标枚举，保证可重复执行且兼容已有数据
ALTER TABLE `upload_tasks` MODIFY COLUMN `status` ENUM('PENDING', 'UPLOADING', 'MERGING', 'DONE', 'CANCELLED', 'EXPIRED', 'INIT', 'COMPLETED') NOT NULL DEFAULT 'INIT';
UPDATE `upload_tasks` SET `status` = 'INIT' WHERE `status` = 'PENDING';
UPDATE `upload_tasks` SET `status` = 'COMPLETED' WHERE `status` = 'DONE';
ALTER TABLE `upload_tasks` MODIFY COLUMN `status` ENUM('INIT', 'UPLOADING', 'MERGING', 'COMPLETED', 'CANCELLED', 'EXPIRED') NOT NULL DEFAULT 'INIT';
