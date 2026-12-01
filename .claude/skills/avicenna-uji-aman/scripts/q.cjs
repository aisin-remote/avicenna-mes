// Query read-only ke DB Avicenna. Pemakaian (dari root repo):
//   node --env-file=.env .claude/skills/avicenna-uji-aman/scripts/q.cjs "select ..."
// Sesi dibuka read-only, jadi perintah tulis apa pun ditolak oleh Postgres.
const path = require('node:path');
const root = path.resolve(__dirname, '../../../..');
const { Client } = require(require.resolve('pg', { paths: [path.join(root, 'packages/db')] }));

const sql = process.argv[2];
if (!sql) {
  console.error('Pakai: q.cjs "<sql>"');
  process.exit(1);
}
if (!process.env.DATABASE_URL) {
  console.error('DATABASE_URL kosong. Jalankan dengan node --env-file=.env dari root repo.');
  process.exit(1);
}

(async () => {
  const c = new Client({ connectionString: process.env.DATABASE_URL });
  await c.connect();
  try {
    await c.query('set default_transaction_read_only = on');
    const r = await c.query(sql);
    for (const hasil of Array.isArray(r) ? r : [r]) {
      if (hasil.rows?.length) console.table(hasil.rows);
      else console.log(`${hasil.command ?? ''} ${hasil.rowCount ?? 0} baris`);
    }
  } finally {
    await c.end();
  }
})().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
