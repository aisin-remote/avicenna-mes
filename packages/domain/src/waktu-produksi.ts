import { jendelaShift, type Jendela } from './efisiensi-produksi';
import type { JamKerja, Rentang } from './work-time';

/**
 * Waktu produksi aktual yang dikirim bersama hasil produksi ke SAP
 * (keputusan Handika, 15 Des 2026).
 *
 * Hasil produksi dikirim per line × part × jendela 10 menit. Waktu satu
 * dokumen = menit di rentangnya yang:
 *
 *   - masuk jam produktif shift (5 menit pertama tiap shift = briefing),
 *   - bukan istirahat terjadwal,
 *   - bukan line stop (semua alasan, termasuk dandori),
 *   - part itu sedang jalan di line.
 *
 * Bila beberapa part jalan bersamaan (mold family, kanan/kiri), menit itu
 * dibagi rata ke semuanya.
 *
 * Jendela yang punya waktu tetapi tanpa scan tidak dikirim: waktunya terbawa
 * ke dokumen berikutnya untuk line × part yang sama. Sisa di akhir shift
 * dikirim sebagai baris qty 0, supaya total waktu per shift tidak hilang.
 */

/**
 * Menit briefing di awal tiap shift. Tumpang 5 menit antar shift di master
 * (Shift I s.d. 14:15, Shift II mulai 14:10) adalah briefing shift berikutnya,
 * sementara shift sebelumnya masih berproduksi — jadi tidak terhitung dua kali.
 */
export const MENIT_BRIEFING = 5;

/** Panjang jendela kirim hasil produksi ke SAP, dalam menit. */
export const MENIT_JENDELA_KIRIM = 10;

const MENIT = 60_000;

/** Jam produktif satu shift: jendela shift tanpa briefing di awalnya. */
export function jendelaProduktif(
  tanggal: string,
  shift: Pick<JamKerja, 'startTime' | 'endTime'>,
  menitBriefing = MENIT_BRIEFING,
): Jendela {
  const j = jendelaShift(tanggal, shift);
  const dari = new Date(Math.min(j.dari.getTime() + menitBriefing * MENIT, j.sampai.getTime()));
  return { dari, sampai: j.sampai };
}

/**
 * Jendela kirim di dalam jam produktif, sejajar jam dinding (06:00, 06:10, …)
 * supaya mudah dibaca, dipotong pada awal dan akhir jam produktif. Shift I
 * (produktif 06:05–14:15) dimulai dengan 06:05–06:10 dan diakhiri 14:10–14:15.
 */
export function jendelaKirim(produktif: Jendela, menit = MENIT_JENDELA_KIRIM): Jendela[] {
  const langkah = menit * MENIT;
  const awal = new Date(produktif.dari);
  awal.setSeconds(0, 0);
  awal.setMinutes(Math.floor(awal.getMinutes() / menit) * menit);
  const hasil: Jendela[] = [];
  for (let t = awal.getTime(); t < produktif.sampai.getTime(); t += langkah) {
    const dari = Math.max(t, produktif.dari.getTime());
    const sampai = Math.min(t + langkah, produktif.sampai.getTime());
    if (sampai > dari) hasil.push({ dari: new Date(dari), sampai: new Date(sampai) });
  }
  return hasil;
}

export interface ShiftProduktif<S> {
  shift: S;
  /** Hari produksi tempat shift ini dimulai. */
  tanggal: string;
  produktif: Jendela;
}

/**
 * Shift yang jam produktifnya memuat `at`.
 *
 * Memakai jam produktif, bukan jam shift: pukul 14:12 jatuh di Shift I (masih
 * produksi s.d. 14:15), bukan di Shift II yang sedang briefing. Null bila
 * tidak ada shift yang memuatnya — pabrik tanpa master jam kerja.
 */
export function shiftProduktifPada<S extends Pick<JamKerja, 'startTime' | 'endTime'>>(
  at: Date,
  shifts: readonly S[],
  menitBriefing = MENIT_BRIEFING,
): ShiftProduktif<S> | null {
  for (const shift of shifts) {
    for (const mundur of [0, 1]) {
      const d = new Date(at.getFullYear(), at.getMonth(), at.getDate() - mundur);
      const dua = (n: number) => String(n).padStart(2, '0');
      const tanggal = `${d.getFullYear()}-${dua(d.getMonth() + 1)}-${dua(d.getDate())}`;
      const produktif = jendelaProduktif(tanggal, shift, menitBriefing);
      if (produktif.dari <= at && at < produktif.sampai) return { shift, tanggal, produktif };
    }
  }
  return null;
}

