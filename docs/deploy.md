# Deploy ke server (Docker)

Ditulis untuk orang yang memegang server, bukan yang menulis kodenya.
Semua perintah dijalankan dari akar repo di server.

Untuk **server yang benar-benar baru** (kosong, belum pernah menjalankan
Avicenna), ikuti [`deploy-server-baru.md`](deploy-server-baru.md) lebih dulu —
di sana ada urutan persiapan, repo penampung, dan impor data. Dokumen ini menganggap
server sudah terpasang.

## Bentuknya

Dua tumpukan compose terpisah, disambung satu jaringan Docker:

```
compose.data.yml                    compose.app.yml
  postgres   (volume: pg_data)        migrate  sekali jalan, lalu mati
  valkey     (volume: valkey_data)    api      menunggu migrate sukses
  mosquitto                           web      menunggu api sehat
            └──────── jaringan avicenna-net ────────┘
```

**Kenapa dipisah.** Tumpukan aplikasi di-deploy ulang tiap ada perubahan;
data tidak boleh disentuh sama sekali. Dengan satu berkas, satu kali
`docker compose down -v` saat deploy — perintah yang tangan sudah hafal
mengetiknya untuk membersihkan — menghapus seluruh volume database produksi.
Pemisahan ini yang membuat perintah itu TIDAK BISA menyentuh data.

**Web memegang koneksi database sendiri.** Bukan salah tempel: halaman report
membacanya langsung lewat Server Component (`apps/web/src/lib/queries.ts`),
tanpa melewati API. Jadi `web` ikut di jaringan database, dan ada dua pool
koneksi — satu di api, satu di web.

## Sekali saja: pemasangan pertama

```bash
cp .env.production.example .env
```

Lalu isi `.env`. Yang wajib dibangkitkan:

```bash
openssl rand -base64 48     # tempel hasilnya ke JWT_SECRET
```

`DATABASE_URL` wajib — compose berhenti dengan pesan jelas kalau kosong, bukan
diam-diam menyambung ke tempat lain:

```bash
postgresql://<user>:<sandi>@<host>:5432/avicenna
```

`<host>` diisi `postgres` kalau memakai wadah database lokal (tumpukan data di
bawah), atau IP/hostname server Postgres lain kalau memakai database bersama.
Jaringan Docker tidak bisa menerjemahkan IP server luar, jadi isi alamatnya
apa adanya.

`POSTGRES_PASSWORD` juga wajib, tetapi hanya untuk tumpukan data lokal: nilai
itu yang dipakai saat database di wadah pertama kali dibuat. Kalau
`DATABASE_URL` menunjuk server lain, tumpukan data tetap dijalankan — jaringan
`avicenna-net` berasal dari sana — tapi database di dalamnya tidak dipakai
aplikasi.

Satu jebakan pada sandi: `DATABASE_URL` disalin apa adanya, jadi karakter
`@ : / ? #` di dalam sandi harus di-encode (`@` menjadi `%40`). Tanpa itu
pemisah host pada URL salah dibaca dan aplikasi menyambung ke tempat lain —
tanpa satu pun pesan yang menyebut soal sandi. Paling aman: huruf, angka, dan
tanda hubung saja.

```bash
# 1. Tumpukan data. Membuat jaringan avicenna-net yang dipakai aplikasi.
docker compose --env-file .env -f docker/compose.data.yml up -d

# 2. Tunggu Postgres sehat (pertama kali lebih lama — initdb berjalan).
docker compose --env-file .env -f docker/compose.data.yml ps

# 3. Tumpukan aplikasi. Migrasi jalan lebih dulu, otomatis.
docker compose --env-file .env -f docker/compose.app.yml up -d --build

# 4. Seed — SEKALI SAJA, dan wajib.
#    Tanpa ini tidak ada satu pun akun yang bisa masuk.
docker compose --env-file .env -f docker/compose.app.yml --profile tools run --rm seed
```

