-- CreateTable
CREATE TABLE `users` (
    `id` VARCHAR(64) NOT NULL,
    `username` VARCHAR(64) NOT NULL,
    `password_hash` VARCHAR(255) NOT NULL,
    `role` ENUM('SUPER_ADMIN', 'SUB_ADMIN') NOT NULL DEFAULT 'SUB_ADMIN',
    `status` ENUM('ACTIVE', 'DISABLED') NOT NULL DEFAULT 'ACTIVE',
    `must_change_password` BOOLEAN NOT NULL DEFAULT true,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updated_at` DATETIME(3) NOT NULL,
    `last_login_at` DATETIME(3) NULL,

    UNIQUE INDEX `users_username_key`(`username`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `resources` (
    `id` VARCHAR(64) NOT NULL,
    `original_name` VARCHAR(255) NOT NULL,
    `stored_name` VARCHAR(128) NOT NULL,
    `relative_path` VARCHAR(512) NOT NULL,
    `size` BIGINT NOT NULL,
    `mime` VARCHAR(128) NOT NULL,
    `extension` VARCHAR(16) NOT NULL,
    `file_key` VARCHAR(128) NOT NULL,
    `content_hash` VARCHAR(128) NOT NULL,
    `remark` VARCHAR(500) NULL,
    `uploader_id` VARCHAR(64) NOT NULL,
    `group_id` VARCHAR(64) NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    UNIQUE INDEX `resources_file_key_key`(`file_key`),
    INDEX `resources_uploader_id_idx`(`uploader_id`),
    INDEX `resources_created_at_idx`(`created_at`),
    INDEX `resources_original_name_idx`(`original_name`(64)),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `audit_logs` (
    `id` VARCHAR(64) NOT NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `user_id` VARCHAR(64) NOT NULL,
    `action` VARCHAR(64) NOT NULL,
    `resource_name` VARCHAR(255) NULL,
    `ip` VARCHAR(64) NULL,
    `result` ENUM('SUCCESS', 'FAIL') NOT NULL,
    `detail` TEXT NULL,

    INDEX `audit_logs_created_at_idx`(`created_at`),
    INDEX `audit_logs_user_id_idx`(`user_id`),
    INDEX `audit_logs_action_idx`(`action`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `upload_tasks` (
    `id` VARCHAR(64) NOT NULL,
    `uploader_id` VARCHAR(64) NOT NULL,
    `file_key` VARCHAR(128) NOT NULL,
    `original_name` VARCHAR(255) NOT NULL,
    `size` BIGINT NOT NULL,
    `mime` VARCHAR(128) NOT NULL,
    `chunk_size` INTEGER NOT NULL,
    `total_chunks` INTEGER NOT NULL,
    `content_hash` VARCHAR(128) NULL,
    `relative_target_path` VARCHAR(512) NOT NULL,
    `temp_dir` VARCHAR(512) NOT NULL,
    `status` ENUM('PENDING', 'UPLOADING', 'MERGING', 'DONE', 'CANCELLED', 'EXPIRED') NOT NULL DEFAULT 'PENDING',
    `lock_at` DATETIME(3) NULL,
    `expires_at` DATETIME(3) NOT NULL,
    `remark` VARCHAR(500) NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updated_at` DATETIME(3) NOT NULL,

    INDEX `upload_tasks_expires_at_idx`(`expires_at`),
    UNIQUE INDEX `upload_tasks_uploader_id_file_key_key`(`uploader_id`, `file_key`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `upload_chunks` (
    `id` VARCHAR(64) NOT NULL,
    `upload_id` VARCHAR(64) NOT NULL,
    `chunk_index` INTEGER NOT NULL,
    `size` INTEGER NOT NULL,
    `hash` VARCHAR(128) NOT NULL,
    `relative_path` VARCHAR(512) NOT NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    UNIQUE INDEX `upload_chunks_upload_id_chunk_index_key`(`upload_id`, `chunk_index`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `resources` ADD CONSTRAINT `resources_uploader_id_fkey` FOREIGN KEY (`uploader_id`) REFERENCES `users`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `audit_logs` ADD CONSTRAINT `audit_logs_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `upload_tasks` ADD CONSTRAINT `upload_tasks_uploader_id_fkey` FOREIGN KEY (`uploader_id`) REFERENCES `users`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `upload_chunks` ADD CONSTRAINT `upload_chunks_upload_id_fkey` FOREIGN KEY (`upload_id`) REFERENCES `upload_tasks`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

