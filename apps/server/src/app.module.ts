import { Module, OnApplicationShutdown } from '@nestjs/common';
import { APP_FILTER, APP_GUARD } from '@nestjs/core';
import { ConfigModule } from './config/config.module';
import { DatabaseModule } from './database/database.module';
import { GlobalExceptionFilter } from './common/filters/global-exception.filter';
import { LoggingModule } from './common/logging/logging.module';
import { PasswordModule } from './common/auth/password.module';
import { RolesGuard } from './common/auth/roles.guard';
import { SecurityModule } from './common/security/security.module';
import { RateLimitModule } from './common/rate-limit/rate-limit.module';
import { StorageModule } from './storage/storage.module';
import { AuthGuard } from './common/session/auth.guard';
import { SessionModule } from './common/session/session.module';
import { AuditModule } from './modules/audit/audit.module';
import { AuthModule } from './modules/auth/auth.module';
import { HealthModule } from './modules/health/health.module';
import { AdminUsersModule } from './modules/users/admin-users.module';
import { UploadConfigModule } from './modules/uploads/upload-config.module';
import { ResourcesModule } from './modules/resources/resources.module';
import { PreviewModule } from './modules/preview/preview.module';
import { DownloadModule } from './modules/download/download.module';

/** 应用根模块：后续业务模块按任务号逐个注册进来。 */
@Module({
  imports: [
    ConfigModule,
    LoggingModule,
    DatabaseModule,
    StorageModule,
    PasswordModule,
    SessionModule,
    SecurityModule,
    RateLimitModule,
    AuditModule,
    AuthModule,
    AdminUsersModule,
    UploadConfigModule,
    ResourcesModule,
    PreviewModule,
    DownloadModule,
    HealthModule,
  ],
  providers: [
    { provide: APP_FILTER, useClass: GlobalExceptionFilter },
    // 顺序固定：先认证再判角色，AuthGuard 必须早于 RolesGuard
    { provide: APP_GUARD, useClass: AuthGuard },
    { provide: APP_GUARD, useClass: RolesGuard },
  ],
})
export class AppModule implements OnApplicationShutdown {
  onApplicationShutdown(): void {
    // T-0.6 优雅关闭：数据库连接与文件句柄在各自层级释放，此处仅打印退出信号。
    console.log('Arkiv 后端已优雅关闭');
  }
}
