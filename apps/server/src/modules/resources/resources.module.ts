import { Module } from '@nestjs/common';
import { UploadConfigModule } from '../uploads/upload-config.module';
import { OrphanFileSweepService } from './orphan-file-sweep.service';
import { ResourcesDeleteController } from './resources-delete.controller';
import { ResourcesDeleteService } from './resources-delete.service';
import { ResourcesListController } from './resources-list.controller';
import { ResourcesListService } from './resources-list.service';

/** 资源检索与删除模块（T-8.1～T-8.5 / T-11.1～T-11.6 / FR-20～FR-23 / FR-54～FR-56） */
@Module({
  imports: [UploadConfigModule],
  controllers: [ResourcesListController, ResourcesDeleteController],
  providers: [ResourcesListService, ResourcesDeleteService, OrphanFileSweepService],
  exports: [ResourcesListService, ResourcesDeleteService, OrphanFileSweepService],
})
export class ResourcesModule {}
