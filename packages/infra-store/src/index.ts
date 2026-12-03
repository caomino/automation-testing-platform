/**
 * @file index.ts
 * @description 持久化层（infra-store）
 *   SQLite 数据库实现。数据外部化落库至 D:\test-platform-data\store\projects.db。
 *   接口冻结，实现可替换。
 */
import type { Project, System, FeatureArtifact, FeatureArtifactV2, FeatureRow, CaseSheet, ExecutionResult, SystemType, SessionHandle, CaseGenerationContext } from '@test-platform/contracts';
import { FeatureArtifactSchema, DEFAULT_FEATURE_COLUMNS } from '@test-platform/contracts';
import { planFeatureWriteBack } from './featureWriteBack.js';
// 证据「有可观测内容」的唯一真源：落库写回策略与编排层证据合并共用，
// 避免再出现「两处判据不一致 ⇒ 好证据被空壳覆盖」（第二套实现是历史事故源）。
export { hasObservableContent } from './featureWriteBack.js';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import initSqlJs from 'sql.js';

/**
 * ⭐ R84（2026-11-24 用户真机「用例存在乱码」）：**用例产物落库前的最后一道兜底闸**。
 *
 * 真机取证：AI 原始响应与平台确定性候选都是干净的中文，但交付用例里同一个汉字变成了
 * 2 个 U+FFFD ⇒ 编码损坏可能发生在生成之后的任意一环（合并 / 序列化 / 传输 / 写回）。
 * 只拦 AI 输出无法保证交付零乱码 ⇒ 在**所有写 case_tables 的入口**统一净化。
 *
 * ⚠ 判据与 stage-case/textSanitizer 同源，只认**字符形态**：
 *   U+FFFD / 孤立代理项 / 不可打印控制字符（保留 \t \n \r）。
 *   零系统名 / 零页面名 / 零中文文案清单（HARD RULE #0）。
 * ⚠ 只删损坏码元，不改任何可读文本；正常用例逐字不变。
 */
function stripUnreadableChars(text: string): string {
  if (!text) return text;
  let dirty = false;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code === 0xfffd) { dirty = true; break; }
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < text.length ? text.charCodeAt(i + 1) : 0;
      if (!(next >= 0xdc00 && next <= 0xdfff)) { dirty = true; break; }
      i += 1;
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) { dirty = true; break; }
    if ((code !== 0x09 && code !== 0x0a && code !== 0x0d && code < 0x20)
      || (code >= 0x7f && code <= 0x9f)) { dirty = true; break; }
  }
  if (!dirty) return text;
  let out = '';
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) { out += text[i] + text[i + 1]; i += 1; continue; }
    }
    if ((code >= 0xd800 && code <= 0xdfff) || code === 0xfffd) continue;
    if (code !== 0x09 && code !== 0x0a && code !== 0x0d && code < 0x20) continue;
    if (code >= 0x7f && code <= 0x9f) continue;
    out += text[i];
  }
  return out;
}

/** 递归净化用例产物里的所有字符串字段（只动不可读字符，不动结构）。 */
function sanitizeCaseSheetsForDelivery(value: unknown): unknown {
  if (typeof value === 'string') return stripUnreadableChars(value);
  if (Array.isArray(value)) return value.map(sanitizeCaseSheetsForDelivery);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value)) {
      out[key] = sanitizeCaseSheetsForDelivery(child);
    }
    return out;
  }
  return value;
}

/** Playwright storageState 形状（cookies + localStorage/origins），用于无失真会话复用 */
export interface StorageState {
  cookies: Array<Record<string, any>>;
  origins: Array<Record<string, any>>;
}

/** 新建项目输入 */
export interface NewProjectInput {
  name: string;
  description?: string;
  type?: SystemType;
  logRetentionDays?: number;
  aiAssistEnabled?: boolean;
}

/** 项目摘要（列表用） */
export interface ProjectSummary {
  id: string;
  name: string;
  systemCount: number;
  updatedAt: number;
}

/** 系统操作输入 */
export interface SystemInput {
  id?: string;
  name: string;
  url: string;
  type: SystemType;
  credentialMode?: System['credentialMode'];
  loginState?: System['loginState'];
  pageTitle?: string;
  parentPortalId?: string;
  parentPortalPath?: string;
  credentials?: { username: string; credentialRef: string };
  sessionState?: System['sessionState'];
  navigationPath?: string[];
  /**
   * 登录成功后浏览器所在的应用页 URL（子系统探索目标）。
   * 非冻结契约字段（contracts 不含），但 store 以 JSON 整存 systems，运行时可达；
   * 与 orchestrator `updateSystem({ capturedUrl })` 的写入约定一致。
   */
  capturedUrl?: string;
}

/** 知识库条目 */
export interface KnowledgeEntry {
  id: string;
  scope: 'project' | 'system';
  projectId: string;
  systemId?: string;
  content: string;
  updatedAt: number;
}

/** AI 配置记录 */
export interface AIConfigRecord {
  id: string;
  name: string;
  vendor: string;
  baseUrl: string;
  apiKeyRef: string;
  model: string;
  enabled: boolean;
  isDefault: boolean;
  temperature?: number;
  maxTokens?: number;
  createdAt: number;
  updatedAt: number;
}

/**
 * 持久化存储接口（冻结）。
 * 所有业务数据（项目/系统/功能点/用例/执行结果）经此落库。
 */
export interface ProjectStore {
  createProject(input: NewProjectInput): Promise<Project>;
  listProjects(): Promise<ProjectSummary[]>;
  getProject(id: string): Promise<Project | null>;
  updateProject(id: string, patch: Partial<Project>): Promise<Project>;
  deleteProject(id: string): Promise<void>;
  addSystem(projectId: string, system: SystemInput): Promise<System>;
  updateSystem(projectId: string, systemId: string, patch: Partial<System>): Promise<System>;
  removeSystem(projectId: string, systemId: string): Promise<void>;
  setActiveSystem(projectId: string, systemId: string): Promise<void>;
  saveFeatureTable(systemId: string, table: FeatureRow[][]): Promise<void>;
  saveFeatureArtifact(systemId: string, artifact: FeatureArtifact): Promise<void>;
  saveCaseTable(systemId: string, sheets: CaseSheet[]): Promise<void>;
  /** 原子保存当前用例工作簿及其生成批次元数据。 */
  saveCaseProduct(systemId: string, sheets: CaseSheet[], generation: CaseGenerationContext): Promise<void>;
  saveExecution(systemId: string, report: ExecutionResult[]): Promise<void>;
  getFeatureTable(systemId: string): Promise<FeatureRow[][] | null>;
  getFeatureArtifact(systemId: string): Promise<FeatureArtifact | null>;
  getCaseTable(systemId: string): Promise<CaseSheet[] | null>;
  getExecution(systemId: string): Promise<ExecutionResult[] | null>;

