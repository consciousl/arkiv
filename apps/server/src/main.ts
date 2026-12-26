import 'reflect-metadata';
import { RequestMethod } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';
import { GlobalExceptionFilter } from './common/filters/global-exception.filter';
import { RequestLogInterceptor } from './common/interceptors/request-log.interceptor';
import { loadRootEnv } from './common/load-env';
import { AppValidationPipe } from './common/pipes/app-validation.pipe';

async function bootstrap(): Promise<void> {
  loadRootEnv();
  const app = await NestFactory.create(AppModule);

  // 统一 API 前缀；/health 按附录 D 保持无前缀，供前端与运维直接探测
  app.setGlobalPrefix(process.env.API_PREFIX ?? 'api', {
    exclude: [{ path: 'health', method: RequestMethod.GET }],
  });
  // 全局 pipes / filters / interceptors 挂载点（具体实现见 T-2.1 / T-2.2 / T-2.6）
  app.useGlobalPipes(new AppValidationPipe());
  app.useGlobalFilters(new GlobalExceptionFilter());
  app.useGlobalInterceptors(new RequestLogInterceptor());
  app.enableShutdownHooks();

  const port = Number(process.env.SERVER_PORT ?? 3000);
  await app.listen(port, '127.0.0.1');
  console.log(`Arkiv 后端已启动：http://127.0.0.1:${port}（健康检查 /health）`);
}

void bootstrap();
