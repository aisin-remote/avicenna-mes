'use client';

import { useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import { TimerOff } from 'lucide-react';
import type { DaftarDiam, DiamTanpaCatatan } from '@avicenna/contracts';
import { alasanDiamAction } from '@/app/(app)/produksi/laporan/actions';
import { Card, CardHeader } from '../ui/card';
import { Table, Td, Th, Tr } from '../ui/table';
import { useToast } from '../ui/toast';

const jam = (iso: string) =>
  new Date(iso).toLocaleTimeString('id-ID', {
    hour: '2-digit',
    minute: '2-digit',
    timeZone: 'Asia/Jakarta',
  });

/**
 * Line yang diam lebih dari dua kali waktu wajar satu box tanpa tombol Berhenti
 * ditekan. Waktunya sudah dipotong dari net time ke SAP; leader hanya mengisi
 * alasannya.
 */
export function DiamTanpaCatatanCard({ daftar }: { daftar: DaftarDiam }) {
  return (
    <Card tabel className="mb-5">
      <CardHeader
        icon={TimerOff}
        title="Diam tanpa catatan"
        subtitle={
          daftar.belumDiisi > 0
            ? `${daftar.belumDiisi} belum diberi alasan`
            : 'Semua sudah diberi alasan'
        }
      />
      <Table>
        <thead>
          <tr>
            <Th>Tanggal</Th>
            <Th>Line</Th>
            <Th>Part</Th>
            <Th>Jam</Th>
            <Th align="right">Menit</Th>
            <Th>Alasan</Th>
          </tr>
        </thead>
        <tbody>
          {daftar.data.map((d) => (
            <Baris key={d.id} d={d} />
          ))}
        </tbody>
      </Table>
    </Card>
  );
}

function Baris({ d }: { d: DiamTanpaCatatan }) {
  const toast = useToast();
  const router = useRouter();
  const [alasan, setAlasan] = useState(d.reasonId ? String(d.reasonId) : '');
  const [keterangan, setKeterangan] = useState(d.keterangan ?? '');
  const [pending, startTransition] = useTransition();
  const berubah =
    alasan !== (d.reasonId ? String(d.reasonId) : '') || keterangan.trim() !== (d.keterangan ?? '');
  // Alasan yang sudah dinonaktifkan di master tetap tampil untuk baris yang memakainya.
  const pilihan =
    d.reasonId && !d.pilihan.some((p) => p.id === d.reasonId)
      ? [{ id: d.reasonId, name: d.reasonName ?? '—' }, ...d.pilihan]
      : d.pilihan;

  const simpan = () =>
    startTransition(async () => {
      const galat = await alasanDiamAction(d.id, {
        reasonId: Number(alasan),
        keterangan: keterangan.trim() || undefined,
      });
      if (galat) {
        toast.galat(galat.error);
        return;
      }
      toast.ok(`Alasan ${d.lineCode} tersimpan.`);
      router.refresh();
    });

  return (
    <Tr>
      <Td className="tabular whitespace-nowrap">{d.tanggal}</Td>
      <Td strong>
        {d.lineCode}
        <span className="block text-[12px] font-normal text-ink-muted">{d.lineName}</span>
      </Td>
      <Td className="tabular">{d.backNumber ?? d.partNumber ?? '—'}</Td>
      <Td className="tabular whitespace-nowrap">
        {jam(d.dari)}–{jam(d.sampai)}
      </Td>
      <Td className="tabular text-right">{d.menit}</Td>
      <Td>
        <div className="flex flex-wrap items-center gap-2">
          <select
            value={alasan}
            onChange={(e) => setAlasan(e.target.value)}
            aria-label={`Alasan ${d.lineCode} ${jam(d.dari)}`}
            className="h-9 rounded-lg border border-line bg-surface px-2.5 text-[13px] outline-none focus:border-ink"
          >
            <option value="">Pilih alasan…</option>
            {pilihan.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
          <input
            value={keterangan}
            onChange={(e) => setKeterangan(e.target.value)}
            maxLength={200}
            placeholder="Keterangan (opsional)"
            aria-label={`Keterangan ${d.lineCode} ${jam(d.dari)}`}
            className="h-9 w-48 rounded-lg border border-line bg-surface px-2.5 text-[13px] outline-none focus:border-ink"
          />
          {berubah ? (
            <button
              type="button"
              disabled={pending || !alasan}
              onClick={simpan}
              className="h-9 rounded-full bg-accent px-4 text-[13px] font-semibold text-white transition-colors hover:bg-accent-soft disabled:opacity-50"
            >
              {pending ? 'Menyimpan…' : 'Simpan'}
            </button>
          ) : d.npk ? (
            <span className="text-[12px] text-ink-muted">NPK {d.npk}</span>
          ) : null}
        </div>
      </Td>
    </Tr>
  );
}
