import { Module } from '@nestjs/common';
import { NoopOfficeConverter, OFFICE_CONVERTER } from './office-converter.interface';
import { PreviewController } from './preview.controller';
import { PreviewService } from './preview.service';

/** 在线预览模块（T-9.1～T-9.9 / FR-30～FR-38） */
@Module({
  controllers: [PreviewController],
  providers: [
    PreviewService,
    // T-9.9 转换器接入点：空实现且未被任何请求路径调用
    { provide: OFFICE_CONVERTER, useClass: NoopOfficeConverter },
  ],
  exports: [PreviewService],
})
export class PreviewModule {}
