/**
 * Aturan membaca master milik SAP langsung dari staging, tanpa menyentuh
 * database (keputusan atasan Handika, 16 Des 2026: tidak ada salinan di lokal).
 *
 * Yang tetap dibaca dari lokal hanya KUNCI (id, pabrik, nomor part, kode) dan
 * kolom milik Avicenna (cara telusur, foto, mold, metode scan).
 */

/** Kolom milik SAP per entitas master. Yang tidak disebut = kunci atau milik Avicenna. */
export const KOLOM_SAP = {
  parts: ['name', 'backNumber', 'uom', 'qtyPerKanban', 'outputLocationId'],
  customers: ['name'],
  suppliers: ['name'],
  'customer-parts': ['customerPartNumber'],
} as const satisfies Record<string, readonly string[]>;

export type EntitasSap = keyof typeof KOLOM_SAP;

export function entitasSap(entity: string): entity is EntitasSap {
  return entity in KOLOM_SAP;
}

/** Ditampilkan pada kolom wajib bila barisnya tidak ada di staging. */
export const BELUM_ADA = '(belum ada di staging)';

export const teks = (v: unknown): string | null => {
  const s = v === null || v === undefined ? '' : String(v).trim();
  return s === '' ? null : s;
};

/** Nomor part staging berspasi pengisi sebelum sufiks: "42310110220    LD0". */
export const nomorPart = (v: unknown): string => String(v ?? '').replace(/ /g, '');

export interface PartHanyaStaging extends Record<string, unknown> {
  /** Negatif: baris ini tidak punya id di Avicenna, jadi tidak bisa dibuka atau diubah. */
  id: number;
  partNumber: string;
  name: string;
  backNumber: string | null;
  uom: string | null;
  qtyPerKanban: number | null;
  catatanStaging: string;
}

/**
 * Part yang ada di TM_PARTS staging tetapi belum terdaftar di Avicenna.
 *
 * TM_PARTS tidak punya kolom pabrik; pabrik part diketahui dari
 * TM_PROCESS_PARTS. Tanpa baris proses, part tidak bisa ditarik dan dulu tidak
 * terlihat di layar sama sekali. Staging dipakai bersama AII, jadi part yang
 * prosesnya hanya di pabrik lain tidak ditampilkan.
 */
export function partHanyaStaging(
  master: readonly Record<string, unknown>[],
  proses: readonly { nomor: unknown; plant: unknown }[],
  nomorLokal: ReadonlySet<string>,
  pabrikKita: ReadonlySet<string>,
): PartHanyaStaging[] {
  const pabrikPart = new Map<string, boolean>();
  for (const p of proses) {
    const n = nomorPart(p.nomor);
    const milikKita = pabrikKita.has(teks(p.plant) ?? '');
    pabrikPart.set(n, milikKita || (pabrikPart.get(n) ?? false));
  }
  const hasil = new Map<string, PartHanyaStaging>();
  for (const m of master) {
    const n = nomorPart(m.nomor);
    const milikKita = pabrikPart.get(n);
    if (n === '' || nomorLokal.has(n) || hasil.has(n) || milikKita === false) continue;
    hasil.set(n, {
      id: -(hasil.size + 1),
      partNumber: n,
      name: teks(m.nama) ?? n,
      backNumber: teks(m.back),
      uom: teks(m.uom)?.slice(0, 16) ?? null,
      qtyPerKanban: m.qty === null || m.qty === undefined ? null : Number(m.qty),
      catatanStaging: milikKita ? 'Belum ditarik ke Avicenna' : 'Belum punya pabrik/proses di staging',
    });
  }
  return [...hasil.values()];
}

export interface SlocPv {
  pv: string | null;
  workCenter: string | null;
  sloc: string | null;
}

/**
 * SLOC tujuan part, hanya bila semua PV-nya sepakat.
 *
 * Satu part bisa punya SLOC berbeda per PV (32150020390: FG70 dan RE70).
 * Memilih salah satunya diam-diam berarti hasil OK bisa masuk ke SLOC reject,
 * jadi jawabannya null dan pemanggil harus memilih lewat PV-nya.
 */
export function slocSepakat(baris: readonly SlocPv[]): string | null {
  const beda = new Set(baris.map((b) => b.sloc).filter((s): s is string => s !== null));
  return beda.size === 1 ? [...beda][0]! : null;
}

/** Pencarian, pengurutan, dan halaman untuk baris yang sudah dilengkapi dari staging. */
export function susunDaftar<T extends Record<string, unknown>>(
  rows: readonly T[],
  p: {
    q?: string;
    kolomCari: readonly string[];
    sama: Record<string, unknown>;
    urut: string;
    dir?: 'asc' | 'desc';
    page: number;
    perPage: number;
  },
): { data: T[]; total: number } {
  const cari = p.q?.toLowerCase();
  const cocok = rows.filter(
    (r) =>
      (!cari || p.kolomCari.some((k) => String(r[k] ?? '').toLowerCase().includes(cari))) &&
      Object.entries(p.sama).every(([k, v]) => String(r[k] ?? '') === String(v)),
  );
  const arah = p.dir === 'desc' ? -1 : 1;
  cocok.sort((a, b) => {
    const x = a[p.urut];
    const y = b[p.urut];
    // Kosong di belakang saat menaik, seperti PostgreSQL.
    if (x == null || y == null) return x == null && y == null ? 0 : (x == null ? 1 : -1) * arah;
    const beda =
      typeof x === 'number' && typeof y === 'number'
        ? x - y
        : String(x).localeCompare(String(y), 'id');
    return beda * arah;
  });
  const awal = (p.page - 1) * p.perPage;
  return { data: cocok.slice(awal, awal + p.perPage), total: cocok.length };
}
