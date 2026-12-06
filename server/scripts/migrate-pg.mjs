import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { Pool } from 'pg';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const rawArgs = process.argv.slice(2);
const syncStoreFlag = rawArgs.includes('--sync-store');
const positional = rawArgs
  .filter((a) => !a.startsWith('--'))
  .map((a) => a.trim().replace(/^<+|>+$/g, ''));
const [sourceUrl, targetUrl] = positional;

if (!sourceUrl || !targetUrl) {
  console.error('Usage: node server/scripts/migrate-pg.mjs [--sync-store] "<SOURCE_RENDER_EXTERNAL_URL>" "<TARGET_NEON_URL>"');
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

      if (syncStoreFlag) {
        console.log('4. Syncing full snapshot into local platform_store.json files for GitHub & ZIP backup...');
        const [usersR, projR, epR, modR, depR, secR, artR, chatR] = await Promise.all([
          srcClient.query('SELECT id, name, email, created_at, updated_at FROM users'),
          srcClient.query('SELECT * FROM projects ORDER BY created_at DESC'),
          srcClient.query('SELECT raw_data FROM api_endpoints ORDER BY created_at ASC'),
          srcClient.query('SELECT raw_data FROM models'),
          srcClient.query('SELECT raw_data FROM dependencies'),
          srcClient.query('SELECT raw_data FROM security_findings'),
          srcClient.query('SELECT * FROM generated_artifacts ORDER BY created_at ASC'),
          srcClient.query('SELECT * FROM chat_messages ORDER BY created_at ASC'),
        ]);

        const storePaths = [
          path.resolve(__dirname, '../../data/platform_store.json'),
          path.resolve(__dirname, '../data/platform_store.json'),
        ];

        const baseStore = fs.existsSync(storePaths[1])
          ? JSON.parse(fs.readFileSync(storePaths[1], 'utf-8'))
          : { users: [], projects: [], endpoints: [], models: [], dependencies: [], securityFindings: [], artifacts: [], chatMessages: [] };

        const mergeById = (existing, incoming) => {
          const map = new Map(existing.map((x) => [x.id, x]));
          for (const item of incoming) {
            if (item && item.id) map.set(item.id, item);
          }
          return Array.from(map.values());
        };

        const mappedProjects = projR.rows.map((r) => ({
          id: r.id,
          userId: r.user_id || 'default-user-id',
          name: r.name,
          description: r.description || '',
          framework: r.framework || 'express',
          language: r.language || 'typescript',
          sourceType: r.source_type || 'zip',
          repositoryUrl: r.repository_url || undefined,
          storagePath: r.storage_path || '',
          status: r.status || 'completed',
          currentStep: r.current_step || 'Analysis Complete',
          progressPercentage: r.progress_percentage ?? 100,
          errorMessage: r.error_message || undefined,
          createdAt: r.created_at ? new Date(r.created_at).toISOString() : new Date().toISOString(),
          updatedAt: r.updated_at ? new Date(r.updated_at).toISOString() : new Date().toISOString(),
        }));

        const merged = {
          users: mergeById(baseStore.users || [], usersR.rows.map((u) => ({
            id: u.id,
            name: u.name,
            email: u.email,
            createdAt: u.created_at ? new Date(u.created_at).toISOString() : new Date().toISOString(),
            updatedAt: u.updated_at ? new Date(u.updated_at).toISOString() : new Date().toISOString(),
          }))),
          projects: mergeById(baseStore.projects || [], mappedProjects),
          endpoints: mergeById(baseStore.endpoints || [], epR.rows.map((r) => r.raw_data).filter(Boolean)),
          models: mergeById(baseStore.models || [], modR.rows.map((r) => r.raw_data).filter(Boolean)),
          dependencies: mergeById(baseStore.dependencies || [], depR.rows.map((r) => r.raw_data).filter(Boolean)),
          securityFindings: mergeById(baseStore.securityFindings || [], secR.rows.map((r) => r.raw_data).filter(Boolean)),
          artifacts: mergeById(baseStore.artifacts || [], artR.rows.map((a) => ({
            id: a.id,
            projectId: a.project_id,
            artifactType: a.artifact_type,
            content: a.content,
            fileName: a.file_name,
            createdAt: a.created_at ? new Date(a.created_at).toISOString() : new Date().toISOString(),
          }))),
          chatMessages: mergeById(baseStore.chatMessages || [], chatR.rows.map((c) => ({
            id: c.id,
            projectId: c.project_id,
            role: c.role,
            content: c.content,
            citations: c.citations || [],
            createdAt: c.created_at ? new Date(c.created_at).toISOString() : new Date().toISOString(),
          }))),
        };

        for (const sp of storePaths) {
          fs.mkdirSync(path.dirname(sp), { recursive: true });
          fs.writeFileSync(sp, JSON.stringify(merged, null, 2), 'utf-8');
        }
        console.log(`   Synced ${merged.projects.length} total project(s) into platform_store.json!`);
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
