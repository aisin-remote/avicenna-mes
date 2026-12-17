import { Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { eq, type Database } from '@avicenna/db';
import { customerParts, customers, locations, parts, plants, suppliers } from '@avicenna/db';
import { InjectDb } from '../db/db.module';
import { SettingService } from '../setting/setting.service';
import { StagingDbService } from './staging-db.service';
import { KOMPONEN_BELI_DARI_SLOC, TABEL_BOM } from './staging-tables';
import {
  BELUM_ADA,
  KOLOM_SAP,
  nomorPart,
  partHanyaStaging,
  slocSepakat,
  teks,
  type EntitasSap,
  type PartHanyaStaging,
  type SlocPv,
} from './master-sap';

export interface KunciPart {
  id: number;
  plantId: number;
  partNumber: string;
}

export interface PartSap {
  /** False: hanya punya baris proses atau BOM, tidak ada di TM_PARTS. */
  adaDiMaster: boolean;
  name: string | null;
  backNumber: string | null;
  uom: string | null;
  qtyPerKanban: number | null;
  /** Null bila kosong di staging ATAU berbeda antar PV — lihat `slocPerPv`. */
  sloc: string | null;
  slocPerPv: SlocPv[];
}

export interface SelisihMaster {
  entitas: EntitasSap;
  total: number;
  belumAda: number;
  /** Baris yang ada di staging tetapi nilainya berbeda, per kolom. */
  berbeda: Record<string, number>;
  contohBelumAda: string[];
  contohBerbeda: { kunci: string; kolom: string; staging: unknown; lokal: unknown }[];
}

type Baris = Record<string, unknown>;

/** Di atas ini tabelnya dibaca utuh: lebih murah daripada ratusan parameter. */
const MAKS_PARAMETER = 200;
const CONTOH = 20;

/**
 * Master milik SAP, dibaca LANGSUNG dari staging setiap kali diminta.
 *
 * Tidak ada cache: nilainya selalu yang ada di staging saat itu. Akibatnya
 * staging yang tidak terjangkau membuat pembacaan gagal (503), bukan diam-diam
 * kembali ke salinan lokal — dua sumber yang bergantian justru yang ingin
 * dihindari.
 *
 * Pemanggil memeriksa `aktif` lebih dulu. Selama saklarnya mati, kelas ini
 * tidak pernah menyentuh staging.
 */
@Injectable()
export class MasterSapService {
  private readonly logger = new Logger(MasterSapService.name);

  constructor(
    @InjectDb() private readonly db: Database,
    private readonly staging: StagingDbService,
    private readonly setting: SettingService,
  ) {}

  get aktif(): boolean {
    return this.setting.aktifSekarang('MASTER_BACA_STAGING');
  }

  /** Data SAP tiap part, menurut id lokalnya. Part yang tidak ada di staging tidak muncul. */
  async part(kunci: readonly KunciPart[]): Promise<Map<number, PartSap>> {
    const hasil = new Map<number, PartSap>();
    if (kunci.length === 0) return hasil;
    const nomor = [...new Set(kunci.map((k) => k.partNumber))];
    const [pabrik, master, proses, beli, beliSloc] = await Promise.all([
      this.db.select({ id: plants.id, sap: plants.sapCode }).from(plants),
      this.baca(
        'SELECT CHR_PART_NO AS nomor, CHR_PART_NAME AS nama, CHR_PART_UOM AS uom, ' +
          'CHR_BACK_NO AS back, INT_QTY_PER_BOX AS qty FROM TM_PARTS',
        "REPLACE(CHR_PART_NO, ' ', '')",
        nomor,
      ),
      this.baca(
        'SELECT CHR_PLANT AS plant, CHR_PART_NO AS nomor, CHR_PV AS pv, ' +
          'CHR_WORK_CENTER AS wc, CHR_SLOC_TO AS sloc, CHR_FLAG_DELETE AS hapus FROM TM_PROCESS_PARTS',
        "REPLACE(CHR_PART_NO, ' ', '')",
        nomor,
      ),
      // Komponen beli tidak punya routing; SLOC-nya dari BOM, pabriknya dari digit ketiga SLOC.
      this.baca(
        'SELECT DISTINCT CHR_PART_NO_COMP AS nomor, CHR_SLOC AS sloc, CHR_SOURCE AS sumber ' +
          `FROM ${TABEL_BOM}`,
        "REPLACE(LTRIM(RTRIM(CHR_PART_NO_COMP)), '-', '')",
        nomor,
      ),
      // Komponen beli yang belum ada di BOM.
      this.baca(
        `SELECT s.CHR_PART_NO AS nomor, s.CHR_PLANT AS plant, s.CHR_SLOC AS sloc FROM ${KOMPONEN_BELI_DARI_SLOC} s`,
        's.CHR_PART_NO',
        nomor,
      ),
    ]);

    const kodePabrik = new Map(pabrik.map((p) => [p.id, teks(p.sap)]));
    const perNomor = new Map(master.map((m) => [nomorPart(m.nomor), m]));
    const slocProses = kelompok(
      proses.filter((p) => teks(p.hapus) === null),
      (p) => `${teks(p.plant)}|${nomorPart(p.nomor)}`,
    );
    const slocBeli = kelompok(
      beli.filter((b) => teks(b.sumber) === 'F'),
      (b) => `${teks(b.sloc)?.[2]}00|${(teks(b.nomor) ?? '').replace(/-/g, '')}`,
    );

    const slocTanpaBom = kelompok(beliSloc, (b) => `${teks(b.plant)}|${nomorPart(b.nomor)}`);

    for (const k of kunci) {
      const m = perNomor.get(k.partNumber);
      const cari = `${kodePabrik.get(k.plantId)}|${k.partNumber}`;
      const barisSloc = slocBeli.get(cari) ?? slocProses.get(cari) ?? slocTanpaBom.get(cari);
      if (!m && !barisSloc) continue;
      const slocPerPv: SlocPv[] = (barisSloc ?? []).map((b) => ({
        pv: teks(b.pv),
        workCenter: teks(b.wc),
        sloc: teks(b.sloc),
      }));
      hasil.set(k.id, {
        adaDiMaster: Boolean(m),
        name: teks(m?.nama),
        backNumber: teks(m?.back),
        uom: teks(m?.uom)?.slice(0, 16) ?? null,
        qtyPerKanban: m?.qty === null || m?.qty === undefined ? null : Number(m.qty),
        sloc: slocSepakat(slocPerPv),
        slocPerPv,
      });
    }
    return hasil;
  }

  /** Part di staging yang belum terdaftar di Avicenna, hanya untuk dilihat. */
  async partBelumTerdaftar(): Promise<PartHanyaStaging[]> {
    const [lokal, pabrik, master, proses, beliSloc] = await Promise.all([
      this.db.select({ nomor: parts.partNumber }).from(parts),
      this.db.select({ sap: plants.sapCode }).from(plants),
      this.baca(
        'SELECT CHR_PART_NO AS nomor, CHR_PART_NAME AS nama, CHR_PART_UOM AS uom, ' +
          'CHR_BACK_NO AS back, INT_QTY_PER_BOX AS qty FROM TM_PARTS',
      ),
      this.baca('SELECT DISTINCT CHR_PLANT AS plant, CHR_PART_NO AS nomor FROM TM_PROCESS_PARTS'),
      this.baca(
        `SELECT s.CHR_PLANT AS plant, s.CHR_PART_NO AS nomor FROM ${KOMPONEN_BELI_DARI_SLOC} s`,
      ),
    ]);
    return partHanyaStaging(
      master,
      [...proses, ...beliSloc] as { nomor: unknown; plant: unknown }[],
      new Set(lokal.map((l) => nomorPart(l.nomor))),
      new Set(pabrik.map((p) => teks(p.sap)).filter((s): s is string => s !== null)),
    );
  }

  /** Nama customer menurut kodenya. */
  customer(kode: readonly string[]): Promise<Map<string, string | null>> {
    return this.namaPerKode('TM_CUST', 'CHR_CUST_NO', 'CHR_CUST_NAME', kode);
  }

  /** Nama supplier menurut kodenya. */
  supplier(kode: readonly string[]): Promise<Map<string, string | null>> {
    return this.namaPerKode('TM_VENDOR', 'CHR_SUPPLIER_ID', 'CHR_SUPPLIER_NAME', kode);
  }

  /**
   * Mengganti kolom milik SAP pada baris master lokal dengan isi staging.
   *
   * Baris yang tidak ada di staging TIDAK memakai nilai lokalnya: kolom
   * wajibnya menyebutkan itu, sisanya kosong.
   */
  async lengkapi<T extends Baris>(entitas: EntitasSap, rows: readonly T[]): Promise<T[]> {
    if (rows.length === 0) return [];
    switch (entitas) {
      case 'parts': {
        const [sap, lokasi] = await Promise.all([
          this.part(rows as unknown as KunciPart[]),
          this.db
            .select({ id: locations.id, plantId: locations.plantId, code: locations.code })
            .from(locations),
        ]);
        const idLokasi = new Map(lokasi.map((l) => [`${l.plantId}|${l.code}`, l.id]));
        return rows.map((r) => {
          const s = sap.get(Number(r.id));
          return {
            ...r,
            name: s?.adaDiMaster ? (s.name ?? String(r.partNumber)) : BELUM_ADA,
            backNumber: s?.backNumber ?? null,
            uom: s?.uom ?? null,
            qtyPerKanban: s?.qtyPerKanban ?? null,
            outputLocationId: s?.sloc ? (idLokasi.get(`${r.plantId}|${s.sloc}`) ?? null) : null,
          };
        });
      }
      case 'customers':
      case 'suppliers': {
        const kode = rows.map((r) => String(r.code));
        const nama = await (entitas === 'customers' ? this.customer(kode) : this.supplier(kode));
        return rows.map((r) => {
          const k = String(r.code);
          return { ...r, name: nama.has(k) ? (nama.get(k) ?? k) : BELUM_ADA };
        });
      }
      case 'customer-parts': {
        const [pasangan, kunci] = await Promise.all([
          this.baca(
            'SELECT CHR_CUS_NO AS customer, CHR_PART_NO AS nomor, CHR_CUS_PART_NO AS milik ' +
              'FROM TM_SHIPPING_PARTS',
          ),
          this.db
            .select({ id: customerParts.id, customer: customers.code, nomor: parts.partNumber })
            .from(customerParts)
            .innerJoin(customers, eq(customers.id, customerParts.customerId))
            .innerJoin(parts, eq(parts.id, customerParts.partId)),
        ]);
        const ada = new Set(
          pasangan.map((p) => `${teks(p.customer)}|${nomorPart(p.nomor)}|${teks(p.milik)}`),
        );
        const perId = new Map(kunci.map((k) => [k.id, `${k.customer}|${k.nomor}`]));
        return rows.map((r) => ({
          ...r,
          customerPartNumber: ada.has(`${perId.get(Number(r.id))}|${teks(r.customerPartNumber)}`)
            ? r.customerPartNumber
            : BELUM_ADA,
        }));
      }
    }
  }

  /**
   * Beda staging dengan salinan lokal — syarat peralihan adalah nol. Bisa
   * dipanggil selagi saklarnya mati, karena gunanya justru sebelum dinyalakan.
   */
  async selisih(): Promise<SelisihMaster[]> {
    const sumber: [EntitasSap, Baris[], (r: Baris) => string][] = [
      ['parts', await this.db.select().from(parts), (r) => `${r.plantId}/${r.partNumber}`],
      ['customers', await this.db.select().from(customers), (r) => String(r.code)],
      ['suppliers', await this.db.select().from(suppliers), (r) => String(r.code)],
      [
        'customer-parts',
        await this.db.select().from(customerParts),
        (r) => `${r.customerPartNumber} (part ${r.partId})`,
      ],
    ];
    const hasil: SelisihMaster[] = [];
    for (const [entitas, lokal, kunci] of sumber) {
      const dibaca = await this.lengkapi(entitas, lokal);
      const s: SelisihMaster = {
        entitas,
        total: lokal.length,
        belumAda: 0,
        berbeda: {},
        contohBelumAda: [],
        contohBerbeda: [],
      };
      dibaca.forEach((r, i) => {
        const l = lokal[i]!;
        if (KOLOM_SAP[entitas].some((k) => r[k] === BELUM_ADA)) {
          s.belumAda++;
          if (s.contohBelumAda.length < CONTOH) s.contohBelumAda.push(kunci(l));
          return;
        }
        for (const kolom of KOLOM_SAP[entitas]) {
          if (String(r[kolom] ?? '') === String(l[kolom] ?? '')) continue;
          s.berbeda[kolom] = (s.berbeda[kolom] ?? 0) + 1;
          if (s.contohBerbeda.length < CONTOH) {
            s.contohBerbeda.push({ kunci: kunci(l), kolom, staging: r[kolom], lokal: l[kolom] });
          }
        }
      });
      hasil.push(s);
    }
    return hasil;
  }

  private async namaPerKode(
    tabel: string,
    kolomKode: string,
    kolomNama: string,
    kode: readonly string[],
  ): Promise<Map<string, string | null>> {
    const rows = await this.baca(
      `SELECT ${kolomKode} AS kode, ${kolomNama} AS nama FROM ${tabel}`,
      `LTRIM(RTRIM(${kolomKode}))`,
      [...new Set(kode)],
    );
    return new Map(rows.map((r) => [teks(r.kode) ?? '', teks(r.nama)]));
  }

  /** SELECT ke staging, disaring per nilai bila daftarnya pendek. */
  private async baca(perintah: string, kolom?: string, nilai?: readonly string[]): Promise<Baris[]> {
    const params: Record<string, unknown> = {};
    let saring = '';
    if (kolom && nilai && nilai.length <= MAKS_PARAMETER) {
      nilai.forEach((v, i) => (params[`k${i}`] = v));
      saring = ` WHERE ${kolom} IN (${nilai.map((_, i) => `@k${i}`).join(', ') || 'NULL'})`;
    }
    try {
      return await this.staging.query<Baris>(perintah + saring, params);
    } catch (err) {
      this.logger.error(
        `baca master dari staging gagal: ${err instanceof Error ? err.message : String(err)}`,
      );
      throw new ServiceUnavailableException(
        'Master SAP tidak bisa dibaca karena staging tidak terjangkau. Coba lagi, atau hubungi IT.',
      );
    }
  }
}

function kelompok(rows: readonly Baris[], kunci: (r: Baris) => string): Map<string, Baris[]> {
  const peta = new Map<string, Baris[]>();
  for (const r of rows) {
    const k = kunci(r);
    const daftar = peta.get(k);
    if (daftar) daftar.push(r);
    else peta.set(k, [r]);
  }
  return peta;
}
