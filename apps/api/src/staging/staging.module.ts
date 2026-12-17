import { Module } from '@nestjs/common';
import { StagingDbService } from './staging-db.service';
import { StagingSchemaService } from './staging-schema.service';
import { StagingPushService } from './staging-push.service';
import { MasterSapService } from './master-sap.service';
import { StagingPullService } from './staging-pull.service';
import { StagingController } from './staging.controller';
import { DeliveryGiService } from './delivery-gi.service';
import { WaktuProduksiService } from './waktu-produksi.service';

/**
 * Database jembatan antara Avicenna dan SAP.
 *
 * Seluruh urusan MS SQL berhenti di modul ini. SapModule tetap memegang
 * PEMBENTUKAN dokumen — apa yang layak dikirim, movement type-nya apa,
 * dikelompokkan bagaimana — dan tidak tahu apa pun soal cara dokumen itu
 * sampai ke seberang. Pemisahan itu yang membuat pengumpulan dokumen tetap
 * berjalan saat SQL Server pabrik mati.
 *
 * Tidak ada penjadwalan di sini; jadwalnya milik SapWorker, supaya urutan
 * kumpulkan -> dorong -> baca balasan berada di satu tempat dan tidak bisa
 * berjalan saling mendahului.
 */
@Module({
  controllers: [StagingController],
  providers: [
    StagingDbService,
    StagingSchemaService,
    StagingPushService,
    StagingPullService,
    MasterSapService,
    DeliveryGiService,
    WaktuProduksiService,
  ],
  exports: [MasterSapService, StagingDbService, StagingSchemaService, StagingPushService, StagingPullService, DeliveryGiService],
})
export class StagingModule {}
