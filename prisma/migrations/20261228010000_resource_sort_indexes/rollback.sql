-- T-8.5 回滚：移除文件名/大小排序复合索引
DROP INDEX `resources_original_name_id_idx` ON `resources`;
DROP INDEX `resources_size_id_idx` ON `resources`;
