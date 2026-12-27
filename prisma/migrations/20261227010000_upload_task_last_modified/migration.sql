-- 上传任务记录文件 lastModified（T-5.8）：合并时由流式计算的 contentHash 与 name/size/lastModified 重算 file_key 并比对
ALTER TABLE `upload_tasks` ADD COLUMN `last_modified` BIGINT NOT NULL DEFAULT 0;