/**
 * Jendela kirim yang memuat `at`: kelipatan jam dinding, dipotong jam
 * produktif shift-nya. Tanpa shift, jendela polos kelipatan jam dinding.
 */
export function jendelaKirimPada(
  at: Date,
  produktif: Jendela | null,
  menit = MENIT_JENDELA_KIRIM,
): Jendela {
  const awal = new Date(at);
  awal.setSeconds(0, 0);
  awal.setMinutes(Math.floor(awal.getMinutes() / menit) * menit);
  const akhir = new Date(awal.getTime() + menit * MENIT);
  if (!produktif) return { dari: awal, sampai: akhir };
  return {
    dari: new Date(Math.max(awal.getTime(), produktif.dari.getTime())),
    sampai: new Date(Math.min(akhir.getTime(), produktif.sampai.getTime())),
  };
}

/** Selang satu part jalan di line: dari start dandori-nya sampai part berikutnya. */
export interface PartJalan<K = number> extends Rentang {
  partId: K;
}

export interface KeadaanLine<K = number> {
  /** Jam produktif shift (lihat `jendelaProduktif`). */
  produktif: Jendela;
  /** Istirahat terjadwal shift itu (lihat `istirahatNyata`). */
  istirahat: readonly Jendela[];
  /** Line stop. `sampai` kosong = masih berhenti. */
  berhenti: readonly Rentang[];
  /** Part yang jalan. Selang yang tumpang = jalan bersamaan. */
  jalan: readonly PartJalan<K>[];
}

/**
 * Menit produksi tiap part di sebuah rentang.
 *
 * Selang yang masih terbuka (`sampai` kosong) dianggap berlangsung sampai
 * `batas` (sekarang), atau sampai ujung rentang bila `batas` tidak diberikan.
 * Part yang tidak mendapat waktu tidak muncul di hasil.
 */
export function menitPerPart<K>(
  rentang: Jendela,
  line: KeadaanLine<K>,
  batas?: Date,
): Map<K, number> {
  const awal = Math.max(rentang.dari.getTime(), line.produktif.dari.getTime());
  const akhir = Math.min(
    rentang.sampai.getTime(),
    line.produktif.sampai.getTime(),
    batas ? batas.getTime() : Infinity,
  );
  const hasil = new Map<K, number>();
  if (akhir <= awal) return hasil;

  const ujung = (r: Rentang) => (r.sampai ?? batas ?? rentang.sampai).getTime();
  const titik = new Set<number>([awal, akhir]);
  const tandai = (r: Rentang) => {
    for (const t of [r.dari.getTime(), ujung(r)]) if (t > awal && t < akhir) titik.add(t);
  };
  line.istirahat.forEach(tandai);
  line.berhenti.forEach(tandai);
  line.jalan.forEach(tandai);

  const urut = [...titik].sort((a, b) => a - b);
  const meliputi = (r: Rentang, t: number) => r.dari.getTime() <= t && ujung(r) > t;
  for (let i = 0; i + 1 < urut.length; i++) {
    const dari = urut[i]!;
    const panjang = (urut[i + 1]! - dari) / MENIT;
    if (line.istirahat.some((r) => meliputi(r, dari))) continue;
    if (line.berhenti.some((r) => meliputi(r, dari))) continue;
    const aktif = [...new Set(line.jalan.filter((r) => meliputi(r, dari)).map((r) => r.partId))];
    for (const p of aktif) hasil.set(p, (hasil.get(p) ?? 0) + panjang / aktif.length);
  }
  return hasil;
}

/**
 * ── Pengaman line diam (Handika, 16 Des 2026) ────────────────────────────────
 *
 * Line yang diam tanpa tombol Berhenti ditekan tidak boleh terhitung sebagai
 * waktu produksi. Cycle time tercatat per pcs (line mold: per shot), sedangkan
 * operator scan per box, jadi ukurannya waktu wajar satu BOX:
 *
 *     waktu wajar box = cycle time × qty box yang discan
 *     diam            = net time antar scan − KALI_WAJAR × waktu wajar box
 *
 * Hanya berlaku untuk part yang cycle time-nya sudah terisi.
 */

/** Jarak antar scan yang lebih dari sekian kali waktu wajar = line diam. */
export const KALI_WAJAR = 2;

/** Kelebihan di bawah ini diabaikan: tidak dipotong dan tidak dicatat. */
export const MENIT_DIAM_MINIMUM = 1;

/**
 * Menit wajar mengerjakan satu box.
 *
 * `pcsPerShot` untuk line mold, yang cycle time-nya diisi per shot: mold dengan
 * 2 cavity part yang sama menghasilkan 2 pcs sekali shot. Null bila cycle time
 * belum diisi atau qty scan-nya 0 — pengaman tidak menilai scan itu.
 */
