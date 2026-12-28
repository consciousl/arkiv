import { Module } from '@nestjs/common';
import { ResourcesListController } from './resources-list.controller';
import { ResourcesListService } from './resources-list.service';

/** 资源检索模块（T-8.1～T-8.5 / FR-20～FR-23） */
@Module({
  controllers: [ResourcesListController],
  providers: [ResourcesListService],
  exports: [ResourcesListService],
})
export class ResourcesModule {}
