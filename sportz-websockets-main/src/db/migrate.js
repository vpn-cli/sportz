import path from 'path';
import { fileURLToPath } from 'url';
import { assertSafeMigrationDatabaseUrl } from './guard.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// 1. Enforce migration host guard before loading db or running migrations
const targetInfo = assertSafeMigrationDatabaseUrl(process.env.DATABASE_URL, {
  allowRemote: process.argv.includes('--allow-remote'),
});
console.log(`[Drizzle] Target database host: ${targetInfo.hostname} (local: ${!targetInfo.isRemote})`);

export async function runMigrations() {
  const { migrate } = await import('drizzle-orm/node-postgres/migrator');
  const { db, pool } = await import('./db.js');

  console.log('[Drizzle] Applying migrations from ./drizzle...');
  await migrate(db, { migrationsFolder: path.resolve(__dirname, '../../drizzle') });
  console.log('✅ [Drizzle] Migrations applied successfully.');
  await pool.end();
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  runMigrations().catch((err) => {
    console.error('❌ [Drizzle] Migration failed:', err);
    process.exit(1);
  });
}
