'use server';

import { revalidatePath } from 'next/cache';
import type { AlasanDiamInput } from '@avicenna/contracts';
import { apiFetch, ApiRequestError } from '@/lib/api';

/** Mengisi alasan satu selang line diam. Null = tersimpan. */
export async function alasanDiamAction(
  id: number,
  input: AlasanDiamInput,
): Promise<{ error: string } | null> {
  try {
    await apiFetch(`/laporan/diam/${id}/alasan`, { method: 'POST', body: JSON.stringify(input) });
    revalidatePath('/produksi/laporan');
    return null;
  } catch (err) {
    if (err instanceof ApiRequestError) {
      const m = (err.body as { message?: string | string[] } | undefined)?.message;
      return { error: Array.isArray(m) ? m.join(', ') : (m ?? err.message) };
    }
    return { error: 'Tidak bisa menghubungi server.' };
  }
}
