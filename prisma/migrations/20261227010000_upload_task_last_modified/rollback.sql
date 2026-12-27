-- 回滚 T-5.8 的 last_modified 列
ALTER TABLE `upload_tasks` DROP COLUMN `last_modified`;
