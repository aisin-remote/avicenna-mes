import assert from 'node:assert/strict';
import { shiftProduktifPada } from '@avicenna/domain';
import {
  kelompokkanProduksi,
  nomorWoGrup,
  rujukanGrup,
  type AnggotaProduksi,
  type CariShift,
} from './grup-produksi';
import { LEBAR } from './staging-tables';

const SHIFTS = [
  { code: '1', startTime: '06:00', endTime: '14:15' },
  { code: '2', startTime: '14:10', endTime: '22:15' },
  { code: '3', startTime: '22:10', endTime: '06:05' },
];
const cariShift: CariShift = (plantId, at) => (plantId === 1 ? shiftProduktifPada(at, SHIFTS) : null);
const jam = (h: number, m: number, d = 15) => new Date(2026, 11, d, h, m);

let id = 100;
function scan(at: Date, ubah: Partial<AnggotaProduksi> = {}): AnggotaProduksi {
  return {
    id: id++,
    plantId: 1,
    lineId: 7,
    partId: 70,
    workCenter: 'AS547',
    partNumber: '423117-10870',
    productionVersion: '0001',
    occurredAt: at,
    grupRef: null,
    grupJendela: null,
    ...ubah,
  };
}

// Scan di jendela yang sama → satu grup; jendela lain → grup lain.
{
  const a = scan(jam(10, 1));
  const b = scan(jam(10, 9));
  const c = scan(jam(10, 12));
  const { grup, belumTutup } = kelompokkanProduksi([a, b, c], cariShift, jam(11, 0));
  assert.equal(belumTutup, 0);
  assert.equal(grup.length, 2);
  assert.deepEqual(grup[0]!.anggota, [a.id, b.id]);
  assert.equal(grup[0]!.ref, `AVI-G${a.id}`);
  assert.equal(grup[0]!.tanggal, '20261215');
  assert.deepEqual(grup[1]!.anggota, [c.id]);
}

// Part, PV, work center, atau line berbeda → grup berbeda.
{
  const rows = [
    scan(jam(10, 1)),
    scan(jam(10, 2), { partNumber: 'LAIN', partId: 71 }),
    scan(jam(10, 3), { productionVersion: '0002' }),
    scan(jam(10, 4), { lineId: 8 }),
  ];
  assert.equal(kelompokkanProduksi(rows, cariShift, jam(11, 0)).grup.length, 4);
}

// Jendela yang belum tutup (berakhir < 3 menit lalu) belum didorong.
{
  const rows = [scan(jam(10, 1)), scan(jam(10, 11))];
  const { grup, belumTutup } = kelompokkanProduksi(rows, cariShift, jam(10, 14));
  assert.equal(grup.length, 1);
  assert.equal(belumTutup, 1);
  assert.equal(kelompokkanProduksi(rows, cariShift, jam(10, 22, 15)).belumTutup, 1);
  assert.equal(kelompokkanProduksi(rows, cariShift, jam(10, 23, 15)).belumTutup, 0);
}

// 14:12 milik Shift I (jendela 14:10–14:15); 14:16 milik Shift II (14:15–14:20).
{
  const s1 = scan(jam(14, 12));
  const s2 = scan(jam(14, 16));
  const { grup } = kelompokkanProduksi([s1, s2], cariShift, jam(15, 0));
  assert.equal(grup.length, 2);
  assert.deepEqual(grup[0]!.jendela, { dari: jam(14, 10), sampai: jam(14, 15) });
  assert.deepEqual(grup[1]!.jendela, { dari: jam(14, 15), sampai: jam(14, 20) });
}

// Shift III: tanggal posting = tanggal kalender jendela (sama seperti per scan dulu).
{
  const { grup } = kelompokkanProduksi([scan(jam(2, 3, 16))], cariShift, jam(3, 0, 16));
  assert.equal(grup[0]!.tanggal, '20261216');
  assert.equal((grup[0]!.shift as { tanggal: string }).tanggal, '2026-12-15');
}

// Percobaan ulang: anggota bercap rujukan kembali ke grup yang sama, apa pun waktunya.
{
  const jendela = { dari: jam(10, 0), sampai: jam(10, 10) };
  const a = scan(jam(10, 1), { grupRef: 'AVI-G5', grupJendela: jendela });
  const b = scan(jam(10, 2), { grupRef: 'AVI-G5', grupJendela: jendela });
  const susulan = scan(jam(10, 3));
  const { grup } = kelompokkanProduksi([a, b, susulan], cariShift, jam(11, 0));
  assert.equal(grup.length, 2);
  const lama = grup.find((g) => g.ref === 'AVI-G5')!;
  assert.deepEqual(lama.anggota, [a.id, b.id]);
  // Scan susulan di jendela yang sama menjadi grup baru, bukan menumpang grup lama.
  assert.equal(grup.find((g) => g.ref !== 'AVI-G5')!.ref, `AVI-G${susulan.id}`);
}

// Pabrik tanpa master jam kerja: jendela polos kelipatan 10 menit.
{
  const { grup } = kelompokkanProduksi([scan(jam(10, 4), { plantId: 2 })], cariShift, jam(11, 0));
  assert.deepEqual(grup[0]!.jendela, { dari: jam(10, 0), sampai: jam(10, 10) });
  assert.equal(grup[0]!.shift, null);
}

// Rujukan dan CHR_WO_NUMBER muat di kolomnya dan tidak bisa saling menjadi awalan.
{
  assert.equal(rujukanGrup([30, 12, 40]), 'AVI-G12');
  const wo = nomorWoGrup('AVI-G123456789', { dari: jam(23, 50), sampai: jam(0, 0, 16) });
  assert.equal(wo, 'AVI-G123456789 2350-0000');
  assert.ok(wo.length <= LEBAR.produksi.CHR_WO_NUMBER);
  assert.ok(!'AVI-G1234 1000-1010'.startsWith('AVI-G123 '));
}

console.log('grup-produksi: lulus');
