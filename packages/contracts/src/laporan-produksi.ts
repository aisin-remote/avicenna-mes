import { z } from 'zod';

/**
 * ─── LAPORAN PRODUKSI & DASHBOARD EFISIENSI ─────────────────────────────────
 *
 * Rumus (Handika, 12 Nov 2026), lihat efisiensi-produksi.ts di domain:
 *
 *   efisiensi = Σ(OK × cycle time) ÷ (jam shift − istirahat)
 *               line mold: cycle time per shot ÷ pcs per shot mold itu
 *   RIL       = NG inline  ÷ (OK + NG)
 *   ROL       = NG outline ÷ (OK + NG)
 *
 * Persen yang tidak bisa dihitung bernilai null, bukan nol: cycle time yang
 * belum diisi bukan line yang buruk.
 */

export interface ShiftPilihan {
  code: string;
  name: string;
  mulai: string;
  selesai: string;
}

export interface EfisiensiJam {
  ke: number;
  label: string;
  ok: number;
  menitBersih: number;
  efisiensi: number | null;
}

export interface EfisiensiLini {
  lineId: number;
  lineCode: string;
  lineName: string;
  processType: string | null;
  /** "TCC D98E #12" — model dari program number + nomor die dari QR; atau back number part. */
  model: string | null;
  /** Efisiensi jam yang sedang berjalan (shift berjalan) atau jam terakhir yang berisi scan. */
  efisiensiJam: number | null;
  labelJam: string | null;
  efisiensiShift: number | null;
  ok: number;
  ril: number;
  rol: number;
  rilPct: number | null;
  rolPct: number | null;
  menitBersih: number;
  /** Menit berhenti tercatat di shift ini (semua alasan). */
  menitBerhenti: number;
  /** Pcs OK yang part-nya belum punya cycle time di line ini — tidak masuk efisiensi. */
  okTanpaCt: number;
  perJam: EfisiensiJam[];
}

export interface DashboardEfisiensi {
  plant: { id: number; code: string } | null;
  plants: { id: number; code: string }[];
  tanggal: string;
  shift: ShiftPilihan | null;
  shifts: ShiftPilihan[];
  /** Ember jam yang sedang berjalan bila shift ini sedang berlangsung. */
  jamSekarang: number | null;
  jam: { ke: number; label: string }[];
  lini: EfisiensiLini[];
  /** Gabungan seluruh line yang tampil. */
  total: {
    efisiensi: number | null;
    ok: number;
    ril: number;
    rol: number;
    rilPct: number | null;
    rolPct: number | null;
    perJam: EfisiensiJam[];
  };
  /** Keterangan bila dashboard tidak bisa dihitung (mis. jam kerja belum diisi). */
  pesan: string | null;
}

/** Satu baris laporan: satu part di satu line pada satu shift. */
export interface BarisLaporanProduksi {
  tanggal: string;
  shift: string;
  lineCode: string;
  partNumber: string;
  backNumber: string | null;
  partName: string | null;
  ok: number;
  ril: number;
  rol: number;
  cycleTime: number | null;
  /** Cycle time di atas per shot mold, bukan per pcs. */
  ctPerShot: boolean;
  /** Menit yang diwakili OK-nya; line mold dibagi pcs per shot. */
  menitDihasilkan: number | null;
}

/** Ringkasan satu line pada satu shift — dasar efisiensinya. */
export interface RingkasLaporanProduksi {
  tanggal: string;
  shift: string;
  lineCode: string;
  lineName: string;
  ok: number;
  ril: number;
  rol: number;
  rilPct: number | null;
  rolPct: number | null;
  menitBersih: number;
  menitDihasilkan: number | null;
  efisiensi: number | null;
  menitBerhenti: number;
  baris: BarisLaporanProduksi[];
}

export interface LaporanProduksi {
  plant: { id: number; code: string } | null;
  plants: { id: number; code: string }[];
  dari: string;
  sampai: string;
  ringkas: RingkasLaporanProduksi[];
  pesan: string | null;
}

// ── Diam tanpa catatan ───────────────────────────────────────────────────────

/**
 * Awalan catatan TT_LINE_STOP yang dibuat pengaman line diam (Handika, 16 Des
 * 2026). Penanda satu-satunya: penutup SISTEM juga dipakai dandori saat
 * menutup stop operator yang lupa ditutup.
 */
export const CATATAN_DIAM = 'Diam tanpa catatan';

/** Satu selang line diam yang ditemukan sistem, menunggu alasan dari leader. */
export interface DiamTanpaCatatan {
  id: number;
  tanggal: string;
  lineCode: string;
  lineName: string;
  partNumber: string | null;
  backNumber: string | null;
  dari: string;
  sampai: string;
  menit: number;
  reasonId: number | null;
  reasonName: string | null;
  /** Keterangan leader, tanpa awalan sistem. */
  keterangan: string | null;
  npk: string | null;
  /** Alasan berhenti yang berlaku untuk line ini. */
  pilihan: { id: number; name: string }[];
}

export interface DaftarDiam {
  data: DiamTanpaCatatan[];
  /** Baris yang belum diberi alasan. */
  belumDiisi: number;
}

export const alasanDiamInputSchema = z.object({
  reasonId: z.coerce.number().int().positive('Pilih alasan berhenti'),
  keterangan: z.string().trim().max(200, 'Keterangan paling panjang 200 karakter').optional(),
});
export type AlasanDiamInput = z.infer<typeof alasanDiamInputSchema>;
