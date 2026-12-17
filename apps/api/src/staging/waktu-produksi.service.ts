import { Injectable } from '@nestjs/common';
import { and, asc, desc, eq, gt, gte, inArray, isNotNull, isNull, lt, or, sql, type Database } from '@avicenna/db';
import {
  dandori,
  lines,
  lineStops,
  partProcesses,
  sapOutbox,
  scanEvents,
  toolingParts,
  toolings,
  workBreaks,
  workTimes,
} from '@avicenna/db';
import { CATATAN_DIAM } from '@avicenna/contracts';
import {
  bulatkanMenit,
  diamTanpaCatatan,
  istirahatNyata,
  menitPerPart,
  menitWajarBox,
  pcsPerShotMold,
  shiftProduktifPada,
  type JamIstirahat,
  type JamKerja,
  type Jendela,
  type LariLine,
  type PartJalan,
  type SelangDiam,
  type ShiftProduktif,
} from '@avicenna/domain';
import { InjectDb } from '../db/db.module';
import type { CariShift, GrupProduksi } from './grup-produksi';

export interface ShiftPabrik extends JamKerja {
  istirahat: JamIstirahat[];
}

/** Waktu produksi yang dicap ke payload grup — dan nanti dikirim ke staging. */
export interface WaktuGrup {
  /** Rentang yang dihitung: sejak dokumen sebelumnya line × part ini di shift yang sama. */
  dari: string;
  sampai: string;
  menit: number;
  /** Menit milik part ini yang dipotong pengaman line diam — sudah tidak ada di `menit`. */
  diam: number;
  /** Dari mana part dianggap jalan: selang dandori, atau seluruh rentang bila line tanpa dandori. */
  sumber: 'DANDORI' | 'TANPA_DANDORI';
}

/** Satu selang jalan, dengan jumlah pcs tiap part sekali shot (line mold). */
interface LariPart extends LariLine {
  pcsPerShot: number;
}

/**
 * Net time produksi satu grup hasil produksi (Handika, 15 Des 2026).
 *
 * Aturannya ada di `menitPerPart` (packages/domain/src/waktu-produksi.ts):
 * jam produktif shift (tanpa briefing), dikurangi istirahat dan SEMUA line
 * stop, hanya selama part itu jalan, dibagi rata bila beberapa part jalan
 * bersamaan. Rentangnya dimulai dari akhir dokumen sebelumnya untuk line ×
 * part yang sama di shift yang sama, sehingga waktu jendela tanpa scan
 * terbawa ke dokumen berikutnya.
 *
 * Line yang diam tanpa tombol Berhenti ditekan dikenali dari cycle time
 * (`diamTanpaCatatan`), dipotong dari net time, dan disimpan sebagai line stop
 * berpenutup SISTEM tanpa alasan — leader mengisi alasannya di Laporan Produksi.
 */
@Injectable()
export class WaktuProduksiService {
  constructor(@InjectDb() private readonly db: Database) {}

  /** Jam kerja + istirahat aktif per pabrik, untuk satu putaran dorong. */
  async muatJamKerja(plantIds: readonly number[]): Promise<Map<number, ShiftPabrik[]>> {
    const peta = new Map<number, ShiftPabrik[]>();
    if (plantIds.length === 0) return peta;
    const shifts = await this.db
      .select({
        id: workTimes.id,
        plantId: workTimes.plantId,
        code: workTimes.code,
        startTime: workTimes.startTime,
        endTime: workTimes.endTime,
        startsProductionDay: workTimes.startsProductionDay,
      })
      .from(workTimes)
      .where(and(inArray(workTimes.plantId, [...new Set(plantIds)]), eq(workTimes.isActive, true)))
      .orderBy(asc(workTimes.code));
    const ist = shifts.length
      ? await this.db
          .select({
            workTimeId: workBreaks.workTimeId,
            startTime: workBreaks.startTime,
            endTime: workBreaks.endTime,
          })
          .from(workBreaks)
          .where(
            and(
              inArray(
                workBreaks.workTimeId,
                shifts.map((s) => s.id),
              ),
              eq(workBreaks.isActive, true),
            ),
          )
      : [];
    for (const s of shifts) {
      const daftar = peta.get(s.plantId) ?? [];
      daftar.push({ ...s, istirahat: ist.filter((i) => i.workTimeId === s.id) });
      peta.set(s.plantId, daftar);
    }
    return peta;
  }

  cariShift(jamKerja: Map<number, ShiftPabrik[]>): CariShift {
    return (plantId, at) => shiftProduktifPada(at, jamKerja.get(plantId) ?? []);
  }