export function menitWajarBox(
  cycleTimeDetik: number | null | undefined,
  qty: number,
  pcsPerShot = 1,
): number | null {
  if (!cycleTimeDetik || cycleTimeDetik <= 0 || qty <= 0) return null;
  return (cycleTimeDetik * qty) / Math.max(1, pcsPerShot) / 60;
}

/** Selang line mengerjakan satu part atau satu mold: dari START dandori sampai dandori berikutnya. */
export interface LariLine extends Rentang {
  /** Beberapa part sekali jalan (mold family): box-nya penuh bersamaan, bukan bergantian. */
  bersamaan: boolean;
}

export interface ScanBox<K = number> {
  at: Date;
  partId: K;
  /** Dari `menitWajarBox`. Null = tidak bisa dinilai. */
  menitWajar: number | null;
}

export interface SelangDiam<K = number> extends Jendela {
  partId: K;
}

/**
 * Selang line diam tanpa catatan di satu shift.
 *
 * Yang dinilai adalah jarak antar scan di LINE, bukan antar scan part yang
 * sama: kanan/kiri yang dikerjakan bergantian membuat jarak antar scan kanan
 * memuat waktu box kiri juga. Jaraknya net — istirahat dan line stop yang
 * sudah tercatat tidak ikut.
 *
 * - Scan pertama dihitung dari awal jam produktif atau START dandori.
 * - Beberapa box discan sekaligus: box yang jaraknya mustahil (kurang dari
 *   1/KALI_WAJAR waktu wajarnya) dikerjakan sebelum scan sebelumnya, jadi
 *   waktu wajarnya ditambahkan ke jarak sebelum itu. Part dari mold yang sama
 *   dibuat bersamaan, jadi diambil yang terlama, bukan dijumlahkan.
 * - Sesudah scan terakhir memakai waktu wajar box terakhir.
 *
 * Yang dianggap diam adalah UJUNG jaraknya. Selang yang dikembalikan tidak
 * pernah tumpang dengan istirahat maupun line stop, jadi bisa langsung disimpan
 * sebagai line stop — dan menghitung ulang setelah disimpan tidak menemukan
 * diam yang sama untuk kedua kalinya.
 */
export function diamTanpaCatatan<K>(input: {
  produktif: Jendela;
  istirahat: readonly Jendela[];
  berhenti: readonly Rentang[];
  lari: readonly LariLine[];
  /** Semua scan produksi di line ini pada shift itu, termasuk sesudah `sampai`. */
  scan: readonly ScanBox<K>[];
  /** Diam sesudah titik ini tidak dikembalikan: milik dokumen berikutnya. */
  sampai: Date;
  kali?: number;
}): SelangDiam<K>[] {
  const { produktif, scan, sampai } = input;
  const kali = input.kali ?? KALI_WAJAR;
  const potongan = [...input.istirahat, ...input.berhenti];
  const hasil: SelangDiam<K>[] = [];

  for (const lari of input.lari) {
    const awal = new Date(Math.max(lari.dari.getTime(), produktif.dari.getTime()));
    const akhir = new Date(
      Math.min((lari.sampai ?? produktif.sampai).getTime(), produktif.sampai.getTime()),
    );
    if (akhir <= awal) continue;
    const urut = scan
      .filter((s) => s.at >= awal && s.at < akhir)
      .sort((a, b) => a.at.getTime() - b.at.getTime());
    if (urut.length === 0) continue;

    const jarak = urut.map((s, i) => selangKerja(i ? urut[i - 1]!.at : awal, s.at, potongan));
    const wajar = waktuWajarJarak(urut, jarak.map(totalMenit), lari.bersamaan, kali);
    urut.forEach((s, i) => {
      if (wajar[i] != null) hasil.push(...kelebihan(jarak[i]!, kali * wajar[i]!, s.partId));
    });

    const terakhir = urut[urut.length - 1]!;
    const wajarAkhir = wajarBoxTerakhir(urut, lari.bersamaan);
    const ujung = new Date(Math.min(akhir.getTime(), sampai.getTime()));
    if (wajarAkhir != null && ujung > terakhir.at) {
      const sisa = selangKerja(terakhir.at, ujung, potongan);
      hasil.push(...kelebihan(sisa, kali * wajarAkhir, terakhir.partId));
    }
  }

  return hasil
    .filter((d) => d.dari < sampai)
    .map((d) => (d.sampai > sampai ? { ...d, sampai } : d))
    .sort((a, b) => a.dari.getTime() - b.dari.getTime());
}