  /** 保存某系统某次用例生成批次元数据（spec §6.5 / §17.8 批次追溯：batchId / mode / aiConfigId） */
  saveCaseGeneration(systemId: string, generation: CaseGenerationContext): Promise<void>;
  /** 读取某系统的用例生成批次元数据（按时间倒序，最近在前） */
  getCaseGenerations(systemId: string): Promise<CaseGenerationContext[]>;
  /**
   * 保存某次批次的功能点处理结果明细（featureResults）。
   *
   * ⚠ 2026-10-30：`CaseGenerationContext` 是**冻结契约**，不含 featureResults
   * ⇒ 失败明细历来只活在 HTTP 响应里，刷新即丢（实库 19 个批次的明细全为 0）。
   * ⇒ 用独立表承载，**不动**冻结契约。
   */
  saveCaseGenerationResults(systemId: string, batchId: string, featureResults: unknown[]): Promise<void>;
  /** 读取某次批次的功能点处理结果明细（无则返回空数组） */
  getCaseGenerationResults(systemId: string, batchId: string): Promise<unknown[]>;
  /**
   * 清空某项目**全部子系统**的用例数据（case_tables / case_generations / case_generation_results）。
   * 不影响功能点表、执行结果、模块树、会话等其他数据。
   * 用于「清空当前项目生成的测试用例」按钮（用户主动发起，非管线自动）。
   */
  clearProjectCaseData(projectId: string): Promise<void>;
  saveSession(systemId: string, session: SessionHandle): Promise<void>;
  getSession(systemId: string): Promise<SessionHandle | null>;
  invalidateSession(systemId: string): Promise<void>;
  saveModuleTree(systemId: string, tree: any[]): Promise<void>;
  getModuleTree(systemId: string): Promise<any[] | null>;

  /**
   * 保存/读取「待入树列表」（人工补录两段式的**永久卡片**）。
   *
   * ⚠ 2026-10-26 补：这两个方法**实现里早有**，但接口上漏了 →
   *   调用方（共享模块 `orchestrator/src/manualSupplement.ts`）按 `ProjectStore` 类型
   *   调用时编译不过 ⇒ 两套后端都无法提供「待入树列表持久化」。
   */
  savePendingTree(systemId: string, items: any[]): Promise<void>;
  getPendingTree(systemId: string): Promise<any[] | null>;

  /** 保存/读取系统的元配置（如用例表头 meta、前置条件等） */
  saveMetaConfig(systemId: string, meta: Record<string, any>): Promise<void>;
  getMetaConfig(systemId: string): Promise<Record<string, any> | null>;

  /** 持久化浏览器 storageState（cookies+localStorage），用于探索/执行阶段无失真复用登录会话 */
  saveStorageState(systemId: string, state: StorageState): Promise<void>;
  getStorageState(systemId: string): Promise<StorageState | null>;

  // Knowledge Base
  listKnowledgeEntries(): Promise<KnowledgeEntry[]>;
  getKnowledgeEntry(projectId: string, systemId?: string): Promise<KnowledgeEntry | null>;
  /**
   * 按 systemId 直接查**系统级**知识库条目（不依赖项目归属）。
   *
   * ⛔ 2026-10-27 真机取证：系统级条目天然属于该系统，
   *   但系统**可能不属于任何项目**（孤儿系统：库里有 feature_table 却无项目挂载）——
   *   此时按「先查项目、再用 projectId+systemId 查」的路径必然查不到 ⇒
   *   知识库指令永远拿不到（真实事故：编排器解析出的指令为空）。
   *   系统级条目以 system_id 为准，project_id 只是伴随信息 ⇒ 可独立定位。
   */
  getSystemKnowledgeEntry(systemId: string): Promise<KnowledgeEntry | null>;
  saveKnowledgeEntry(entry: KnowledgeEntry): Promise<KnowledgeEntry>;
  deleteKnowledgeEntry(id: string): Promise<void>;

  // AI Config
  listAIConfigs(): Promise<AIConfigRecord[]>;
  getAIConfig(id: string): Promise<AIConfigRecord | null>;
  saveAIConfig(config: AIConfigRecord): Promise<AIConfigRecord>;
  updateAIConfig(id: string, patch: Partial<AIConfigRecord>): Promise<AIConfigRecord>;
  deleteAIConfig(id: string): Promise<void>;
  setDefaultAIConfig(id: string): Promise<void>;
  toggleAIConfigEnabled(id: string, enabled: boolean): Promise<AIConfigRecord>;
}

const DEFAULT_DATA_DIR = process.env.TEST_PLATFORM_DATA_DIR || (process.platform === 'win32' ? join('D:', 'test-platform-data', 'store') : join(process.cwd(), '.data', 'store'));
const DEFAULT_DB_PATH = join(DEFAULT_DATA_DIR, 'projects.db');

let sqlJsPromise: Promise<any> | null = null;

function getSqlJs() {
  if (!sqlJsPromise) {
    sqlJsPromise = initSqlJs();
  }
  return sqlJsPromise;
}

type SqlDb = any;
type SqlStmt = any;

/** SQLite 持久化实现 */
class SqliteProjectStore implements ProjectStore {
  private dbPath: string;
  private db: SqlDb = null as any;
  private initPromise: Promise<void>;
  private inMemory: boolean;

  constructor(dbPath?: string) {
    // 显式传入 ':memory:' 与「未传路径 + test 环境」同等对待：纯内存库，flush() 不落盘
    // （否则 writeFileSync(':memory:') 在 Windows 上 ENOENT——冒号不是合法文件名字符）
    this.inMemory = dbPath === ':memory:' || (!dbPath && process.env.NODE_ENV === 'test');
    this.dbPath = this.inMemory ? ':memory:' : (dbPath ?? DEFAULT_DB_PATH);
    this.initPromise = this.init();
  }

