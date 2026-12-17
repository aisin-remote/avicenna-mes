import { Body, Controller, Get, Param, ParseIntPipe, Post, Query, Req } from '@nestjs/common';
import type { Request } from 'express';
import { alasanDiamInputSchema, type AlasanDiamInput } from '@avicenna/contracts';
import { ZodValidationPipe } from '../common/zod-validation.pipe';
import { LaporanService } from './laporan.service';

@Controller('laporan')
export class LaporanController {
  constructor(private readonly laporan: LaporanService) {}

  /** Dashboard efisiensi satu shift: per line, per jam, RIL/ROL. */
  @Get('efisiensi')
  efisiensi(
    @Query('plant') plant?: string,
    @Query('tanggal') tanggal?: string,
    @Query('shift') shift?: string,
    @Query('proses') proses?: string,
  ) {
    return this.laporan.dashboard({ plant, tanggal, shift, proses });
  }

  /** Laporan produksi per tanggal × shift × line × part. */
  @Get('produksi')
  produksi(
    @Query('plant') plant?: string,
    @Query('dari') dari?: string,
    @Query('sampai') sampai?: string,
  ) {
    return this.laporan.laporan({ plant, dari, sampai });
  }

  /** Line yang diam tanpa tombol Berhenti — ditemukan pengaman cycle time. */
  @Get('diam')
  diam(
    @Query('plant') plant?: string,
    @Query('dari') dari?: string,
    @Query('sampai') sampai?: string,
  ) {
    return this.laporan.daftarDiam({ plant, dari, sampai });
  }

  /** Alasan leader untuk satu selang diam. Hak: menu Laporan Produksi. */
  @Post('diam/:id/alasan')
  alasanDiam(
    @Param('id', ParseIntPipe) id: number,
    @Body(new ZodValidationPipe(alasanDiamInputSchema)) body: AlasanDiamInput,
    @Req() req: Request,
  ) {
    return this.laporan.isiAlasanDiam(id, body, req.principal);
  }
}
