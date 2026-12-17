import { Injectable, Logger } from '@nestjs/common';
import { eq, ne, and, lt, inArray, asc, isNull, isNotNull, sql, type Database } from '@avicenna/db';
import { sapOutbox, plants, ngRecords, ngRevisions, scanEvents } from '@avicenna/db';
import { InjectDb } from '../db/db.module';
import { StagingDbService } from './staging-db.service';
import { StagingSchemaService } from './staging-schema.service';
import {
  GOODS_MOVEMENT,
  PRODUCTION_RESULT,
  FLAG,
  AWAL,
  LEBAR,
  tafsirStatus,
  typeTransUntuk,
  bersih,
  keTanggalStaging,
  keJamStaging,
  KOLOM_WAKTU_PRODUKSI,
} from './staging-tables';
import {
  kelompokkanProduksi,
  nomorWoGrup,
  type AnggotaProduksi,
  type GrupProduksi,
} from './grup-produksi';
import { WaktuProduksiService, type WaktuGrup } from './waktu-produksi.service';
import { PETA_GM_KEPALA, PETA_GM_BARIS, BELUM_DIDUKUNG } from './field-map';
import { finishPullingMovement, storeFinishPullingMovement } from './finish-pulling-goods-movement';
import type { DeliveryOrderSnapshot } from '@avicenna/contracts';

/** Berhenti mencoba setelah sekian kali; sisanya perlu dilihat orang. */
const MAX_ATTEMPTS = 8;
const BATCH_DORONG = 100;
/** Baris PRODUCTION yang dibaca sekali putaran untuk dikelompokkan per jendela. */
const BATCH_PRODUKSI = 2000;
const BATCH_BALASAN = 200;
const CHUNK_NOMOR = 400;

/** Writer umum; Finish Pulling ditangani cabang khusus sebelum daftar ini. */
const DIDUKUNG = new Set(['TRANSFER', 'PRODUCTION']);

interface BarisPayload {
  mutationId: number;
  mutationType: string;
  movementType: string | null;
  partNumber: string | null;
  uom: string | null;
  sloc: string | null;
  slocFrom: string | null;
  slocTo: string | null;
  qty: string | number;
  qtyAbsolute: number;
  lotNumber: string | null;
  note: string | null;
}

interface PayloadDokumen {
  docType: string;
  movementType: string | null;
  plantId: number;
  sourceTable: string;
  sourceId: number;
  occurredAt: string | Date;
  lineCode?: string | null;
  backNumber?: string | null;
  partName?: string | null;
  productionVersion?: string | null;
  serialNumber?: string | null;
  npk?: string | null;
  lines: BarisPayload[];
  /** Dokumen NG tanpa scan produksi (kasus A): qty NG yang dilaporkan. */
  ngQty?: number;
  /** Id TT_NG yang qty-nya sudah ikut di baris ini — diisi saat didorong. */
  ngTermasuk?: number[];
  /** Grup jendela 10 menit tempat baris ini didorong — lihat grup-produksi.ts. */
  grupStaging?: {
    ref: string;
    lineId: number | null;
    partId: number | null;
    jendela: { dari: string; sampai: string };
    waktu: WaktuGrup | null;
    anggota: number[];
  };
}