/** Waktu wajar tiap jarak, dihitung mundur supaya scan borongan menambah jarak sebelumnya. */
function waktuWajarJarak<K>(
  urut: readonly ScanBox<K>[],
  jarakMenit: readonly number[],
  bersamaan: boolean,
  kali: number,
): (number | null)[] {
  const hasil: (number | null)[] = urut.map(() => null);
  const belumTertutup = new Map<K | null, number>();
  for (let i = urut.length - 1; i >= 0; i--) {
    const s = urut[i]!;
    if (s.menitWajar == null) {
      belumTertutup.clear();
      continue;
    }
    const kunci = bersamaan ? s.partId : null;
    belumTertutup.set(kunci, (belumTertutup.get(kunci) ?? 0) + s.menitWajar);
    const butuh = Math.max(...belumTertutup.values());
    hasil[i] = butuh;
    const borongan = kali * jarakMenit[i]! < butuh;
    if (!borongan) belumTertutup.clear();
    else
      for (const [k, v] of belumTertutup) belumTertutup.set(k, Math.max(0, v - jarakMenit[i]!));
  }
  return hasil;
}

function wajarBoxTerakhir<K>(urut: readonly ScanBox<K>[], bersamaan: boolean): number | null {
  if (!bersamaan) return urut[urut.length - 1]!.menitWajar;
  const perPart = new Map(urut.map((s) => [s.partId, s.menitWajar]));
  const nilai = [...perPart.values()];
  return nilai.some((v) => v == null) ? null : Math.max(...(nilai as number[]));
}

/** Potongan waktu kerja di antara dua titik, di luar `potongan`. */
function selangKerja(dari: Date, sampai: Date, potongan: readonly Rentang[]): Jendela[] {
  let sisa: Jendela[] = sampai > dari ? [{ dari, sampai }] : [];
  for (const p of potongan) {
    const akhir = p.sampai ?? sampai;
    sisa = sisa.flatMap((s) => {
      if (akhir <= s.dari || p.dari >= s.sampai) return [s];
      const bagian: Jendela[] = [];
      if (p.dari > s.dari) bagian.push({ dari: s.dari, sampai: p.dari });
      if (akhir < s.sampai) bagian.push({ dari: akhir, sampai: s.sampai });
      return bagian;
    });
  }
  return sisa;
}

function totalMenit(selang: readonly Jendela[]): number {
  return selang.reduce((n, s) => n + (s.sampai.getTime() - s.dari.getTime()) / MENIT, 0);
}

/** Bagian ujung `selang` sesudah `batas` menit kerja terpakai. */
function kelebihan<K>(selang: readonly Jendela[], batas: number, partId: K): SelangDiam<K>[] {
  if (totalMenit(selang) - batas < MENIT_DIAM_MINIMUM) return [];
  const hasil: SelangDiam<K>[] = [];
  let sisa = batas * MENIT;
  for (const s of selang) {
    const panjang = s.sampai.getTime() - s.dari.getTime();
    if (panjang > sisa) {
      hasil.push({ dari: new Date(s.dari.getTime() + sisa), sampai: s.sampai, partId });
      sisa = 0;
    } else sisa -= panjang;
  }
  return hasil;
}

export interface EmberKirim {
  /** Qty OK + NG di jendela itu. */
  qty: number;
  /** Menit produksi part itu di jendela itu (dari `menitPerPart`). */
  menit: number;
}

export interface DokumenWaktu {
  /** Indeks jendela tempat dokumen dikirim. */
  indeks: number;
  qty: number;
  menit: number;
}

/**
 * Menyusun dokumen satu line × part dalam satu shift: hanya jendela ber-qty
 * yang dikirim, membawa menit jendela kosong sebelumnya. Menit yang tersisa
 * setelah dokumen terakhir menjadi baris qty 0 di jendela terakhir shift.
 */
export function susunDokumenWaktu(ember: readonly EmberKirim[]): DokumenWaktu[] {
  const hasil: DokumenWaktu[] = [];
  let bawa = 0;
  ember.forEach((e, indeks) => {
    bawa += e.menit;
    if (e.qty === 0) return;
    hasil.push({ indeks, qty: e.qty, menit: bawa });
    bawa = 0;
  });
  if (bawa > 1e-9) hasil.push({ indeks: ember.length - 1, qty: 0, menit: bawa });
  return hasil;
}

/** Menit untuk dikirim ke SAP: dua angka di belakang koma. */
export function bulatkanMenit(menit: number): number {
  return Math.round(menit * 100) / 100;
}
