/*
 * Template simulasi scan lewat service sungguhan, satu transaksi.
 *
 * Salin ke apps/api/src/<nama>.tmp.ts, isi bagian SKENARIO, lalu dari apps/api:
 *   pnpm exec tsx --env-file=../../.env src/<nama>.tmp.ts UJI     (selalu rollback)
 *   pnpm exec tsx --env-file=../../.env src/<nama>.tmp.ts COMMIT  (hanya setelah user setuju)
 * Setelah selesai, pindahkan file ini keluar dari src. Jangan di-commit.
 */
import 'reflect-metadata';
import assert from 'node:assert/strict';
import { closeDb, getDb, scanEvents, sql, type Database } from '@avicenna/db';
import { Queue } from 'bullmq';
import { BelanjaService } from './belanja/belanja.service';
import { LoadingService } from './loading/loading.service';
import { ProcessTypeService } from './master/process-type.service';
import { DandoriService } from './scan/dandori.service';
import { ScanService } from './scan/scan.service';

const COMMIT = process.argv[2] === 'COMMIT';
class Rollback extends Error {}
const tunggu = () => new Promise((r) => setTimeout(r, 1100));

async function main() {
  const db = getDb();
  // Job stok ditahan di sini dan baru masuk queue setelah commit, supaya worker
  // tidak membaca scan sebelum penanda simulasinya terpasang.
  const jobs: [string, string, Record<string, unknown>][] = [];
  const queue = { add: async (q: string, j: string, p: Record<string, unknown>) => void jobs.push([q, j, p]) };
  const realtime = { publish: async () => undefined };

  try {
    await db.transaction(async (tx) => {
      const d = tx as unknown as Database;
      const pt = new ProcessTypeService(d);
      const dandori = new DandoriService(d, pt);
      const scan = new ScanService(
        d, realtime as never, queue as never, new LoadingService(d), pt, new BelanjaService(d, pt), dandori,
      );
      const [awal] = (await tx.execute(sql`select coalesce(max("INT_ID"),0)::int m from ${scanEvents}`))
        .rows as { m: number }[];

      /** Satu scan stasiun produksi; gagal kalau status tidak sesuai harapan. */
      const kirim = async (nama: string, lineCode: string, rawCode: string, harap: string, kanbanCode?: string) => {
        const r = await scan.station({
          kind: 'PRODUCTION', lineCode, rawCode, kanbanCode, qty: 1, meta: { simulasi: true },
        } as never);
        console.log(`${r.status === harap ? 'OK  ' : 'BEDA'} ${nama}: ${r.status} ${r.partNumber ?? ''} ${r.message ?? ''}`);
        assert.equal(r.status, harap, nama);
        await tunggu();
      };
      void kirim; // hapus baris ini setelah SKENARIO diisi

      // ===== SKENARIO =====
      // Contoh:
      //   await kirim('DCAA01 unit 1', 'DCAA01', '01SIM2511250001', 'ACCEPTED');
      //   await dandori.kode('AS0003', 'DANDORI-21211034010'); await dandori.start('AS0003');
      //   await kirim('AS0003 unit 1 + label DN', 'AS0003', '01SIM2511250001', 'ACCEPTED', 'ADM~11310-BZ130~LL-TRIAL-...~1');
      //   await kirim('uji: unit dobel', 'AS0003', '01SIM2511250001', 'DUPLICATE');
      // ====================

      // Penanda simulasi: outbox produksi dari scan ini menjadi SKIPPED, tidak ke staging SAP.
      const ditandai = await tx.execute(sql`
        update ${scanEvents}
        set "CHR_META" = jsonb_set("CHR_META"::jsonb, '{sapRoute,productionEnabled}', 'false'::jsonb) || '{"simulasi":true}'::jsonb
        where "INT_ID" > ${awal!.m} and "CHR_META"->'sapRoute' is not null`);
      console.log('scan ditandai simulasi:', ditandai.rowCount);

      const baru = (await tx.execute(sql`
        select "INT_ID" id, "CHR_KIND" kind, "CHR_RAW_CODE" raw,
               "CHR_META"->'sapRoute'->>'productionEnabled' sap, "CHR_META"->>'simulasi' sim
        from ${scanEvents} where "INT_ID" > ${awal!.m} order by 1`)).rows as { kind: string; sap: string | null }[];
      console.table(baru);
      assert(
        baru.filter((b) => b.kind === 'PRODUCTION').every((b) => b.sap === null || b.sap === 'false'),
        'Masih ada scan produksi yang akan terkirim ke SAP',
      );

      // Tambahkan console.table hasil lain di sini (kanban, loading list, stok) untuk laporan.

      if (!COMMIT) throw new Rollback();
    });

    const q = new Queue('stock', { connection: { url: process.env.REDIS_URL } as never });
    for (const [, j, p] of jobs) await q.add(j, p, { attempts: 3, removeOnComplete: { count: 1000 } });
    await q.close();
    console.log('COMMIT; job stok masuk queue:', jobs.length);
  } catch (e) {
    if (!(e instanceof Rollback)) throw e;
    console.log('ROLLBACK (mode UJI); job yang tidak dikirim:', jobs.length);
  } finally {
    await closeDb();
  }
}

main().then(() => process.exit(0)).catch((e) => {
  console.error(e);
  process.exit(1);
});
