import { Injectable, NotFoundException } from '@nestjs/common';
import { eq, sql, type Database, locations, mutations, ngRecords, parts, sapOutbox } from '@avicenna/db';
import { InjectDb } from '../db/db.module';
import { StagingDbService } from '../staging/staging-db.service';
import { GOODS_MOVEMENT, PRODUCTION_RESULT } from '../staging/staging-tables';
import { tabelAman } from '../staging/staging-push.service';

/** Satu tabel yang disentuh dokumen, beserta baris-barisnya apa adanya. */
export interface TabelTrace {
  sistem: 'avicenna' | 'staging';
  /** Nama lengkap tabel, siap disalin ke DBeaver. */
  tabel: string;
  /** Syarat yang dipakai membaca barisnya, dalam bentuk SQL yang bisa diulang. */
  kunci: string;
  baris: Record<string, unknown>[];
  catatan?: string;
}

export interface TraceDokumen {
  id: number;
  docType: string;
  status: string;
  /** Rujukan kita di staging (CHR_WO_NUMBER / CHR_REMARKS diawali ini). */
  rujukan: string;
  stagingNumber: number | null;
  avicenna: TabelTrace[];
  staging: {
    database: string | null;
    tabel: TabelTrace[];
    /** Alasan bagian staging kosong: belum ada tabelnya, belum tersambung, dsb. */
    catatan: string | null;
  };
}

const NAMA_AMAN = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Jejak satu dokumen outbox: dari baris sumber di Avicenna sampai baris yang
 * mendarat di staging SAP (Handika, 3 Des 2026 — "supaya bisa trace").
 *
 * Hanya MEMBACA, di kedua sisi. Kolom ditampilkan dengan nama aslinya supaya
 * orang bisa mengulang pencariannya langsung di DBeaver.
 */
@Injectable()
export class SapTraceService {
  constructor(
    @InjectDb() private readonly db: Database,
    private readonly staging: StagingDbService,
  ) {}

  async trace(id: number): Promise<TraceDokumen> {
    const [row] = await this.db.select().from(sapOutbox).where(eq(sapOutbox.id, id)).limit(1);
    if (!row) throw new NotFoundException(`Dokumen outbox #${id} tidak ada`);

    const rujukan = `AVI-${row.id}`;
    const avicenna: TabelTrace[] = [];

    avicenna.push({
      sistem: 'avicenna',
      tabel: 'sap.TT_SAP_OUTBOX',
      kunci: `"INT_ID" = ${row.id}`,
      baris: await this.baris(sql`select * from ${sapOutbox} where ${sapOutbox.id} = ${row.id}`),
    });

    const sumber = await this.barisSumber(row.sourceTable, row.sourceId);
    if (sumber) avicenna.push(sumber);

    avicenna.push({
      sistem: 'avicenna',
      tabel: 'inventory.TT_STOCK_MUTATION',
      kunci: `"CHR_SOURCE_TABLE" = '${row.sourceTable}' and "INT_SOURCE_ID" = ${row.sourceId}`,
      catatan: 'Mutasi stok dokumen asal. Yang ikut dokumen ini tercatat di payload.lines[].mutationId.',
      baris: await this.baris(sql`
        select ${mutations.id} as "INT_ID", ${mutations.type} as "CHR_TYPE",
               ${parts.partNumber} as "PART", ${locations.code} as "LOKASI",
               ${mutations.qty} as "FLT_QTY", ${mutations.lotId} as "INT_LOT_ID",
               ${mutations.occurredAt} as "DTM_OCCURRED_AT", ${mutations.note} as "CHR_NOTE"
        from ${mutations}
        left join ${parts} on ${parts.id} = ${mutations.partId}
        left join ${locations} on ${locations.id} = ${mutations.locationId}
        where ${mutations.sourceTable} = ${row.sourceTable} and ${mutations.sourceId} = ${row.sourceId}
        order by ${mutations.id}`),
    });

    // NG ikut dibukukan di baris produksi yang sama (INT_TOTAL_NG di staging).
    if (row.sourceTable === 'TT_HISTORY_SCAN' && row.docType === 'PRODUCTION') {
      const ng = await this.baris(
        sql`select * from ${ngRecords} where ${ngRecords.scanEventId} = ${row.sourceId} order by ${ngRecords.id}`,
      );
      if (ng.length > 0) {
        avicenna.push({
          sistem: 'avicenna',
          tabel: 'quality.TT_NG',
          kunci: `"INT_SCAN_EVENT_ID" = ${row.sourceId}`,
          baris: ng,
        });
      }
    }

    return {
      id: row.id,
      docType: row.docType,
      status: row.status,
      rujukan,
      stagingNumber: row.stagingNumber ?? null,
      avicenna,
      staging: await this.sisiStaging(row.docType, row.stagingNumber ?? null, rujukan),
    };
  }