  /** Null bila tidak bisa dihitung: pabrik tanpa jam kerja, atau grup tanpa line/part. */
  async hitung(grup: GrupProduksi, sekarang = new Date()): Promise<WaktuGrup | null> {
    const shift = grup.shift as ShiftProduktif<ShiftPabrik> | null;
    if (!shift || grup.lineId == null || grup.partId == null) return null;
    const { produktif } = shift;

    const sebelumnya = await this.akhirDokumenSebelumnya(grup, produktif);
    const rentang: Jendela = {
      dari: new Date(Math.max(sebelumnya?.getTime() ?? 0, produktif.dari.getTime())),
      sampai: grup.jendela.sampai,
    };
    const hasil = (menit: number, sumber: WaktuGrup['sumber'], diam = 0): WaktuGrup => ({
      dari: rentang.dari.toISOString(),
      sampai: rentang.sampai.toISOString(),
      menit: bulatkanMenit(menit),
      diam: bulatkanMenit(diam),
      sumber,
    });
    if (rentang.dari >= rentang.sampai) return hasil(0, 'DANDORI');

    // Sejak awal shift, bukan sejak awal rentang: jarak antar scan bisa dimulai lebih awal.
    const berhentiTercatat = await this.db
      .select({ dari: lineStops.startedAt, sampai: lineStops.endedAt, catatan: lineStops.note })
      .from(lineStops)
      .where(
        and(
          eq(lineStops.lineId, grup.lineId),
          lt(lineStops.startedAt, rentang.sampai),
          or(isNull(lineStops.endedAt), gt(lineStops.endedAt, produktif.dari)),
        ),
      );

    const dandoriJalan = await this.db
      .select({
        partId: dandori.partId,
        toolingId: dandori.toolingId,
        dari: dandori.startAt,
        sampai: dandori.selesaiAt,
      })
      .from(dandori)
      .where(
        and(
          eq(dandori.lineId, grup.lineId),
          isNotNull(dandori.startAt),
          lt(dandori.startAt, rentang.sampai),
          or(isNull(dandori.selesaiAt), gt(dandori.selesaiAt, produktif.dari)),
        ),
      );
    const moldIds = [...new Set(dandoriJalan.map((d) => d.toolingId).filter((t): t is number => t != null))];
    const anggotaMold = moldIds.length
      ? await this.db
          .select({
            toolingId: toolingParts.toolingId,
            partId: toolingParts.partId,
            cavity: toolings.cavity,
          })
          .from(toolingParts)
          .innerJoin(toolings, eq(toolings.id, toolingParts.toolingId))
          .where(inArray(toolingParts.toolingId, moldIds))
      : [];

    const jalan: PartJalan[] = dandoriJalan.flatMap((d) => {
      const partIds = d.partId
        ? [d.partId]
        : anggotaMold.filter((a) => a.toolingId === d.toolingId).map((a) => a.partId);
      return partIds.map((partId) => ({ partId, dari: d.dari!, sampai: d.sampai }));
    });
    /*
     * Line yang tanpa dandori (FLG_TANPA_DANDORI) tidak punya selang jalan.
     * Seluruh rentang dianggap milik part dokumen ini — lebih baik daripada
     * net time 0 yang membuat line itu tampak tidak pernah berproduksi.
     *
     * Line yang WAJIB dandori tetapi tidak punya selang jalan di rentang ini
     * memang tidak berproduksi (sedang dandori, belum START): 0 menit.
     */
    const [line] = await this.db
      .select({ tanpaDandori: lines.tanpaDandori })
      .from(lines)
      .where(eq(lines.id, grup.lineId))
      .limit(1);
    const sumber = line?.tanpaDandori ? 'TANPA_DANDORI' : 'DANDORI';
    if (sumber === 'TANPA_DANDORI') {
      jalan.length = 0;
      jalan.push({ partId: grup.partId, dari: rentang.dari, sampai: rentang.sampai });
    }

    const istirahat = istirahatNyata(shift.tanggal, shift.shift, shift.shift.istirahat);
    const lari: LariPart[] =
      sumber === 'TANPA_DANDORI'
        ? [{ dari: produktif.dari, sampai: produktif.sampai, bersamaan: false, pcsPerShot: 1 }]
        : dandoriJalan.map((d) => {
            const anggota = d.partId ? [] : anggotaMold.filter((a) => a.toolingId === d.toolingId);
            return {
              dari: d.dari!,
              sampai: d.sampai,
              bersamaan: anggota.length > 1,
              // Pcs per shot mold itu dibagi rata ke part-partnya.
              pcsPerShot: anggota.length ? pcsPerShotMold(anggota[0]!.cavity, anggota.length) / anggota.length : 1,
            };
          });
    const diamBaru = await this.cariDiam({
      lineId: grup.lineId,
      produktif,
      istirahat,
      berhenti: berhentiTercatat,
      lari,
      sampai: rentang.sampai,
      sekarang,
    });
    await this.catatDiam(grup.plantId, grup.lineId, shift.tanggal, diamBaru);

    const menitDengan = (berhenti: readonly { dari: Date; sampai?: Date | null }[]) =>
      menitPerPart(rentang, { produktif, istirahat, berhenti, jalan }, sekarang).get(grup.partId!) ??
      0;
    const net = menitDengan([...berhentiTercatat, ...diamBaru]);
    const tanpaPengaman = menitDengan(
      berhentiTercatat.filter((b) => !b.catatan?.startsWith(CATATAN_DIAM)),
    );
    return hasil(net, sumber, tanpaPengaman - net);
  }

