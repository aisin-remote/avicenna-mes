import { jendelaKirimPada, type Jendela, type ShiftProduktif } from '@avicenna/domain';
import { keTanggalStaging } from './staging-tables';

/**
 * Hasil produksi dikirim ke staging per line × part × jendela 10 menit, bukan
 * per scan (keputusan Handika, 15 Des 2026).
 *
 * Baris outbox TETAP satu per scan: status, NG, revisi R, dan penelusuran
 * bergantung padanya. Yang digabung hanya baris di TT_PRODUCTION_RESULT —
 * semua anggota satu grup berbagi satu INT_NUMBER, dan balasan SAP untuk baris
 * itu menutup semuanya sekaligus.
 */

/** Menit tunggu setelah jendela berakhir sebelum grupnya didorong. */
export const JEDA_TUTUP_MENIT = 3;

export interface AnggotaProduksi {
  id: number;
  plantId: number;
  lineId: number | null;
  partId: number | null;
  /** Work center SAP. */
  workCenter: string | null;
  partNumber: string | null;
  productionVersion: string | null;
  occurredAt: Date;
  /** Rujukan grup dari percobaan sebelumnya, bila pernah dicoba. */
  grupRef: string | null;
  grupJendela: Jendela | null;
}

export interface GrupProduksi {
  ref: string;
  plantId: number;
  lineId: number | null;
  partId: number | null;
  /** Tanggal posting YYYYMMDD — tanggal kalender awal jendela, seperti sebelumnya per scan. */
  tanggal: string;
  jendela: Jendela;
  /** Shift jendela ini; null bila pabrik belum punya master jam kerja. */
  shift: ShiftProduktif<unknown> | null;
  anggota: number[];
}

export type CariShift = (plantId: number, at: Date) => ShiftProduktif<unknown> | null;

/** Rujukan grup: id anggota terkecil, berawalan G supaya tidak tertukar dengan rujukan per scan. */
export function rujukanGrup(anggota: readonly number[]): string {
  return `AVI-G${Math.min(...anggota)}`;
}

/**
 * Mengelompokkan baris PRODUCTION yang PENDING.
 *
 * Baris yang sudah pernah masuk grup (percobaan sebelumnya gagal) dikumpulkan
 * kembali ke grup yang SAMA lewat rujukannya, apa pun jendelanya — rujukan itu
 * yang dicari di staging supaya grup tidak terdorong dua kali.
 *
 * Baris baru dikelompokkan per pabrik × line × work center × part × PV ×
 * jendela, dan hanya untuk jendela yang sudah tutup (berakhir lebih dari
 * `jedaMenit` lalu). Scan yang terlambat masuk outbox setelah grupnya
 * terdorong menjadi grup baru di jendela yang sama.
 */
export function kelompokkanProduksi(
  baris: readonly AnggotaProduksi[],
  cariShift: CariShift,
  sekarang: Date,
  jedaMenit = JEDA_TUTUP_MENIT,
): { grup: GrupProduksi[]; belumTutup: number } {
  const peta = new Map<string, GrupProduksi>();
  let belumTutup = 0;

  for (const b of baris) {
    const shift = cariShift(b.plantId, b.occurredAt);
    if (b.grupRef && b.grupJendela) {
      const g = peta.get(`R|${b.grupRef}`) ?? {
        ref: b.grupRef,
        plantId: b.plantId,
        lineId: b.lineId,
        partId: b.partId,
        tanggal: keTanggalStaging(b.grupJendela.dari),
        jendela: b.grupJendela,
        shift,
        anggota: [],
      };
      g.anggota.push(b.id);
      peta.set(`R|${b.grupRef}`, g);
      continue;
    }

    const jendela = jendelaKirimPada(b.occurredAt, shift?.produktif ?? null);
    if (jendela.sampai.getTime() + jedaMenit * 60_000 > sekarang.getTime()) {
      belumTutup++;
      continue;
    }
    const kunci = [
      'J',
      b.plantId,
      b.lineId ?? '-',
      b.workCenter ?? '-',
      b.partNumber ?? '-',
      b.productionVersion ?? '-',
      jendela.dari.getTime(),
    ].join('|');
    const g = peta.get(kunci) ?? {
      ref: '',
      plantId: b.plantId,
      lineId: b.lineId,
      partId: b.partId,
      tanggal: keTanggalStaging(jendela.dari),
      jendela,
      shift,
      anggota: [],
    };
    g.anggota.push(b.id);
    peta.set(kunci, g);
  }

  const grup = [...peta.values()].map((g) => ({ ...g, ref: g.ref || rujukanGrup(g.anggota) }));
  // Urut waktu: waktu produksi satu line × part terbawa dari grup sebelumnya.
  grup.sort((a, b) => a.jendela.dari.getTime() - b.jendela.dari.getTime());
  return { grup, belumTutup };
}

/** CHR_WO_NUMBER grup: rujukan + spasi + jendela, mis. `AVI-G10234 1000-1010` (≤ 30). */
export function nomorWoGrup(ref: string, jendela: Jendela): string {
  const hm = (d: Date) =>
    `${String(d.getHours()).padStart(2, '0')}${String(d.getMinutes()).padStart(2, '0')}`;
  return `${ref} ${hm(jendela.dari)}-${hm(jendela.sampai)}`;
}
