import 'reflect-metadata';
import { RequestMethod } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';
import { GlobalExceptionFilter } from './common/filters/global-exception.filter';
import { RequestLogInterceptor } from './common/interceptors/request-log.interceptor';
import { AppValidationPipe } from './common/pipes/app-validation.pipe';
import { loadAppConfig } from './config/config-loader';

async function bootstrap(): Promise<void> {
  let config;
  try {
    config = loadAppConfig();
  } catch (err) {
    // 启动阶段一次性校验，打印具体字段与原因后退出，绝不带病运行
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
  const app = await NestFactory.create(AppModule);

  // 统一 API 前缀；/health 按附录 D 保持无前缀，供前端与运维直接探测
  app.setGlobalPrefix(config.server.apiPrefix, {
    exclude: [{ path: 'health', method: RequestMethod.GET }],
  });
  // 全局 pipes / filters / interceptors 挂载点（具体实现见 T-2.1 / T-2.2 / T-2.6）
  app.useGlobalPipes(new AppValidationPipe());
  app.useGlobalFilters(new GlobalExceptionFilter());
  app.useGlobalInterceptors(new RequestLogInterceptor());
  app.enableShutdownHooks();

  await app.listen(config.server.port, config.server.host);
  console.log(
    `Arkiv 后端已启动：http://${config.server.host}:${config.server.port}（健康检查 /health）`,
  );
}

void bootstrap();
