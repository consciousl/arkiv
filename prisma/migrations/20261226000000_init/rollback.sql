-- 回滚 20261226000000_init：按外键依赖逆序删除表（T-1.6）
-- 注意：DROP TABLE 会删除表内全部数据，仅用于本地重建/开发回滚，执行前须确认。
DROP TABLE IF EXISTS `upload_chunks`;
DROP TABLE IF EXISTS `upload_tasks`;
DROP TABLE IF EXISTS `audit_logs`;
DROP TABLE IF EXISTS `resources`;
DROP TABLE IF EXISTS `users`;
