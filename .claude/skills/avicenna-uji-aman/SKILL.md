---
name: avicenna-uji-aman
description: Cara aman membaca data, menyiapkan data trial, dan mensimulasikan scan Avicenna terhadap DB sungguhan (172.18.3.73) tanpa ikut terkirim ke staging SAP. Pakai setiap kali diminta cek data, simulasi scan/pulling/delivery, membuat loading list trial, atau menguji alur produksi di luar layar.
---

# Uji aman di Avicenna

DB pengembangan Avicenna adalah DB yang juga dipakai trial di lantai produksi,
dan `STAGING_PUSH_ENABLED=true`. Scan yang tersimpan dengan rute SAP aktif akan
dikirim ke staging SAP (`A_DB_MRP` di MSSQL) oleh worker. Jadi setiap uji harus
memilih satu dari tiga jalur di bawah, tidak ada jalur keempat.

| Jalur | Kapan | Jejak di DB |
|---|---|---|
| **Baca saja** | cek data, menjawab "sudah ada belum?" | tidak ada |
| **Uji lalu rollback** | membuktikan alur/penolakan berjalan | tidak ada |
| **Simulasi tersimpan** | user mau memeriksa hasilnya sendiri | ada, ditandai simulasi, outbox SAP `SKIPPED` |

## Aturan keras

1. **Jangan menulis ke DB tanpa izin user di percakapan ini.** Izin sebelumnya
   tidak berlaku untuk tugas berikutnya. Migrasi dan perubahan master data
   (part, rute, customer, flag) selalu ditanyakan dulu.
2. **Jangan matikan server user** (`pnpm dev`, API :3001, web :3000) dan jangan
   menjalankan instance API kedua ke DB sungguhan. Simulasi memanggil service
   langsung lewat script, bukan lewat HTTP ke API kedua.
3. **Jangan pernah menampilkan password** dari `.env`, bella, atau sumber VB.
   Baca `.env` di dalam script; jangan `cat .env`.
4. **Staging MSSQL hanya SELECT.**
5. **Commit/push hanya kalau diminta.** Script uji (`*.tmp.ts`) tidak pernah
   ikut di-commit; pindahkan keluar dari `apps/api/src` setelah dipakai.

## Jalur 1: baca saja

Pakai [scripts/q.cjs](scripts/q.cjs). Script itu membuka sesi
`default_transaction_read_only = on`, jadi salah ketik `update` pun ditolak DB.

```bash
# dari root repo; nama tabel/kolom huruf besar wajib pakai tanda kutip ganda
node --env-file=.env .claude/skills/avicenna-uji-aman/scripts/q.cjs 'select count(*) from production."TT_HISTORY_SCAN"'
```

Nama skema tidak bisa ditebak dari nama tabel. Cek dulu kalau ragu:

```sql
select table_schema, table_name from information_schema.tables
where table_name ilike '%LOADING%';
```

Yang sering salah tebak:

| Tabel | Skema |
|---|---|
| `TM_PLANT` | `org` |
| `TM_LINE` | `master` |
| `TM_LOCATION`, `TT_STOCK_MUTATION` (qty di `FLT_QTY`) | `inventory` |
| `TT_HISTORY_SCAN` (scan, `scanEvents` di kode) | `production` |
| `TT_SAP_OUTBOX` (`CHR_STATUS`, `FLG_SIMULATION`) | `sap` |

Skema lain: `kanban`, `logistics`, `quality`, `machine`. Definisi lengkap ada
di `packages/db/src/schema/`.

## Jalur 2 dan 3: simulasi lewat service sungguhan

Salin [templates/simulasi.tmp.ts](templates/simulasi.tmp.ts) ke
`apps/api/src/<nama>.tmp.ts` (harus di dalam `src` supaya import relatifnya
jalan), isi bagian `SKENARIO`, lalu:

```bash
cd apps/api
pnpm exec tsx --env-file=../../.env src/<nama>.tmp.ts UJI     # selalu rollback
pnpm exec tsx --env-file=../../.env src/<nama>.tmp.ts COMMIT  # hanya setelah user setuju
mv src/<nama>.tmp.ts <scratchpad>/                             # jangan tinggal di src
```

Kenapa polanya begitu:

- **Semua jalan di satu transaksi.** Mode `UJI` melempar `Rollback` di akhir,
  jadi tidak ada yang tersimpan. Jalankan `UJI` dulu sampai semua `assert`
  lolos, baru minta izin untuk `COMMIT`.
- **Queue dan realtime di-stub.** Job stok (yang nanti membuat mutasi stok dan
  baris outbox SAP) dikumpulkan di array dan baru dimasukkan ke queue BullMQ
  `stock` setelah transaksi commit. Kalau job masuk lebih dulu, worker bisa
  membaca scan sebelum penandanya terpasang.
- **Penanda simulasi dipasang sebelum commit.** Setiap scan baru diberi
  `CHR_META.simulasi = true` dan `CHR_META.sapRoute.productionEnabled = false`.
  Saat worker mengumpulkan outbox, baris produksi dari scan ini menjadi
  `SKIPPED`, tidak dikirim ke staging. Template meng-`assert` ini; jangan hapus.
- **Jeda ±1 detik antar scan.** Beberapa pengecekan duplikat memakai waktu scan.

### Data trial untuk delivery

- Nomor loading list yang diawali `LL-TRIAL-` otomatis dianggap simulasi
  (`FLG_SIMULATION` di outbox, GI delivery tidak dikirim). Selalu pakai awalan
  ini untuk loading list/DN buatan, misalnya `LL-TRIAL-ADM-20261125-01`.
- Nomor unit buatan pakai pola yang jelas palsu, misalnya `01SIM<yymmdd><urut>`,
  supaya mudah dicari dan dibersihkan.

## Setelah COMMIT: periksa dan laporkan

1. Tunggu worker memproses job (±1–2 menit), lalu cek outbox dengan jalur 1:
   ```sql
   select "CHR_STATUS", "FLG_SIMULATION", count(*) from sap."TT_SAP_OUTBOX"
   where "CHR_SOURCE_TABLE" = 'TT_HISTORY_SCAN' and "INT_SOURCE_ID" in (<id scan>)
   group by 1, 2;
   ```
   Harus `SKIPPED` atau `FLG_SIMULATION = true`. Kalau ada `PENDING` biasa,
   segera beri tahu user; jangan coba "membereskan" sendiri.
2. Laporkan ke user: id scan yang dibuat, nomor unit/label/loading list, status
   kanban, mutasi stok, dan sisa langkah yang sengaja ditinggal untuk trial fisik.
3. Tawarkan pembersihan data simulasi, tapi jangan jalankan tanpa diminta.
