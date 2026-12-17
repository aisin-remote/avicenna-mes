import {
  Injectable,
  NotFoundException,
  ConflictException,
  BadRequestException,
} from '@nestjs/common';
import { and, or, like, eq, asc, desc, count, inArray, sql, type Database } from '@avicenna/db';
import { getMasterTable, lines, locations, partProcesses, parts, toolings } from '@avicenna/db';
import { sebabGalatDb } from '@avicenna/db';
import {
  getEntityDef,
  GRUP_PROSES_TERKUNCI,
  buildCreateSchema,
  buildUpdateSchema,
  filterFields,
  tafsirNilaiFilter,
  type MasterEntity,
  type ProcessType,
} from '@avicenna/contracts';
import {
  kelasHasilSap,
  periksaHasilProduksi,
  periksaTransferSloc,
  productionVersionKartu,
  prosesDariWorkCenter,
} from '@avicenna/domain';
import { InjectDb } from '../db/db.module';
import { ProcessTypeService } from './process-type.service';
import { validationError } from '../common/validation-error';
import { MasterSapService } from '../staging/master-sap.service';
import { KOLOM_SAP, entitasSap, susunDaftar } from '../staging/master-sap';
import { kolomStagingDiubah } from './kolom-staging';

export interface ListParams {
  page: number;
  perPage: number;
  q?: string;
  sort?: string;
  dir?: 'asc' | 'desc';
  /**
   * Penyaring per kolom, kunci = nama kolom di definisi master.
   *
   * Nilainya apa adanya dari URL; yang menafsirkan dan menolak nama kolom
   * asing adalah service, bukan pemanggilnya.
   */
  filters?: Record<string, string>;
}

/**
 * CRUD untuk seluruh entitas master.
 *
 * Satu layanan menangani sembilan entitas, dituntun definisi di
 * @avicenna/contracts. Menambah entitas master baru cukup menambah satu entri
 * di registry dan satu baris pemetaan tabel — tanpa menulis service, controller,
 * maupun halaman baru.
 */
@Injectable()
export class MasterService {
  constructor(
    @InjectDb() private readonly db: Database,
    private readonly processTypes: ProcessTypeService,
    private readonly masterSap: MasterSapService,
  ) {}