/** Menolak nama kolom/tabel yang tidak berbentuk identifier. Dirangkai ke SQL, jadi diperiksa. */
function identifierAman(nama: string): string {
  if (!/^[A-Za-z_][A-Za-z0-9_$#]*$/.test(nama)) {
    throw new Error(`Nama kolom/tabel staging tidak valid: "${nama}".`);
  }
  return `[${nama}]`;
}

export function tabelAman(penuh: string): string {
  return penuh.replace(/[[\]]/g, '').split('.').map(identifierAman).join('.');
}

/**
 * Rujukan kita pada dokumen di staging.
 *
 * INT_NUMBER di sana kolom IDENTITY, jadi nomornya baru diketahui SETELAH
 * insert berhasil. Tanpa penanda milik sendiri, satu percobaan yang gagal
 * tepat di antara "insert berhasil" dan "nomor tersimpan di outbox" akan
 * mendorong dokumen yang sama dua kali pada percobaan berikutnya — dan
 * koreksinya manual oleh orang finance. Penanda inilah yang diperiksa lebih
 * dulu, dan bentuknya sengaja khas supaya tidak bisa tertukar dengan isian
 * aplikasi lain.
 */
function rujukan(idOutbox: number): string {
  return `AVI-${idOutbox}`;
}

/** char(n) di staging memotong diam-diam; dipotong di sini supaya terlihat di kode. */
function potong(v: string | null, n: number): string | null {
  if (v === null) return null;
  return v.length > n ? v.slice(0, n) : v;
}

/**
 * Nilai yang MENGENALI barang tidak boleh dipotong — harus ditolak.
 *
 * Memotong nama part hanya membuat laporan kurang enak dibaca. Memotong back
 * number mengubah IDENTITAS: "BN-001" dan "BN-002" sama-sama menjadi "BN-0",
 * dan dua part berbeda terposting sebagai satu di SAP. Yang seperti itu tidak
 * boleh lewat diam-diam.
 */
function wajibMuat(nilai: string | null, n: number, nama: string): string | null {
  if (nilai === null) return null;
  if (nilai.length > n) {
    throw new Error(
      `${nama} "${nilai}" lebih dari ${n} karakter, sedangkan kolomnya char(${n}) di staging. ` +
        'Perbaiki di master — memotongnya akan mengubah identitas barang di SAP.',
    );
  }
  return nilai;
}

/**
 * Mendorong dokumen ke database jembatan, dan membaca balasannya.
 *
 * ── Kunci idempoten: nomor dokumen, bukan kolom khusus ──────────────────────
 *
 * Staging TIDAK punya kolom kunci idempoten. Kuncinya INT_NUMBER pada kepala,
 * dan INT_NUMBER + INT_NUMBER_ITEM pada barisnya. Id baris outbox dipakai apa
 * adanya sebagai INT_NUMBER: nilainya tidak pernah berubah, jadi dorongan ulang
 * mengenai baris yang sama alih-alih menggandakannya.
 *
 * Setiap INSERT dijaga `WHERE NOT EXISTS`, sehingga percobaan yang sebelumnya
 * berhasil separuh bisa diulang: baris yang sudah ada dilewati, yang belum ada
 * masuk.
 *
 * ── Setiap jenis dokumen punya tabelnya sendiri ────────────────────────────
 *
 * TRANSFER, PRODUCTION, dan Goods Movement Finish Pulling sudah dipetakan.
 * Penerimaan serta tahap GR AII/GI AII tetap ditahan sampai kontraknya tersedia.
 */
@Injectable()
export class StagingPushService {
  private readonly logger = new Logger(StagingPushService.name);

  constructor(
    @InjectDb() private readonly db: Database,
    private readonly staging: StagingDbService,
    private readonly skema: StagingSchemaService,
    private readonly waktu: WaktuProduksiService,
  ) {}

  get aktif(): boolean {
    return this.staging.dorongAktif;
  }

  async dorong(): Promise<{ terkirim: number; gagal: number; dilewati: number; alasan?: string }> {
    const antre = await this.db
      .select()
      .from(sapOutbox)
      .where(
        and(
          eq(sapOutbox.status, 'PENDING'),
          eq(sapOutbox.isSimulation, false),
          lt(sapOutbox.attempts, MAX_ATTEMPTS),
          // Hasil produksi didorong per jendela 10 menit — lihat dorongProduksiPerJendela().
          ne(sapOutbox.docType, 'PRODUCTION'),
        ),
      )
      .orderBy(asc(sapOutbox.occurredAt))
      .limit(BATCH_DORONG);

    const [{ produksi } = { produksi: 0 }] = await this.db
      .select({ produksi: sql<number>`count(*)::int` })
      .from(sapOutbox)
      .where(
        and(
          eq(sapOutbox.status, 'PENDING'),
          eq(sapOutbox.isSimulation, false),
          eq(sapOutbox.docType, 'PRODUCTION'),
        ),
      );

    if (antre.length === 0 && produksi === 0) return { terkirim: 0, gagal: 0, dilewati: 0 };

    if (!this.aktif) {
      // Dibiarkan PENDING: menandainya SENT akan berbohong, menandainya FAILED
      // menghabiskan jatah percobaan sebelum servernya bahkan dipakai.
      const alasan = this.staging.terkonfigurasi
        ? 'STAGING_PUSH_ENABLED masih false'
        : 'koneksi staging belum dikonfigurasi';
      this.logger.debug(`${antre.length + produksi} dokumen menunggu; ${alasan}`);
      return { terkirim: 0, gagal: 0, dilewati: antre.length + produksi, alasan };
    }

    const kodePabrik = await this.petaKodePabrik();
    const preflight = new Map<string, Awaited<ReturnType<StagingSchemaService['preflight']>>>();
    let terkirim = 0;
    let gagal = 0;
    let ditahan = 0;

    for (const row of antre) {
      if (row.sourceTable === 'TT_DELIVERY_ORDER' && row.docType === 'DELIVERY_GI_AIIA') {
        try {
          const result = await this.dorongFinishPulling(row.id);
          if (result === 'SENT') terkirim++;
          else ditahan++;
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          await this.db.update(sapOutbox).set({
            status: 'FAILED', attempts: row.attempts + 1, lastError: message.slice(0, 1000),
          }).where(and(eq(sapOutbox.id, row.id), eq(sapOutbox.status, 'PENDING'), eq(sapOutbox.isSimulation, false)));
          gagal++;
        }
        continue;
      }
      if (row.sourceTable === 'TT_DELIVERY' || row.sourceTable === 'TT_DELIVERY_ORDER') {
        await this.db.update(sapOutbox).set({ status: 'HELD', lastError: 'Pengiriman wajib alur GI AIIA → GR AII → GI AII; kontrak staging SD belum terkonfirmasi.' }).where(eq(sapOutbox.id, row.id));
        ditahan++;
        continue;
      }
      // Jenis dokumen yang belum punya pendorong DITAHAN, bukan digagalkan:
      // yang kurang adalah pemetaan tabelnya, dan itu bukan kesalahan teknis
      // yang bisa pulih dengan mencoba lagi.
      if (!DIDUKUNG.has(row.docType)) {
        const tujuan = BELUM_DIDUKUNG[row.docType] ?? '(belum ditentukan)';
        await this.db
          .update(sapOutbox)
          .set({
            status: 'HELD',
            lastError: `pendorong untuk ${row.docType} belum ada — tujuannya ${tujuan}`,
          })
          .where(eq(sapOutbox.id, row.id));
        ditahan++;
        continue;
      }

      /*
       * CHR_TYPE_TRANS yang belum diputuskan juga DITAHAN.
       *
       * Nilai yang tidak dikenal tidak ditolak SAP — ia tersaring di `WHERE`
       * program penjemput, dan barisnya duduk diam di staging. Status SENT
       * yang kemudian terbaca di layar berarti "sudah mendarat, menunggu SAP",
       * jadi dokumen seperti itu tidak akan pernah terlihat salah. HELD dengan
       * sebab yang tertulis adalah satu-satunya kegagalan yang bisa dilihat.
       */
      if (typeTransUntuk(row.docType) === undefined) {
        await this.db
          .update(sapOutbox)
          .set({
            status: 'HELD',
            lastError:
              `CHR_TYPE_TRANS untuk ${row.docType} belum diputuskan — ` +
              'tanpa nilai yang dikenal, barisnya tersaring penjemput SAP tanpa jejak',
          })
          .where(eq(sapOutbox.id, row.id));
        ditahan++;
        continue;
      }

      // Setiap jenis punya tabelnya sendiri. Kegagalan skema produksi tidak
      // boleh menahan transfer yang tabelnya sudah benar, dan sebaliknya.
      let pre = preflight.get(row.docType);
      if (!pre) {
        pre = await this.skema.preflight();
        preflight.set(row.docType, pre);
      }
      if (!pre.lulus) {
        this.logger.error(
          `preflight ${row.docType} gagal: ${[...pre.kolomHilang, ...pre.catatan].join('; ')}`,
        );
        ditahan++;
        continue;
      }

      try {
        await this.dorongSatu(row, kodePabrik);
        await this.db
          .update(sapOutbox)
          .set({
            // SENT = sudah mendarat di staging. BUKAN berarti SAP menerimanya;
            // itu ditentukan flag yang dibaca ambilBalasan().
            status: 'SENT',
            sentAt: new Date(),
            lastError: null,
            attempts: row.attempts + 1,
          })
          .where(eq(sapOutbox.id, row.id));
        terkirim++;
      } catch (err) {
        const pesan = err instanceof Error ? err.message : String(err);
        await this.db
          .update(sapOutbox)
          .set({ status: 'FAILED', attempts: row.attempts + 1, lastError: pesan.slice(0, 1000) })
          .where(eq(sapOutbox.id, row.id));
        gagal++;
        this.logger.warn(`dokumen outbox ${row.id} gagal didorong: ${pesan}`);
      }
    }

    if (produksi > 0) {
      const p = await this.dorongProduksiPerJendela(kodePabrik);
      terkirim += p.terkirim;
      gagal += p.gagal;
      ditahan += p.ditahan;
    }

    if (terkirim + gagal + ditahan > 0) {
      this.logger.log(
        `dorong ke staging: ${terkirim} berhasil, ${gagal} gagal, ${ditahan} ditahan/dilewati`,
      );
    }
    try {
      await this.dorongRevisiNg();
    } catch (err) {
      this.logger.warn(`revisi NG gagal didorong: ${err instanceof Error ? err.message : String(err)}`);
    }
    return { terkirim, gagal, dilewati: ditahan };
  }

  /**
   * Koreksi NG yang NG-nya sudah diterima SAP → revisi pada baris staging aslinya.
   *
   * Mengikuti penjemput AII (VB_MFBF/Form1.vb) dan baris uji revisi tim SAP
   * (`reverse`, `TestingOKNG`): baris yang ber-CHR_STATUS_NG = 'R' diposting
   * ulang dengan qty = INT_TOTAL_NG − INT_TOTAL_NG_REV. Jadi INT_TOTAL_NG
   * dibiarkan (yang dulu terkirim) dan REV = terkirim − NG terbaru; REV negatif
   * berarti NG bertambah, seperti baris uji `reverse 2`.
   *
   * Hanya ditulis bila sisi NG baris itu sudah 'S' — selain itu penjemput
   * sedang atau akan memprosesnya, dan menimpanya di tengah jalan membuat
   * hasilnya tidak bisa ditebak. Revisinya menunggu putaran berikutnya.
   */
  async dorongRevisiNg(): Promise<number> {
    if (!this.aktif) return 0;
    const antre = await this.db
      .selectDistinct({ outboxId: ngRevisions.outboxId })
      .from(ngRevisions)
      .innerJoin(sapOutbox, eq(sapOutbox.id, ngRevisions.outboxId))
      .where(
        and(
          eq(ngRevisions.sapStatus, 'MENUNGGU'),
          eq(sapOutbox.status, 'CONFIRMED'),
          isNotNull(sapOutbox.stagingNumber),
        ),
      )
      .limit(BATCH_DORONG);
    if (antre.length === 0) return 0;

    const C = PRODUCTION_RESULT.kolom;
    const tabel = tabelAman(PRODUCTION_RESULT.tabel);
    let terkirim = 0;
    const selesai = new Set<number>();

    for (const { outboxId } of antre) {
      if (outboxId == null) continue;
      const [ob] = await this.db.select().from(sapOutbox).where(eq(sapOutbox.id, outboxId)).limit(1);
      if (!ob?.stagingNumber || selesai.has(Number(ob.stagingNumber))) continue;
      selesai.add(Number(ob.stagingNumber));
      /*
       * Satu baris staging membawa SEMUA anggota grup jendelanya, jadi NG
       * terbarunya dijumlah dari semua anggota itu — bukan dari satu scan.
       * Menghitung dari satu anggota saja berarti REV menghapus NG anggota
       * lain yang tidak dikoreksi.
       */
      const anggota = await this.db
        .select()
        .from(sapOutbox)
        .where(
          and(
            eq(sapOutbox.docType, 'PRODUCTION'),
            eq(sapOutbox.stagingNumber, ob.stagingNumber),
          ),
        );
      const idAnggota = anggota.map((a) => a.id);
      const ids = anggota.flatMap((a) => {
        const payload = a.payload as unknown as PayloadDokumen;
        return a.sourceTable === 'TT_NG'
          ? [Number(a.sourceId)]
          : (payload.ngTermasuk ?? []).map(Number);
      });
      const sekarang = ids.length
        ? (
            await this.db
              .select({ qty: ngRecords.qty })
              .from(ngRecords)
              .where(and(inArray(ngRecords.id, ids), isNull(ngRecords.cancelledAt)))
          ).reduce((t, r) => t + Number(r.qty), 0)
        : 0;

      const [baris] = await this.staging.query<{
        total: number | null;
        rev: number | null;
        status: string | null;
      }>(
        `SELECT ${identifierAman(C.ngTotal)} AS total, ${identifierAman(C.ngTotalRev)} AS rev, ` +
          `${identifierAman(C.statusNg)} AS status FROM ${tabel} WHERE ${identifierAman(C.nomor)} = @n`,
        { n: Number(ob.stagingNumber) },
      );
      if (!baris) continue;
      if (tafsirStatus(baris.status) !== 'BERHASIL') continue; // tunggu penjemput selesai

      const rev = Number(baris.total ?? 0) - sekarang;
      if (rev === Number(baris.rev ?? 0)) {
        // Koreksi bolak-balik yang berakhir di nilai yang sama: tidak ada yang perlu diposting.
        await this.db
          .update(ngRevisions)
          .set({ sapStatus: 'DITERIMA', sapPesan: 'tidak ada selisih dengan yang sudah diposting' })
          .where(
            and(inArray(ngRevisions.outboxId, idAnggota), eq(ngRevisions.sapStatus, 'MENUNGGU')),
          );
        continue;
      }

      await this.staging.query(
        `UPDATE ${tabel} SET ${identifierAman(C.ngTotalRev)} = @rev, ` +
          `${identifierAman(C.statusNg)} = 'R', ${identifierAman(C.pesanNg)} = NULL ` +
          `WHERE ${identifierAman(C.nomor)} = @n AND ${identifierAman(C.statusNg)} = @ok`,
        { rev, n: Number(ob.stagingNumber), ok: FLAG.berhasil },
      );
      const waktu = new Date();
      await this.db
        .update(ngRevisions)
        .set({ sapStatus: 'TERKIRIM', sapRev: rev, terkirimAt: waktu })
        .where(
          and(inArray(ngRevisions.outboxId, idAnggota), eq(ngRevisions.sapStatus, 'MENUNGGU')),
        );
      // Dibaca ulang ambilBalasan(): hasil posting ulang menentukan status akhirnya.
      await this.db
        .update(sapOutbox)
        .set({ status: 'SENT', confirmedAt: null, lastError: null })
        .where(inArray(sapOutbox.id, idAnggota));
      terkirim++;
    }
    if (terkirim > 0) this.logger.log(`revisi NG: ${terkirim} baris staging diberi status R`);
    return terkirim;
  }

  /**
   * Hasil produksi → TT_PRODUCTION_RESULT, SATU BARIS PER GRUP line × part ×
   * jendela 10 menit (Handika, 15 Des 2026). Sebelumnya satu baris per scan,
   * dan staging tumbuh ±12 rb baris sehari.
   *
   * Baris outbox tetap satu per scan; anggota satu grup berbagi INT_NUMBER,
   * jadi balasan SAP (ambilBalasan) menutup semuanya tanpa perubahan apa pun.
   */
  private async dorongProduksiPerJendela(
    kodePabrik: Map<number, string>,
  ): Promise<{ terkirim: number; gagal: number; ditahan: number }> {
    const hasil = { terkirim: 0, gagal: 0, ditahan: 0 };
    const pre = await this.skema.preflightProduksi();
    if (!pre.lulus) {
      this.logger.error(
        `preflight PRODUCTION gagal: ${[...pre.kolomHilang, ...pre.catatan].join('; ')}`,
      );
      return hasil;
    }

    const rows = await this.db
      .select()
      .from(sapOutbox)
      .where(
        and(
          eq(sapOutbox.status, 'PENDING'),
          eq(sapOutbox.isSimulation, false),
          eq(sapOutbox.docType, 'PRODUCTION'),
          lt(sapOutbox.attempts, MAX_ATTEMPTS),
        ),
      )
      .orderBy(asc(sapOutbox.occurredAt))
      .limit(BATCH_PRODUKSI);
    if (rows.length === 0) return hasil;

    // Line dan part dari dokumen asalnya: kasus A bersumber TT_NG, selainnya scan.
    const idDari = (tabel: string) =>
      rows.filter((r) => r.sourceTable === tabel).map((r) => Number(r.sourceId));
    const idScan = idDari('TT_HISTORY_SCAN');
    const idNg = idDari('TT_NG');
    const asal = new Map<string, { lineId: number | null; partId: number | null }>();
    if (idScan.length) {
      for (const s of await this.db
        .select({ id: scanEvents.id, lineId: scanEvents.lineId, partId: scanEvents.partId })
        .from(scanEvents)
        .where(inArray(scanEvents.id, idScan)))
        asal.set(`TT_HISTORY_SCAN:${s.id}`, s);
    }
    if (idNg.length) {
      for (const n of await this.db
        .select({ id: ngRecords.id, lineId: ngRecords.lineId, partId: ngRecords.partId })
        .from(ngRecords)
        .where(inArray(ngRecords.id, idNg)))
        asal.set(`TT_NG:${n.id}`, n);
    }

    const jamKerja = await this.waktu.muatJamKerja(rows.map((r) => r.plantId));
    const anggota: AnggotaProduksi[] = rows.map((r) => {
      const p = r.payload as unknown as PayloadDokumen;
      const hasilBaris =
        p.lines?.find((b) => b.mutationType === 'PRODUCTION_IN') ??
        p.lines?.find((b) => b.mutationType === 'NG_OUT');
      const a = asal.get(`${r.sourceTable}:${r.sourceId}`);
      return {
        id: r.id,
        plantId: r.plantId,
        lineId: a?.lineId ?? null,
        partId: a?.partId ?? null,
        workCenter: p.lineCode ?? null,
        partNumber: hasilBaris?.partNumber ?? null,
        productionVersion: bersih(p.productionVersion),
        occurredAt: new Date(p.occurredAt ?? r.occurredAt),
        grupRef: p.grupStaging?.ref ?? null,
        grupJendela: p.grupStaging
          ? {
              dari: new Date(p.grupStaging.jendela.dari),
              sampai: new Date(p.grupStaging.jendela.sampai),
            }
          : null,
      };
    });

    const { grup } = kelompokkanProduksi(anggota, this.waktu.cariShift(jamKerja), new Date());
    const perId = new Map(rows.map((r) => [r.id, r]));
    for (const g of grup) {
      const baris = g.anggota.map((id) => perId.get(id)!);
      try {
        const r = await this.dorongGrupProduksi(g, baris, kodePabrik);
        hasil.terkirim += r.terkirim;
        hasil.ditahan += r.dilewati;
      } catch (err) {
        const pesan = err instanceof Error ? err.message : String(err);
        for (const b of baris) {
          await this.db
            .update(sapOutbox)
            .set({ status: 'FAILED', attempts: b.attempts + 1, lastError: pesan.slice(0, 1000) })
            .where(and(eq(sapOutbox.id, b.id), eq(sapOutbox.status, 'PENDING')));
        }
        hasil.gagal += baris.length;
        this.logger.warn(`grup produksi ${g.ref} (${baris.length} scan) gagal didorong: ${pesan}`);
      }
    }
    return hasil;
  }

  /**
   * Satu grup menjadi satu baris pada TT_PRODUCTION_RESULT.
   *
   * ── NG ikut di baris yang sama (Handika + tim SAP, 18 Nov 2026) ───────────
   *
   * Penjemput AII (VB_MFBF/Form1.vb) memanggil DUA function module per baris:
   * ZFM_WDE_PROD_RESULT_OK dari INT_TOTAL_QTY dan ZFM_WDE_PROD_RESULT_NG dari
   * INT_TOTAL_NG, masing-masing dengan status dan matdoc sendiri. FM NG
   * membukukan ke SLOC reject (RE70/80/90) dari PV — tanpa kolom SLOC.
   *
   *   Kasus A  NG tanpa scan produksi: dokumen bersumber TT_NG, OK 0, NG = qty.
   *   Kasus B  NG yang membalik scan anggota SEBELUM grupnya terdorong: OK
   *            dikurangi, NG diisi — satu baris, persis desain penjemputnya.
   *   Kasus C  NG setelah grup terdorong: revisi 'R' (dorongRevisiNg).
   *
   * Anggota kasus A yang NG-nya sudah dibatalkan dilewati sendiri-sendiri.
   */
  private async dorongGrupProduksi(
    g: GrupProduksi,
    baris: (typeof sapOutbox.$inferSelect)[],
    kodePabrik: Map<number, string>,
  ): Promise<{ terkirim: number; dilewati: number }> {
    let dilewati = 0;
    const isi: {
      row: typeof sapOutbox.$inferSelect;
      payload: PayloadDokumen;
      hasil: BarisPayload;
      qtyOk: number;
      qtyNg: number;
      ngIds: number[];
    }[] = [];

    for (const row of baris) {
      const payload = row.payload as unknown as PayloadDokumen;
      const dariNg = payload.sourceTable === 'TT_NG';
      const hasil =
        payload.lines.find((b) => b.mutationType === 'PRODUCTION_IN') ??
        payload.lines.find((b) => b.mutationType === 'NG_OUT');
      if (!hasil?.partNumber) throw new Error(`outbox ${row.id}: hasil produksi tidak punya nomor part`);
      // NG dibaca SAAT didorong, bukan saat dikumpulkan, supaya NG yang tercatat
      // di antara keduanya ikut (kasus B).
      const ng = await this.db
        .select({ id: ngRecords.id, qty: ngRecords.qty, batal: ngRecords.cancelledAt })
        .from(ngRecords)
        .where(
          dariNg
            ? eq(ngRecords.id, Number(payload.sourceId))
            : and(eq(ngRecords.scanEventId, Number(payload.sourceId)), isNull(ngRecords.cancelledAt)),
        );
      if (dariNg && (ng.length === 0 || ng[0]!.batal)) {
        await this.db
          .update(sapOutbox)
          .set({
            status: 'SKIPPED',
            lastError: 'NG dibatalkan sebelum terkirim ke SAP',
            attempts: row.attempts + 1,
          })
          .where(eq(sapOutbox.id, row.id));
        dilewati++;
        continue;
      }
      const qtyNg = ng.reduce((t, n) => t + Number(n.qty), 0);
      const qtyProduksi = dariNg ? 0 : Math.round(hasil.qtyAbsolute);
      isi.push({
        row,
        payload,
        hasil,
        qtyOk: Math.max(0, qtyProduksi - qtyNg),
        qtyNg,
        ngIds: ng.map((n) => Number(n.id)),
      });
    }
    if (isi.length === 0) return { terkirim: 0, dilewati };

    const pertama = isi[0]!;
    const qtyOk = isi.reduce((t, a) => t + a.qtyOk, 0);
    const qtyNg = isi.reduce((t, a) => t + a.qtyNg, 0);
    const lineCode = pertama.payload.lineCode;
    const partNumber = pertama.hasil.partNumber!;
    if (!lineCode) throw new Error('work center dari line scan kosong');
    const plant = kodePabrik.get(g.plantId);
    if (!plant || plant.length > LEBAR.produksi.CHR_PLANT)
      throw new Error(
        `kode SAP pabrik belum diisi atau melebihi ${LEBAR.produksi.CHR_PLANT} karakter`,
      );
    if (lineCode.length > LEBAR.produksi.CHR_WORK_CENTER)
      throw new Error(
        `kode line melebihi ${LEBAR.produksi.CHR_WORK_CENTER} karakter work center staging`,
      );
    if (partNumber.length > LEBAR.produksi.CHR_PART_NO)
      throw new Error(`nomor part melebihi ${LEBAR.produksi.CHR_PART_NO} karakter staging`);

    /*
     * ── Dua keadaan yang PASTI gagal, ditolak di sini supaya sebabnya terbaca ──
     *
     * 1. Production Version kosong. Hasil produksi TIDAK mengirim plant maupun
     *    SLOC ke SAP — penjemputnya hanya meneruskan lima field, dan SAP
     *    menurunkan keduanya dari Production Version.
     *
     * 2. Kuantitas 0. Penjemput melewatkan baris ber-INT_TOTAL_QTY = 0 kecuali
     *    statusnya 'R' (revisi). Baris seperti itu akan duduk di staging
     *    selamanya, dan di layar kita terbaca SENT.
     */
    const versi = bersih(pertama.payload.productionVersion);
    if (!versi) {
      throw new Error(
        `part ${partNumber} belum punya Production Version — ` +
          'SAP menurunkan plant dan SLOC dari versi itu, jadi tanpanya hasil produksi ' +
          'tidak bisa dibukukan. Isi PV di rute part + work center (Master › Rute), lalu coba ulang.',
      );
    }
    if (qtyOk === 0 && qtyNg === 0) {
      throw new Error(
        'kuantitas hasil produksi 0 — penjemput SAP melewatkan baris seperti ini, ' +
          'jadi dokumennya tidak akan pernah terproses',
      );
    }

    /*
     * Net time dihitung SEKALI dan dicap ke semua anggota sebelum menulis ke
     * staging. Percobaan ulang memakai cap itu, tidak menghitung lagi: rentang
     * grup berikutnya dimulai dari akhir rentang grup ini, jadi angkanya harus
     * tetap.
     */
    const waktu: WaktuGrup | null =
      pertama.payload.grupStaging?.waktu ?? (await this.waktu.hitung(g));
    const grupStaging: NonNullable<PayloadDokumen['grupStaging']> = {
      ref: g.ref,
      lineId: g.lineId,
      partId: g.partId,
      jendela: { dari: g.jendela.dari.toISOString(), sampai: g.jendela.sampai.toISOString() },
      waktu,
      anggota: isi.map((a) => a.row.id),
    };
    await this.db
      .update(sapOutbox)
      .set({
        payload: sql`${sapOutbox.payload} || ${JSON.stringify({ grupStaging })}::jsonb`,
      })
      .where(
        inArray(
          sapOutbox.id,
          isi.map((a) => a.row.id),
        ),
      );

    const sekarang = new Date();
    const C = PRODUCTION_RESULT.kolom;
    const nilai: Record<string, unknown> = {
      // INT_NUMBER TIDAK diisi — kolom IDENTITY di SQL Server.
      [C.woNumber]: potong(nomorWoGrup(g.ref, g.jendela), LEBAR.produksi[C.woNumber]),
      /*
       * YYYYMMDD, TANPA tanda hubung — meski kolomnya char(10). Penjemput
       * meneruskannya apa adanya sebagai POSTING_DATE ke RFC. Tanggal kalender
       * awal jendela, sama dengan tanggal scan-nya dulu: jendela tidak pernah
       * melewati tengah malam.
       */
      [C.tanggal]: g.tanggal,
      [C.bulan]: g.jendela.dari.getMonth() + 1,
      [C.tahun]: g.jendela.dari.getFullYear(),
      [C.plant]: plant,
      [C.workCenter]: lineCode,
      [C.partNo]: partNumber,
      [C.backNo]: wajibMuat(
        pertama.payload.backNumber ?? null,
        LEBAR.produksi[C.backNo],
        'Back number',
      ),
      [C.partName]: potong(pertama.payload.partName ?? null, LEBAR.produksi[C.partName]),
      // CHR_PV — diteruskan penjemput sebagai PROD_VERSION. Tidak pernah ditebak.
      [C.pv]: potong(versi, LEBAR.produksi[C.pv]),
      [C.uom]: potong(pertama.hasil.uom ?? null, LEBAR.produksi[C.uom]),
      // numeric(13,0); pada data AII ketiganya selalu bernilai sama.
      [C.qtyOk]: qtyOk,
      [C.qtyTotal]: qtyOk,
      [C.qtyActual]: qtyOk,
      // Hanya INT_TOTAL_NG yang dibaca penjemput; rinciannya milik MES.
      [C.ngProcess]: 0,
      [C.ngBrokenTest]: 0,
      [C.ngSetup]: 0,
      [C.ngTrial]: 0,
      [C.ngOthers]: 0,
      [C.ngTotal]: qtyNg,
      [C.tanggalEntry]: keTanggalStaging(sekarang),
      [C.jamEntry]: keJamStaging(sekarang),
      [C.user]: 'AVICENNA',
      // Tanpa ini barisnya DILEWATI penjemput (`CHR_VALIDATE = 'X'`).
      [C.validate]: FLAG.validasi,
      // '-' dan '0' = DEFAULT di DDL; baris kita tidak bisa dibedakan dari baris AII.
      [C.status]: AWAL.produksi.status,
      [C.statusNg]: AWAL.produksi.statusNg,
    };
    if (KOLOM_WAKTU_PRODUKSI) nilai[KOLOM_WAKTU_PRODUKSI] = waktu?.menit ?? 0;
    const kolom = Object.keys(nilai);
    const tabel = tabelAman(PRODUCTION_RESULT.tabel);

    // Dicari lewat RUJUKAN GRUP: percobaan ulang menemukan baris yang terlanjur masuk.
    const [sudahAda] = await this.staging.query<{ nomor: number }>(
      `SELECT ${identifierAman(C.nomor)} AS nomor FROM ${tabel} ` +
        `WHERE ${identifierAman(C.woNumber)} LIKE @ref`,
      { ref: `${g.ref} %` },
    );
    let nomor = sudahAda ? Number(sudahAda.nomor) : NaN;
    if (!sudahAda) {
      const req = (await this.staging.kolam()).request();
      kolom.forEach((k, i) => req.input(`v${i}`, nilai[k]));
      const hasilTulis = await req.query<{ nomor: number }>(
        `INSERT INTO ${tabel} (${kolom.map(identifierAman).join(', ')}) ` +
          `OUTPUT INSERTED.${identifierAman(C.nomor)} AS nomor ` +
          `VALUES (${kolom.map((_, i) => `@v${i}`).join(', ')})`,
      );
      nomor = Number(hasilTulis.recordset?.[0]?.nomor);
    }
    if (!Number.isFinite(nomor) || nomor <= 0) {
      throw new Error('staging tidak mengembalikan INT_NUMBER untuk dokumen produksi');
    }

    // SENT = sudah mendarat di staging, BUKAN berarti SAP menerimanya.
    for (const a of isi) {
      await this.db
        .update(sapOutbox)
        .set({
          status: 'SENT',
          stagingNumber: nomor,
          sentAt: sekarang,
          lastError: null,
          attempts: a.row.attempts + 1,
          ...(a.ngIds.length
            ? {
                payload: sql`${sapOutbox.payload} || ${JSON.stringify({ ngTermasuk: a.ngIds })}::jsonb`,
              }
            : {}),
        })
        .where(eq(sapOutbox.id, a.row.id));
    }
    return { terkirim: isi.length, dilewati };
  }

  /** Mencatat nomor yang diberikan staging; dialah kunci baca balasan nanti. */
  private async simpanNomorStaging(idOutbox: number, nomor: number): Promise<void> {
    await this.db
      .update(sapOutbox)
      .set({ stagingNumber: nomor })
      .where(eq(sapOutbox.id, idOutbox));
  }

  /** Menulis kepala + seluruh barisnya, dalam satu transaksi di sisi staging. */
  private async dorongFinishPulling(id: number) {
    return this.db.transaction(async (tx) => {
      const [row] = await tx.select().from(sapOutbox).where(and(
        eq(sapOutbox.id, id), eq(sapOutbox.status, 'PENDING'), eq(sapOutbox.isSimulation, false),
      )).for('update');
      if (!row) return 'SKIPPED';
      const payload = row.payload as { snapshot: DeliveryOrderSnapshot };
      try {
        finishPullingMovement(payload?.snapshot);
      } catch (error) {
        await tx.update(sapOutbox).set({
          status: 'HELD',
          lastError: `Goods Movement Finish Pulling ditahan: ${error instanceof Error ? error.message : String(error)}`.slice(0, 1000),
        }).where(eq(sapOutbox.id, id));
        return 'HELD';
      }
      const receipt = await storeFinishPullingMovement(this.staging, row);
      await tx.update(sapOutbox).set({
        stagingNumber: receipt.number,
        payload: { ...payload, goodsMovement: receipt },
        status: 'SENT', sentAt: new Date(), attempts: row.attempts + 1, lastError: null,
      }).where(eq(sapOutbox.id, id));
      return 'SENT';
    });
  }

  private async dorongSatu(
    row: typeof sapOutbox.$inferSelect,
    kodePabrik: Map<number, string>,
  ): Promise<void> {
    const payload = row.payload as unknown as PayloadDokumen;
    const lines = Array.isArray(payload?.lines) ? payload.lines : [];
    if (lines.length === 0) throw new Error('dokumen tidak punya baris yang bisa didorong');

    const terjadi = new Date(payload.occurredAt ?? row.occurredAt);
    const sekarang = new Date();
    /*
     * Kode pabrik untuk SAP diambil dari CHR_SAP_CODE, bukan CHR_CODE.
     *
     * CHR_PLANT di staging hanya char(3) sedangkan kode kita "UNIT"/"BODY"
     * empat karakter. Memotongnya menjadi "UNI"/"BOD" berarti mengirim kode
     * pabrik yang tidak ada di SAP — ditolak di sana, dan sebabnya tidak
     * terbaca dari dokumen yang terkirim.
     */
    const pabrik = kodePabrik.get(row.plantId) ?? null;
    if (!pabrik) {
      throw new Error(
        `kode SAP untuk pabrik id=${row.plantId} belum diisi. ` +
          'Isi CHR_SAP_CODE di master pabrik — maksimal 3 karakter, sesuai lebar CHR_PLANT di staging.',
      );
    }
    if (pabrik.length > LEBAR.gmKepala.CHR_PLANT) {
      throw new Error(
        `kode SAP pabrik "${pabrik}" lebih dari 3 karakter, sedangkan CHR_PLANT di staging char(3). ` +
          'Perpendek CHR_SAP_CODE di master pabrik.',
      );
    }

    const ref = rujukan(row.id);
    const nilaiKepala: Record<string, unknown> = {
      plant: pabrik,
      tanggal: keTanggalStaging(terjadi),
      tanggalDokumen: keTanggalStaging(terjadi),
      movementType: potong(row.movementType, LEBAR.gmKepala.CHR_MVMT_TYPE),
      /*
       * Kosakata SAP, bukan nama jenis dokumen kita.
       *
       * Dulu di sini tertulis potong(row.docType, 4), yang mengirim 'TRAN'.
       * Nilai itu tidak ada dalam `WHERE` satu pun program penjemput, jadi
       * dokumennya tersaring habis. Yang tidak terpeta sudah ditahan di
       * dorongKeStaging(); di sini nilainya pasti ada.
       */
      jenisTransaksi: potong(typeTransUntuk(row.docType) ?? null, LEBAR.gmKepala.CHR_TYPE_TRANS),
      // Rujukan kita DI DEPAN: dialah yang dicari saat percobaan ulang.
      keterangan: potong(`${ref} ${row.sourceTable}#${row.sourceId}`, LEBAR.gmKepala.CHR_REMARKS),
      nomorProduksi: await this.nomorProduksiTerkait(row),
      user: potong('AVICENNA', LEBAR.gmKepala.CHR_USER),
      // Tanpa ini barisnya kemungkinan besar dilewati penjemput SAP —
      // lihat FLAG.validasi di staging-tables.ts.
      validate: FLAG.validasi,
      tanggalEntry: keTanggalStaging(sekarang),
      jamEntry: keJamStaging(sekarang),
    };

    const tKepala = tabelAman(GOODS_MOVEMENT.kepala);
    const kNomorH = identifierAman(GOODS_MOVEMENT.kolomKepala.nomor);

    /*
     * Dicari lewat rujukan kita — INT_NUMBER diberikan SQL Server, jadi belum
     * ada sebelum insert pertama berhasil.
     */
    const [sudah] = await this.staging.query<{ nomor: number }>(
      `SELECT ${kNomorH} AS nomor FROM ${tKepala} ` +
        `WHERE ${identifierAman(GOODS_MOVEMENT.kolomKepala.keterangan)} LIKE @ref`,
      { ref: `${ref} %` },
    );
    if (sudah) {
      await this.simpanNomorStaging(row.id, Number(sudah.nomor));
      return;
    }

    await this.staging.transaksi(async (tx) => {
      // ── kepala ──────────────────────────────────────────────────────────
      const kolKepala = PETA_GM_KEPALA.map((f) => f.staging);
      const reqH = tx.request();
      for (const f of PETA_GM_KEPALA) reqH.input(f.field, nilaiKepala[f.field] ?? null);
      const hasilH = await reqH.query<{ nomor: number }>(
        `INSERT INTO ${tKepala} (${kolKepala.map(identifierAman).join(', ')})\n` +
          `OUTPUT INSERTED.${kNomorH} AS nomor\n` +
          `VALUES (${PETA_GM_KEPALA.map((f) => `@${f.field}`).join(', ')})`,
      );
      const nomorDok = Number(hasilH.recordset?.[0]?.nomor);
      if (!Number.isFinite(nomorDok) || nomorDok <= 0) {
        throw new Error('staging tidak mengembalikan INT_NUMBER untuk dokumen perpindahan');
      }

      // ── baris ───────────────────────────────────────────────────────────
      // INT_NUMBER_ITEM tidak diisi: kolom IDENTITY, nomornya dari SQL Server.
      const tBaris = tabelAman(GOODS_MOVEMENT.baris);
      const kolBaris = PETA_GM_BARIS.map((f) => f.staging);

      for (const b of lines) {
        const nilai: Record<string, unknown> = {
          nomor: nomorDok,
          partNo: wajibMuat(bersih(b.partNumber), LEBAR.gmBaris.CHR_PART_NO, 'Nomor part'),
          partName: null,
          backNo: null,
          slocFrom: wajibMuat(bersih(b.slocFrom), LEBAR.gmBaris.CHR_SLOC_FROM, 'SLOC asal'),
          slocTo: wajibMuat(bersih(b.slocTo), LEBAR.gmBaris.CHR_SLOC_TO, 'SLOC tujuan'),
          // INT_TOTAL_QTY bertipe int di staging; pecahan dibulatkan di sini
          // supaya pembulatannya terjadi di tempat yang terbaca, bukan diam-diam
          // di sisi SQL Server.
          qty: Math.round(b.qtyAbsolute ?? Math.abs(Number(b.qty ?? 0))),
          uom: potong(bersih(b.uom), LEBAR.gmBaris.CHR_UOM),
          serialNo: potong(bersih(b.lotNumber), LEBAR.gmBaris.CHR_SER_NO),
          movementTypeBaris: potong(b.movementType ?? row.movementType, LEBAR.gmBaris.CHR_MVMT_TYPE_L),
          tanggalEntry: keTanggalStaging(sekarang),
          jamEntry: keJamStaging(sekarang),
          /*
           * Keadaan awal, DUA kolom, dan keduanya menentukan apakah barisnya
           * terjemput sama sekali:
           *
           *   CHR_STATUS = 'N'  disyaratkan tersurat oleh jalur STNG
           *   CHR_UPLOAD = '0'  disyaratkan KETIGA program goods movement
           *
           * Keduanya sama dengan DEFAULT di DDL staging, tetapi tetap ditulis
           * tersurat: kolom yang ikut dalam daftar INSERT tidak lagi mengambil
           * nilai bawaannya.
           *
           * Sebelum ini CHR_STATUS dibiarkan NULL dan CHR_UPLOAD diisi '-'.
           * Keduanya salah, dan salahnya tidak menimbulkan galat apa pun.
           */
          status: AWAL.perpindahan.status,
          upload: AWAL.perpindahan.upload,
        };

        const req = tx.request();
        for (const f of PETA_GM_BARIS) req.input(f.field, nilai[f.field] ?? null);
        await req.query(
          `INSERT INTO ${tBaris} (${kolBaris.map(identifierAman).join(', ')})\n` +
            `VALUES (${PETA_GM_BARIS.map((f) => `@${f.field}`).join(', ')})`,
        );
      }

      // Disimpan di dalam transaksi yang sama: nomor yang tercatat di outbox
      // selalu menunjuk dokumen yang benar-benar ada.
      await this.simpanNomorStaging(row.id, nomorDok);
    });
  }

  /**
   * Nomor dokumen produksi dari scan yang sama, bila sudah terdorong.
   *
   * TT_GOODS_MOVEMENT_H punya INT_NUMBER_PROD untuk menautkan perpindahan ke
   * dokumen produksinya. Transfer memang baru dilepas setelah produksinya
   * dikonfirmasi, jadi nomor itu hampir selalu sudah ada — dan dengan tautan
   * ini orang SAP bisa menelusuri keduanya tanpa menebak.
   */
  private async nomorProduksiTerkait(
    row: typeof sapOutbox.$inferSelect,
  ): Promise<number | null> {
    if (row.docType !== 'TRANSFER') return null;
    const [produksi] = await this.db
      .select({ nomor: sapOutbox.stagingNumber })
      .from(sapOutbox)
      .where(
        and(
          eq(sapOutbox.sourceTable, row.sourceTable),
          eq(sapOutbox.sourceId, row.sourceId),
          eq(sapOutbox.docType, 'PRODUCTION'),
        ),
      )
      .limit(1);
    return produksi?.nomor ?? null;
  }

  /**
   * Membaca balasan SAP dan menutup dokumen di outbox.
   *
   * Dokumen dianggap CONFIRMED hanya bila SELURUH barisnya berflag berhasil.
   * Satu baris yang ditolak membuat seluruh dokumen REJECTED — perpindahan yang
   * tercatat separuh di SAP lebih berbahaya daripada yang tidak tercatat sama
   * sekali, karena selisihnya tidak terlihat sampai tutup buku.
   */
  async ambilBalasan(): Promise<{
    dikonfirmasi: number;
    ditolak: number;
    menunggu: number;
    alasan?: string;
  }> {
    const menunggu = await this.db
      .select()
      .from(sapOutbox)
      .where(and(eq(sapOutbox.status, 'SENT'), eq(sapOutbox.isSimulation, false), inArray(sapOutbox.docType,['TRANSFER','PRODUCTION'])))
      .orderBy(asc(sapOutbox.sentAt))
      .limit(BATCH_BALASAN);

    if (menunggu.length === 0) return { dikonfirmasi: 0, ditolak: 0, menunggu: 0 };
    if (!this.aktif) {
      return {
        dikonfirmasi: 0,
        ditolak: 0,
        menunggu: menunggu.length,
        alasan: 'pendorongan ke staging belum dinyalakan',
      };
    }

    /*
     * Balasan dicari lewat NOMOR YANG DIBERIKAN STAGING, bukan id outbox.
     *
     * Dokumen yang sudah SENT tetapi belum punya nomor berarti dorongannya
     * terputus sebelum nomornya sempat tercatat; dilewati di sini dan akan
     * ditemukan lagi lewat rujukan pada percobaan berikutnya.
     */
    const nomorDari = (jenis: string) =>
      menunggu
        .filter((r) => r.docType === jenis && r.stagingNumber != null)
        .map((r) => Number(r.stagingNumber));

    const balasanTransfer = await this.bacaFlag(nomorDari('TRANSFER'));
    const balasanProduksi = await this.bacaFlagProduksi(nomorDari('PRODUCTION'));

    let dikonfirmasi = 0;
    let ditolak = 0;
    let masih = 0;

    for (const row of menunggu) {
      const baris =
        row.stagingNumber == null
          ? []
          : ((row.docType === 'PRODUCTION' ? balasanProduksi : balasanTransfer).get(
              Number(row.stagingNumber),
            ) ?? []);
      /*
       * CHR_STATUS memuat MESSAGE TYPE ABAP, bukan dua nilai.
       *
       * Middleware AII menulis `CHR_STATUS = M_TYPE` dengan M_TYPE diambil dari
       * export parameter function module-nya, jadi nilainya bisa S/E/W/A/I —
       * ditambah '5' yang ditulisnya SEBELUM memanggil RFC, dan 'R' untuk baris
       * yang direvisi.
       *
       * Karena itu kesimpulannya diambil tafsirStatus(), bukan perbandingan ke
       * satu nilai. Dulu di sini apa pun selain 'E' dianggap berhasil, yang
       * berarti baris ber-CHR_STATUS '5' — dokumen yang BELUM tentu sampai —
       * ditutup sebagai CONFIRMED tanpa nomor dokumen material.
       */
      const tafsir = baris.map((b) => tafsirStatus(b.status));
      if (baris.length === 0 || tafsir.includes('MENUNGGU')) {
        masih++;
        continue;
      }

      const gagal = baris.filter((_, i) => tafsir[i] === 'GAGAL');
      if (gagal.length > 0) {
        const pesan = gagal
          .map((g) => g.pesan)
          .filter(Boolean)
          .join(' | ');
        await this.db
          .update(sapOutbox)
          .set({
            status: 'REJECTED',
            confirmedAt: new Date(),
            lastError: (pesan || `SAP menolak ${gagal.length} baris tanpa keterangan`).slice(
              0,
              1000,
            ),
          })
          .where(eq(sapOutbox.id, row.id));
        await this.db
          .update(ngRevisions)
          .set({ sapStatus: 'DITOLAK', sapPesan: (pesan || 'ditolak SAP').slice(0, 520) })
          .where(and(eq(ngRevisions.outboxId, row.id), eq(ngRevisions.sapStatus, 'TERKIRIM')));
        ditolak++;
        continue;
      }

      // Baris produksi bisa punya dua matdoc (OK dan NG); keduanya disimpan.
      const dok =
        row.docType === 'PRODUCTION'
          ? baris.map((b) => b.matdoc).filter(Boolean).join('+') || null
          : (baris.map((b) => b.matdoc).find(Boolean) ?? null);
      const tahun = baris.map((b) => b.matdocTahun).find(Boolean) ?? null;
      await this.db
        .update(sapOutbox)
        .set({
          status: 'CONFIRMED',
          sapDocNumber: dok ? (tahun ? `${dok}/${tahun}` : dok) : null,
          confirmedAt: new Date(),
          lastError: null,
        })
        .where(eq(sapOutbox.id, row.id));
      await this.db
        .update(ngRevisions)
        .set({ sapStatus: 'DITERIMA', sapPesan: null })
        .where(and(eq(ngRevisions.outboxId, row.id), eq(ngRevisions.sapStatus, 'TERKIRIM')));
      dikonfirmasi++;
    }

    if (dikonfirmasi + ditolak > 0) {
      this.logger.log(
        `balasan SAP: ${dikonfirmasi} dikonfirmasi, ${ditolak} ditolak, ${masih} masih menunggu`,
      );
    }
    return { dikonfirmasi, ditolak, menunggu: masih };
  }

  /** Status SAP pada tabel hasil produksi; satu nomor outbox = satu baris. */
  private async bacaFlagProduksi(nomorDokumen: number[]) {
    const C = PRODUCTION_RESULT.kolom;
    const peta = new Map<
      number,
      {
        status: string | null;
        pesan: string | null;
        matdoc: string | null;
        matdocTahun: string | null;
      }[]
    >();
    const tabel = tabelAman(PRODUCTION_RESULT.tabel);
    for (let i = 0; i < nomorDokumen.length; i += CHUNK_NOMOR) {
      const bagian = nomorDokumen.slice(i, i + CHUNK_NOMOR);
      const params: Record<string, unknown> = {};
      const daftar = bagian.map((n, j) => {
        params[`n${j}`] = n;
        return `@n${j}`;
      });
      const rows = await this.staging.query<{
        nomor: number;
        status: string | null;
        pesan: string | null;
        matdoc: string | null;
        qty: number | null;
        statusNg: string | null;
        pesanNg: string | null;
        matdocNg: string | null;
        qtyNg: number | null;
      }>(
        `SELECT ${identifierAman(C.nomor)} AS nomor, ${identifierAman(C.status)} AS status, ` +
          `${identifierAman(C.pesan)} AS pesan, ${identifierAman(C.matdoc)} AS matdoc, ` +
          `${identifierAman(C.qtyTotal)} AS qty, ${identifierAman(C.statusNg)} AS statusNg, ` +
          `${identifierAman(C.pesanNg)} AS pesanNg, ${identifierAman(C.matdocNg)} AS matdocNg, ` +
          `${identifierAman(C.ngTotal)} AS qtyNg ` +
          `FROM ${tabel} WHERE ${identifierAman(C.nomor)} IN (${daftar.join(', ')})`,
        params,
      );
      /*
       * Satu baris staging bisa membawa DUA pembukuan (OK dan NG), masing-masing
       * dengan status sendiri. Hanya sisi yang qty-nya bukan 0 yang ditunggu —
       * penjemput tidak menyentuh sisi yang 0, jadi statusnya tetap nilai awal.
       */
      for (const r of rows) {
        const sisi: { status: string | null; pesan: string | null; matdoc: string | null; matdocTahun: string | null }[] = [];
        if (Number(r.qty ?? 0) !== 0) {
          sisi.push({ status: bersih(r.status), pesan: bersih(r.pesan), matdoc: bersih(r.matdoc), matdocTahun: null });
        }
        if (Number(r.qtyNg ?? 0) !== 0) {
          sisi.push({
            status: bersih(r.statusNg),
            pesan: bersih(r.pesanNg) ? `NG: ${bersih(r.pesanNg)}` : null,
            matdoc: bersih(r.matdocNg),
            matdocTahun: null,
          });
        }
        peta.set(Number(r.nomor), sisi);
      }
    }
    return peta;
  }

  /** Membaca kolom flag untuk sekumpulan nomor dokumen, dikelompokkan per dokumen. */
  private async bacaFlag(nomorDokumen: number[]): Promise<
    Map<
      number,
      {
        status: string | null;
        pesan: string | null;
        matdoc: string | null;
        matdocTahun: string | null;
      }[]
    >
  > {
    const L = GOODS_MOVEMENT.kolomBaris;
    const tabel = tabelAman(GOODS_MOVEMENT.baris);
    const peta = new Map<
      number,
      {
        status: string | null;
        pesan: string | null;
        matdoc: string | null;
        matdocTahun: string | null;
      }[]
    >();

    for (let i = 0; i < nomorDokumen.length; i += CHUNK_NOMOR) {
      const bagian = nomorDokumen.slice(i, i + CHUNK_NOMOR);
      const params: Record<string, unknown> = {};
      const penampung = bagian.map((n, idx) => {
        params[`n${idx}`] = n;
        return `@n${idx}`;
      });

      const rows = await this.staging.query<{
        nomor: number;
        status: string | null;
        pesan: string | null;
        matdoc: string | null;
        matdocTahun: string | null;
      }>(
        `SELECT ${identifierAman(L.nomor)}       AS nomor,
                ${identifierAman(L.status)}      AS status,
                ${identifierAman(L.pesan)}       AS pesan,
                ${identifierAman(L.matdoc)}      AS matdoc,
                ${identifierAman(L.matdocTahun)} AS matdocTahun
         FROM ${tabel}
         WHERE ${identifierAman(L.nomor)} IN (${penampung.join(', ')})`,
        params,
      );

      for (const r of rows) {
        const daftar = peta.get(Number(r.nomor)) ?? [];
        daftar.push({
          status: bersih(r.status),
          pesan: bersih(r.pesan),
          matdoc: bersih(r.matdoc),
          matdocTahun: bersih(r.matdocTahun),
        });
        peta.set(Number(r.nomor), daftar);
      }
    }
    return peta;
  }

  /**
   * Kode pabrik MENURUT SAP, bukan kode yang dipakai orang lapangan.
   *
   * Pabrik yang belum punya kode SAP sengaja tidak masuk peta — dokumennya akan
   * ditolak dengan pesan yang menyebutkan apa yang harus diisi, bukan didorong
   * dengan kode tebakan.
   */
  private async petaKodePabrik(): Promise<Map<number, string>> {
    const rows = await this.db.select({ id: plants.id, sapCode: plants.sapCode }).from(plants);
    return new Map(rows.filter((r) => r.sapCode?.trim()).map((r) => [r.id, r.sapCode!.trim()]));
  }

  /** Mengembalikan dokumen yang ditolak SAP ke antrean, setelah datanya diperbaiki. */
  async dorongUlang(ids: number[]): Promise<{ diulang: number }> {
    if (ids.length === 0) return { diulang: 0 };
    await this.db
      .update(sapOutbox)
      .set({ status: 'PENDING', attempts: 0, lastError: null, sentAt: null, confirmedAt: null })
      .where(
        and(
          inArray(sapOutbox.id, ids),
          eq(sapOutbox.isSimulation, false),
          inArray(sapOutbox.status, ['REJECTED', 'FAILED']),
        ),
      );
    return { diulang: ids.length };
  }
}