**`--env-file .env` bukan hiasan.** Tanpa itu, tempat yang dicari compose
bergantung versinya: ada yang membaca `.env` dari direktori kerja, ada yang
dari folder berkas compose (di sini `docker/`). Yang salah tempat tidak
menghasilkan galat yang jelas — variabel yang punya nilai bawaan diam-diam
memakai bawaannya, dan aplikasi menyala menunjuk database yang salah.
Menunjuknya sendiri membuat perilakunya sama di versi compose mana pun.

Buka `http://<server>:3000`, masuk dengan NPK `ADMIN` / `admin123`.

**Langsung ganti sandi ADMIN** lewat menu Administrasi → Pengguna. Sandi seed
tertulis di repo dan di dokumen ini.

## Deploy berikutnya

```bash
git pull
docker compose --env-file .env -f docker/compose.app.yml up -d --build
```

Itu saja. Migrasi baru ikut jalan sendiri lewat wadah `migrate`, dan API
menolak menyala kalau migrasinya gagal — lebih baik tidak melayani sama sekali
daripada melayani di atas skema yang belum lengkap.

Tumpukan data tidak disentuh.

### Setelah deploy yang membawa jenis proses atau SLOC baru

Migrasi hanya mengurus STRUKTUR. Yang mengurus isinya satu skrip tersendiri,
dijalankan dari akar repo di server (`/home/avicenna`):

```bash
# 1. Uji coba — melaporkan apa yang AKAN berubah, tidak menulis apa pun.
docker compose --env-file .env -f docker/compose.app.yml \
  --profile tools run --rm selaraskan

# 2. Kalau laporannya sudah cocok, baru menulis.
docker compose --env-file .env -f docker/compose.app.yml \
  --profile tools run --rm selaraskan \
  node node_modules/@avicenna/db/dist/selaraskan-blueprint.js --tulis
```

Yang dikerjakannya: mengisi kode SAP pabrik, membuat pabrik yang belum ada,
**mengganti nama** SLOC lama ke kode per pabrik (id dipertahankan, jadi seluruh
mutasi dan saldo ikut pindah nama bersamanya), membetulkan SLOC keluaran lini
sesuai jenis prosesnya, dan mendaftarkan rute proses yang belum ada — termasuk
pasangan `_FG` untuk setiap `_WIP`.

Aman diulang: dijalankan dua kali, yang kedua menjawab "tidak ada yang perlu
diubah". Yang ambigu — dua SLOC berjenis sama, atau kode tujuan sudah dipakai —
dilewati dan dilaporkan, bukan ditebak.

**Jangan memakai `seed` untuk ini.** Seed hanya MENAMBAH: pada database yang
SLOC-nya masih `WH00/WP01/PP02`, ia akan menambahkan `WH80/WP80/FG80` di
sebelahnya, lalu saldo stok terbelah antara dua kode yang sebenarnya satu
gudang yang sama — tanpa galat apa pun.

## Rilis otomatis (CI/CD)

Kode dikirim **langsung dari laptop ke server**, tidak lewat GitHub:

```
laptop ──git push server main──▶ repo penampung ──cron──▶ /home/avicenna ──▶ build
```

| Bagian | Letak di 172.18.3.70 |
|---|---|
| Repo penampung (bare) | `/home/aiia/gitrepo/avicenna-next.git` |
| Checkout yang di-build | `/home/avicenna`, `origin`-nya repo penampung di atas |

`avicenna.git` di folder `gitrepo` yang sama adalah aplikasi Laravel **lama**.
Jangan push ke sana.

Cron root tiap 5 menit menjalankan `docker/auto-deploy.sh` — fetch
`origin/main`, dan kalau HEAD tertinggal ia merge `--ff-only`, rebuild tumpukan
aplikasi, lalu cek `/health/ready`. Jejaknya di
`/var/log/avicenna-deploy.log` (rotasi mingguan).

