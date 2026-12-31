#!/usr/bin/env node
/**
 * Apply idempotent SQL migrations in src/migrations (sorted by filename).
 * Uses DATABASE_URL_PROD when NODE_ENV=production, otherwise DATABASE_URL_DEV
 * or DATABASE_URL (a local run never falls back to the production database).
 *
 * Applied files are recorded in `schema_migrations` and skipped next time,
 * so data fixes inside a file run once. Options:
 *   --all     run every file again (they are written to be safe twice)
 *   --yes     skip the "type yes" question for production in a terminal
 *   --dry-run only list what would run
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

const args = new Set(process.argv.slice(2));
const env = process.env.NODE_ENV || 'development';
const dbUrl =
  env === 'production'
    ? process.env.DATABASE_URL_PROD || process.env.DATABASE_URL
    : process.env.DATABASE_URL_DEV || process.env.DATABASE_URL;

if (!dbUrl) {
  console.error(
    env === 'production'
      ? 'No database URL found. Set DATABASE_URL_PROD.'
      : 'No database URL found. Set DATABASE_URL_DEV or DATABASE_URL (use `npm run migrate:prod` for production).',
  );
  process.exit(1);
}

/** host/database only, never the password. */
function target(url) {
  try {
    const u = new URL(url);
    return `${u.hostname}${u.port ? `:${u.port}` : ''}${u.pathname}`;
  } catch {
    return '(unreadable database URL)';
  }
}

function askYes(question) {
  return new Promise((resolve) => {
    const rl = require('readline').createInterface({ input: process.stdin, output: process.stdout });
    rl.question(question, (answer) => {
      rl.close();
      resolve(String(answer).trim().toLowerCase() === 'yes');
    });
  });
}

const migrationsDir = path.join(__dirname, '..', 'src', 'migrations');
const files = fs
  .readdirSync(migrationsDir)
  .filter((f) => f.endsWith('.sql'))
  .sort();

(async () => {
  console.log(`Target (${env}): ${target(dbUrl)}`);
  if (env === 'production' && process.stdin.isTTY && !args.has('--yes') && !args.has('--dry-run')) {
    if (!(await askYes('This is the PRODUCTION database. Type "yes" to continue: '))) {
      console.log('Stopped. Nothing was changed.');
      process.exit(1);
    }
  }

  const client = new Client({
    connectionString: dbUrl,
    ssl: { rejectUnauthorized: false },
  });
  await client.connect();

  // Several files use uuid_generate_v4(); a fresh database needs the extension.
  for (const ext of ['uuid-ossp', 'pgcrypto']) {
    try {
      await client.query(`CREATE EXTENSION IF NOT EXISTS "${ext}"`);
    } catch (err) {
      console.warn(`  (could not enable ${ext}: ${err.message})`);
    }
  }

  await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
    name varchar PRIMARY KEY,
    "appliedAt" timestamptz NOT NULL DEFAULT now()
  )`);
  const done = new Set(
    (await client.query('SELECT name FROM schema_migrations')).rows.map((r) => r.name),
  );
  const pending = args.has('--all') ? files : files.filter((f) => !done.has(f));
  console.log(
    `Connected. ${pending.length} of ${files.length} migration(s) to apply` +
      (args.has('--all') ? ' (--all)' : '') + (args.has('--dry-run') ? ' (dry run)' : '') + '…',
  );

  for (const file of pending) {
    const sql = fs.readFileSync(path.join(migrationsDir, file), 'utf8');
    process.stdout.write(`  ${file}… `);
    if (args.has('--dry-run')) {
      console.log('would run');
      continue;
    }
    try {
      await client.query(sql);
      await client.query(
        'INSERT INTO schema_migrations (name) VALUES ($1) ON CONFLICT (name) DO UPDATE SET "appliedAt" = now()',
        [file],
      );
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
