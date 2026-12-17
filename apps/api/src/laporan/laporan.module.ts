import { Module } from '@nestjs/common';
import { LaporanController } from './laporan.controller';
import { LaporanService } from './laporan.service';

/** Dashboard efisiensi dan laporan produksi, plus alasan untuk line yang diam tanpa catatan. */
@Module({ controllers: [LaporanController], providers: [LaporanService] })
export class LaporanModule {}
