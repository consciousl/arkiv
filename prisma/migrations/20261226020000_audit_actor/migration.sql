-- 允许账号不存在的失败登录写入操作日志（T-3.2 / FR-60 / FR-61）
-- user_id 改为可空，并新增 actor 存储尝试登录的账号名；既有索引不变
ALTER TABLE `audit_logs` MODIFY COLUMN `user_id` VARCHAR(64) NULL;
ALTER TABLE `audit_logs` ADD COLUMN `actor` VARCHAR(64) NULL;