  /** Kolom SAP dibaca langsung dari staging bila saklarnya menyala; selain itu baris apa adanya. */
  private async dariSumber<T extends Record<string, unknown>>(
    entity: MasterEntity,
    rows: T[],
  ): Promise<T[]> {
    return entitasSap(entity) && this.masterSap.aktif
      ? this.masterSap.lengkapi(entity, rows)
      : rows;
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private table(entity: MasterEntity): any {
    return getMasterTable(entity);
  }

  /** Kolom yang boleh dipakai mengurutkan — mencegah nama kolom sembarang masuk query. */
  private sortColumn(entity: MasterEntity, sort?: string) {
    const def = getEntityDef(entity);
    const table = this.table(entity);
    const allowed = new Set([...def.fields.map((f) => f.name), 'id']);
    const name = sort && allowed.has(sort) ? sort : def.defaultSort;
    return table[name] ?? table.id;
  }

  private searchCondition(entity: MasterEntity, q?: string) {
    if (!q) return undefined;
    const def = getEntityDef(entity);
    const table = this.table(entity);
    const term = `%${q}%`;
    const parts = def.searchFields
      .map((f) => table[f])
      .filter(Boolean)
      .map((col) => like(col, term));
    return parts.length > 0 ? or(...parts) : undefined;
  }

  /**
   * Syarat penyaring per kolom.
   *
   * Hanya kolom yang `filterFields` akui — sama disiplinnya dengan
   * `sortColumn`: nama kolom dari URL tidak boleh langsung menyentuh query.
   * Nilai yang tidak masuk akal dibuang, bukan dijadikan syarat yang pasti
   * tidak cocok, supaya URL karangan tidak menghasilkan tabel kosong yang
   * tampak seperti datanya hilang.
   */
  private filterConditions(entity: MasterEntity, filters?: Record<string, string>) {
    if (!filters) return [];
    const def = getEntityDef(entity);
    const table = this.table(entity);
    const boleh = new Map(filterFields(def).map((f) => [f.name, f]));

    const syarat = [];
    for (const [nama, mentah] of Object.entries(filters)) {
      const field = boleh.get(nama);
      if (!field) continue;
      const kolom = table[nama];
      if (!kolom) continue;
      const nilai = tafsirNilaiFilter(field, mentah);
      if (nilai === undefined) continue;
      syarat.push(eq(kolom, nilai));
    }
    return syarat;
  }

  async list(entity: MasterEntity, params: ListParams) {
    if (entitasSap(entity) && this.masterSap.aktif) return this.listDariStaging(entity, params);
    const table = this.table(entity);
    /*
     * Pencarian dan penyaring digabung dengan AND: mengetik di kotak cari
     * MENYEMPITKAN hasil yang sudah disaring, bukan menggantinya. Dipakai juga
     * untuk menghitung total supaya nomor halaman cocok dengan isinya.
     */
    const where = and(
      this.searchCondition(entity, params.q),
      ...this.filterConditions(entity, params.filters),
    );
    const order = params.dir === 'desc' ? desc : asc;
    const offset = (params.page - 1) * params.perPage;

    const [rows, totalRows] = await Promise.all([
      this.db
        .select()
        .from(table)
        .where(where)
        .orderBy(order(this.sortColumn(entity, params.sort)))
        .limit(params.perPage)
        .offset(offset),
      this.db.select({ value: count() }).from(table).where(where),
    ]);

    const total = totalRows[0]?.value ?? 0;
    return {
      data: rows,
      meta: {
        page: params.page,
        perPage: params.perPage,
        total,
        totalPages: Math.max(1, Math.ceil(total / params.perPage)),
      },
    };
  }

  /**
   * Daftar saat master SAP dibaca langsung dari staging.
   *
   * Mencari, menyaring, dan mengurutkan dikerjakan SESUDAH digabung, karena
   * nama dan back number tidak boleh lagi dibaca dari salinan lokal.
   */
  private async listDariStaging(entity: MasterEntity & keyof typeof KOLOM_SAP, params: ListParams) {
    const def = getEntityDef(entity);
    const sap: readonly string[] = KOLOM_SAP[entity];
    const filters = Object.entries(params.filters ?? {});
    const lokal = Object.fromEntries(filters.filter(([k]) => !sap.includes(k)));
    const sama: Record<string, unknown> = {};
    for (const f of filterFields(def).filter((x) => sap.includes(x.name))) {
      const mentah = params.filters?.[f.name];
      const nilai = mentah === undefined ? undefined : tafsirNilaiFilter(f, mentah);
      if (nilai !== undefined) sama[f.name] = nilai;
    }
    const rows: Record<string, unknown>[] = await this.db
      .select()
      .from(this.table(entity))
      .where(and(...this.filterConditions(entity, lokal)));
    const boleh = [...def.fields.map((f) => f.name), 'id'];
    // Part yang hanya ada di staging tidak punya pabrik, line, atau status, jadi
    // tidak mungkin cocok begitu salah satu kolom milik Avicenna disaring.
    const [lengkap, belumTerdaftar] = await Promise.all([
      this.masterSap.lengkapi(entity, rows),
      entity === 'parts' && Object.keys(lokal).length === 0
        ? this.masterSap.partBelumTerdaftar()
        : [],
    ]);
    const { data, total } = susunDaftar<Record<string, unknown>>([...lengkap, ...belumTerdaftar], {
      q: params.q,
      kolomCari: def.searchFields,
      sama,
      urut: params.sort && boleh.includes(params.sort) ? params.sort : def.defaultSort,
      dir: params.dir,
      page: params.page,
      perPage: params.perPage,
    });
    return {
      data,
      meta: {
        page: params.page,
        perPage: params.perPage,
        total,
        totalPages: Math.max(1, Math.ceil(total / params.perPage)),
      },
    };
  }

  async findOne(entity: MasterEntity, id: number) {
    const [row] = await this.dariSumber(entity, [await this.barisLokal(entity, id)]);
    return row!;
  }

  private async barisLokal(entity: MasterEntity, id: number): Promise<Record<string, unknown>> {
    const table = this.table(entity);
    const rows = await this.db.select().from(table).where(eq(table.id, id)).limit(1);
    const row = rows[0];
    if (!row) {
      throw new NotFoundException(
        `${getEntityDef(entity).singular} dengan id ${id} tidak ditemukan`,
      );
    }
    return row;
  }

  /**
   * Daftar ringkas untuk mengisi pilihan dropdown pada kolom bertipe referensi.
   *
   * Hanya mengembalikan id dan label, dan hanya baris aktif — supaya data yang
   * sudah dinonaktifkan tidak bisa dipilih lagi pada entri baru, sementara data
   * lama yang sudah terlanjur memakainya tetap utuh.
   */
  async options(entity: MasterEntity) {
    const table = this.table(entity);
    const def = getEntityDef(entity);
    const hasActive = def.fields.some((f) => f.name === 'isActive');

    const rows = await this.db
      .select()
      .from(table)
      .where(hasActive ? eq(table.isActive, true) : undefined)
      .orderBy(asc(this.sortColumn(entity)))
      // Dulu 500: part sudah lebih dari 2.000 (BODY + UNIT), dan part di luar
      // 500 pertama tidak bisa dipilih sama sekali di formulir mana pun.
      .limit(10000);

    return (await this.dariSumber(entity, rows as Record<string, unknown>[])).map((r) => ({
      value: Number(r.id),
      label: labelOf(r),
      // Label ringkas untuk sel tabel. Label panjang membantu saat memilih di
      // dropdown, tapi merusak lebar kolom kalau dipakai di daftar.
      short: shortLabelOf(r),
      /*
       * Pabrik pemilik baris, bila entitasnya per pabrik.
       *
       * Lokasi, lini, dan part ada satu salinan per pabrik: WP01 milik UNIT dan
       * WP01 milik BODY adalah dua baris berbeda dengan label yang sama persis.
       * Formulir memakai ini untuk hanya menawarkan milik pabrik yang sedang
       * dipilih — tanpa itu dropdown menampilkan "WP01" dua kali, dan yang
       * terpilih bisa milik pabrik lain tanpa ada yang tahu.
       */
      plantId: r.plantId == null ? null : Number(r.plantId),
    }));
  }

  /**
   * Menolak referensi lintas pabrik.
   *
   * Lini UNIT yang SLOC-nya menunjuk WP01 milik BODY akan lolos semua
   * pemeriksaan lain: foreign key-nya sah, labelnya sama, formulir menyimpan
   * tanpa keluhan. Baru ketahuan saat stok UNIT muncul di laporan BODY.
   * Diperiksa di sini, bukan hanya disaring di formulir, karena impor Excel
   * dan pemanggil API lain melewati formulir.
   */
  private async pastikanSatuPabrik(
    entity: MasterEntity,
    values: Record<string, unknown>,
    barisLama?: Record<string, unknown>,
  ) {
    const def = getEntityDef(entity);
    if (!def.fields.some((f) => f.name === 'plantId')) return;

    const plantId = values.plantId ?? barisLama?.plantId;
    if (plantId == null) return;

    const details: Array<{ field: string; message: string }> = [];
    for (const field of def.fields) {
      if (field.kind !== 'reference' || !field.refEntity) continue;
      const id = values[field.name];
      if (id == null) continue;

      const refDef = getEntityDef(field.refEntity);
      if (!refDef.fields.some((f) => f.name === 'plantId')) continue;

      const refTable = this.table(field.refEntity);
      const rows = await this.db
        .select({ plantId: refTable.plantId })
        .from(refTable)
        .where(eq(refTable.id, Number(id)))
        .limit(1);
      const ref = rows[0];
      if (ref && Number(ref.plantId) !== Number(plantId)) {
        details.push({
          field: field.name,
          message: `${refDef.singular} ini milik pabrik lain. Pilih ${refDef.singular.toLowerCase()} dari pabrik yang sama.`,
        });
      }
    }

    if (details.length > 0) {
      throw new BadRequestException({
        statusCode: 400,
        error: 'ValidationError',
        message: 'Data yang dikirim tidak valid',
        details,
      });
    }
  }

  /**
   * Aturan khusus master Rute Proses yang tidak bisa dinyatakan registry.
   *
   * Registry hanya tahu bentuk kolom; yang di bawah ini soal HUBUNGAN antar
   * kolom. Dibiarkan lolos, akibatnya baru muncul di layar operator sebagai
   * scan yang ditolak — dan pernah begitu: SLOC Transfer diisi sama dengan
   * SLOC Keluar, lalu seluruh scan casting berhenti tanpa ada yang tahu kolom
   * mana yang salah.
   */
  /**
   * SLOC tujuan sebuah baris master. Rute per part tidak menyimpannya sendiri:
   * SLOC tujuan milik part-nya, sama di work center mana pun.
   */
  private async slocKeluar(
    entity: MasterEntity,
    nilai: (nama: string) => unknown,
  ): Promise<number | null> {
    if (entity !== 'part-processes') {
      return (nilai('outputLocationId') as number | null | undefined) ?? null;
    }
    const partId = nilai('partId');
    if (!partId) return null;
    const [part] = await this.db
      .select({ tujuan: parts.outputLocationId })
      .from(parts)
      .where(eq(parts.id, Number(partId)))
      .limit(1);
    return part?.tujuan ?? null;
  }

  /**
   * SLOC tujuan part dipakai semua rutenya, jadi menggantinya diperiksa terhadap
   * setiap rute aktif dengan aturan yang sama seperti saat rute disunting.
   * Tanpa ini, satu suntingan di master Part bisa membuat seluruh scan sebuah
   * work center ditolak.
   */
  private async pastikanSlocTujuanPart(
    entity: MasterEntity,
    values: Record<string, unknown>,
    barisLama?: Record<string, unknown>,
  ) {
    if (entity !== 'parts' || !barisLama || values.outputLocationId === undefined) return;

    const tujuanId = (values.outputLocationId as number | null) ?? null;
    const rute = await this.db
      .select({
        lineCode: lines.code,
        processType: partProcesses.processType,
        transferLocationId: partProcesses.transferLocationId,
        sapProductionEnabled: partProcesses.sapProductionEnabled,
      })
      .from(partProcesses)
      .leftJoin(lines, eq(partProcesses.lineId, lines.id))
      .where(and(eq(partProcesses.partId, Number(barisLama.id)), eq(partProcesses.isActive, true)));
    if (rute.length === 0) return;

    const [tujuan] = tujuanId
      ? await this.db
          .select({ code: locations.code, kind: locations.kind })
          .from(locations)
          .where(eq(locations.id, tujuanId))
          .limit(1)
      : [];
    const katalog = await this.processTypes.katalog();

    const pesan: string[] = [];
    for (const r of rute) {
      const wc = r.lineCode ?? r.processType;
      if (tujuanId !== null && r.transferLocationId === tujuanId) {
        pesan.push(
          `${wc}: SLOC Transfer rute sama dengan SLOC Tujuan ini — kosongkan transfernya dulu.`,
        );
      }
      if (tujuanId === null && (r.sapProductionEnabled || r.transferLocationId !== null)) {
        pesan.push(`${wc}: rute ini push produksi atau transfer, jadi SLOC Tujuan wajib diisi.`);
      }
      if (tujuan) {
        const keputusan = periksaHasilProduksi({
          jenis: katalog.cari(r.processType),
          slocKind: tujuan.kind,
          slocCode: tujuan.code,
        });
        if (!keputusan.kirim && !keputusan.sengaja && keputusan.alasan) {
          pesan.push(`${wc}: ${keputusan.alasan}`);
        }
      }
    }

    if (pesan.length > 0) {
      throw new BadRequestException({
        statusCode: 400,
        error: 'ValidationError',
        message: 'Data yang dikirim tidak valid',
        details: pesan.map((message) => ({ field: 'outputLocationId', message })),
      });
    }
  }

  private async pastikanRuteProsesWajar(
    entity: MasterEntity,
    values: Record<string, unknown>,
    barisLama?: Record<string, unknown>,
  ) {
    if (entity !== 'route-processes' && entity !== 'part-processes') return;

    const nilai = <T>(nama: string): T | null | undefined =>
      (values[nama] !== undefined ? values[nama] : barisLama?.[nama]) as T | null | undefined;

    const keluar = await this.slocKeluar(entity, nilai);
    const transfer = nilai<number>('transferLocationId') ?? null;
    const pushProduksi = Boolean(nilai<boolean>('sapProductionEnabled'));
    const pushTransfer = Boolean(nilai<boolean>('sapTransferEnabled'));
    const rutePart = entity === 'part-processes';

    const details: Array<{ field: string; message: string }> = [];

    if (transfer !== null && transfer === keluar) {
      details.push({
        field: 'transferLocationId',
        message:
          'SLOC Transfer sama dengan SLOC Keluar. Pindah ke gudang yang sama bukan perpindahan — ' +
          'kosongkan kolom ini bila hasil scan tidak dipindah lagi.',
      });
    }
    if (pushTransfer && transfer === null) {
      details.push({
        field: 'transferLocationId',
        message: 'Push transfer ke SAP aktif, jadi SLOC Transfer wajib diisi.',
      });
    }
    if ((pushProduksi || transfer !== null) && keluar === null) {
      details.push(
        rutePart
          ? {
              field: 'partId',
              message:
                'SLOC Tujuan part ini masih kosong, padahal push produksi aktif atau ada SLOC ' +
                'Transfer — isi dulu di master Part.',
            }
          : {
              field: 'outputLocationId',
              message: 'SLOC Keluar wajib diisi bila push produksi aktif atau ada SLOC Transfer.',
            },
      );
    }

    if (details.length > 0) {
      throw new BadRequestException({
        statusCode: 400,
        error: 'ValidationError',
        message: 'Data yang dikirim tidak valid',
        details,
      });
    }
  }

  /** Tooling dan part anggotanya wajib berasal dari pabrik yang sama. */
  private async pastikanAnggotaTooling(
    entity: MasterEntity,
    values: Record<string, unknown>,
    barisLama?: Record<string, unknown>,
  ) {
    if (entity !== 'tooling-parts') return;

    const toolingId = Number(values.toolingId ?? barisLama?.toolingId);
    const partId = Number(values.partId ?? barisLama?.partId);
    const plantId = Number(values.plantId ?? barisLama?.plantId);
    const [[tooling], [part]] = await Promise.all([
      this.db
        .select({ plantId: toolings.plantId, code: toolings.code, active: toolings.isActive })
        .from(toolings)
        .where(eq(toolings.id, toolingId))
        .limit(1),
      this.db
        .select({ plantId: parts.plantId, partNumber: parts.partNumber, active: parts.isActive })
        .from(parts)
        .where(eq(parts.id, partId))
        .limit(1),
    ]);

    const details: Array<{ field: string; message: string }> = [];
    if (!tooling?.active) {
      details.push({ field: 'toolingId', message: 'Tooling tidak ditemukan atau sudah nonaktif.' });
    }
    if (!part?.active) {
      details.push({ field: 'partId', message: 'Part tidak ditemukan atau sudah nonaktif.' });
    }
    if (tooling && part && tooling.plantId !== part.plantId) {
      details.push({
        field: 'partId',
        message: `Part ${part.partNumber} bukan milik pabrik tooling ${tooling.code}.`,
      });
    }
    if (tooling && tooling.plantId !== plantId) {
      details.push({
        field: 'plantId',
        message: `Pabrik tidak sama dengan pabrik tooling ${tooling.code}.`,
      });
    }
    if (details.length > 0) {
      throw new BadRequestException({
        statusCode: 400,
        error: 'ValidationError',
        message: 'Data yang dikirim tidak valid',
        details,
      });
    }
  }

  /**
   * Aturan SLOC yang diturunkan dari Blueprint SAP PP AIIA.
   *
   * ── Kenapa di sini, bukan di pengumpul outbox ───────────────────────────────
   *
   * Karena yang salah adalah KONFIGURASINYA, bukan dokumennya. Hasil scan yang
   * mendarat di SLOC keliru sudah tercatat di buku besar sebelum dokumen SAP
   * dibuat; menahan dokumennya tidak memindahkan stok yang sudah salah, hanya
   * menambah baris HELD yang tidak akan pernah bisa dilepas. Yang menolong
   * justru menolak konfigurasinya lebih dulu, dengan menyebut kolom mana yang
   * salah dan apa yang blueprint tetapkan.
   *
   * Diperiksa HANYA bila kolom yang relevan memang sedang diubah. Menjadikannya
   * syarat setiap penyimpanan berarti mengganti nama lini pun ditolak selama
   * SLOC-nya masih warisan yang salah — dan orang yang sedang memperbaiki hal
   * lain pukul dua pagi tidak punya cara maju.
   */
  private async pastikanSlocSesuaiBlueprint(
    entity: MasterEntity,
    values: Record<string, unknown>,
    barisLama?: Record<string, unknown>,
  ) {
    if (entity !== 'lines' && entity !== 'route-processes' && entity !== 'part-processes') return;

    const nilai = <T>(nama: string): T | null | undefined =>
      (values[nama] !== undefined ? values[nama] : barisLama?.[nama]) as T | null | undefined;

    const proses = nilai<ProcessType>('processType');
    if (!proses) return;
    const jenis = (await this.processTypes.katalog()).cari(proses);

    const menyentuhKeluar = values.outputLocationId !== undefined || barisLama === undefined;
    const menyentuhSap =
      values.sapProductionEnabled !== undefined ||
      values.sapTransferEnabled !== undefined ||
      values.transferLocationId !== undefined;
    if (!menyentuhKeluar && !menyentuhSap) return;

    const keluarId = await this.slocKeluar(entity, nilai);
    const transferId = nilai<number>('transferLocationId') ?? null;
    const idLokasi = [keluarId, transferId].filter((v): v is number => typeof v === 'number');
    const barisLokasi = idLokasi.length
      ? await this.db
          .select({ id: locations.id, code: locations.code, kind: locations.kind })
          .from(locations)
          .where(inArray(locations.id, idLokasi))
      : [];
    const petaLokasi = new Map(barisLokasi.map((l) => [l.id, l]));
    const keluar = keluarId ? petaLokasi.get(keluarId) : null;
    const transfer = transferId ? petaLokasi.get(transferId) : null;

    const details: Array<{ field: string; message: string }> = [];

    /*
     * SLOC keluar vs kelas hasil langkah ini.
     *
     * Yang ditolak hanya PERTENTANGAN — SFG yang keluar ke gudang barang jadi,
     * atau sebaliknya. Proses yang memang tidak punya padanan di SAP (Melting)
     * dilewati: SLOC-nya bebas, sebab tidak ada dokumen SAP yang dibuat.
     */
    if (keluar && menyentuhKeluar) {
      const keputusan = periksaHasilProduksi({
        jenis,
        slocKind: keluar.kind,
        slocCode: keluar.code,
      });
      if (!keputusan.kirim && !keputusan.sengaja && keputusan.alasan) {
        details.push({
          field: entity === 'part-processes' ? 'partId' : 'outputLocationId',
          message:
            entity === 'part-processes'
              ? `SLOC Tujuan part tidak cocok dengan proses work center ini: ${keputusan.alasan}`
              : keputusan.alasan,
        });
      }
    }

    if (entity === 'route-processes' || entity === 'part-processes') {
      const pushProduksi = Boolean(nilai<boolean>('sapProductionEnabled'));
      const pushTransfer = Boolean(nilai<boolean>('sapTransferEnabled'));

      // Proses tanpa padanan material di SAP tidak bisa punya izin push.
      if (pushProduksi && kelasHasilSap(jenis?.sapClass ?? 'NONE') === null) {
        const keputusan = periksaHasilProduksi({ jenis, slocKind: keluar?.kind ?? null });
        details.push({
          field: 'sapProductionEnabled',
          message: `Push hasil produksi tidak bisa diaktifkan: ${keputusan.alasan ?? ''}`.trim(),
        });
      }

      /*
       * Transfer SLOC: blueprint PP hanya mengenal WH -> WP (PP-PE-01).
       * Sisanya akan ditolak SAP atau diterima lalu menggandakan perpindahan,
       * jadi izinnya ditolak di sini — bukan dibiarkan sampai dokumennya
       * menumpuk sebagai REJECTED yang tidak ada yang bisa memperbaiki.
       */
      if (pushTransfer && keluar && transfer) {
        const keputusan = periksaTransferSloc({
          dariKind: keluar.kind,
          keKind: transfer.kind,
          dariCode: keluar.code,
          keCode: transfer.code,
        });
        if (!keputusan.kirim && keputusan.alasan) {
          details.push({
            field: 'sapTransferEnabled',
            message: `Push transfer ke SAP tidak bisa diaktifkan: ${keputusan.alasan}`,
          });
        }
      }
    }

    if (details.length > 0) {
      throw new BadRequestException({
        statusCode: 400,
        error: 'ValidationError',
        message: 'Data yang dikirim tidak valid',
        details,
      });
    }
  }

  /**
   * Production Version kartu kanban — diwarisi dari part, dan WAJIB.
   *
   * Blueprint PP AIIA (PP-MD-05) menjadikannya syarat pembuatan kanban:
   * versinya dipastikan tersedia dan valid lebih dulu, baru kartunya dibuat.
   * Lihat productionVersionKartu() di @avicenna/domain untuk aturannya.
   *
   * Diisi di SINI, bukan dibiarkan kosong lalu diperiksa belakangan: kartu yang
   * terlanjur lahir tanpa versi tidak akan pernah bisa dinyatakan dibuat
   * terhadap versi yang mana, dan satu-satunya jalan keluarnya menebak.
   */
  private async pastikanProductionVersion(
    entity: MasterEntity,
    values: Record<string, unknown>,
    barisLama?: Record<string, unknown>,
  ) {
    if (entity !== 'kanbans') return;

    const nilai = <T>(nama: string): T | null | undefined =>
      (values[nama] !== undefined ? values[nama] : barisLama?.[nama]) as T | null | undefined;

    const partId = nilai<number>('partId');
    const owner = (nilai<string>('owner') ?? 'INTERNAL') as 'INTERNAL' | 'CUSTOMER';
    if (!partId) return;

    const [part] = await this.db
      .select({ versi: parts.productionVersion, partNumber: parts.partNumber })
      .from(parts)
      .where(eq(parts.id, Number(partId)))
      .limit(1);

    const hasil = productionVersionKartu({
      owner,
      versiKartu: nilai<string>('productionVersion'),
      versiPart: part?.versi,
    });

    if (hasil.masalah) {
      throw new BadRequestException({
        statusCode: 400,
        error: 'ValidationError',
        message: 'Data yang dikirim tidak valid',
        details: [
          {
            field: 'productionVersion',
            message: `${hasil.masalah} (part ${part?.partNumber ?? partId})`,
          },
        ],
      });
    }
    // Warisannya ditulis ke baris, bukan dihitung ulang tiap dibaca.
    values.productionVersion = hasil.versi;
  }

  /**
   * Mengisi jenis proses rute yang dikosongkan, dari work center dan tujuannya.
   *
   * Proses yang diisi tangan tidak ditimpa: scan masih mencocokkan proses line
   * dengan proses di rute, jadi menghitung ulang saat menyunting kolom lain bisa
   * membuat scan yang tadinya lolos menjadi ditolak.
   *
   * Publik karena unggah Excel memakainya juga. Kolomnya NOT NULL, dan tanpa ini
   * satu sel kosong membatalkan seluruh berkas dengan galat database.
   */
  async lengkapiProsesRute(
    entity: MasterEntity,
    values: Record<string, unknown>,
    barisLama?: Record<string, unknown>,
  ): Promise<string | null> {
    if (entity !== 'part-processes' || values.processType) return null;
    if (barisLama && values.processType === undefined) return null;

    const nilai = (nama: string) =>
      (values[nama] !== undefined ? values[nama] : barisLama?.[nama]) as number | null | undefined;

    const lineId = nilai('lineId');
    if (!lineId) return 'Proses wajib diisi bila Work Center kosong.';

    const [line] = await this.db
      .select({ processType: lines.processType })
      .from(lines)
      .where(eq(lines.id, Number(lineId)))
      .limit(1);
    if (!line) return 'Work Center yang dipilih tidak ditemukan.';

    const tujuanId = await this.slocKeluar(entity, nilai);
    const [tujuan] = tujuanId
      ? await this.db
          .select({ kind: locations.kind })
          .from(locations)
          .where(eq(locations.id, Number(tujuanId)))
          .limit(1)
      : [];

    values.processType = prosesDariWorkCenter(
      await this.processTypes.katalog(),
      line.processType,
      tujuan?.kind,
    );
    return null;
  }

  /** Part hanya punya satu kartu, jadi hanya satu work center yang bisa tercetak. */
  private async pastikanSatuUtama(
    entity: MasterEntity,
    values: Record<string, unknown>,
    barisLama?: Record<string, unknown>,
  ) {
    if (entity !== 'part-processes' || values.isPrimary !== true) return;

    const partId = values.partId ?? barisLama?.partId;
    if (partId == null) return;
    const [lain] = await this.db
      .select({ id: partProcesses.id, lineCode: lines.code, seqNo: partProcesses.seqNo })
      .from(partProcesses)
      .leftJoin(lines, eq(partProcesses.lineId, lines.id))
      .where(and(eq(partProcesses.partId, Number(partId)), eq(partProcesses.isPrimary, true)))
      .limit(1);
    if (!lain || lain.id === barisLama?.id) return;

    throw new BadRequestException({
      statusCode: 400,
      error: 'ValidationError',
      message: 'Data yang dikirim tidak valid',
      details: [
        {
          field: 'isPrimary',
          message:
            `Part ini sudah punya work center utama (${lain.lineCode ?? `sequence ${lain.seqNo}`}). ` +
            'Lepaskan tanda Utama di baris itu dulu.',
        },
      ],
    });
  }

  /** Dipanggil formulir: kegagalan menjadi galat di kolom Proses. */
  private async pastikanProsesRute(
    entity: MasterEntity,
    values: Record<string, unknown>,
    barisLama?: Record<string, unknown>,
  ) {
    const galat = await this.lengkapiProsesRute(entity, values, barisLama);
    if (!galat) return;
    throw new BadRequestException({
      statusCode: 400,
      error: 'ValidationError',
      message: 'Data yang dikirim tidak valid',
      details: [{ field: 'processType', message: galat }],
    });
  }

  /*
   * Katalog di memori dikosongkan begitu masternya berubah.
   *
   * Dipanggil dari SETIAP jalur tulis, bukan hanya dari create: menonaktifkan
   * sebuah jenis proses lewat setActive juga mengubah daftar yang dilihat
   * formulir dan matriks. Yang lupa dipanggil akan membuat perubahan terlihat
   * "nanti saja", dan orang akan menyuntingnya dua kali.
   */
  private segarkanKatalog(entity: MasterEntity): void {
    // Grup ikut dimuat katalog jenis proses (labelGrup, grupDaftar).
    if (entity === 'process-types' || entity === 'process-groups') this.processTypes.segarkan();
  }

  /**
   * Grup proses: bentuk kodenya, dan grup yang dikunci kode.
   *
   * RECEIVING dan DELIVERY punya perilaku di kode (lewat dandori, landing
   * /delivery-scan), jadi kodenya tidak boleh diganti dan barisnya tidak boleh
   * dinonaktifkan atau dihapus. Labelnya tetap bebas.
   */
  private pastikanGrupProses(
    entity: MasterEntity,
    values: Record<string, unknown>,
    barisLama?: Record<string, unknown>,
  ) {
    if (entity !== 'process-groups') return;
    const terkunci = barisLama ? grupTerkunci(barisLama.code) : false;
    const pesan: { field: string; message: string }[] = [];

    if (values.code !== undefined && values.code !== null) {
      const kode = String(values.code).trim().toUpperCase();
      values.code = kode;
      if (!/^[A-Z][A-Z0-9_]{1,31}$/.test(kode)) {
        pesan.push({
          field: 'code',
          message: 'Kode grup: HURUF BESAR, angka, dan garis bawah, mis. PACKING_ELC.',
        });
      } else if (terkunci && kode !== barisLama?.code) {
        pesan.push({
          field: 'code',
          message: `Kode ${String(barisLama?.code)} dipakai langsung oleh program — tidak bisa diganti.`,
        });
      }
    }
    if (terkunci && values.isActive === false) {
      pesan.push({
        field: 'isActive',
        message: `Grup ${String(barisLama?.code)} dipakai langsung oleh program — tidak bisa dinonaktifkan.`,
      });
    }

    if (pesan.length > 0) {
      throw new BadRequestException({
        statusCode: 400,
        error: 'ValidationError',
        message: 'Data yang dikirim tidak valid',
        details: pesan,
      });
    }
  }

  /**
   * Master yang barisnya dibuat tarik master staging tidak bisa ditambah
   * lewat layar atau Excel. Tarik master sendiri menulis langsung ke tabel,
   * tidak lewat service ini.
   */
  pastikanBolehTambah(entity: MasterEntity) {
    const def = getEntityDef(entity);
    if (def.dariStaging) {
      throw new BadRequestException(
        `${def.label} diisi dari SAP (staging) dan tidak bisa ditambah di Avicenna. ` +
          'Daftarkan di SAP, lalu jalankan tarik master.',
      );
    }
  }

  private pastikanKolomStagingTetap(
    entity: MasterEntity,
    values: Record<string, unknown>,
    barisLama: Record<string, unknown>,
  ) {
    const def = getEntityDef(entity);
    const diubah = kolomStagingDiubah(def, values, barisLama);
    if (diubah.length === 0) return;
    throw new BadRequestException({
      statusCode: 400,
      error: 'ValidationError',
      message: 'Kolom dari SAP tidak bisa diubah di Avicenna',
      details: diubah.map((field) => ({
        field,
        message: `${def.fields.find((f) => f.name === field)?.label ?? field} berasal dari SAP (staging) — ubah di SAP, lalu tarik master.`,
      })),
    });
  }

  async create(entity: MasterEntity, body: unknown) {
    this.pastikanBolehTambah(entity);
    const parsed = buildCreateSchema(entity).safeParse(body);
    if (!parsed.success) throw validationError(parsed.error);

    await this.pastikanSatuPabrik(entity, parsed.data as Record<string, unknown>);
    await this.pastikanAnggotaTooling(entity, parsed.data as Record<string, unknown>);
    await this.pastikanRuteProsesWajar(entity, parsed.data as Record<string, unknown>);
    // Proses harus sudah terisi: aturan blueprint di bawah membacanya.
    await this.pastikanProsesRute(entity, parsed.data as Record<string, unknown>);
    await this.pastikanSlocSesuaiBlueprint(entity, parsed.data as Record<string, unknown>);
    await this.pastikanProductionVersion(entity, parsed.data as Record<string, unknown>);
    await this.pastikanSatuUtama(entity, parsed.data as Record<string, unknown>);
    this.pastikanGrupProses(entity, parsed.data as Record<string, unknown>);

    const table = this.table(entity);
    try {
      const result = await this.db.insert(table).values(parsed.data).returning({ id: table.id });
      const insertId = Number(result[0]?.id);
      this.segarkanKatalog(entity);
      return this.findOne(entity, insertId);
    } catch (err) {
      throw translateDbError(err, entity);
    }
  }

  async update(entity: MasterEntity, id: number, body: unknown) {
    const parsed = buildUpdateSchema(entity).safeParse(body);
    if (!parsed.success) throw validationError(parsed.error);

    // Buang field yang tidak dikirim, supaya PATCH tidak mengosongkan kolom
    // yang memang tidak sedang diubah.
    const values = Object.fromEntries(
      Object.entries(parsed.data).filter(([, v]) => v !== undefined),
    );
    if (Object.keys(values).length === 0) return this.findOne(entity, id);

    const table = this.table(entity);
    const barisLama = await this.findOne(entity, id);
    this.pastikanKolomStagingTetap(entity, values, barisLama as Record<string, unknown>);
    await this.pastikanSatuPabrik(entity, values, barisLama as Record<string, unknown>);
    await this.pastikanAnggotaTooling(entity, values, barisLama as Record<string, unknown>);
    await this.pastikanRuteProsesWajar(entity, values, barisLama as Record<string, unknown>);
    await this.pastikanProsesRute(entity, values, barisLama as Record<string, unknown>);
    await this.pastikanSlocSesuaiBlueprint(entity, values, barisLama as Record<string, unknown>);
    await this.pastikanSlocTujuanPart(entity, values, barisLama as Record<string, unknown>);
    await this.pastikanProductionVersion(entity, values, barisLama as Record<string, unknown>);
    await this.pastikanSatuUtama(entity, values, barisLama as Record<string, unknown>);
    this.pastikanGrupProses(entity, values, barisLama as Record<string, unknown>);

    // Formulir mengirim baris utuh; isi staging tidak boleh tersimpan jadi salinan lokal.
    if (entitasSap(entity) && this.masterSap.aktif) {
      for (const k of KOLOM_SAP[entity]) delete values[k];
      if (Object.keys(values).length === 0) return barisLama;
    }

    try {
      await this.db.update(table).set(values).where(eq(table.id, id));
      this.segarkanKatalog(entity);
      return this.findOne(entity, id);
    } catch (err) {
      throw translateDbError(err, entity);
    }
  }

  async remove(entity: MasterEntity, id: number) {
    const table = this.table(entity);
    const baris = await this.barisLokal(entity, id);
    if (entity === 'process-groups' && grupTerkunci((baris as Record<string, unknown>).code)) {
      throw new BadRequestException(
        `Grup ${String((baris as Record<string, unknown>).code)} dipakai langsung oleh program — tidak bisa dihapus.`,
      );
    }

    try {
      await this.db.delete(table).where(eq(table.id, id));
      this.segarkanKatalog(entity);
      return { deleted: true, id };
    } catch (err) {
      throw translateDbError(err, entity);
    }
  }

  /** Menonaktifkan alih-alih menghapus — jalur aman untuk data yang sudah terpakai. */
  async setActive(entity: MasterEntity, id: number, isActive: boolean) {
    const def = getEntityDef(entity);
    if (!def.fields.some((f) => f.name === 'isActive')) {
      throw new BadRequestException(`${def.label} tidak punya status aktif`);
    }
    const table = this.table(entity);
    const baris = await this.barisLokal(entity, id);
    if (entity === 'process-groups') {
      this.pastikanGrupProses(entity, { isActive }, baris as Record<string, unknown>);
    }
    await this.db.update(table).set({ isActive }).where(eq(table.id, id));
    this.segarkanKatalog(entity);
    return this.findOne(entity, id);
  }
}

function grupTerkunci(kode: unknown): boolean {
  return (GRUP_PROSES_TERKUNCI as readonly string[]).includes(String(kode ?? ''));
}

/** Menebak kolom mana yang paling layak jadi label pilihan. */
/**
 * Label pilihan di dropdown.
 *
 * ── Back number ikut, dan itu bukan hiasan ──────────────────────────────────
 *
 * Master AIIA memuat ENAM part yang namanya sama persis "TCC ASSY", dan empat
 * lagi bernama "PAN SUB ASSY OIL NO.1". Tanpa back number, keenamnya tampil
 * sebagai baris yang hanya beda nomor part — dan orang yang memilih program
 * number harus mencocokkan digit satu per satu.
 *
 * Yang dipakai orang di lantai untuk mengenali part memang back number: CI11,
 * CI12, EI13. Salah pilih di sini membuat sebuah kode program menerjemahkan
 * barcode ke part yang keliru, dan seluruh hasil produksi di bawah kode itu
 * mendarat di part yang salah — tanpa satu pun galat, karena setiap scannya
 * sendiri terlihat wajar.
 */
function labelOf(row: Record<string, unknown>): string {
  const code = row.code ?? row.partNumber;
  const name = row.name;
  const back = row.backNumber;

  const kepala = back ? `${String(code)} (${String(back)})` : String(code ?? '');
  if (code && name) return `${kepala} — ${String(name)}`;
  return String(name ?? code ?? row.id);
}

/**
 * Versi pendek untuk sel tabel.
 *
 * Back number ikut di sini juga: kolom "Part" di daftar program number yang
 * hanya menampilkan nomor part membuat enam baris TCC terlihat nyaris sama,
 * dan kekeliruan pemetaan tidak terlihat saat daftarnya dibaca sekilas.
 */
function shortLabelOf(row: Record<string, unknown>): string {
  const code = row.code ?? row.partNumber;
  if (code && row.backNumber) return `${String(code)} (${String(row.backNumber)})`;
  return String(code ?? row.name ?? row.id);
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
/**
 * Menerjemahkan galat database menjadi pesan yang berarti bagi pengguna.
 *
 * Tanpa ini, menghapus pabrik yang masih punya line akan memunculkan
 * "ER_ROW_IS_REFERENCED_2" di layar operator — tidak memberi tahu apa pun
 * tentang apa yang harus dilakukan.
 */
function translateDbError(err: unknown, entity: MasterEntity): Error {
  const sebab = sebabGalatDb(err);
  const def = getEntityDef(entity);

  if (sebab === 'DUPLIKAT' && entity === 'part-processes') {
    return new ConflictException(
      'Part ini sudah terdaftar di work center tersebut. Ubah baris yang ada, atau pilih ' +
        'work center lain.',
    );
  }
  if (sebab === 'DUPLIKAT') {
    return new ConflictException(
      `${def.singular} dengan kode tersebut sudah ada. Gunakan kode lain.`,
    );
  }
  if (sebab === 'MASIH_DIRUJUK') {
    return new ConflictException(
      `${def.singular} ini masih dipakai data lain sehingga tidak bisa dihapus. Nonaktifkan saja agar riwayatnya tetap utuh.`,
    );
  }
  if (sebab === 'RUJUKAN_HILANG') {
    return new BadRequestException(
      `Referensi yang dipilih tidak ditemukan. Muat ulang halaman lalu coba lagi.`,
    );
  }
  return err as Error;
}
