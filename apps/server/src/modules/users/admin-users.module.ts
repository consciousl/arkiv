import { Module } from '@nestjs/common';
import { UploadConfigModule } from '../uploads/upload-config.module';
import { AdminUsersController } from './admin-users.controller';
import { AdminUsersService } from './admin-users.service';

/** 子管理员管理模块（T-3.7 / FR-05）：删除账号需复用资源删除与上传临时目录清理能力 */
@Module({
  imports: [UploadConfigModule],
  controllers: [AdminUsersController],
  providers: [AdminUsersService],
})
export class AdminUsersModule {}
