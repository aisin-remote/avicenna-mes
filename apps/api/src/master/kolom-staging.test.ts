import assert from 'node:assert/strict';
import { buildCreateSchema, getEntityDef } from '@avicenna/contracts';
import { kolomStagingDiubah } from './kolom-staging';

const part = getEntityDef('parts');
const lama = {
  plantId: 2,
  partNumber: '423120-14170-AA7',
  name: 'COVER',
  backNumber: 'KPJ9',
  uom: null,
  qtyPerKanban: 8,
  outputLocationId: 12,
  trackingMode: 'QUANTITY',
};

// Nilai sama — termasuk angka vs teks dan kosong vs null — bukan perubahan.
assert.deepEqual(
  kolomStagingDiubah(
    part,
    { partNumber: '423120-14170-AA7', qtyPerKanban: '8', uom: '', plantId: 2 },
    lama,
  ),
  [],
);

// Kolom milik Avicenna boleh berubah.
assert.deepEqual(
  kolomStagingDiubah(part, { trackingMode: 'SERIAL', photoPath: 'a.jpg' }, lama),
  [],
);

// Setiap kolom SAP yang nilainya diganti disebut, urut seperti formulir.
assert.deepEqual(
  kolomStagingDiubah(part, { name: 'COVER BARU', qtyPerKanban: 16, outputLocationId: null }, lama),
  ['name', 'outputLocationId', 'qtyPerKanban'],
);

// Part Customer: Back No Customer (kode RFID TMMIN) bebas, nomor part customer terkunci.
const cp = getEntityDef('customer-parts');
const baris = {
  customerId: 5,
  customerPartNumber: '5716A705HC',
  partId: 9,
  customerBackNumber: null,
};
assert.deepEqual(kolomStagingDiubah(cp, { customerBackNumber: 'D403' }, baris), []);
assert.deepEqual(kolomStagingDiubah(cp, { customerPartNumber: '5716A705HD' }, baris), [
  'customerPartNumber',
]);

// Keempat master dari staging ditandai; master lain tidak.
for (const e of ['parts', 'customers', 'suppliers', 'customer-parts'] as const) {
  assert.equal(getEntityDef(e).dariStaging, true, e);
}
for (const e of ['lines', 'customer-label-formats', 'part-pairings', 'part-processes'] as const) {
  assert.ok(!getEntityDef(e).dariStaging, e);
  assert.ok(
    getEntityDef(e).fields.every((f) => !f.dariStaging),
    e,
  );
}

// Skema tidak berubah: tarik master dan skrip tetap memakai bentuk yang sama.
assert.ok(buildCreateSchema('parts').shape.partNumber);

console.log('kolom-staging: lulus');