  /** Kosong selama belum ada satu pun cycle time terisi di line ini. */
  private async cariDiam(k: {
    lineId: number;
    produktif: Jendela;
    istirahat: readonly Jendela[];
    berhenti: readonly { dari: Date; sampai: Date | null }[];
    lari: readonly LariPart[];
    sampai: Date;
    sekarang: Date;
  }): Promise<SelangDiam[]> {
    const rute = await this.db
      .select({ partId: partProcesses.partId, ct: partProcesses.cycleTime })
      .from(partProcesses)
      .where(
        and(
          eq(partProcesses.lineId, k.lineId),
          eq(partProcesses.isActive, true),
          gt(partProcesses.cycleTime, 0),
        ),
      );
    if (rute.length === 0) return [];
    const ct = new Map(rute.map((r) => [r.partId, Number(r.ct)]));

    const akhir = k.sekarang < k.produktif.sampai ? k.sekarang : k.produktif.sampai;
    const scan = await this.db
      .select({ at: scanEvents.scannedAt, partId: scanEvents.partId, qty: scanEvents.qty })
      .from(scanEvents)
      .where(
        and(
          eq(scanEvents.lineId, k.lineId),
          eq(scanEvents.kind, 'PRODUCTION'),
          isNotNull(scanEvents.partId),
          gte(scanEvents.scannedAt, k.produktif.dari),
          lt(scanEvents.scannedAt, akhir),
        ),
      )
      .orderBy(asc(scanEvents.scannedAt));
    const lariPada = (at: Date) =>
      k.lari.find((l) => l.dari <= at && (l.sampai == null || at < l.sampai));
    return diamTanpaCatatan({
      produktif: k.produktif,
      istirahat: k.istirahat,
      berhenti: k.berhenti,
      lari: k.lari,
      scan: scan.map((s) => ({
        at: s.at,
        partId: s.partId!,
        menitWajar: menitWajarBox(ct.get(s.partId!), s.qty, lariPada(s.at)?.pcsPerShot),
      })),
      sampai: k.sampai,
    });
  }

  /**
   * Menyimpan diam sebagai line stop tanpa alasan. Diam yang menyambung baris
   * sebelumnya (terpotong ujung jendela 10 menit) memanjangkan baris itu,
   * selama leader belum mengisi alasannya.
   */
  private async catatDiam(
    plantId: number,
    lineId: number,
    tanggal: string,
    diam: readonly SelangDiam[],
  ): Promise<void> {
    for (const d of diam) {
      const [sambungan] = await this.db
        .select({ id: lineStops.id })
        .from(lineStops)
        .where(
          and(
            eq(lineStops.lineId, lineId),
            eq(lineStops.endedAt, d.dari),
            eq(lineStops.note, CATATAN_DIAM),
            isNull(lineStops.reasonId),
          ),
        )
        .orderBy(desc(lineStops.id))
        .limit(1);
      if (sambungan) {
        await this.db
          .update(lineStops)
          .set({ endedAt: d.sampai })
          .where(eq(lineStops.id, sambungan.id));
      } else {
        await this.db.insert(lineStops).values({
          plantId,
          lineId,
          partId: d.partId,
          productionDate: tanggal,
          startedAt: d.dari,
          endedAt: d.sampai,
          closedBy: 'SISTEM',
          note: CATATAN_DIAM,
        });
      }
    }
  }

  /**
   * Akhir rentang waktu grup terakhir untuk line × part ini di dalam shift yang sama.
   *
   * Tanpa batas atas: grup susulan untuk jendela yang lebih awal (scan yang
   * terlambat masuk outbox) mendapat 0 menit, karena waktunya sudah terbawa
   * ke grup sesudahnya.
   */
  private async akhirDokumenSebelumnya(grup: GrupProduksi, produktif: Jendela): Promise<Date | null> {
    const sampai = sql`(${sapOutbox.payload} -> 'grupStaging' -> 'waktu' ->> 'sampai')::timestamptz`;
    const [baris] = await this.db
      .select({ sampai: sql<string | null>`max(${sampai})` })
      .from(sapOutbox)
      .where(
        and(
          eq(sapOutbox.docType, 'PRODUCTION'),
          sql`${sapOutbox.occurredAt} >= ${new Date(produktif.dari.getTime() - 60 * 60_000)}`,
          sql`${sapOutbox.payload} -> 'grupStaging' ->> 'lineId' = ${String(grup.lineId)}`,
          sql`${sapOutbox.payload} -> 'grupStaging' ->> 'partId' = ${String(grup.partId)}`,
          sql`${sapOutbox.payload} -> 'grupStaging' ->> 'ref' <> ${grup.ref}`,
          sql`${sampai} > ${produktif.dari}`,
        ),
      );
    return baris?.sampai ? new Date(baris.sampai) : null;
  }
}
