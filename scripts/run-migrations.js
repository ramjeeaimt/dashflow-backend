#!/usr/bin/env node
/**
 * Apply idempotent SQL migrations in src/migrations (sorted by filename).
 * Uses DATABASE_URL_PROD when NODE_ENV=production, otherwise DATABASE_URL_DEV
 * or DATABASE_URL. Safe to re-run — migrations use IF NOT EXISTS.
 */
const fs = require('fs');
const path = require('path');
const { Client } = require('pg');

function loadEnvFile() {
  const envPath = path.join(__dirname, '..', '.env');
  if (!fs.existsSync(envPath)) return;
  for (const line of fs.readFileSync(envPath, 'utf8').split(/\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const i = trimmed.indexOf('=');
    if (i < 0) continue;
    const key = trimmed.slice(0, i).trim();
    let val = trimmed.slice(i + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    if (process.env[key] === undefined) process.env[key] = val;
  }
}

loadEnvFile();

const env = process.env.NODE_ENV || 'development';
const dbUrl =
  (env === 'production'
    ? process.env.DATABASE_URL_PROD || process.env.DATABASE_URL
    : process.env.DATABASE_URL_DEV || process.env.DATABASE_URL) ||
  process.env.DATABASE_URL_PROD;

if (!dbUrl) {
  console.error('No database URL found. Set DATABASE_URL_PROD / DATABASE_URL_DEV.');
  process.exit(1);
}

const migrationsDir = path.join(__dirname, '..', 'src', 'migrations');
const files = fs
  .readdirSync(migrationsDir)
  .filter((f) => f.endsWith('.sql'))
  .sort();

(async () => {
  const client = new Client({
    connectionString: dbUrl,
    ssl: { rejectUnauthorized: false },
  });
  await client.connect();
  console.log(`Connected (${env}). Applying ${files.length} migration(s)…`);

  for (const file of files) {
    const sql = fs.readFileSync(path.join(migrationsDir, file), 'utf8');
    process.stdout.write(`  ${file}… `);
    try {
      await client.query(sql);
      console.log('OK');
    } catch (err) {
      console.log('FAIL');
      console.error(err.message);
      await client.end();
      process.exit(1);
    }
  }

  await client.end();
  console.log('Migrations complete.');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
