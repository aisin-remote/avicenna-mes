'use client';

import { useEffect, useId, useRef, useState, useTransition } from 'react';
import { Copy, Check, Database, Loader2, Search, X } from 'lucide-react';
import { traceOutboxAction } from '@/app/(app)/sap/actions';
import type { TabelTrace, TraceDokumen } from '@/lib/sap-api';
import { cn } from '../ui/cn';

/**
 * Dokumen asal di antrean SAP yang bisa diklik untuk melihat jejaknya:
 * tabel apa saja yang disentuh, di Avicenna dan di staging, dengan baris dan
 * nama kolom aslinya (Handika, 3 Des 2026).
 */
export function OutboxDetail({
  id,
  sourceTable,
  sourceId,
}: {
  id: number;
  sourceTable: string;
  sourceId: number;
}) {
  const [buka, setBuka] = useState(false);
  return (
    <>
      <button
        type="button"
        onClick={() => setBuka(true)}
        className="group inline-flex items-center gap-1.5 text-left font-semibold whitespace-nowrap hover:text-accent"
      >
        <Search className="size-3.5 shrink-0 text-ink-muted group-hover:text-accent" aria-hidden />
        <span className="underline decoration-line-strong underline-offset-4 group-hover:decoration-accent">
          {sourceTable}
          <span className="font-normal text-ink-muted"> #{sourceId}</span>
        </span>
      </button>
      {buka ? <DialogJejak id={id} tutup={() => setBuka(false)} /> : null}
    </>
  );
}

function DialogJejak({ id, tutup }: { id: number; tutup: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const judulId = useId();
  const [data, setData] = useState<TraceDokumen | null>(null);
  const [galat, setGalat] = useState<string | null>(null);
  const [memuat, mulai] = useTransition();

  useEffect(() => {
    ref.current?.showModal();
    mulai(async () => {
      const res = await traceOutboxAction(id);
      if ('error' in res) setGalat(res.error);
      else setData(res);
    });
  }, [id]);

  return (
    <dialog
      ref={ref}
      aria-labelledby={judulId}
      onCancel={(e) => {
        e.preventDefault();
        tutup();
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget) tutup();
      }}
      className="m-auto max-h-[90dvh] w-[min(1200px,94vw)] overflow-y-auto rounded-lg border border-line bg-card p-0 text-ink shadow-xl backdrop:bg-black/50"
    >
      <header className="sticky top-0 z-10 flex items-start justify-between gap-4 border-b border-line bg-card px-5 py-4">
        <div className="min-w-0">
          <h2 id={judulId} className="text-[17px] font-bold">
            Jejak dokumen outbox #{id}
          </h2>
          {data ? (
            <p className="tabular mt-1 text-[13px] text-ink-muted">
              {data.docType} · {data.status} · rujukan staging <Kode>{data.rujukan}</Kode>
              {data.stagingNumber != null ? (
                <>
                  {' '}
                  · INT_NUMBER <Kode>{String(data.stagingNumber)}</Kode>
                </>
              ) : null}
            </p>
          ) : null}
        </div>
        <button
          type="button"
          aria-label="Tutup"
          onClick={tutup}
          className="shrink-0 rounded-full border border-line bg-card p-2 text-ink-muted transition-colors hover:border-line-strong hover:bg-surface hover:text-ink"
        >
          <X className="size-4" aria-hidden />
        </button>
      </header>

      <div className="space-y-6 p-5">
        {memuat && !data ? (
          <p className="flex items-center gap-2 text-[14px] text-ink-muted">
            <Loader2 className="size-4 animate-spin" aria-hidden /> Membaca Avicenna dan staging…
          </p>
        ) : null}
        {galat ? <p className="text-[14px] text-ng">{galat}</p> : null}

        {data ? (
          <>
            <Bagian judul="Avicenna (PostgreSQL)">
              {data.avicenna.map((t) => (
                <KartuTabel key={t.tabel} t={t} />
              ))}
            </Bagian>
            <Bagian judul={`Staging SAP (${data.staging.database ?? 'database belum diisi'})`}>
              {data.staging.catatan ? (
                <p className="rounded-lg border border-warn/40 bg-warn/10 px-3 py-2 text-[13px] text-warn">
                  {data.staging.catatan}
                </p>
              ) : null}
              {data.staging.tabel.map((t) => (
                <KartuTabel key={t.tabel} t={t} />
              ))}
            </Bagian>
          </>
        ) : null}
      </div>
    </dialog>
  );
}

