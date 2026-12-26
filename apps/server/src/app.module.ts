import { Module, OnApplicationShutdown } from '@nestjs/common';
import { ConfigModule } from './config/config.module';
import { DatabaseModule } from './database/database.module';
import { HealthModule } from './modules/health/health.module';

/** 应用根模块：后续业务模块按任务号逐个注册进来。 */
@Module({
  imports: [ConfigModule, DatabaseModule, HealthModule],
})
export class AppModule implements OnApplicationShutdown {
  onApplicationShutdown(): void {
    // T-0.6 优雅关闭：数据库连接与文件句柄在各自层级释放，此处仅打印退出信号。
    console.log('Arkiv 后端已优雅关闭');
  }
}
