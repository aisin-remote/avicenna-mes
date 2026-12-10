import type { EntityDef } from '@avicenna/contracts';

/**
 * Kolom ber-`dariStaging` yang NILAINYA diubah oleh sebuah PATCH.
 *
 * Mengirim nilai yang sama tidak dihitung sebagai perubahan: klien lama atau
 * skrip boleh mengirim baris utuh, asalkan kolom SAP-nya tidak diganti.
 * Kosong (null, undefined, '') dianggap satu nilai, dan angka dibandingkan
 * sebagai teks — id referensi datang sebagai number dari zod, tetapi bisa
 * berupa string dari baris database.
 */
export function kolomStagingDiubah(
  def: EntityDef,
  values: Record<string, unknown>,
  barisLama: Record<string, unknown>,
): string[] {
  return def.fields
    .filter((f) => f.dariStaging && f.name in values)
    .filter((f) => normal(values[f.name]) !== normal(barisLama[f.name]))
    .map((f) => f.name);
}

function normal(v: unknown): string {
  if (v === null || v === undefined) return '';
  return String(v).trim();
}
