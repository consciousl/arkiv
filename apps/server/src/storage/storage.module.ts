import { Global, Module } from '@nestjs/common';
import { AppConfigService } from '../config/config.service';
import { LocalStorageAdapter } from './local-storage.adapter';
import { STORAGE_ADAPTER, TEMP_STORAGE_ADAPTER } from './storage.interface';

/** 全局存储适配层（T-2.8）：最终存储根与分片临时目录分离，各自独立绑定 */
@Global()
@Module({
  providers: [
    {
      provide: STORAGE_ADAPTER,
      useFactory: (config: AppConfigService) => new LocalStorageAdapter(config.storage.root),
      inject: [AppConfigService],
    },
    {
      provide: TEMP_STORAGE_ADAPTER,
      useFactory: (config: AppConfigService) => new LocalStorageAdapter(config.storage.tempDir),
      inject: [AppConfigService],
    },
  ],
  exports: [STORAGE_ADAPTER, TEMP_STORAGE_ADAPTER],
})
export class StorageModule {}