```bash
# /etc/cron.d atau crontab root:
*/5 * * * * flock -n /tmp/avicenna-deploy.lock /home/avicenna/docker/auto-deploy.sh >> /var/log/avicenna-deploy.log 2>&1
```

### Menyiapkan laptop (sekali saja)

Pasang key SSH (port **2244**, bukan 22), lalu daftarkan remote `server`:

```bash
ssh-copy-id -i ~/.ssh/<key>.pub -p 2244 aiia@172.18.3.70
git remote add server ssh://aiia@172.18.3.70:2244/home/aiia/gitrepo/avicenna-next.git
git ls-remote server          # harus menjawab tanpa meminta sandi
```

Kalau key-nya bukan nama bawaan (`id_ed25519`, `id_rsa`), tunjuk di
`~/.ssh/config`:

```
Host 172.18.3.70
  User aiia
  Port 2244
  IdentityFile ~/.ssh/<key>
  IdentitiesOnly yes
```

### Merilis

Kerjakan di branch fitur → merge ke `main` → push ke server:

```bash
git push server main          # INI yang merilis ke produksi
git push origin main          # cadangan di GitHub, tidak merilis apa pun
```

Dalam ≤ 5 menit (+ waktu build) server membangunnya sendiri. Pantau sampai
muncul `SELESAI OK`:

```bash
ssh -p 2244 aiia@172.18.3.70 'tail -f /var/log/avicenna-deploy.log'
```

Kalau ada orang lain yang push ke GitHub, jalankan `git pull origin main` dulu
sebelum push ke server. Perubahan di GitHub tidak sampai ke server dengan
sendirinya.

Yang dijaga script, supaya tidak perlu diingat:

- Hanya `main` yang memicu. Push ke branch lain diabaikan.
- Hanya fast-forward yang diterima. Repo penampung menolak push paksa dan
  penghapusan branch; kalau riwayat tetap berbeda, deploy BERHENTI dan
  mencatat — tidak pernah `--force`.
- `flock` mencegah dua deploy tumpang tindih (build bisa lebih lama dari
  interval cron).
- Tumpukan data, seed, dan `.env` tidak pernah disentuh.
- **Build yang gagal mengembalikan HEAD ke commit sebelumnya.** Tanpa itu HEAD
  terlanjur maju ke commit yang gagal dibangun, perbandingan di awal script
  berikutnya berbunyi "sudah sama", dan rilisnya tidak pernah dicoba lagi:
  server menjalankan kode lama sementara git di server bilang semuanya
  mutakhir. Commit yang gagal dicatat di `/var/tmp/avicenna-deploy-gagal` dan
  dicoba ulang sejam sekali — cukup untuk menjemput gangguan sesaat (jaringan
  kantor putus saat `pnpm install`), tidak cukup untuk membuat server sibuk
  membangun kegagalan yang sama sepanjang hari. Tidak mau menunggu sejam:
  `sudo rm /var/tmp/avicenna-deploy-gagal`. Commit baru langsung diproses.
- Setelah deploy berhasil, `docker image prune -f` membuang image tanpa tag
  dari rilis sebelumnya. Tanpa itu disk server habis dalam hitungan bulan, dan
  yang pertama berhenti menulis adalah Postgres.

### Yang masih butuh internet

