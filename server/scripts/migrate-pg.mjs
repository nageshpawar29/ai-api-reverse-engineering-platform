import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { Pool } from 'pg';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const [sourceUrl, targetUrl] = process.argv.slice(2);

if (!sourceUrl || !targetUrl) {
  console.error('Usage: node server/scripts/migrate-pg.mjs "<SOURCE_RENDER_EXTERNAL_URL>" "<TARGET_NEON_URL>"');
  process.exit(1);
}

const TABLES_IN_ORDER = [
  'users',
  'projects',
  'project_sources',
  'analysis_runs',
  'files',
  'api_endpoints',
  'parameters',
  'responses',
  'models',
  'model_fields',
  'dependencies',
  'security_findings',
  'generated_artifacts',
  'chat_messages',
];

async function runMigration() {
  const sourcePool = new Pool({
    connectionString: sourceUrl,
    ssl: { rejectUnauthorized: false },
    connectionTimeoutMillis: 15000,
  });

  const targetPool = new Pool({
    connectionString: targetUrl,
    ssl: { rejectUnauthorized: false },
    connectionTimeoutMillis: 15000,
  });

  try {
    console.log('1. Connecting to source and target PostgreSQL databases...');
    const srcClient = await sourcePool.connect();
    const tgtClient = await targetPool.connect();
    console.log('   Connected to both databases successfully.');

    try {
      const schemaPath = path.resolve(__dirname, '../src/db/migrations/001_initial_schema.sql');
      if (fs.existsSync(schemaPath)) {
        console.log('2. Applying initial schema to target database...');
        const schemaSql = fs.readFileSync(schemaPath, 'utf-8');
        await tgtClient.query(schemaSql);
      }

      // Ensure migration columns also exist on target
      await tgtClient.query(`
        ALTER TABLE api_endpoints ADD COLUMN IF NOT EXISTS raw_data JSONB;
        ALTER TABLE api_endpoints ADD COLUMN IF NOT EXISTS is_unresolved BOOLEAN DEFAULT FALSE;
        ALTER TABLE api_endpoints ADD COLUMN IF NOT EXISTS unresolved_reason TEXT;
        ALTER TABLE models ADD COLUMN IF NOT EXISTS raw_data JSONB;
        ALTER TABLE dependencies ADD COLUMN IF NOT EXISTS raw_data JSONB;
        ALTER TABLE security_findings ADD COLUMN IF NOT EXISTS raw_data JSONB;
      `);

      console.log('3. Copying all table rows in foreign-key dependency order...');
      for (const table of TABLES_IN_ORDER) {
        const existsRes = await srcClient.query(
          `SELECT EXISTS (SELECT FROM information_schema.tables WHERE table_schema = 'public' AND table_name = $1)`,
          [table]
        );
        if (!existsRes.rows[0].exists) {
          console.log(`   - ${table}: skipped (not in source)`);
          continue;
        }

        const { rows } = await srcClient.query(`SELECT * FROM ${table}`);
        if (rows.length === 0) {
          console.log(`   - ${table}: 0 rows`);
          continue;
        }

        let copied = 0;
        const cols = Object.keys(rows[0]);
        const colList = cols.map((c) => `"${c}"`).join(', ');
        const placeholders = cols.map((_, idx) => `$${idx + 1}`).join(', ');
        const insertSql = `INSERT INTO ${table} (${colList}) VALUES (${placeholders}) ON CONFLICT (id) DO NOTHING`;

        for (const row of rows) {
          const vals = cols.map((c) => row[c]);
          const res = await tgtClient.query(insertSql, vals);
          copied += res.rowCount || 0;
        }
        console.log(`   - ${table}: ${rows.length} found, ${copied} newly inserted`);
      }

      console.log('\nMigration completed! All existing data is now present on the target database.');
    } finally {
      srcClient.release();
      tgtClient.release();
    }
  } finally {
    await sourcePool.end();
    await targetPool.end();
  }
}

runMigration().catch((err) => {
  console.error('Migration failed:', err.message);
  process.exit(1);
});
