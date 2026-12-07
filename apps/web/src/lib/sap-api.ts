import 'server-only';
import { apiFetch } from './api';

export interface SapSummary {
  pending: number;
  /** Sudah mendarat di staging, MENUNGGU diproses SAP. Bukan status akhir. */
  sent: number;
  confirmed: number;
  rejected: number;
  failed: number;
  held: number;
  skipped: number;
  /** Apakah pendorongan ke database jembatan sudah dinyalakan. */
  pengirimanAktif: boolean;
  /** Trial manual hanya tersedia ketika push staging nyata mati. */
  simulasiAktif: boolean;
}

export interface StagingStatus {
  sambungan: {
    terkonfigurasi: boolean;
    tersambung: boolean;
    kurang: string[];
    sejak: string | null;
    galatTerakhir: string | null;
    config: {
      host: string | null;
      port: number | null;
      instance: string | null;
      database: string | null;
      user: string | null;
      encrypt: boolean;
      dorongAktif: boolean;
      tarikAktif: boolean;
      /** Tarik master BERKALA jalan — beda dari boleh/tidaknya menarik. */
      tarikBerkalaAktif: boolean;
    };
  };
  target: string;
}

export interface SapOutboxRow {
  id: number;
  plantCode: string | null;
  docType: string;
  movementType: string | null;
  sourceTable: string;
  sourceId: number;
  status: string;
  isSimulation: boolean;
  attempts: number;
  lastError: string | null;
  sapDocNumber: string | null;
  occurredAt: string;
  sentAt: string | null;
  confirmedAt: string | null;
}

export interface SapOutboxList {
  data: SapOutboxRow[];
  meta: { page: number; perPage: number; total: number; totalPages: number };
}

export function getSapSummary(): Promise<SapSummary> {
  return apiFetch<SapSummary>('/sap/summary');
}

/**
 * Keadaan sambungan ke database jembatan.
 *
 * Tanpa `?uji=true` — endpoint ini melaporkan keadaan terakhir tanpa menyentuh
 * jaringan. Mengujinya di sini berarti halaman ikut menggantung selama batas
 * waktu koneksi setiap kali SQL Server pabrik mati.
 */
export function getStagingStatus(): Promise<StagingStatus> {
  return apiFetch<StagingStatus>('/staging/status');
}

export function listSapOutbox(page = 1, perPage = 25, status = 'ALL'): Promise<SapOutboxList> {
  return apiFetch<SapOutboxList>(`/sap/outbox?page=${page}&perPage=${perPage}&status=${status}`);
}

/**
 * NG yang baris OK-nya sudah terdorong ke SAP sebelum NG-nya tercatat (kasus C).
 * NG yang ikut di baris produksinya sendiri (kasus A/B) tidak muncul di sini.
 */
export interface NgPerluKoreksi {
  jumlah: number;
  catatan: string;
  data: Array<{
    ngId: number;
    occurredAt: string;
    qty: number;
    partNumber: string | null;
    partName: string | null;
    serialNumber: string | null;
    lineCode: string | null;
    processType: string | null;
    outboxId: number;
    outboxStatus: string;
    stagingNumber: number | null;
  }>;
}

export function getNgPerluKoreksi(): Promise<NgPerluKoreksi> {
  return apiFetch<NgPerluKoreksi>('/sap/ng-perlu-koreksi?limit=100');
}

/** Satu tabel yang disentuh dokumen outbox, dengan baris apa adanya. */
export interface TabelTrace {
  sistem: 'avicenna' | 'staging';
  tabel: string;
  kunci: string;
  baris: Record<string, unknown>[];
  catatan?: string;
}

export interface TraceDokumen {
  id: number;
  docType: string;
  status: string;
  rujukan: string;
  stagingNumber: number | null;
  avicenna: TabelTrace[];
  staging: { database: string | null; tabel: TabelTrace[]; catatan: string | null };
}