  /** Baris dokumen asal, dicari lewat katalog supaya tidak perlu peta tabel tersendiri. */
  private async barisSumber(tabel: string, id: number): Promise<TabelTrace | null> {
    if (!NAMA_AMAN.test(tabel)) return null;
    const [lokasi] = (await this.db.execute(
      sql`select table_schema as skema from information_schema.tables where table_name = ${tabel} limit 1`,
    )).rows as { skema: string }[];
    if (!lokasi || !NAMA_AMAN.test(lokasi.skema)) return null;
    const nama = `"${lokasi.skema}"."${tabel}"`;
    return {
      sistem: 'avicenna',
      tabel: `${lokasi.skema}.${tabel}`,
      kunci: `"INT_ID" = ${id}`,
      catatan: 'Dokumen asal.',
      baris: await this.baris(sql`select * from ${sql.raw(nama)} where "INT_ID" = ${id}`),
    };
  }

  private async sisiStaging(
    docType: string,
    nomor: number | null,
    rujukan: string,
  ): Promise<TraceDokumen['staging']> {
    const database = this.staging.cfg.database || null;
    const kosong = (catatan: string) => ({ database, tabel: [], catatan });

    const jalur =
      docType === 'PRODUCTION'
        ? 'produksi'
        : docType === 'TRANSFER' || docType === 'DELIVERY_GI_AIIA'
          ? 'perpindahan'
          : null;
    if (!jalur) return kosong(`Jenis dokumen ${docType} belum punya tabel tujuan di staging.`);
    if (!this.staging.terkonfigurasi) return kosong('Koneksi staging belum dikonfigurasi.');

    try {
      if (jalur === 'produksi') {
        const C = PRODUCTION_RESULT.kolom;
        const baris = await this.staging.query(
          `SELECT * FROM ${tabelAman(PRODUCTION_RESULT.tabel)} ` +
            `WHERE [${C.nomor}] = @nomor OR [${C.woNumber}] LIKE @ref`,
          { nomor: nomor ?? -1, ref: `${rujukan} %` },
        );
        return {
          database,
          catatan: baris.length === 0 ? 'Belum ada baris di staging.' : null,
          tabel: [
            {
              sistem: 'staging',
              tabel: PRODUCTION_RESULT.tabel,
              kunci: `${C.nomor} = ${nomor ?? '?'} OR ${C.woNumber} LIKE '${rujukan} %'`,
              baris: baris.map(rapikan),
            },
          ],
        };
      }

      const H = GOODS_MOVEMENT.kolomKepala;
      const kepala = await this.staging.query<Record<string, unknown>>(
        `SELECT * FROM ${tabelAman(GOODS_MOVEMENT.kepala)} ` +
          `WHERE [${H.nomor}] = @nomor OR [${H.keterangan}] LIKE @ref`,
        { nomor: nomor ?? -1, ref: `${rujukan} %` },
      );
      const nomorKepala = kepala.map((k) => Number(k[H.nomor])).filter(Number.isFinite);
      const L = GOODS_MOVEMENT.kolomBaris;
      const baris =
        nomorKepala.length === 0
          ? []
          : await this.staging.query(
              `SELECT * FROM ${tabelAman(GOODS_MOVEMENT.baris)} ` +
                `WHERE [${L.nomor}] IN (${nomorKepala.map((_, i) => `@n${i}`).join(', ')}) ` +
                `ORDER BY [${L.nomor}], [${L.nomorItem}]`,
              Object.fromEntries(nomorKepala.map((n, i) => [`n${i}`, n])),
            );
      return {
        database,
        catatan: kepala.length === 0 ? 'Belum ada baris di staging.' : null,
        tabel: [
          {
            sistem: 'staging',
            tabel: GOODS_MOVEMENT.kepala,
            kunci: `${H.nomor} = ${nomor ?? '?'} OR ${H.keterangan} LIKE '${rujukan} %'`,
            baris: kepala.map(rapikan),
          },
          {
            sistem: 'staging',
            tabel: GOODS_MOVEMENT.baris,
            kunci: `${L.nomor} IN (${nomorKepala.join(', ') || '—'})`,
            baris: baris.map(rapikan),
          },
        ],
      };
    } catch (err) {
      return kosong(`Gagal membaca staging: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private async baris(perintah: ReturnType<typeof sql>): Promise<Record<string, unknown>[]> {
    const hasil = await this.db.execute(perintah);
    return (hasil.rows as Record<string, unknown>[]).map(rapikan);
  }
}

/** Tanggal jadi ISO, char(n) staging dipangkas spasinya, sisanya apa adanya. */
function rapikan(r: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(r).map(([k, v]) => [
      k,
      v instanceof Date ? v.toISOString() : typeof v === 'string' ? v.trimEnd() : v,
    ]),
  );
}
