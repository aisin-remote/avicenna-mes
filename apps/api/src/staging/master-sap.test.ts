import assert from 'node:assert/strict';
import { ServiceUnavailableException } from '@nestjs/common';
import { getEntityDef } from '@avicenna/contracts';
import {
  KOLOM_SAP,
  nomorPart,
  partHanyaStaging,
  slocSepakat,
  susunDaftar,
  type EntitasSap,
} from './master-sap';
import { MasterSapService } from './master-sap.service';

// Kolom SAP di sini harus sama dengan kolom terkunci di layar, dikurangi kuncinya.
const KUNCI = ['plantId', 'partNumber', 'code', 'customerId', 'partId'];
for (const e of Object.keys(KOLOM_SAP) as EntitasSap[]) {
  const terkunci = getEntityDef(e)
    .fields.filter((f) => f.dariStaging && !KUNCI.includes(f.name))
    .map((f) => f.name);
  assert.deepEqual([...KOLOM_SAP[e]].sort(), terkunci.sort(), e);
}

assert.equal(nomorPart('42310110220    LD0 '), '42310110220LD0');

const pv = (sloc: string | null, n = '0001') => ({ pv: n, workCenter: 'X', sloc });
assert.equal(slocSepakat([pv('FG70'), pv('FG70')]), 'FG70');
assert.equal(slocSepakat([pv('FG70'), pv('RE70')]), null, 'beda antar PV tidak ditebak');
assert.equal(slocSepakat([pv(null), pv('FG70')]), 'FG70');
assert.equal(slocSepakat([]), null);

const rows = [
  { id: 1, name: 'Cover', qty: 5, plantId: 1 },
  { id: 2, name: null, qty: 1, plantId: 2 },
  { id: 3, name: 'Arm cover', qty: null, plantId: 2 },
];
const dasar = { kolomCari: ['name'], sama: {}, urut: 'name', page: 1, perPage: 10 };
const ids = (p: Partial<Parameters<typeof susunDaftar>[1]>) =>
  susunDaftar(rows, { ...dasar, ...p }).data.map((r) => r.id);
assert.deepEqual(ids({}), [3, 1, 2], 'kosong di belakang');
assert.deepEqual(ids({ dir: 'desc' }), [2, 1, 3]);
assert.deepEqual(ids({ q: 'COVER' }), [3, 1]);
assert.deepEqual(ids({ sama: { plantId: 2 } }), [3, 2]);
assert.deepEqual(ids({ urut: 'qty' }), [2, 1, 3]);
const hal2 = susunDaftar(rows, { ...dasar, page: 2, perPage: 2 });
assert.deepEqual([hal2.data.length, hal2.total], [1, 3]);

// Part yang hanya ada di staging: tampil dengan sebabnya, bukan hilang diam-diam.
const hanya = partHanyaStaging(
  [
    { nomor: 'LOKAL   ', nama: 'sudah terdaftar' },
    { nomor: '42213013940       ', nama: 'REGULATOR ', back: 'GW08  ', qty: 1 },
    { nomor: '42213013940', nama: 'dobel' },
    { nomor: 'BARU', nama: null },
    { nomor: 'PUNYA-AII', nama: 'pabrik lain' },
  ],
  [
    { nomor: 'BARU  ', plant: '600' },
    { nomor: 'BARU', plant: '800 ' },
    { nomor: 'PUNYA-AII', plant: '600' },
  ],
  new Set(['LOKAL']),
  new Set(['700', '800', '900']),
);
assert.deepEqual(
  hanya.map((p) => [p.id, p.partNumber, p.name, p.backNumber, p.catatanStaging]),
  [
    [-1, '42213013940', 'REGULATOR', 'GW08', 'Belum punya pabrik/proses di staging'],
    [-2, 'BARU', 'BARU', null, 'Belum ditarik ke Avicenna'],
  ],
);

// Staging mati: gagal dengan jelas, tidak kembali ke nilai lokal.
void (async () => {
  const mati = new MasterSapService(
    {} as never,
    { query: async () => Promise.reject(new Error('ETIMEOUT')) } as never,
    {} as never,
  );
  (mati as unknown as { logger: { error: () => void } }).logger.error = () => undefined;
  await assert.rejects(
    mati.lengkapi('customers', [{ code: 'A', name: 'lokal' }]),
    ServiceUnavailableException,
  );
  console.log('master-sap: lulus');
})();