  private async init(): Promise<void> {
    const SQL = await getSqlJs();

    if (this.inMemory) {
      this.db = new SQL.Database();
    } else {
      const dir = dirname(this.dbPath);
      if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
      if (existsSync(this.dbPath)) {
        const data = readFileSync(this.dbPath);
        this.db = new SQL.Database(data);
      } else {
        this.db = new SQL.Database();
      }
    }

    const db = this.ready();
    db.run(`CREATE TABLE IF NOT EXISTS projects (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, description TEXT DEFAULT '',
      type TEXT DEFAULT 'standalone', log_retention_days INTEGER DEFAULT 30,
      ai_assist_enabled INTEGER DEFAULT 0, systems TEXT DEFAULT '[]',
      active_system_id TEXT DEFAULT NULL,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    )`);
    
    // 迁移：检查并添加缺失的列
    try {
      const columns = db.exec("PRAGMA table_info(projects)");
      const columnNames = columns[0]?.values.map((row: any) => row[1]) || [];
      if (!columnNames.includes('active_system_id')) {
        db.run('ALTER TABLE projects ADD COLUMN active_system_id TEXT DEFAULT NULL');
        console.log('[infra-store] Migration: added active_system_id column to projects table');
      }
    } catch (migrationErr) {
      console.warn('[infra-store] Migration check failed:', migrationErr instanceof Error ? migrationErr.message : migrationErr);
    }
    db.run(`CREATE TABLE IF NOT EXISTS feature_tables (
      system_id TEXT PRIMARY KEY, data TEXT NOT NULL
    )`);
    db.run(`CREATE TABLE IF NOT EXISTS case_tables (
      system_id TEXT PRIMARY KEY, data TEXT NOT NULL
    )`);
    db.run(`CREATE TABLE IF NOT EXISTS case_generations (
      system_id TEXT NOT NULL,
      batch_id TEXT NOT NULL,
      data TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (system_id, batch_id)
    )`);
    // ⚠ 2026-10-30：批次级「功能点处理结果明细」独立成表。
    //   `case_generations.data` 存的是 `CaseGenerationContext`（**冻结契约**），
    //   它**不含** featureResults ⇒ 失败明细历来只活在 HTTP 响应里，刷新即丢
    //   （真实事故：实库 19 个批次的 featureResults 全部为 0，页面刷新后看不到任何失败原因）。
    //   ⇒ 新增独立表承载明细，**不动** contracts 冻结契约。
    db.run(`CREATE TABLE IF NOT EXISTS case_generation_results (
      system_id TEXT NOT NULL,
      batch_id TEXT NOT NULL,
      data TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (system_id, batch_id)
    )`);
    db.run(`CREATE TABLE IF NOT EXISTS executions (
      system_id TEXT PRIMARY KEY, data TEXT NOT NULL
    )`);
    db.run(`CREATE TABLE IF NOT EXISTS sessions (
      system_id TEXT PRIMARY KEY, data TEXT NOT NULL, expires_at INTEGER NOT NULL
    )`);
    db.run(`CREATE TABLE IF NOT EXISTS module_trees (
      system_id TEXT PRIMARY KEY, data TEXT NOT NULL
    )`);
    // T6：待入树列表持久化（人工补录两段式 —— 刷新页面/重启后不得丢）
    db.run(`CREATE TABLE IF NOT EXISTS pending_trees (
      system_id TEXT PRIMARY KEY, data TEXT NOT NULL
    )`);
    db.run(`CREATE TABLE IF NOT EXISTS meta_configs (
      system_id TEXT PRIMARY KEY, data TEXT NOT NULL
    )`);
    db.run(`CREATE TABLE IF NOT EXISTS storage_states (
      system_id TEXT PRIMARY KEY, data TEXT NOT NULL
    )`);
    db.run(`CREATE TABLE IF NOT EXISTS knowledge_base (
      id TEXT PRIMARY KEY,
      scope TEXT NOT NULL CHECK(scope IN ('project', 'system')),
      project_id TEXT NOT NULL,
      system_id TEXT,
      content TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    )`);
    db.run(`CREATE TABLE IF NOT EXISTS ai_configs (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      vendor TEXT NOT NULL,
      base_url TEXT NOT NULL,
      api_key_ref TEXT NOT NULL,
      model TEXT NOT NULL,
      enabled INTEGER DEFAULT 1,
      is_default INTEGER DEFAULT 0,
      temperature REAL DEFAULT 0.7,
      max_tokens INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    )`);
    if (!this.inMemory) this.flush();
  }

  private flush(): void {
    if (this.inMemory) return;
    const dir = dirname(this.dbPath);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    const data = this.db.export();
    writeFileSync(this.dbPath, Buffer.from(data));
  }

  private ready(): SqlDb {
    if (!this.db) throw new Error('store not initialized');
    return this.db;
  }

  private all(stmt: SqlStmt): Record<string, any>[] {
    const rows: Record<string, any>[] = [];
    while (stmt.step()) rows.push(stmt.getAsObject());
    stmt.free();
    return rows;
  }

  private one(stmt: SqlStmt): Record<string, any> | null {
    const row = stmt.step() ? stmt.getAsObject() : null;
    stmt.free();
    return row;
  }

  // --- Project ---

