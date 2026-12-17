'use client';

import { useCallback, useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import { motion } from 'motion/react';
import { Plus, Pencil, Trash2, Check, X } from 'lucide-react';
import { nadaTombol } from '@avicenna/contracts';
import type { EntityDef, MasterEntity } from '@avicenna/contracts';
import { MasterForm, type PilihanDariMaster, type RefOptions } from './master-form';

import { deleteMasterAction } from '@/app/(app)/master/actions';
import { durations, easeSoft } from '../motion/transitions';
import { cn } from '../ui/cn';
import { urlFotoPart } from '@/lib/foto-part';
import { useToast } from '../ui/toast';

type Row = Record<string, unknown> & {
  id: number;
  /** Terisi = baris hanya ada di staging SAP: tampil, tetapi tidak bisa diubah atau dihapus. */
  catatanStaging?: string;
};

/**
 * Tabel data master beserta aksinya.
 *
 * Komponen klien karena harus mengelola keadaan panel formulir dan konfirmasi
 * hapus. Definisi entitas dioper dari server — isinya hanya string, angka, dan
 * array, jadi aman melewati batas RSC (berbeda dengan komponen ikon).
 */
export function MasterTable({
  def,
  entity,
  rows,
  options,
  pilihanDariMaster,
  refLabels,
  disaring,
}: {
  def: EntityDef;
  entity: MasterEntity;
  rows: Row[];
  options: RefOptions;
  /** Pilihan untuk kolom yang daftarnya hidup di master lain (jenis proses). */
  pilihanDariMaster?: PilihanDariMaster;
  /** Peta id -> label untuk kolom referensi, disiapkan di server. */
  refLabels: Record<string, Record<string, string>>;
  /** Ada pencarian/filter aktif; membedakan hasil kosong dari master yang benar-benar kosong. */
  disaring: boolean;
}) {
  const [formOpen, setFormOpen] = useState(false);
  const [editing, setEditing] = useState<Row | null>(null);
  /**
   * Dinaikkan setiap kali panel dibuka, dipakai sebagai `key` MasterForm.
   *
   * useActionState menyimpan hasil terakhir. Tanpa remount, `state.ok` dari
   * penyimpanan sebelumnya masih bernilai true saat panel dibuka lagi, dan
   * efek penutup langsung menutupnya kembali — panel seolah tidak mau terbuka.
   */
  const [formKey, setFormKey] = useState(0);

  /*
   * Identitasnya dijaga tetap.
   *
   * Arrow yang ditulis langsung di JSX berubah tiap render, dan prop yang
   * berubah-ubah itu pernah memicu putaran refresh tanpa henti pada formulir.
   */
  const tutupFormulir = useCallback(() => setFormOpen(false), []);
  const [confirmId, setConfirmId] = useState<number | null>(null);
  const [pending, startTransition] = useTransition();
  const router = useRouter();
  const toast = useToast();

  const listFields = def.fields.filter((f) => f.inList);

  function openCreate() {
    setEditing(null);
    setFormKey((k) => k + 1);
    setFormOpen(true);
  }

  function openEdit(row: Row) {
    setEditing(row);
    setFormKey((k) => k + 1);
    setFormOpen(true);
  }

  function doDelete(id: number) {
    const fd = new FormData();
    fd.set('__entity', entity);
    fd.set('__id', String(id));
    startTransition(async () => {
      const res = await deleteMasterAction({}, fd);
      /*
       * Toast, bukan banner di atas tabel. Tombol hapus ada di baris ke-40
       * tabel yang panjang; banner 2.000 piksel di atasnya tidak pernah
       * terbaca, dan orangnya mengira tombolnya tidak jalan.
       */
      if (res.error) {
        toast.galat(res.error, `${def.singular} tidak terhapus`);
        return;
      }
      setConfirmId(null);
      toast.ok(`${def.singular} dihapus.`);
      router.refresh();
    });
  }

  return (
    <>
      {def.dariStaging ? null : (
        <div className="mb-4 flex items-center justify-end">
          <motion.button
            type="button"
            onClick={openCreate}
            whileHover={{ scale: 1.02 }}
            whileTap={{ scale: 0.97 }}
            transition={{ duration: durations.fast, ease: easeSoft }}
            className="inline-flex h-11 items-center gap-2 rounded-full bg-accent px-5 text-[14px] font-semibold text-white transition-colors hover:bg-accent-soft"
          >
            <Plus className="size-[18px]" strokeWidth={2.4} aria-hidden />
            Tambah {def.singular}
          </motion.button>
        </div>
      )}

      <div className="scroll-slim overflow-x-auto rounded-lg border border-line bg-card">
        <table className="w-full border-collapse text-[14px]">
          <thead>
            <tr>
              {listFields.map((f) => (
                <th
                  key={f.name}
                  scope="col"
                  className={cn(
                    'whitespace-nowrap border-b border-line px-5 py-3 text-[12px] font-semibold uppercase tracking-wide text-ink-muted',
                    f.numeric ? 'text-right' : 'text-left',
                  )}
                >
                  {f.label}
                </th>
              ))}
              <th scope="col" className="w-px border-b border-line px-5 py-3">
                <span className="sr-only">Aksi</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.length === 0 ? (
              <tr>
                <td
                  colSpan={listFields.length + 1}
                  className="px-5 py-14 text-center text-[14px] text-ink-muted"
                >
                  {disaring ? (
                    <>Tidak ada {def.label.toLowerCase()} yang cocok dengan saringan.</>
                  ) : def.dariStaging ? (
                    <>Belum ada data {def.label.toLowerCase()}. Jalankan tarik master dari SAP.</>
                  ) : (
                    <>
                      Belum ada data {def.label.toLowerCase()}. Tekan
                      <span className="font-semibold text-ink"> Tambah {def.singular} </span>
                      untuk membuat yang pertama.
                    </>
                  )}
                </td>
              </tr>
            ) : (
              rows.map((row) => (
                <tr
                  key={row.id}
                  className="group transition-colors duration-150 last:[&>td]:border-b-0 hover:bg-surface"
                >
                  {listFields.map((f) => (
                    <td
                      key={f.name}
                      className={cn(
                        'border-b border-line px-5 py-3.5 text-ink-soft',
                        f.numeric && 'tabular text-right',
                      )}
                    >
                      {row.catatanStaging && row[f.name] === undefined ? (
                        // Kolom milik Avicenna belum ada isinya; tanpa ini status
                        // terbaca "Non-aktif", padahal part-nya belum terdaftar.
                        <span className="text-ink-muted">—</span>
                      ) : (
                        renderCell(
                          f.name,
                          row[f.name],
                          f.kind,
                          // Kolom referensi memakai peta id→label dari server;
                          // kolom pilihan memakai label dari registry.
                          f.kind === 'select' ? f.optionLabels : refLabels[f.name],
                        )
                      )}
                      {row.catatanStaging && f.name === 'partNumber' ? (
                        <span className="mt-1 block whitespace-nowrap text-[12px] font-medium text-warn">
                          {row.catatanStaging}
                        </span>
                      ) : null}
                    </td>
                  ))}
                  <td className="border-b border-line px-5 py-3.5">
                    <div className="flex items-center justify-end gap-1.5">
                      {row.catatanStaging ? null : confirmId === row.id ? (
                        <>
                          <span className="mr-1 text-[13px] text-ink-muted">Hapus?</span>
                          <button
                            type="button"
                            onClick={() => doDelete(row.id)}
                            disabled={pending}
                            aria-label="Ya, hapus"
                            className="grid size-9 place-items-center rounded-full bg-ng text-white transition-colors hover:opacity-90 disabled:opacity-50"
                          >
                            <Check className="size-4" strokeWidth={2.4} aria-hidden />
                          </button>
                          <button
                            type="button"
                            onClick={() => setConfirmId(null)}
                            aria-label="Batal"
                            className="grid size-9 place-items-center rounded-full border border-line bg-card text-ink-muted transition-colors hover:border-line-strong hover:bg-surface hover:text-ink"
                          >
                            <X className="size-4" strokeWidth={2.2} aria-hidden />
                          </button>
                        </>
                      ) : (
                        // Tombol aksi selalu terlihat, tidak disembunyikan
                        // sampai disapu kursor. Layar di lantai produksi banyak
                        // yang berupa layar sentuh, dan di sana hover tidak ada
                        // sama sekali — aksi yang hanya muncul saat hover
                        // menjadi mustahil ditemukan.
                        <>
                          <button
                            type="button"
                            onClick={() => openEdit(row)}
                            aria-label={`Ubah ${String(row.code ?? row.partNumber ?? row.id)}`}
                            className="grid size-9 place-items-center rounded-full border border-line bg-card text-ink-muted transition-colors hover:border-line-strong hover:bg-surface hover:text-ink"
                          >
                            <Pencil className="size-4" strokeWidth={1.8} aria-hidden />
                          </button>
                          <button
                            type="button"
                            onClick={() => setConfirmId(row.id)}
                            aria-label={`Hapus ${String(row.code ?? row.partNumber ?? row.id)}`}
                            className="grid size-9 place-items-center rounded-full border border-line bg-card text-ink-muted transition-colors hover:border-ng/40 hover:text-ng"
                          >
                            <Trash2 className="size-4" strokeWidth={1.8} aria-hidden />
                          </button>
                        </>
                      )}
                    </div>
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>

      <MasterForm
        key={formKey}
        def={def}
        entity={entity}
        row={editing}
        options={options}
        pilihanDariMaster={pilihanDariMaster}
        open={formOpen}
        onClose={tutupFormulir}
      />
    </>
  );
}

function renderCell(name: string, value: unknown, kind: string, labels?: Record<string, string>) {
  if (kind === 'boolean') {
    const on = Boolean(value);
    return (
      <span
        className={cn(
          'inline-flex items-center gap-1.5 rounded-full px-3 py-1.5 text-[12px] font-semibold',
          on ? 'bg-ok/10 text-ok' : 'bg-line text-ink-muted',
        )}
      >
        <span className={cn('size-1.5 rounded-full', on ? 'bg-ok' : 'bg-ink-muted')} />
        {on ? 'Aktif' : 'Non-aktif'}
      </span>
    );
  }

  if (kind === 'color') {
    const hex = value === null || value === undefined ? '' : String(value);
    const nada = nadaTombol(hex);
    if (!nada) return <span className="text-ink-muted">—</span>;
    /* Ditampilkan sebagai tombol kecil, bukan kotak warna: yang perlu dinilai
       orang saat memindai daftar adalah apakah tulisannya terbaca. */
    return (
      <span
        className="inline-flex items-center gap-2 rounded-full border px-3 py-1.5 text-[12px] font-bold uppercase tracking-wide"
        style={{ backgroundColor: nada.bg, borderColor: nada.border, color: nada.teks }}
      >
        {hex.toUpperCase()}
      </span>
    );
  }

  if (kind === 'image') {
    const url = urlFotoPart(value === null || value === undefined ? null : String(value));
    if (!url) return <span className="text-ink-muted">—</span>;
    // eslint-disable-next-line @next/next/no-img-element
    return <img src={url} alt="" className="size-10 rounded-lg object-cover" />;
  }

  if (kind === 'reference') {
    if (value === null || value === undefined) return <span className="text-ink-muted">—</span>;
    return labels?.[String(value)] ?? String(value);
  }

  if (value === null || value === undefined || value === '') {
    return <span className="text-ink-muted">—</span>;
  }

  if (kind === 'select') {
    return (
      <span className="inline-flex items-center rounded-full border border-line px-3 py-1.5 text-[12px]">
        {labels?.[String(value)] ?? String(value)}
      </span>
    );
  }

  return String(value);
}