function Bagian({ judul, children }: { judul: string; children: React.ReactNode }) {
  return (
    <section>
      <h3 className="mb-3 flex items-center gap-2 text-[13px] font-bold tracking-wide text-ink-muted uppercase">
        <Database className="size-4 text-accent" aria-hidden />
        {judul}
      </h3>
      <div className="space-y-4">{children}</div>
    </section>
  );
}

function KartuTabel({ t }: { t: TabelTrace }) {
  const kolom = [...new Set(t.baris.flatMap((b) => Object.keys(b)))];
  return (
    <div className="rounded-lg border border-line">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line bg-surface px-3 py-2">
        <div className="min-w-0">
          <p className="tabular text-[14px] font-bold">
            {t.tabel} <span className="font-normal text-ink-muted">· {t.baris.length} baris</span>
          </p>
          <p className="tabular mt-0.5 flex items-center gap-1.5 text-[12px] text-ink-muted">
            WHERE {t.kunci}
            <Salin teks={`SELECT * FROM ${namaQuery(t)} WHERE ${t.kunci}`} />
          </p>
          {t.catatan ? <p className="mt-0.5 text-[12px] text-ink-muted">{t.catatan}</p> : null}
        </div>
      </div>

      {t.baris.length === 0 ? (
        <p className="px-3 py-3 text-[13px] text-ink-muted">Tidak ada baris.</p>
      ) : t.baris.length === 1 ? (
        // Satu baris dibaca lebih mudah sebagai daftar kolom = nilai.
        <dl className="grid gap-x-6 gap-y-1.5 px-3 py-3 sm:grid-cols-2 lg:grid-cols-3">
          {kolom.map((k) => (
            <div key={k} className="min-w-0">
              <dt className="tabular text-[11px] font-semibold text-ink-muted">{k}</dt>
              <dd className="tabular text-[13px] break-words">
                <Nilai v={t.baris[0]![k]} />
              </dd>
            </div>
          ))}
        </dl>
      ) : (
        <div className="scroll-slim overflow-x-auto">
          <table className="w-full border-collapse text-[12.5px]">
            <thead>
              <tr>
                {kolom.map((k) => (
                  <th
                    key={k}
                    className="tabular border-b border-line px-3 py-2 text-left text-[11px] font-semibold whitespace-nowrap text-ink-muted"
                  >
                    {k}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {t.baris.map((b, i) => (
                <tr key={i} className="border-b border-line last:border-0">
                  {kolom.map((k) => (
                    <td key={k} className="tabular max-w-[320px] px-3 py-1.5 align-top whitespace-nowrap">
                      <Nilai v={b[k]} />
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

/** Postgres butuh tanda kutip untuk nama tabel berhuruf besar; SQL Server tidak. */
function namaQuery(t: TabelTrace): string {
  if (t.sistem === 'staging') return t.tabel;
  const [skema, tabel] = t.tabel.split('.');
  return tabel ? `${skema}."${tabel}"` : `"${skema}"`;
}

function Nilai({ v }: { v: unknown }) {
  if (v === null || v === undefined) return <span className="text-ink-muted/70">NULL</span>;
  if (typeof v === 'object') {
    const json = JSON.stringify(v, null, 2);
    return (
      <details className="max-w-full">
        <summary className="cursor-pointer text-accent">JSON ({json.length} karakter)</summary>
        <pre className="scroll-slim mt-1 max-h-72 overflow-auto rounded-lg bg-surface p-2 text-[11.5px] whitespace-pre">
          {json}
        </pre>
      </details>
    );
  }
  if (v === '') return <span className="text-ink-muted/70">''</span>;
  return <>{String(v)}</>;
}

function Kode({ children }: { children: React.ReactNode }) {
  return <code className="rounded bg-surface px-1.5 py-0.5 text-[12px] text-ink">{children}</code>;
}

function Salin({ teks }: { teks: string }) {
  const [ok, setOk] = useState(false);
  return (
    <button
      type="button"
      title="Salin query"
      aria-label="Salin query"
      onClick={() => {
        void navigator.clipboard?.writeText(teks).then(() => {
          setOk(true);
          setTimeout(() => setOk(false), 1200);
        });
      }}
      className={cn('rounded p-0.5 transition-colors hover:bg-card hover:text-ink', ok && 'text-ok')}
    >
      {ok ? <Check className="size-3.5" aria-hidden /> : <Copy className="size-3.5" aria-hidden />}
    </button>
  );
}