Pengambilan kode tidak lagi, tetapi build masih: paket npm (lihat
[Jaringan kantor](#jaringan-kantor)) dan image dasar Docker. Font tidak —
berkasnya ada di `apps/web/src/fonts`. Jangan kembali ke `next/font/google`:
build pernah gagal karena server tidak berhasil mengunduh font dari Google.

### Kembali mengambil dari GitHub

Sampai 17 Desember 2026 server mengambil dari GitHub. Alur itu diganti karena
server berhari-hari gagal menjangkaunya (`GAGAL: fetch origin` di log). Deploy
key-nya (read-only, SSH port 443) ada di sisi root. Untuk kembali:

```bash
cd /home/avicenna     # git di server (1.8) belum mengenal `git -C`
git remote set-url origin github-avicenna:aisin-remote/avicenna-mes.git
```

Pastikan `main` di GitHub tidak tertinggal dari yang sudah dirilis.

## Untuk pemasangan yang sudah berjalan

Tiga hal di bawah tidak ikut terbawa oleh `git pull` + rebuild, karena
menyangkut keadaan di server, bukan isi repo.

**1. Kepemilikan volume foto.** Volume `avicenna-foto` yang dibuat sebelum
image menyediakan `/data/foto` menjadi milik root, sedangkan API berjalan
sebagai `node` — unggah foto gagal dengan EACCES. Sekali saja:

```bash
docker run --rm -v avicenna-foto:/data/foto busybox chown -R 1000:1000 /data/foto
```

**2. `WEB_BIND` di `.env` server.** Masih `0.0.0.0` dari pemasangan pertama.
Ubah ke `127.0.0.1` begitu nginx berdiri, lalu `up -d` ulang tumpukan aplikasi.

**3. Letak `.env`.** Pastikan ada di akar repo (`/home/avicenna/.env`).
`auto-deploy.sh` menerima keduanya — akar repo lebih dulu, lalu `docker/.env` —
tetapi perintah di dokumen ini menganggapnya di akar.

## Pindah dari MySQL (sekali, saat rilis Postgres pertama)

Database aplikasi pindah dari MySQL ke PostgreSQL, dengan satu skema per modul
(`org`, `master`, `production`, `kanban`, `inventory`, `logistics`, `quality`,
`machine`, `sap`). Keputusannya: **mulai dari bersih** — data lama TIDAK
dipindahkan, master diisi ulang lewat seed dan tarik master.

Yang harus dikerjakan di server, berurutan:

```bash
# 1. Cadangkan MySQL lama dan SIMPAN, meski tidak dipakai lagi.
#    Ini satu-satunya jejak scan yang pernah terjadi sebelum pindah.
docker exec avicenna-mysql mysqldump -u root -p"$MYSQL_ROOT_PASSWORD" \
  --single-transaction --routines avicenna | gzip > avicenna-mysql-terakhir.sql.gz

# 2. Hentikan tumpukan data lama, lalu isi POSTGRES_* di .env
#    (MYSQL_* sudah tidak dibaca siapa pun).
docker compose --env-file .env -f docker/compose.data.yml down

# 3. Nyalakan tumpukan data baru. Wadah postgres membuat database kosong.
docker compose --env-file .env -f docker/compose.data.yml up -d

# 4. Aplikasi: migrasi jalan sendiri lewat wadah `migrate`.
docker compose --env-file .env -f docker/compose.app.yml up -d --build

# 5. Seed — wajib, sama seperti pemasangan pertama.
docker compose --env-file .env -f docker/compose.app.yml --profile tools run --rm seed
```

Volume `mysql_data` sengaja TIDAK dihapus oleh langkah mana pun di atas. Hapus
sendiri setelah beberapa minggu berjalan tanpa keluhan, bukan di hari rilis —
dan hanya setelah cadangan di langkah 1 terbukti bisa dibuka.

## Yang boleh dan tidak boleh

| perintah | akibat |
|---|---|
| `compose.app.yml down` | aplikasi mati, data utuh |
| `compose.app.yml down -v` | **aman** — tumpukan ini tidak punya volume |
| `compose.data.yml down` | database mati, volume tetap ada |
| `compose.data.yml down -v` | **MENGHAPUS SELURUH DATA PRODUKSI** |

## Port

Hanya `web` (3000) yang menghadap jaringan pabrik. Postgres, Valkey, dan API
diikat ke `127.0.0.1` server — tidak terjangkau dari komputer lain.

Tanpa awalan `127.0.0.1`, Docker membuka port ke semua antarmuka dan
**melewati aturan firewall host**: database jadi terjangkau dari mana pun di
jaringan, dan itu tidak terlihat di `ufw status`.

Untuk TLS, taruh reverse proxy di depan web, lalu ubah `WEB_BIND=127.0.0.1`
di `.env`. Selama `WEB_BIND=0.0.0.0`, port 3000 yang polos TETAP terbuka ke
seluruh jaringan pabrik di samping yang https — dan TLS-nya bisa dilewati
hanya dengan mengetik `http://<server>:3000`, lengkap dengan kartu login
`NPK|sandi` yang lewat sebagai teks biasa.

Contoh vhost ada di [`docker/nginx/avicenna.conf.example`](../docker/nginx/avicenna.conf.example).
Yang penting di sana bukan TLS-nya, melainkan blok `/realtime/`: tanpa
`proxy_buffering off` dan `proxy_read_timeout` panjang, monitor realtime
tersendat lalu putus tanpa satu pun pesan — di layar maupun di log. Jalankan
`nginx -t` di server sebelum reload; berkas itu belum pernah diuji nginx mana
pun.

## Log dan setelan Postgres

Setiap wadah dibatasi 10 MB x 5 berkas log (`x-log` di kedua compose). Driver
json-file bawaan Docker tumbuh tanpa batas; aplikasi ini mencatat tiap scan,
jadi yang pertama kehabisan disk bukan log-nya sendiri melainkan Postgres.

`POSTGRES_SHARED_BUFFERS` di `.env` masih 128 MB (bawaan Postgres). Tabel scan
tumbuh belasan juta baris per tahun; begitu ia lebih besar dari shared_buffers,
tiap pembacaan laporan memukul disk. Patokan: sekitar seperempat RAM server yang
tidak dipakai hal lain. Berlaku setelah tumpukan data dijalankan ulang.

## Cadangan

Belum ada otomatisasi. Minimal yang harus berjalan sebelum dipakai produksi:

```bash
docker exec -e PGPASSWORD="$POSTGRES_PASSWORD" avicenna-postgres \
  pg_dump -U "$POSTGRES_USER" -d avicenna --format=custom \
  > backup-$(date +%F).dump
```

`pg_dump` berjalan di dalam satu snapshot transaksi dan TIDAK mengunci tabel,
jadi scan di lantai produksi tetap jalan selama pencadangan. Format `custom`
dipilih karena bisa dipulihkan sebagian — satu skema atau satu tabel saja —
lewat `pg_restore`, sesuatu yang tidak bisa dilakukan berkas SQL polos.

Memulihkan seluruhnya:

```bash
docker exec -i -e PGPASSWORD="$POSTGRES_PASSWORD" avicenna-postgres \
  pg_restore -U "$POSTGRES_USER" -d avicenna --clean --if-exists < backup-2026-10-13.dump
```

## Jaringan kantor

`registry.npmjs.org` diblokir proxy (403). Sudah ditangani:

- `.npmrc` mengarah ke `registry.npmmirror.com` — ikut disalin ke dalam image
- Corepack punya registry sendiri yang TIDAK membaca `.npmrc`, diarahkan lewat
  `ARG COREPACK_NPM_REGISTRY` di kedua Dockerfile

Kalau tim infra sudah menyiapkan Nexus/Verdaccio, ganti `registry=` di `.npmrc`
dan bangun dengan:

```bash
docker build --build-arg COREPACK_NPM_REGISTRY=https://nexus.internal/repository/npm/ ...
```

## Yang belum siap produksi

Menurut README, dan tidak berubah oleh deploy ini:

- **Backflush** — pengurangan komponen mengikuti BOM, belum diuji beban nyata
- **Sync SQL Server J922** — masih kerangka, `MSSQL_SYNC_ENABLED=false`
- **Push SAP** — hanya TRANSFER; movement type masih tebakan yang menunggu
  konfirmasi tim SAP. `SAP_MSSQL_ENABLED=false`
- **Partisi `TT_HISTORY_SCAN`** — belum dipasang. Pada ~15 juta baris/tahun ini
  jadi nyata sekitar tahun kedua; jauh lebih murah dipasang selagi tabelnya
  masih kecil.
