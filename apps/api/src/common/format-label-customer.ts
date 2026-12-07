import {
  and,
  customerLabelFormats,
  customers,
  eq,
  gt,
  isNull,
  or,
  type Database,
} from '@avicenna/db';
import type { AturanLabelCustomer, PartNumberFormat } from '@avicenna/domain';

/**
 * Format label kanban customer yang berlaku di satu pabrik — master
 * Format Label Customer (TM_CUST_LABEL_FORMAT), 7 Des 2026.
 *
 * Satu sumber untuk line FG (label menggantikan kartu internal) dan pulling
 * (label dicocokkan ke loading list dan ke box hasil line). Dulu pulling
 * membaca label dengan aturan kanban internal, sehingga label panjang seperti
 * TMMIN 39 karakter tidak pernah dikenali di sana.
 *
 * Format tanpa pabrik berlaku di semua pabrik. Format dan customer yang
 * nonaktif dilewati.
 */
export async function aturanLabelCustomer(
  db: Database,
  plantId: number | null | undefined,
): Promise<(AturanLabelCustomer & { formatId: number })[]> {
  try {
    return await dariMaster(db, plantId);
  } catch (err) {
    if (!tabelBelumAda(err)) throw err;
    return dariKolomCustomer(db);
  }
}

/**
 * Migrasi 0033 belum dijalankan di database ini: baca kolom lama master
 * Customer supaya layar stasiun tetap hidup. Hapus setelah 0033 berjalan di
 * semua server.
 */
async function dariKolomCustomer(db: Database) {
  const rows = await db
    .select({
      customerId: customers.id,
      partNumberFormat: customers.partNumberFormat,
      labelLength: customers.labelLength,
      labelPartStart: customers.labelPartStart,
      labelPartLength: customers.labelPartLength,
      labelSerialStart: customers.labelSerialStart,
      labelSerialLength: customers.labelSerialLength,
    })
    .from(customers)
    .where(and(eq(customers.isActive, true), gt(customers.labelLength, 0)));
  return rows.map((r) => ({
    ...r,
    formatId: 0,
    partNumberFormat: r.partNumberFormat as PartNumberFormat,
  }));
}

function tabelBelumAda(err: unknown): boolean {
  for (let e: unknown = err; e; e = (e as { cause?: unknown }).cause) {
    if ((e as { code?: string }).code === '42P01') return true;
  }
  return false;
}

async function dariMaster(db: Database, plantId: number | null | undefined) {
  const rows = await db
    .select({
      formatId: customerLabelFormats.id,
      customerId: customerLabelFormats.customerId,
      partNumberFormat: customers.partNumberFormat,
      labelLength: customerLabelFormats.labelLength,
      labelPartStart: customerLabelFormats.partStart,
      labelPartLength: customerLabelFormats.partLength,
      labelSerialStart: customerLabelFormats.serialStart,
      labelSerialLength: customerLabelFormats.serialLength,
    })
    .from(customerLabelFormats)
    .innerJoin(customers, eq(customers.id, customerLabelFormats.customerId))
    .where(
      and(
        eq(customerLabelFormats.isActive, true),
        eq(customers.isActive, true),
        plantId
          ? or(isNull(customerLabelFormats.plantId), eq(customerLabelFormats.plantId, plantId))
          : undefined,
      ),
    );
  return rows.map((r) => ({ ...r, partNumberFormat: r.partNumberFormat as PartNumberFormat }));
}

/** Panjang label customer yang dikenali di pabrik ini — layar FG memakainya untuk membedakan label dari part. */
export async function panjangLabelCustomer(
  db: Database,
  plantId: number | null | undefined,
): Promise<number[]> {
  const aturan = await aturanLabelCustomer(db, plantId);
  return [...new Set(aturan.map((a) => a.labelLength ?? 0).filter((n) => n > 0))].sort(
    (a, b) => a - b,
  );
}
