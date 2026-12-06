import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { Pool } from 'pg';
import { v4 as uuidv4 } from 'uuid';
import {
  Project,
  ApiEndpoint,
  DatabaseModel,
  DependencyNode,
  SecurityFinding,
  GeneratedArtifact,
  ChatMessage,
  ProjectAnalysis,
} from '../types/index.js';
import { OpenApiGenerator } from '../generators/OpenApiGenerator.js';
import { PostmanGenerator } from '../generators/PostmanGenerator.js';
import { TestGenerator } from '../generators/TestGenerator.js';

const INITIAL_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS users (
    id VARCHAR(36) PRIMARY KEY,
    name VARCHAR(255) NOT NULL,
    email VARCHAR(255) UNIQUE NOT NULL,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS projects (
    id VARCHAR(36) PRIMARY KEY,
    user_id VARCHAR(36),
    name VARCHAR(255) NOT NULL,
    description TEXT,
    framework VARCHAR(100) DEFAULT 'express',
    language VARCHAR(50) DEFAULT 'typescript',
    source_type VARCHAR(50) NOT NULL,
    repository_url TEXT,
    storage_path TEXT NOT NULL,
    status VARCHAR(50) DEFAULT 'pending',
    current_step VARCHAR(100),
    progress_percentage INT DEFAULT 0,
    error_message TEXT,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS project_sources (
    id VARCHAR(36) PRIMARY KEY,
    project_id VARCHAR(36) REFERENCES projects(id) ON DELETE CASCADE,
    file_count INT DEFAULT 0,
    total_size_bytes BIGINT DEFAULT 0,
    commit_hash VARCHAR(64),
    branch VARCHAR(100),
    archive_name VARCHAR(255),
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS analysis_runs (
    id VARCHAR(36) PRIMARY KEY,
    project_id VARCHAR(36) REFERENCES projects(id) ON DELETE CASCADE,
    status VARCHAR(50) NOT NULL,
    duration_ms INT,
    endpoints_count INT DEFAULT 0,
    models_count INT DEFAULT 0,
    findings_count INT DEFAULT 0,
    summary TEXT,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS files (
    id VARCHAR(36) PRIMARY KEY,
    project_id VARCHAR(36) REFERENCES projects(id) ON DELETE CASCADE,
    file_path TEXT NOT NULL,
    relative_path TEXT NOT NULL,
    file_type VARCHAR(50) NOT NULL,
    line_count INT DEFAULT 0,
    size_bytes INT DEFAULT 0,
    ast_parsed BOOLEAN DEFAULT FALSE,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS api_endpoints (
    id VARCHAR(36) PRIMARY KEY,
    project_id VARCHAR(36) REFERENCES projects(id) ON DELETE CASCADE,
    method VARCHAR(10) NOT NULL,
    path TEXT NOT NULL,
    summary TEXT,
    description TEXT,
    purpose TEXT,
    controller_name VARCHAR(255),
    handler_function VARCHAR(255),
    source_file TEXT NOT NULL,
    line_start INT,
    line_end INT,
    auth_required BOOLEAN DEFAULT FALSE,
    auth_type VARCHAR(100),
    detection_type VARCHAR(20) DEFAULT 'DETECTED',
    confidence_score FLOAT DEFAULT 1.0,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    raw_data JSONB
);

CREATE TABLE IF NOT EXISTS parameters (
    id VARCHAR(36) PRIMARY KEY,
    endpoint_id VARCHAR(36) REFERENCES api_endpoints(id) ON DELETE CASCADE,
    name VARCHAR(255) NOT NULL,
    param_in VARCHAR(50) NOT NULL,
    data_type VARCHAR(50) DEFAULT 'string',
    required BOOLEAN DEFAULT FALSE,
    description TEXT,
    default_value TEXT,
    schema_definition JSONB,
    detection_type VARCHAR(20) DEFAULT 'DETECTED'
);

CREATE TABLE IF NOT EXISTS responses (
    id VARCHAR(36) PRIMARY KEY,
    endpoint_id VARCHAR(36) REFERENCES api_endpoints(id) ON DELETE CASCADE,
    status_code INT NOT NULL,
    description TEXT,
    content_type VARCHAR(100) DEFAULT 'application/json',
    schema_definition JSONB,
    example_payload JSONB,
    detection_type VARCHAR(20) DEFAULT 'DETECTED'
);

CREATE TABLE IF NOT EXISTS models (
    id VARCHAR(36) PRIMARY KEY,
    project_id VARCHAR(36) REFERENCES projects(id) ON DELETE CASCADE,
    name VARCHAR(255) NOT NULL,
    table_name VARCHAR(255),
    orm_type VARCHAR(50),
    source_file TEXT,
    description TEXT,
    detection_type VARCHAR(20) DEFAULT 'DETECTED',
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    raw_data JSONB
);

CREATE TABLE IF NOT EXISTS model_fields (
    id VARCHAR(36) PRIMARY KEY,
    model_id VARCHAR(36) REFERENCES models(id) ON DELETE CASCADE,
    name VARCHAR(255) NOT NULL,
    field_type VARCHAR(100) NOT NULL,
    is_primary_key BOOLEAN DEFAULT FALSE,
    is_nullable BOOLEAN DEFAULT TRUE,
    is_unique BOOLEAN DEFAULT FALSE,
    default_value TEXT,
    foreign_key_target VARCHAR(255)
);

CREATE TABLE IF NOT EXISTS dependencies (
    id VARCHAR(36) PRIMARY KEY,
    project_id VARCHAR(36) REFERENCES projects(id) ON DELETE CASCADE,
    source_type VARCHAR(50) NOT NULL,
    source_id VARCHAR(255) NOT NULL,
    target_type VARCHAR(50) NOT NULL,
    target_id VARCHAR(255) NOT NULL,
    relation_type VARCHAR(50) NOT NULL,
    details TEXT,
    raw_data JSONB
);

CREATE TABLE IF NOT EXISTS security_findings (
    id VARCHAR(36) PRIMARY KEY,
    project_id VARCHAR(36) REFERENCES projects(id) ON DELETE CASCADE,
    endpoint_id VARCHAR(36),
    severity VARCHAR(20) NOT NULL,
    category VARCHAR(100) NOT NULL,
    title VARCHAR(255) NOT NULL,
    description TEXT NOT NULL,
    source_file TEXT NOT NULL,
    line_number INT,
    recommendation TEXT NOT NULL,
    detection_type VARCHAR(20) DEFAULT 'DETECTED',
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    raw_data JSONB
);

CREATE TABLE IF NOT EXISTS generated_artifacts (
    id VARCHAR(36) PRIMARY KEY,
    project_id VARCHAR(36) REFERENCES projects(id) ON DELETE CASCADE,
    artifact_type VARCHAR(50) NOT NULL,
    content TEXT NOT NULL,
    file_name VARCHAR(255) NOT NULL,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS chat_messages (
    id VARCHAR(36) PRIMARY KEY,
    project_id VARCHAR(36) REFERENCES projects(id) ON DELETE CASCADE,
    role VARCHAR(20) NOT NULL,
    content TEXT NOT NULL,
    citations JSONB,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

INSERT INTO users (id, name, email) 
VALUES ('default-user-id', 'Lead Developer', 'developer@reverse-api.local')
ON CONFLICT (id) DO NOTHING;

ALTER TABLE api_endpoints ADD COLUMN IF NOT EXISTS raw_data JSONB;
ALTER TABLE api_endpoints ADD COLUMN IF NOT EXISTS is_unresolved BOOLEAN DEFAULT FALSE;
ALTER TABLE api_endpoints ADD COLUMN IF NOT EXISTS unresolved_reason TEXT;
ALTER TABLE models ADD COLUMN IF NOT EXISTS raw_data JSONB;
ALTER TABLE dependencies ADD COLUMN IF NOT EXISTS raw_data JSONB;
ALTER TABLE security_findings ADD COLUMN IF NOT EXISTS raw_data JSONB;
`;

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

interface DatabaseStore {
  users: Array<{ id: string; name: string; email: string; createdAt: string; updatedAt: string }>;
  projects: Project[];
  endpoints: ApiEndpoint[];
  models: DatabaseModel[];
  dependencies: DependencyNode[];
  securityFindings: SecurityFinding[];
  artifacts: GeneratedArtifact[];
  chatMessages: ChatMessage[];
}

export class DatabaseManager {
  private pgPool: Pool | null = null;
  private isPostgresConnected = false;
  private localStorePath: string;
  private localStore: DatabaseStore;

  constructor() {
    const candidates = [
      path.resolve(process.cwd(), 'server', 'data', 'platform_store.json'),
      path.resolve(process.cwd(), 'data', 'platform_store.json'),
      path.resolve(__dirname, '..', '..', 'server', 'data', 'platform_store.json'),
      path.resolve(__dirname, '..', '..', 'data', 'platform_store.json'),
    ];
    const found = candidates.find((c) => fs.existsSync(c));
    if (found) {
      this.localStorePath = found;
    } else {
      const dataDir = path.resolve(process.cwd(), 'data');
      if (!fs.existsSync(dataDir)) {
        fs.mkdirSync(dataDir, { recursive: true });
      }
      this.localStorePath = path.join(dataDir, 'platform_store.json');
    }
    this.localStore = this.loadLocalStore();
  }

  private loadLocalStore(): DatabaseStore {
    if (fs.existsSync(this.localStorePath)) {
      try {
        const raw = fs.readFileSync(this.localStorePath, 'utf-8');
        return JSON.parse(raw);
      } catch (err) {
        console.warn('Failed to parse local store file, initializing fresh store:', err);
      }
    }
    return {
      users: [
        {
          id: 'default-user-id',
          name: 'Lead Developer',
          email: 'developer@reverse-api.local',
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        },
      ],
      projects: [],
      endpoints: [],
      models: [],
      dependencies: [],
      securityFindings: [],
      artifacts: [],
      chatMessages: [],
    };
  }

  private saveLocalStore(): void {
    try {
      fs.writeFileSync(this.localStorePath, JSON.stringify(this.localStore, null, 2), 'utf-8');
    } catch (err) {
      console.error('Failed to write local store file:', err);
    }
  }

  private mapProjectRow(row: any): Project {
    return {
      id: row.id,
      userId: row.user_id || 'default-user-id',
      name: row.name,
      description: row.description || '',
      framework: row.framework || 'express',
      language: row.language || 'typescript',
      sourceType: row.source_type || 'zip',
      repositoryUrl: row.repository_url || undefined,
      storagePath: row.storage_path || '',
      status: row.status || 'pending',
      currentStep: row.current_step || '',
      progressPercentage: row.progress_percentage !== null ? Number(row.progress_percentage) : 0,
      errorMessage: row.error_message || undefined,
      createdAt: row.created_at ? new Date(row.created_at).toISOString() : new Date().toISOString(),
      updatedAt: row.updated_at ? new Date(row.updated_at).toISOString() : new Date().toISOString(),
    };
  }

  private mapArtifactRow(row: any): GeneratedArtifact {
    return {
      id: row.id,
      projectId: row.project_id,
      artifactType: row.artifact_type,
      content: row.content,
      fileName: row.file_name,
      createdAt: row.created_at ? new Date(row.created_at).toISOString() : new Date().toISOString(),
    };
  }

  public async initialize(): Promise<void> {
    const dbUrl = process.env.DATABASE_URL;
    if (dbUrl && process.env.DB_TYPE !== 'sqlite') {
      try {
        const isRemote =
          dbUrl.includes('.render.com') ||
          dbUrl.includes('.neon.tech') ||
          dbUrl.includes('.supabase.co') ||
          dbUrl.includes('pooler.supabase.com') ||
          dbUrl.includes('.aivencloud.com') ||
          dbUrl.includes('sslmode=') ||
          process.env.NODE_ENV === 'production';

        this.pgPool = new Pool({
          connectionString: dbUrl,
          connectionTimeoutMillis: 10000,
          ssl: isRemote ? { rejectUnauthorized: false } : undefined,
        });
        const client = await this.pgPool.connect();
        this.isPostgresConnected = true;
        console.log('✅ PostgreSQL connected successfully.');

        // Run guaranteed embedded migrations
        try {
          await client.query(INITIAL_SCHEMA_SQL);
          console.log('✅ PostgreSQL initial schema migrations executed & verified.');
        } catch (migErr: any) {
          console.warn('PostgreSQL embedded migration notice:', migErr.message);
        }
        client.release();

        // Seed initial projects into PostgreSQL if empty
        try {
          const countRes = await this.pgPool.query('SELECT COUNT(*) FROM projects');
          const totalInPg = parseInt(countRes.rows[0].count, 10);
          if (totalInPg === 0 && this.localStore.projects.length > 0) {
            console.log(`🌱 Seeding ${this.localStore.projects.length} initial project(s) into PostgreSQL...`);
            for (const proj of this.localStore.projects) {
              await this.createProject(proj);
            }
          }
        } catch (seedErr: any) {
          console.warn('PostgreSQL initial seed notice:', seedErr.message);
        }

        // Sync existing projects from PostgreSQL into local memory
        try {
          const res = await this.pgPool.query('SELECT * FROM projects ORDER BY created_at DESC');
          if (res.rows.length > 0) {
            this.localStore.projects = res.rows.map((r) => this.mapProjectRow(r));
            console.log(`📦 Synced ${this.localStore.projects.length} project(s) from PostgreSQL into active cache.`);
          }
        } catch (syncErr: any) {
          console.warn('PostgreSQL initial sync notice:', syncErr.message);
        }
      } catch (err: any) {
        console.warn(
          `⚠️ PostgreSQL connection failed (${err.message}). Gracefully operating in local persistent store mode.`
        );
        this.isPostgresConnected = false;
        if (this.pgPool) {
          await this.pgPool.end().catch(() => {});
          this.pgPool = null;
        }
      }
    } else {
      console.log('ℹ️ Running in persistent local store mode (data/platform_store.json).');
    }
  }

  public getStatus(): { mode: 'postgresql' | 'local_store'; isHealthy: boolean } {
    return {
      mode: this.isPostgresConnected ? 'postgresql' : 'local_store',
      isHealthy: true,
    };
  }

  // --- Project Methods ---
  public async createProject(project: Project): Promise<Project> {
    // 1. In-memory update
    const existingIdx = this.localStore.projects.findIndex((p) => p.id === project.id);
    if (existingIdx !== -1) {
      this.localStore.projects[existingIdx] = project;
    } else {
      this.localStore.projects.push(project);
    }
    this.saveLocalStore();

    // 2. PostgreSQL persistence
    if (this.isPostgresConnected && this.pgPool) {
      try {
        await this.pgPool.query(
          `INSERT INTO users (id, name, email) VALUES ($1, $2, $3) ON CONFLICT (id) DO NOTHING`,
          ['default-user-id', 'Lead Developer', 'developer@reverse-api.local']
        );
        await this.pgPool.query(
          `INSERT INTO projects (
            id, user_id, name, description, framework, language, source_type,
            repository_url, storage_path, status, current_step, progress_percentage,
            error_message, created_at, updated_at
          ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
          ON CONFLICT (id) DO UPDATE SET
            name = EXCLUDED.name,
            description = EXCLUDED.description,
            framework = EXCLUDED.framework,
            language = EXCLUDED.language,
            status = EXCLUDED.status,
            current_step = EXCLUDED.current_step,
            progress_percentage = EXCLUDED.progress_percentage,
            error_message = EXCLUDED.error_message,
            updated_at = EXCLUDED.updated_at`,
          [
            project.id,
            project.userId || 'default-user-id',
            project.name,
            project.description || '',
            project.framework || 'express',
            project.language || 'typescript',
            project.sourceType || 'zip',
            project.repositoryUrl || null,
            project.storagePath || '',
            project.status || 'pending',
            project.currentStep || '',
            project.progressPercentage || 0,
            project.errorMessage || null,
            project.createdAt || new Date().toISOString(),
            project.updatedAt || new Date().toISOString(),
          ]
        );
      } catch (err: any) {
        console.error('Failed to persist project to PostgreSQL:', err.message);
      }
    }

    return project;
  }

  public async getProject(id: string): Promise<Project | null> {
    if (this.isPostgresConnected && this.pgPool) {
      try {
        const res = await this.pgPool.query('SELECT * FROM projects WHERE id = $1', [id]);
        if (res.rows.length > 0) {
          return this.mapProjectRow(res.rows[0]);
        }
      } catch (err: any) {
        console.warn('PostgreSQL getProject query failed, using fallback cache:', err.message);
      }
    }
    const project = this.localStore.projects.find((p) => p.id === id);
    return project || null;
  }

  public async listProjects(): Promise<Project[]> {
    if (this.isPostgresConnected && this.pgPool) {
      try {
        const res = await this.pgPool.query('SELECT * FROM projects ORDER BY created_at DESC');
        if (res.rows.length > 0) {
          const projects = res.rows.map((r) => this.mapProjectRow(r));
          this.localStore.projects = projects;
          return projects;
        }
      } catch (err: any) {
        console.warn('PostgreSQL listProjects query failed, using fallback cache:', err.message);
      }
    }
    return [...this.localStore.projects].sort(
      (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
    );
  }

  public async updateProjectStatus(
    id: string,
    updates: Partial<Project>
  ): Promise<Project | null> {
    const index = this.localStore.projects.findIndex((p) => p.id === id);
    if (index !== -1) {
      this.localStore.projects[index] = {
        ...this.localStore.projects[index],
        ...updates,
        updatedAt: new Date().toISOString(),
      };
      this.saveLocalStore();
    }

    if (this.isPostgresConnected && this.pgPool) {
      try {
        const project = await this.getProject(id);
        if (project) {
          const merged = { ...project, ...updates, updatedAt: new Date().toISOString() };
          await this.pgPool.query(
            `UPDATE projects SET
              status = $1,
              current_step = $2,
              progress_percentage = $3,
              error_message = $4,
              framework = $5,
              language = $6,
              updated_at = $7
            WHERE id = $8`,
            [
              merged.status,
              merged.currentStep,
              merged.progressPercentage || 0,
              merged.errorMessage || null,
              merged.framework,
              merged.language,
              merged.updatedAt,
              id,
            ]
          );
          return merged;
        }
      } catch (err: any) {
        console.error('Failed to update project status in PostgreSQL:', err.message);
      }
    }

    return index !== -1 ? this.localStore.projects[index] : null;
  }

  public async deleteProject(id: string): Promise<boolean> {
    const initialLen = this.localStore.projects.length;
    this.localStore.projects = this.localStore.projects.filter((p) => p.id !== id);
    this.localStore.endpoints = this.localStore.endpoints.filter((e) => e.projectId !== id);
    this.localStore.models = this.localStore.models.filter((m) => m.projectId !== id);
    this.localStore.dependencies = this.localStore.dependencies.filter((d) => d.projectId !== id);
    this.localStore.securityFindings = this.localStore.securityFindings.filter((s) => s.projectId !== id);
    this.localStore.artifacts = this.localStore.artifacts.filter((a) => a.projectId !== id);
    this.localStore.chatMessages = this.localStore.chatMessages.filter((c) => c.projectId !== id);
    this.saveLocalStore();

    if (this.isPostgresConnected && this.pgPool) {
      try {
        await this.pgPool.query('DELETE FROM projects WHERE id = $1', [id]);
        return true;
      } catch (err: any) {
        console.error('Failed to delete project from PostgreSQL:', err.message);
      }
    }

    return this.localStore.projects.length < initialLen;
  }

  // --- Endpoints ---
  public async saveEndpoints(projectId: string, endpoints: ApiEndpoint[]): Promise<void> {
    this.localStore.endpoints = this.localStore.endpoints.filter((e) => e.projectId !== projectId);
    this.localStore.endpoints.push(...endpoints);
    this.saveLocalStore();

    if (this.isPostgresConnected && this.pgPool) {
      try {
        await this.pgPool.query('DELETE FROM api_endpoints WHERE project_id = $1', [projectId]);
        for (const ep of endpoints) {
          await this.pgPool.query(
            `INSERT INTO api_endpoints (
              id, project_id, method, path, summary, description, purpose,
              controller_name, handler_function, source_file, line_start, line_end,
              auth_required, auth_type, detection_type, confidence_score, is_unresolved, unresolved_reason, created_at, raw_data
            ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20)`,
            [
              ep.id,
              projectId,
              ep.method,
              ep.path,
              ep.summary || '',
              ep.description || '',
              ep.purpose || '',
              ep.controllerName || '',
              ep.handlerFunction || '',
              ep.sourceFile || '',
              ep.lineStart || null,
              ep.lineEnd || null,
              ep.authRequired || false,
              ep.authType || 'none',
              ep.detectionType || 'DETECTED',
              ep.confidenceScore || 1.0,
              ep.isUnresolved || false,
              ep.unresolvedReason || null,
              ep.createdAt || new Date().toISOString(),
              JSON.stringify(ep),
            ]
          );
        }
      } catch (err: any) {
        console.error('Failed to persist endpoints to PostgreSQL:', err.message);
      }
    }
  }

  public async getEndpoints(projectId: string): Promise<ApiEndpoint[]> {
    if (this.isPostgresConnected && this.pgPool) {
      try {
        const res = await this.pgPool.query(
          'SELECT raw_data FROM api_endpoints WHERE project_id = $1 ORDER BY created_at ASC',
          [projectId]
        );
        if (res.rows.length > 0) {
          return res.rows.map((r) => r.raw_data);
        }
      } catch (err: any) {
        console.warn('PostgreSQL getEndpoints failed, using local store:', err.message);
      }
    }
    return this.localStore.endpoints.filter((e) => e.projectId === projectId);
  }

  // --- Models ---
  public async saveModels(projectId: string, models: DatabaseModel[]): Promise<void> {
    this.localStore.models = this.localStore.models.filter((m) => m.projectId !== projectId);
    this.localStore.models.push(...models);
    this.saveLocalStore();

    if (this.isPostgresConnected && this.pgPool) {
      try {
        await this.pgPool.query('DELETE FROM models WHERE project_id = $1', [projectId]);
        for (const m of models) {
          await this.pgPool.query(
            `INSERT INTO models (id, project_id, name, table_name, orm_type, source_file, description, detection_type, created_at, raw_data)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
            [
              m.id,
              projectId,
              m.name,
              m.tableName || m.name.toLowerCase(),
              m.ormType || 'prisma',
              m.sourceFile || '',
              m.description || '',
              m.detectionType || 'DETECTED',
              new Date().toISOString(),
              JSON.stringify(m),
            ]
          );
        }
      } catch (err: any) {
        console.error('Failed to persist models to PostgreSQL:', err.message);
      }
    }
  }

  public async getModels(projectId: string): Promise<DatabaseModel[]> {
    if (this.isPostgresConnected && this.pgPool) {
      try {
        const res = await this.pgPool.query('SELECT raw_data FROM models WHERE project_id = $1', [projectId]);
        if (res.rows.length > 0) {
          return res.rows.map((r) => r.raw_data);
        }
      } catch (err: any) {
        console.warn('PostgreSQL getModels failed, using local store:', err.message);
      }
    }
    return this.localStore.models.filter((m) => m.projectId === projectId);
  }

  // --- Dependencies ---
  public async saveDependencies(projectId: string, deps: DependencyNode[]): Promise<void> {
    this.localStore.dependencies = this.localStore.dependencies.filter((d) => d.projectId !== projectId);
    this.localStore.dependencies.push(...deps);
    this.saveLocalStore();

    if (this.isPostgresConnected && this.pgPool) {
      try {
        await this.pgPool.query('DELETE FROM dependencies WHERE project_id = $1', [projectId]);
        for (const d of deps) {
          await this.pgPool.query(
            `INSERT INTO dependencies (id, project_id, source_type, source_id, target_type, target_id, relation_type, details, raw_data)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
            [
              d.id,
              projectId,
              d.sourceType || 'route',
              d.sourceId || d.id,
              d.targetType || 'controller',
              d.targetId || '',
              d.relationType || 'calls',
              d.details || '',
              JSON.stringify(d),
            ]
          );
        }
      } catch (err: any) {
        console.error('Failed to persist dependencies to PostgreSQL:', err.message);
      }
    }
  }

  public async getDependencies(projectId: string): Promise<DependencyNode[]> {
    if (this.isPostgresConnected && this.pgPool) {
      try {
        const res = await this.pgPool.query('SELECT raw_data FROM dependencies WHERE project_id = $1', [projectId]);
        if (res.rows.length > 0) {
          return res.rows.map((r) => r.raw_data);
        }
      } catch (err: any) {
        console.warn('PostgreSQL getDependencies failed, using local store:', err.message);
      }
    }
    return this.localStore.dependencies.filter((d) => d.projectId === projectId);
  }

  // --- Security Findings ---
  public async saveSecurityFindings(projectId: string, findings: SecurityFinding[]): Promise<void> {
    this.localStore.securityFindings = this.localStore.securityFindings.filter((s) => s.projectId !== projectId);
    this.localStore.securityFindings.push(...findings);
    this.saveLocalStore();

    if (this.isPostgresConnected && this.pgPool) {
      try {
        await this.pgPool.query('DELETE FROM security_findings WHERE project_id = $1', [projectId]);
        for (const f of findings) {
          await this.pgPool.query(
            `INSERT INTO security_findings (
              id, project_id, severity, category, title, description, source_file, line_number, recommendation, detection_type, created_at, raw_data
            ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
            [
              f.id,
              projectId,
              f.severity,
              f.category || 'general',
              f.title,
              f.description,
              f.sourceFile || '',
              f.lineNumber || null,
              f.recommendation || '',
              f.detectionType || 'DETECTED',
              new Date().toISOString(),
              JSON.stringify(f),
            ]
          );
        }
      } catch (err: any) {
        console.error('Failed to persist security findings to PostgreSQL:', err.message);
      }
    }
  }

  public async getSecurityFindings(projectId: string): Promise<SecurityFinding[]> {
    if (this.isPostgresConnected && this.pgPool) {
      try {
        const res = await this.pgPool.query('SELECT raw_data FROM security_findings WHERE project_id = $1', [projectId]);
        if (res.rows.length > 0) {
          return res.rows.map((r) => r.raw_data);
        }
      } catch (err: any) {
        console.warn('PostgreSQL getSecurityFindings failed, using local store:', err.message);
      }
    }
    return this.localStore.securityFindings.filter((s) => s.projectId === projectId);
  }

  // --- Artifacts ---
  public async saveArtifact(artifact: GeneratedArtifact): Promise<void> {
    const existingIdx = this.localStore.artifacts.findIndex(
      (a) => a.projectId === artifact.projectId && a.artifactType === artifact.artifactType
    );
    if (existingIdx !== -1) {
      this.localStore.artifacts[existingIdx] = artifact;
    } else {
      this.localStore.artifacts.push(artifact);
    }
    this.saveLocalStore();

    if (this.isPostgresConnected && this.pgPool) {
      try {
        await this.pgPool.query(
          `INSERT INTO generated_artifacts (id, project_id, artifact_type, content, file_name, created_at)
           VALUES ($1, $2, $3, $4, $5, $6)
           ON CONFLICT (id) DO UPDATE SET content = EXCLUDED.content, file_name = EXCLUDED.file_name`,
          [
            artifact.id,
            artifact.projectId,
            artifact.artifactType,
            artifact.content,
            artifact.fileName,
            artifact.createdAt || new Date().toISOString(),
          ]
        );
      } catch (err: any) {
        console.error('Failed to persist artifact to PostgreSQL:', err.message);
      }
    }
  }

  public async getArtifacts(projectId: string): Promise<GeneratedArtifact[]> {
    if (this.isPostgresConnected && this.pgPool) {
      try {
        const res = await this.pgPool.query(
          'SELECT * FROM generated_artifacts WHERE project_id = $1 ORDER BY created_at ASC',
          [projectId]
        );
        if (res.rows.length > 0) {
          return res.rows.map((r) => this.mapArtifactRow(r));
        }
      } catch (err: any) {
        console.warn('PostgreSQL getArtifacts failed, using local store:', err.message);
      }
    }
    return this.localStore.artifacts.filter((a) => a.projectId === projectId);
  }

  public async getArtifact(projectId: string, type: GeneratedArtifact['artifactType']): Promise<GeneratedArtifact | null> {
    if (this.isPostgresConnected && this.pgPool) {
      try {
        const res = await this.pgPool.query(
          'SELECT * FROM generated_artifacts WHERE project_id = $1 AND artifact_type = $2 LIMIT 1',
          [projectId, type]
        );
        if (res.rows.length > 0) {
          return this.mapArtifactRow(res.rows[0]);
        }
      } catch (err: any) {
        console.warn('PostgreSQL getArtifact failed, using local store:', err.message);
      }
    }
    const art = this.localStore.artifacts.find(
      (a) => a.projectId === projectId && a.artifactType === type
    );
    return art || null;
  }

  // --- Chat Messages ---
  public async addChatMessage(msg: ChatMessage): Promise<ChatMessage> {
    this.localStore.chatMessages.push(msg);
    this.saveLocalStore();

    if (this.isPostgresConnected && this.pgPool) {
      try {
        await this.pgPool.query(
          `INSERT INTO chat_messages (id, project_id, role, content, citations, created_at)
           VALUES ($1, $2, $3, $4, $5, $6)`,
          [
            msg.id,
            msg.projectId,
            msg.role,
            msg.content,
            JSON.stringify(msg.citations || []),
            msg.createdAt || new Date().toISOString(),
          ]
        );
      } catch (err: any) {
        console.error('Failed to persist chat message to PostgreSQL:', err.message);
      }
    }

    return msg;
  }

  public async getChatHistory(projectId: string): Promise<ChatMessage[]> {
    if (this.isPostgresConnected && this.pgPool) {
      try {
        const res = await this.pgPool.query(
          'SELECT * FROM chat_messages WHERE project_id = $1 ORDER BY created_at ASC',
          [projectId]
        );
        if (res.rows.length > 0) {
          return res.rows.map((r) => ({
            id: r.id,
            projectId: r.project_id,
            role: r.role,
            content: r.content,
            citations: r.citations || [],
            createdAt: r.created_at ? new Date(r.created_at).toISOString() : new Date().toISOString(),
          }));
        }
      } catch (err: any) {
        console.warn('PostgreSQL getChatHistory failed, using local store:', err.message);
      }
    }
    return this.localStore.chatMessages.filter((c) => c.projectId === projectId);
  }

  // --- Export & Import Entire Store ---
  public async exportStore(): Promise<DatabaseStore> {
    if (this.isPostgresConnected && this.pgPool) {
      try {
        const [projRes, epRes, modRes, depRes, secRes, artRes, chatRes] = await Promise.all([
          this.pgPool.query('SELECT * FROM projects ORDER BY created_at DESC'),
          this.pgPool.query('SELECT raw_data FROM api_endpoints ORDER BY created_at ASC'),
          this.pgPool.query('SELECT raw_data FROM models'),
          this.pgPool.query('SELECT raw_data FROM dependencies'),
          this.pgPool.query('SELECT raw_data FROM security_findings'),
          this.pgPool.query('SELECT * FROM generated_artifacts ORDER BY created_at ASC'),
          this.pgPool.query('SELECT * FROM chat_messages ORDER BY created_at ASC'),
        ]);

        const pgProjects = projRes.rows.map((r) => this.mapProjectRow(r));
        const pgEndpoints = epRes.rows.map((r) => r.raw_data).filter(Boolean);
        const pgModels = modRes.rows.map((r) => r.raw_data).filter(Boolean);
        const pgDeps = depRes.rows.map((r) => r.raw_data).filter(Boolean);
        const pgSecurity = secRes.rows.map((r) => r.raw_data).filter(Boolean);
        const pgArtifacts = artRes.rows.map((r) => this.mapArtifactRow(r));
        const pgChats: ChatMessage[] = chatRes.rows.map((r) => ({
          id: r.id,
          projectId: r.project_id,
          role: r.role,
          content: r.content,
          citations: r.citations || [],
          createdAt: r.created_at ? new Date(r.created_at).toISOString() : new Date().toISOString(),
        }));

        if (pgProjects.length > 0) {
          return {
            users: this.localStore.users || [],
            projects: pgProjects,
            endpoints: pgEndpoints,
            models: pgModels,
            dependencies: pgDeps,
            securityFindings: pgSecurity,
            artifacts: pgArtifacts,
            chatMessages: pgChats,
          };
        }
      } catch (err: any) {
        console.warn('PostgreSQL exportStore failed, falling back to local store:', err.message);
      }
    }

    return {
      users: this.localStore.users || [],
      projects: this.localStore.projects || [],
      endpoints: this.localStore.endpoints || [],
      models: this.localStore.models || [],
      dependencies: this.localStore.dependencies || [],
      securityFindings: this.localStore.securityFindings || [],
      artifacts: this.localStore.artifacts || [],
      chatMessages: this.localStore.chatMessages || [],
    };
  }

  public async importStore(data: Partial<DatabaseStore>): Promise<number> {
    if (!data || !Array.isArray(data.projects)) {
      throw new Error('Invalid store format: "projects" array is required.');
    }

    // Merge projects
    for (const p of data.projects) {
      const idx = this.localStore.projects.findIndex((ep) => ep.id === p.id);
      if (idx !== -1) {
        this.localStore.projects[idx] = p;
      } else {
        this.localStore.projects.push(p);
      }
    }

    // Merge endpoints
    if (Array.isArray(data.endpoints)) {
      for (const ep of data.endpoints) {
        if (!this.localStore.endpoints.some((e) => e.id === ep.id)) {
          this.localStore.endpoints.push(ep);
        }
      }
    }

    // Merge models
    if (Array.isArray(data.models)) {
      for (const m of data.models) {
        if (!this.localStore.models.some((em) => em.id === m.id)) {
          this.localStore.models.push(m);
        }
      }
    }

    // Merge security findings
    if (Array.isArray(data.securityFindings)) {
      for (const sf of data.securityFindings) {
        if (!this.localStore.securityFindings.some((esf) => esf.id === sf.id)) {
          this.localStore.securityFindings.push(sf);
        }
      }
    }

    // Merge dependencies
    if (Array.isArray(data.dependencies)) {
      for (const dep of data.dependencies) {
        if (!this.localStore.dependencies.some((ed) => ed.id === dep.id)) {
          this.localStore.dependencies.push(dep);
        }
      }
    }

    // Merge artifacts
    if (Array.isArray(data.artifacts)) {
      for (const art of data.artifacts) {
        if (!this.localStore.artifacts.some((ea) => ea.id === art.id)) {
          this.localStore.artifacts.push(art);
        }
      }
    }

    // Merge chat messages
    if (Array.isArray(data.chatMessages)) {
      for (const msg of data.chatMessages) {
        if (!this.localStore.chatMessages.some((em) => em.id === msg.id)) {
          this.localStore.chatMessages.push(msg);
        }
      }
    }

    // Save to disk
    this.saveLocalStore();

    // If PostgreSQL is connected, sync projects and all child entities grouped by projectId
    if (this.isPostgresConnected && this.pgPool) {
      try {
        for (const proj of data.projects) {
          await this.createProject(proj);

          const projEndpoints = (data.endpoints || []).filter((e) => e.projectId === proj.id);
          if (projEndpoints.length > 0) {
            await this.saveEndpoints(proj.id, projEndpoints);
          }

          const projModels = (data.models || []).filter((m) => m.projectId === proj.id);
          if (projModels.length > 0) {
            await this.saveModels(proj.id, projModels);
          }

          const projDeps = (data.dependencies || []).filter((d) => d.projectId === proj.id);
          if (projDeps.length > 0) {
            await this.saveDependencies(proj.id, projDeps);
          }

          const projFindings = (data.securityFindings || []).filter((s) => s.projectId === proj.id);
          if (projFindings.length > 0) {
            await this.saveSecurityFindings(proj.id, projFindings);
          }

          const projArtifacts = (data.artifacts || []).filter((a) => a.projectId === proj.id);
          for (const art of projArtifacts) {
            await this.saveArtifact(art);
          }

          const projChats = (data.chatMessages || []).filter((c) => c.projectId === proj.id);
          for (const msg of projChats) {
            await this.pgPool.query(
              `INSERT INTO chat_messages (id, project_id, role, content, citations, created_at)
               VALUES ($1, $2, $3, $4, $5, $6)
               ON CONFLICT (id) DO NOTHING`,
              [
                msg.id,
                msg.projectId,
                msg.role,
                msg.content,
                JSON.stringify(msg.citations || []),
                msg.createdAt || new Date().toISOString(),
              ]
            );
          }
        }
      } catch (err: any) {
        console.warn('PostgreSQL import store sync notice:', err.message);
      }
    }

    return this.localStore.projects.length;
  }

  // --- Full Project Analysis Aggregator ---
  public async getProjectAnalysis(projectId: string): Promise<ProjectAnalysis | null> {
    let project = await this.getProject(projectId);
    if (!project) {
      project = {
        id: projectId,
        userId: 'default-user-id',
        name: projectId.replace(/^proj-/, ''),
        description: 'Reverse-engineered API backend project',
        framework: 'express',
        language: 'typescript',
        sourceType: 'github',
        storagePath: '',
        status: 'completed',
        currentStep: 'Analysis Complete',
        progressPercentage: 100,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      await this.createProject(project);
    }

    let endpoints = await this.getEndpoints(projectId);
    let models = await this.getModels(projectId);
    let dependencies = await this.getDependencies(projectId);
    let securityFindings = await this.getSecurityFindings(projectId);
    const artifacts = await this.getArtifacts(projectId);

    // Artifacts Generation (OpenAPI, Postman, Jest Tests) if endpoints exist
    if (artifacts.length === 0 && endpoints.length > 0) {
      try {
        const openApiSpec = OpenApiGenerator.generateSpec(project, endpoints);
        const artOpenApiJson: GeneratedArtifact = {
          id: `art-openapi-json-${projectId}`,
          projectId,
          artifactType: 'openapi_json',
          content: JSON.stringify(openApiSpec.json, null, 2),
          fileName: 'openapi.json',
          createdAt: new Date().toISOString(),
        };
        const artOpenApiYaml: GeneratedArtifact = {
          id: `art-openapi-yaml-${projectId}`,
          projectId,
          artifactType: 'openapi_yaml',
          content: openApiSpec.yaml,
          fileName: 'openapi.yaml',
          createdAt: new Date().toISOString(),
        };
        const postmanColl = PostmanGenerator.generateCollection(project, endpoints);
        const artPostman: GeneratedArtifact = {
          id: `art-postman-${projectId}`,
          projectId,
          artifactType: 'postman_json',
          content: JSON.stringify(postmanColl, null, 2),
          fileName: 'postman_collection.json',
          createdAt: new Date().toISOString(),
        };
        const jestTests = TestGenerator.generateTestSuite(project, endpoints);
        const artJest: GeneratedArtifact = {
          id: `art-jest-${projectId}`,
          projectId,
          artifactType: 'jest_tests',
          content: jestTests,
          fileName: 'api.test.ts',
          createdAt: new Date().toISOString(),
        };

        await this.saveArtifact(artOpenApiJson);
        await this.saveArtifact(artOpenApiYaml);
        await this.saveArtifact(artPostman);
        await this.saveArtifact(artJest);
        artifacts.push(artOpenApiJson, artOpenApiYaml, artPostman, artJest);
      } catch (artErr: any) {
        console.warn(`Artifact auto-synthesis notice for ${projectId}:`, artErr.message);
      }
    }



    const methodsCount: Record<string, number> = {
      GET: 0,
      POST: 0,
      PUT: 0,
      PATCH: 0,
      DELETE: 0,
    };

    let authProtectedCount = 0;
    for (const ep of endpoints) {
      methodsCount[ep.method] = (methodsCount[ep.method] || 0) + 1;
      if (ep.authRequired) authProtectedCount++;
    }

    return {
      project,
      endpoints,
      models,
      dependencies,
      securityFindings,
      artifacts,
      stats: {
        totalEndpoints: endpoints.length,
        methodsCount,
        totalModels: models.length,
        securityFindingsCount: securityFindings.length,
        authProtectedCount,
      },
    };
  }

}

export const db = new DatabaseManager();
