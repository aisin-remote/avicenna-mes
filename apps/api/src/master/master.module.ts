import { Module } from '@nestjs/common';
import { StagingModule } from '../staging/staging.module';
import { MasterService } from './master.service';
import { MasterImportService } from './import.service';
import { FotoService } from './foto.service';
import { MasterController } from './master.controller';

@Module({
  imports: [StagingModule],
  controllers: [MasterController],
  providers: [MasterService, MasterImportService, FotoService],
  exports: [MasterService, MasterImportService],
})
export class MasterModule {}