  async createProject(input: NewProjectInput): Promise<Project> {
    await this.initPromise;
    const now = Date.now();
    const id = randomUUID();
    const project: Project = {
      id,
      name: input.name,
      description: input.description ?? '',
      type: input.type ?? 'standalone',
      systems: [],
      logRetentionDays: input.logRetentionDays ?? 30,
      aiAssistEnabled: input.aiAssistEnabled ?? false,
      createdAt: now,
      updatedAt: now,
    };
    this.ready().run(
      `INSERT INTO projects (id, name, description, type, log_retention_days, ai_assist_enabled, systems, active_system_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [id, project.name, project.description, project.type, project.logRetentionDays, project.aiAssistEnabled ? 1 : 0, JSON.stringify([]), null, now, now]
    );
    this.flush();
    return project;
  }

  async listProjects(): Promise<ProjectSummary[]> {
    await this.initPromise;
    const stmt = this.ready().prepare('SELECT id, name, systems, updated_at FROM projects ORDER BY created_at');
    const rows = this.all(stmt);
    return rows.map((row) => ({
      id: row.id,
      name: row.name,
      systemCount: JSON.parse(row.systems || '[]').length,
      updatedAt: row.updated_at,
    }));
  }

  async getProject(id: string): Promise<Project | null> {
    await this.initPromise;
    const stmt = this.ready().prepare(
      'SELECT id, name, description, type, log_retention_days, ai_assist_enabled, systems, active_system_id, created_at, updated_at FROM projects WHERE id = ?'
    );
    stmt.bind([id]);
    const row = this.one(stmt);
    if (!row) return null;
    return {
      id: row.id,
      name: row.name,
      description: row.description,
      type: row.type,
      logRetentionDays: row.log_retention_days,
      aiAssistEnabled: !!row.ai_assist_enabled,
      systems: JSON.parse(row.systems || '[]'),
      activeSystemId: row.active_system_id || undefined,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  async updateProject(id: string, patch: Partial<Project>): Promise<Project> {
    await this.initPromise;
    const cur = await this.getProject(id);
    if (!cur) throw new Error(`project not found: ${id}`);
    const now = Date.now();
    const nextTs = Math.max(now, cur.updatedAt + 1);
    const next: Project = { ...cur, ...patch, id: cur.id, updatedAt: nextTs };

    const sets = ['name = ?', 'description = ?', 'type = ?', 'log_retention_days = ?', 'ai_assist_enabled = ?', 'systems = ?', 'active_system_id = ?', 'updated_at = ?'];
    const vals = [next.name, next.description, next.type, next.logRetentionDays, next.aiAssistEnabled ? 1 : 0, JSON.stringify(next.systems), next.activeSystemId || null, nextTs, id];
    this.ready().run(`UPDATE projects SET ${sets.join(', ')} WHERE id = ?`, vals);
    this.flush();
    return next;
  }

  async deleteProject(id: string): Promise<void> {
    await this.initPromise;
    const cur = await this.getProject(id);
    if (!cur) throw new Error(`project not found: ${id}`);
    this.ready().run('DELETE FROM projects WHERE id = ?', [id]);
    for (const sys of cur.systems) {
      this.ready().run('DELETE FROM feature_tables WHERE system_id = ?', [sys.id]);
      this.ready().run('DELETE FROM case_tables WHERE system_id = ?', [sys.id]);
      this.ready().run('DELETE FROM case_generations WHERE system_id = ?', [sys.id]);
      this.ready().run('DELETE FROM executions WHERE system_id = ?', [sys.id]);
    }
    this.flush();
  }

  async clearProjectCaseData(projectId: string): Promise<void> {
    await this.initPromise;
    const cur = await this.getProject(projectId);
    if (!cur) throw new Error(`project not found: ${projectId}`);
    const db = this.ready();
    db.run('BEGIN');
    try {
      for (const sys of cur.systems) {
        db.run('DELETE FROM case_tables WHERE system_id = ?', [sys.id]);
        db.run('DELETE FROM case_generations WHERE system_id = ?', [sys.id]);
        db.run('DELETE FROM case_generation_results WHERE system_id = ?', [sys.id]);
      }
      db.run('COMMIT');
      this.flush();
    } catch (error) {
      try {
        db.run('ROLLBACK');
      } catch {
        // Ignore rollback failure; propagate the original error.
      }
      throw error;
    }
  }

  // --- System ---

  async addSystem(projectId: string, input: SystemInput): Promise<System> {
    await this.initPromise;
    const cur = await this.getProject(projectId);
    if (!cur) throw new Error(`project not found: ${projectId}`);
    const now = Date.now();
    const base: System = {
      id: input.id ?? randomUUID(),
      name: input.name,
      url: input.url,
      type: input.type,
      pageTitle: input.pageTitle,
      parentPortalId: input.parentPortalId,
      parentPortalPath: input.parentPortalPath,
      credentialMode: input.credentialMode ?? 'no-login',
      credentials: input.credentials,
      sessionState: input.sessionState,
      navigationPath: input.navigationPath ?? [],
      loginState: input.loginState ?? 'logged_out',
      progress: { explored: false, featured: false, cased: false, executed: false },
      createdAt: now,
      updatedAt: now,
    };
    // capturedUrl 非冻结契约字段（登录后应用页 URL = 子系统探索目标）：JSON 整存透传，
    // 与 orchestrator updateSystem 写入 capturedUrl 的约定一致（contracts 不改）。
    const system = input.capturedUrl
      ? ({ ...base, capturedUrl: input.capturedUrl } as System)
      : base;
    cur.systems.push(system);
    await this.updateProject(projectId, { systems: cur.systems });
    return system;
  }

  async updateSystem(projectId: string, systemId: string, patch: Partial<System>): Promise<System> {
    await this.initPromise;
    const cur = await this.getProject(projectId);
    if (!cur) throw new Error(`project not found: ${projectId}`);
    const sysIdx = cur.systems.findIndex((s) => s.id === systemId);
    if (sysIdx === -1) throw new Error(`system not found: ${systemId}`);
    const sys = cur.systems[sysIdx];
    const now = Date.now();
    const next: System = { ...sys, ...patch, id: sys.id, updatedAt: now };
    cur.systems[sysIdx] = next;
    await this.updateProject(projectId, { systems: cur.systems });
    return next;
  }

  async removeSystem(projectId: string, systemId: string): Promise<void> {
    await this.initPromise;
    const cur = await this.getProject(projectId);
    if (!cur) throw new Error(`project not found: ${projectId}`);
    const idx = cur.systems.findIndex((s) => s.id === systemId);
    if (idx === -1) throw new Error(`system not found: ${systemId}`);
    cur.systems.splice(idx, 1);
    this.ready().run('DELETE FROM feature_tables WHERE system_id = ?', [systemId]);
    this.ready().run('DELETE FROM case_tables WHERE system_id = ?', [systemId]);
    this.ready().run('DELETE FROM case_generations WHERE system_id = ?', [systemId]);
    this.ready().run('DELETE FROM executions WHERE system_id = ?', [systemId]);
    await this.updateProject(projectId, { systems: cur.systems });
  }

  // --- Stage data ---

  async setActiveSystem(projectId: string, systemId: string): Promise<void> {
    await this.initPromise;
    const cur = await this.getProject(projectId);
    if (!cur) throw new Error(`project not found: ${projectId}`);
    if (!cur.systems.some((s) => s.id === systemId)) {
      throw new Error(`system not in project: ${systemId}`);
    }
    await this.updateProject(projectId, { activeSystemId: systemId });
  }

  async saveFeatureTable(systemId: string, table: FeatureRow[][]): Promise<void> {
    await this.initPromise;
    // Legacy callers (including the editable nine-column grid) must not erase v2 evidence.
    //
    // ⛔ 2026-10-30 真机取证修正：**功能点表换代时，旧 ID 的派生元数据必须一并失效**。
    //   真实事故：表换成 86 行新 ID（OA_XZGL_*），而 paths/profiles/provenance/evidence
    //   仍是上一代 27 条（OA_WDBG_*）⇒ 库里出现「张冠李戴」的混合体
    //   ⇒ 二次探索按 ID 对齐只剩 5 条 ⇒ 81 个功能点无入口依据 ⇒ 全量 needs_review。
    //   派生元数据（paths/profiles/provenance/evidence）与表**同生共死**：
    //   只要表的功能点 ID 集合发生变化（换代），就清空它们。
    //   ⚠ 判据是**ID 集合比对**（零系统指纹，符合 HARD RULE #0）。
    //   ⚠ 仅当 ID 集合**真变了**才清空 —— 只改单元格内容（如人工编辑「测试点」列）时保留，
    //      否则会白白丢掉已采到的证据。
    const existing = await this.getFeatureArtifact(systemId);
    let data: unknown = table;
    if (existing && !Array.isArray(existing)) {
      const existingIds = new Set(existing.table.flat().map((row) => row[8] ?? '').filter(Boolean));
      const incomingIds = new Set(table.flat().map((row) => row[8] ?? '').filter(Boolean));
      const idsChanged = existingIds.size !== incomingIds.size
        || Array.from(incomingIds).some((id) => !existingIds.has(id));
      data = idsChanged
        ? FeatureArtifactSchema.parse({
          version: 2,
          table,
          featurePaths: undefined,
          featureProfiles: undefined,
          featureEvidence: undefined,
          provenance: undefined,
          designSources: existing.designSources,
        })
        : FeatureArtifactSchema.parse({ ...existing, table });
    }
    this.ready().run(
      `INSERT INTO feature_tables (system_id, data) VALUES (?, ?)
       ON CONFLICT(system_id) DO UPDATE SET data = excluded.data`,
      [systemId, JSON.stringify(data)]
    );
    this.flush();
  }

  async saveFeatureArtifact(systemId: string, artifact: FeatureArtifact): Promise<void> {
    await this.initPromise;
    const validated = FeatureArtifactSchema.parse(artifact);
    const db = this.ready();
    // ⛔ 2026-11-03 真机取证修正：**功能点换代 ⇒ 旧代用例产物必须原子失效**。
    //   真实事故：功能点表换代（86→78→32 行，ID 全变）后，旧代用例产物与明细**滞留库中**
    //   （用例 ID ∩ 当前功能点 ID = 0）⇒ 屏③「测试用例」显示的是上一代用例 + 上一代阻塞问题
    //   ⇒ 屏②「功能点审核」显示的是当前代 ⇒ **两屏完全对不上**。
    //   根因：`stage-case` 的代际守卫只在**跑 case 时**触发；换代后没再跑 case ⇒ 守卫从未执行。
    //   正解：写功能点表的这一刻就**原子**做掉旧代失效（同一事务）。
    //   ⚠ 人工编辑行（`manualEdited` / `origin==='user_edited'`）是人的劳动成果，
    //   **绝不因功能点换代而丢失**（与 `stage-case/merge.ts` 的 `isCanonicalRow` 同口径）。
    const previousStmt = db.prepare('SELECT data FROM feature_tables WHERE system_id = ?');
    previousStmt.bind([systemId]);
    const previous = this.one(previousStmt) as { data?: string } | null;
    let previousIds = new Set<string>();
    let previousArtifact: FeatureArtifactV2 | undefined;
    if (previous?.data) {
      try {
        const parsed = JSON.parse(previous.data);
        const prevTable = Array.isArray(parsed) ? parsed : parsed?.table;
        previousIds = new Set<string>(
          (Array.isArray(prevTable) ? prevTable.flat() : [])
            .map((row: unknown[]) => String(row?.[DEFAULT_FEATURE_COLUMNS.testPointId] ?? ''))
            .filter(Boolean),
        );
        if (!Array.isArray(parsed) && parsed?.version === 2) {
          previousArtifact = parsed as FeatureArtifactV2;
        }
      } catch {
        // 旧数据不可解析 ⇒ 视为「无法判定」⇒ 不做失效（保守，避免误删人工成果）
      }
    }

    // ⛔ 2026-11-13 真机取证修正（B-4）：**空壳功能点不写回 + 已有好功能点增量保留**。
    //   真实事故（OA 项目，批次 batch_2310cfaa）：一次未登录/会话失效的二次探索把
    //   **导航残渣**当成功能点写回 ⇒ 功能点表 138 行、其中 84 行是**空壳**
    //   （fields/tables/actionEntries/coverageKeys 全空），把本该生成用例的功能点
    //   一起拖成 needs_review（81/138）⇒ 覆盖率分母被稀释。
    //   ⇒ 写回前按**结构判据**剔除空壳行（零系统指纹：不看功能点名称/类名/文案），
    //     同时**保留**库里已有、本次没重新采到的好功能点（不得清空）。
    //   ⚠ 判据与语义见 `featureWriteBack.ts`。
    //   ⚠ 代际判定仍用**原始** ID 集合（剔除空壳不等于换代 ⇒ 不得连带失效历史用例产物）。
    const isV2 = !Array.isArray(validated) && validated.version === 2;
    const planned = isV2
      ? planFeatureWriteBack(previousArtifact, validated as FeatureArtifactV2).artifact
      : validated;
    const incomingIds = new Set<string>(
      (Array.isArray(validated) ? validated : (validated.table ?? []))
        .flat()
        .map((row: unknown[]) => String(row?.[DEFAULT_FEATURE_COLUMNS.testPointId] ?? ''))
        .filter(Boolean),
    );
    // 仅在「两代都有 ID 且交集为空」时判定为换代（同代则不动，避免误伤历史产物）。
    const isGenerationChanged =
      previousIds.size > 0 && incomingIds.size > 0 && ![...incomingIds].some((id) => previousIds.has(id));

    db.run('BEGIN');
    try {
      db.run(
        `INSERT INTO feature_tables (system_id, data) VALUES (?, ?)
         ON CONFLICT(system_id) DO UPDATE SET data = excluded.data`,
        [systemId, JSON.stringify(planned)],
      );
      if (isGenerationChanged) {
        this.invalidateStaleCaseArtifacts(db, systemId, incomingIds);
      }
      db.run('COMMIT');
      this.flush();
    } catch (error) {
      try {
        db.run('ROLLBACK');
      } catch {
        // Preserve the original write error if rollback itself fails.
      }
      throw error;
    }
  }

  /**
   * 原子失效「与当前功能点表不同代」的用例产物（保留人工编辑行）。
   *
   * - `case_tables`：剔除系统生成行中 caseNo 不在当前功能点 ID 集合内的行；人工编辑行保留。
   * - `case_generations`：批次元数据描述的是某一代的功能点 ⇒ 换代后全部失效。
   * - `case_generation_results`：明细逐条对应功能点 ⇒ 只保留当前代 ID 的记录。
   *
   * 判据是**行 ID 集合比对**（零系统指纹，符合 HARD RULE #0）。
   */
  private invalidateStaleCaseArtifacts(db: any, systemId: string, currentIds: Set<string>): void {
    const caseStmt = db.prepare('SELECT data FROM case_tables WHERE system_id = ?');
    caseStmt.bind([systemId]);
    const caseRow = this.one(caseStmt) as { data?: string } | null;
    if (caseRow?.data) {
      try {
        const sheets = JSON.parse(caseRow.data) as CaseSheet[];
        if (Array.isArray(sheets)) {
          const isManual = (row: any): boolean => row?.manualEdited === true || row?.origin === 'user_edited';
          const nextSheets = sheets
            .map((sheet) => ({
              ...sheet,
              rows: (sheet.rows ?? []).filter(
                (row: any) => isManual(row) || currentIds.has(row?.caseNo ?? ''),
              ),
            }))
            .filter((sheet) => (sheet.rows ?? []).length > 0);
          db.run(
            `INSERT INTO case_tables (system_id, data) VALUES (?, ?)
             ON CONFLICT(system_id) DO UPDATE SET data = excluded.data`,
            [systemId, JSON.stringify(nextSheets)],
          );
        }
      } catch {
        // 旧数据不可解析 ⇒ 保持原样（保守）
      }
    }
    db.run('DELETE FROM case_generations WHERE system_id = ?', [systemId]);
    // ⚠ sql.js：必须用 step()/getAsObject() 逐行取，`prepare().all()` 不可用。
    const resultsStmt = db.prepare('SELECT batch_id, data FROM case_generation_results WHERE system_id = ?');
    resultsStmt.bind([systemId]);
    const resultsRow: Array<{ batch_id: string; data: string }> = [];
    while (resultsStmt.step()) {
      resultsRow.push(resultsStmt.getAsObject() as { batch_id: string; data: string });
    }
    resultsStmt.free();
    for (const row of resultsRow) {
      try {
        const list = JSON.parse(row.data) as Array<{ featureId?: string }>;
        if (!Array.isArray(list)) continue;
        const kept = list.filter((item) => currentIds.has(item?.featureId ?? ''));
        if (kept.length === list.length) continue;
        if (kept.length === 0) {
          db.run('DELETE FROM case_generation_results WHERE system_id = ? AND batch_id = ?', [systemId, row.batch_id]);
        } else {
          db.run('UPDATE case_generation_results SET data = ? WHERE system_id = ? AND batch_id = ?', [
            JSON.stringify(kept),
            systemId,
            row.batch_id,
          ]);
        }
      } catch {
        // 不可解析 ⇒ 跳过该批次（保守）
      }
    }
  }

  async saveCaseTable(systemId: string, sheets: CaseSheet[]): Promise<void> {
    await this.initPromise;
    this.ready().run(
      `INSERT INTO case_tables (system_id, data) VALUES (?, ?)
       ON CONFLICT(system_id) DO UPDATE SET data = excluded.data`,
      [systemId, JSON.stringify(sanitizeCaseSheetsForDelivery(sheets))]
    );
    this.flush();
  }

  async saveCaseProduct(systemId: string, sheets: CaseSheet[], generation: CaseGenerationContext): Promise<void> {
    await this.initPromise;
    const db = this.ready();
    db.run('BEGIN');
    try {
      db.run(
        `INSERT INTO case_tables (system_id, data) VALUES (?, ?)
         ON CONFLICT(system_id) DO UPDATE SET data = excluded.data`,
        [systemId, JSON.stringify(sanitizeCaseSheetsForDelivery(sheets))],
      );
      db.run(
        `INSERT INTO case_generations (system_id, batch_id, data, created_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(system_id, batch_id) DO UPDATE SET data = excluded.data, created_at = excluded.created_at`,
        [systemId, generation.batchId, JSON.stringify(generation), Date.now()],
      );
      db.run('COMMIT');
      this.flush();
    } catch (error) {
      try {
        db.run('ROLLBACK');
      } catch {
        // Preserve the original write error if rollback itself fails.
      }
      throw error;
    }
  }

  /**
   * 保存「用例产物 + 批次元数据 + 功能点处理结果明细」三件套（**原子**）。
   *
   * ⚠ 2026-10-30：明细必须与产物**同时**落库，否则会出现「产物在、明细丢」的断链
   *   （真实事故：case_tables 有 149 行，case_generations 的 featureResults 恒为 0）。
   */
  async saveCaseProductWithResults(
    systemId: string,
    sheets: CaseSheet[],
    generation: CaseGenerationContext,
    featureResults: unknown[],
  ): Promise<void> {
    await this.initPromise;
    const db = this.ready();
    db.run('BEGIN');
    try {
      db.run(
        `INSERT INTO case_tables (system_id, data) VALUES (?, ?)
         ON CONFLICT(system_id) DO UPDATE SET data = excluded.data`,
        [systemId, JSON.stringify(sanitizeCaseSheetsForDelivery(sheets))],
      );
      db.run(
        `INSERT INTO case_generations (system_id, batch_id, data, created_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(system_id, batch_id) DO UPDATE SET data = excluded.data, created_at = excluded.created_at`,
        [systemId, generation.batchId, JSON.stringify(generation), Date.now()],
      );
      db.run(
        `INSERT INTO case_generation_results (system_id, batch_id, data, created_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(system_id, batch_id) DO UPDATE SET data = excluded.data, created_at = excluded.created_at`,
        [systemId, generation.batchId, JSON.stringify(featureResults ?? []), Date.now()],
      );
      db.run('COMMIT');
      this.flush();
    } catch (error) {
      try {
        db.run('ROLLBACK');
      } catch {
        // Preserve the original write error if rollback itself fails.
      }
      throw error;
    }
  }

  async saveExecution(systemId: string, report: ExecutionResult[]): Promise<void> {
    await this.initPromise;
    this.ready().run(
      `INSERT INTO executions (system_id, data) VALUES (?, ?)
       ON CONFLICT(system_id) DO UPDATE SET data = excluded.data`,
      [systemId, JSON.stringify(report)]
    );
    this.flush();
  }

  async getFeatureTable(systemId: string): Promise<FeatureRow[][] | null> {
    const artifact = await this.getFeatureArtifact(systemId);
    return artifact ? (Array.isArray(artifact) ? artifact : artifact.table) : null;
  }

  async getFeatureArtifact(systemId: string): Promise<FeatureArtifact | null> {
    await this.initPromise;
    const stmt = this.ready().prepare('SELECT data FROM feature_tables WHERE system_id = ?');
    stmt.bind([systemId]);
    const row = this.one(stmt);
    if (!row) return null;
    const parsed: unknown = JSON.parse(row.data);
    // 早期 store 曾直接写入二维行数组；保留原样读取，避免历史 artifact 被校验拒绝。
    if (Array.isArray(parsed)) return parsed as FeatureArtifact;
    return FeatureArtifactSchema.parse(parsed);
  }

  async getCaseTable(systemId: string): Promise<CaseSheet[] | null> {
    await this.initPromise;
    const stmt = this.ready().prepare('SELECT data FROM case_tables WHERE system_id = ?');
    stmt.bind([systemId]);
    const row = this.one(stmt);
    return row ? JSON.parse(row.data) : null;
  }

  async getExecution(systemId: string): Promise<ExecutionResult[] | null> {
    await this.initPromise;
    const stmt = this.ready().prepare('SELECT data FROM executions WHERE system_id = ?');
    stmt.bind([systemId]);
    const row = this.one(stmt);
    return row ? JSON.parse(row.data) : null;
  }

  async saveCaseGeneration(systemId: string, generation: CaseGenerationContext): Promise<void> {
    await this.initPromise;
    this.ready().run(
      `INSERT INTO case_generations (system_id, batch_id, data, created_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(system_id, batch_id) DO UPDATE SET data = excluded.data, created_at = excluded.created_at`,
      [systemId, generation.batchId, JSON.stringify(generation), Date.now()]
    );
    this.flush();
  }

  /**
   * 保存某次批次的功能点处理结果明细（featureResults）。
   *
   * ⚠ 2026-10-30：明细存独立表，**不动** `CaseGenerationContext` 冻结契约。
   *   真实事故：实库 19 个批次的 featureResults 全部为 0 ⇒ 前端刷新后看不到任何失败原因。
   */
  async saveCaseGenerationResults(systemId: string, batchId: string, featureResults: unknown[]): Promise<void> {
    await this.initPromise;
    this.ready().run(
      `INSERT INTO case_generation_results (system_id, batch_id, data, created_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(system_id, batch_id) DO UPDATE SET data = excluded.data, created_at = excluded.created_at`,
      [systemId, batchId, JSON.stringify(featureResults ?? []), Date.now()]
    );
    this.flush();
  }

  /** 读取某次批次的功能点处理结果明细（无则返回空数组） */
  async getCaseGenerationResults(systemId: string, batchId: string): Promise<unknown[]> {
    await this.initPromise;
    const stmt = this.ready().prepare('SELECT data FROM case_generation_results WHERE system_id = ? AND batch_id = ?');
    stmt.bind([systemId, batchId]);
    const row = this.one(stmt);
    if (!row) return [];
    try {
      const parsed: unknown = JSON.parse(row.data);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  async getCaseGenerations(systemId: string): Promise<CaseGenerationContext[]> {
    await this.initPromise;
    const stmt = this.ready().prepare('SELECT data FROM case_generations WHERE system_id = ? ORDER BY created_at DESC');    stmt.bind([systemId]);
    const rows = this.all(stmt);
    return rows.map((r) => JSON.parse(r.data) as CaseGenerationContext);
  }

  // --- Session ---

  async saveSession(systemId: string, session: SessionHandle): Promise<void> {
    await this.initPromise;
    this.ready().run(
      `INSERT INTO sessions (system_id, data, expires_at) VALUES (?, ?, ?)
       ON CONFLICT(system_id) DO UPDATE SET data = excluded.data, expires_at = excluded.expires_at`,
      [systemId, JSON.stringify(session), session.expiresAt]
    );
    this.flush();
  }

  async getSession(systemId: string): Promise<SessionHandle | null> {
    await this.initPromise;
    const stmt = this.ready().prepare('SELECT data, expires_at FROM sessions WHERE system_id = ?');
    stmt.bind([systemId]);
    const row = this.one(stmt);
    if (!row) return null;
    if (row.expires_at < Date.now()) {
      await this.invalidateSession(systemId);
      return null;
    }
    return JSON.parse(row.data) as SessionHandle;
  }

  async invalidateSession(systemId: string): Promise<void> {
    await this.initPromise;
    this.ready().run('DELETE FROM sessions WHERE system_id = ?', [systemId]);
    this.flush();
  }

  // --- Module Tree ---

  async saveModuleTree(systemId: string, tree: any[]): Promise<void> {
    await this.initPromise;
    this.ready().run(
      `INSERT INTO module_trees (system_id, data) VALUES (?, ?)
       ON CONFLICT(system_id) DO UPDATE SET data = excluded.data`,
      [systemId, JSON.stringify(tree)]
    );
    this.flush();
  }

  async getModuleTree(systemId: string): Promise<any[] | null> {
    await this.initPromise;
    const stmt = this.ready().prepare('SELECT data FROM module_trees WHERE system_id = ?');
    stmt.bind([systemId]);
    const row = this.one(stmt);
    return row ? JSON.parse(row.data) : null;
  }

  // --- Pending Tree（T6：待入树列表持久化）---

  async savePendingTree(systemId: string, items: any[]): Promise<void> {
    await this.initPromise;
    this.ready().run(
      `INSERT INTO pending_trees (system_id, data) VALUES (?, ?)
       ON CONFLICT(system_id) DO UPDATE SET data = excluded.data`,
      [systemId, JSON.stringify(items)]
    );
    this.flush();
  }

  async getPendingTree(systemId: string): Promise<any[] | null> {
    await this.initPromise;
    const stmt = this.ready().prepare('SELECT data FROM pending_trees WHERE system_id = ?');
    stmt.bind([systemId]);
    const row = this.one(stmt);
    return row ? JSON.parse(row.data) : null;
  }

  // --- Meta Config ---

  async saveMetaConfig(systemId: string, meta: Record<string, any>): Promise<void> {
    await this.initPromise;
    this.ready().run(
      `INSERT INTO meta_configs (system_id, data) VALUES (?, ?)
       ON CONFLICT(system_id) DO UPDATE SET data = excluded.data`,
      [systemId, JSON.stringify(meta)]
    );
    this.flush();
  }

  async getMetaConfig(systemId: string): Promise<Record<string, any> | null> {
    await this.initPromise;
    const stmt = this.ready().prepare('SELECT data FROM meta_configs WHERE system_id = ?');
    stmt.bind([systemId]);
    const row = this.one(stmt);
    return row ? JSON.parse(row.data) : null;
  }

  // --- Storage State (无失真会话复用) ---

  async saveStorageState(systemId: string, state: StorageState): Promise<void> {
    await this.initPromise;
    this.ready().run(
      `INSERT INTO storage_states (system_id, data) VALUES (?, ?)
       ON CONFLICT(system_id) DO UPDATE SET data = excluded.data`,
      [systemId, JSON.stringify(state)]
    );
    this.flush();
  }

  async getStorageState(systemId: string): Promise<StorageState | null> {
    await this.initPromise;
    const stmt = this.ready().prepare('SELECT data FROM storage_states WHERE system_id = ?');
    stmt.bind([systemId]);
    const row = this.one(stmt);
    return row ? (JSON.parse(row.data) as StorageState) : null;
  }

  // --- Knowledge Base ---

  async listKnowledgeEntries(): Promise<KnowledgeEntry[]> {
    await this.initPromise;
    const stmt = this.ready().prepare('SELECT * FROM knowledge_base ORDER BY scope, project_id, system_id');
    const rows = this.all(stmt);
    return rows.map(this.rowToKnowledgeEntry);
  }

  async getKnowledgeEntry(projectId: string, systemId?: string): Promise<KnowledgeEntry | null> {
    await this.initPromise;
    let stmt;
    if (systemId) {
      stmt = this.ready().prepare(
        'SELECT * FROM knowledge_base WHERE project_id = ? AND system_id = ?'
      );
      stmt.bind([projectId, systemId]);
    } else {
      stmt = this.ready().prepare(
        'SELECT * FROM knowledge_base WHERE project_id = ? AND system_id IS NULL'
      );
      stmt.bind([projectId]);
    }
    const row = this.one(stmt);
    return row ? this.rowToKnowledgeEntry(row) : null;
  }

  async getSystemKnowledgeEntry(systemId: string): Promise<KnowledgeEntry | null> {
    await this.initPromise;
    const stmt = this.ready().prepare(
      'SELECT * FROM knowledge_base WHERE system_id = ? ORDER BY updated_at DESC LIMIT 1',
    );
    stmt.bind([systemId]);
    const row = this.one(stmt);
    return row ? this.rowToKnowledgeEntry(row) : null;
  }

  async saveKnowledgeEntry(entry: KnowledgeEntry): Promise<KnowledgeEntry> {
    await this.initPromise;
    const now = Date.now();
    const record: KnowledgeEntry = { ...entry, updatedAt: now };

    this.ready().run(
      `INSERT INTO knowledge_base (id, scope, project_id, system_id, content, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         scope = excluded.scope,
         project_id = excluded.project_id,
         system_id = excluded.system_id,
         content = excluded.content,
         updated_at = excluded.updated_at`,
      [record.id, record.scope, record.projectId, record.systemId ?? null, record.content, record.updatedAt]
    );
    this.flush();
    return record;
  }

  async deleteKnowledgeEntry(id: string): Promise<void> {
    await this.initPromise;
    this.ready().run('DELETE FROM knowledge_base WHERE id = ?', [id]);
    this.flush();
  }

  // --- AI Config ---

  async listAIConfigs(): Promise<AIConfigRecord[]> {
    await this.initPromise;
    const stmt = this.ready().prepare('SELECT * FROM ai_configs ORDER BY created_at');
    const rows = this.all(stmt);
    return rows.map(this.rowToAIConfig);
  }

  async getAIConfig(id: string): Promise<AIConfigRecord | null> {
    await this.initPromise;
    const stmt = this.ready().prepare('SELECT * FROM ai_configs WHERE id = ?');
    stmt.bind([id]);
    const row = this.one(stmt);
    return row ? this.rowToAIConfig(row) : null;
  }

  async saveAIConfig(config: AIConfigRecord): Promise<AIConfigRecord> {
    await this.initPromise;
    const now = Date.now();
    const record: AIConfigRecord = { ...config, createdAt: now, updatedAt: now };

    if (record.isDefault) {
      this.ready().run('UPDATE ai_configs SET is_default = 0');
    }

    this.ready().run(
      `INSERT INTO ai_configs (id, name, vendor, base_url, api_key_ref, model, enabled, is_default, temperature, max_tokens, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        record.id, record.name, record.vendor, record.baseUrl,
        record.apiKeyRef, record.model, record.enabled ? 1 : 0,
        record.isDefault ? 1 : 0, record.temperature ?? 0.7,
        record.maxTokens ?? null, record.createdAt, record.updatedAt,
      ]
    );
    this.flush();
    return record;
  }

  async updateAIConfig(id: string, patch: Partial<AIConfigRecord>): Promise<AIConfigRecord> {
    await this.initPromise;
    const cur = await this.getAIConfig(id);
    if (!cur) throw new Error(`AI config not found: ${id}`);

    if (patch.isDefault) {
      this.ready().run('UPDATE ai_configs SET is_default = 0');
    }

    const now = Date.now();
    const next: AIConfigRecord = { ...cur, ...patch, id: cur.id, updatedAt: now };

    const sets = ['name = ?', 'vendor = ?', 'base_url = ?', 'api_key_ref = ?', 'model = ?', 'enabled = ?', 'is_default = ?', 'temperature = ?', 'max_tokens = ?', 'updated_at = ?'];
    const vals = [
      next.name, next.vendor, next.baseUrl, next.apiKeyRef, next.model,
      next.enabled ? 1 : 0, next.isDefault ? 1 : 0,
      next.temperature ?? 0.7, next.maxTokens ?? null, now, id,
    ];
    this.ready().run(`UPDATE ai_configs SET ${sets.join(', ')} WHERE id = ?`, vals);
    this.flush();
    return next;
  }

  async deleteAIConfig(id: string): Promise<void> {
    await this.initPromise;
    this.ready().run('DELETE FROM ai_configs WHERE id = ?', [id]);
    this.flush();
  }

  async setDefaultAIConfig(id: string): Promise<void> {
    await this.initPromise;
    const cur = await this.getAIConfig(id);
    if (!cur) throw new Error(`AI config not found: ${id}`);

    this.ready().run('UPDATE ai_configs SET is_default = 0');
    this.ready().run('UPDATE ai_configs SET is_default = 1 WHERE id = ?', [id]);
    this.flush();
  }

  async toggleAIConfigEnabled(id: string, enabled: boolean): Promise<AIConfigRecord> {
    await this.initPromise;
    const cur = await this.getAIConfig(id);
    if (!cur) throw new Error(`AI config not found: ${id}`);
    return this.updateAIConfig(id, { enabled });
  }

  private rowToAIConfig(row: Record<string, any>): AIConfigRecord {
    return {
      id: row.id,
      name: row.name,
      vendor: row.vendor,
      baseUrl: row.base_url,
      apiKeyRef: row.api_key_ref,
      model: row.model,
      enabled: !!row.enabled,
      isDefault: !!row.is_default,
      temperature: row.temperature ?? undefined,
      maxTokens: row.max_tokens ?? undefined,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  private rowToKnowledgeEntry(row: Record<string, any>): KnowledgeEntry {
    return {
      id: row.id,
      scope: row.scope,
      projectId: row.project_id,
      systemId: row.system_id ?? undefined,
      content: row.content,
      updatedAt: row.updated_at,
    };
  }
}

/** 工厂：返回 SQLite 持久化实现 */
export function createStore(dbPath?: string): ProjectStore {
  return new SqliteProjectStore(dbPath);
}
