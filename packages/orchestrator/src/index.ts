/**
 * @file index.ts
 * @description 系统级编排器（Pipeline Orchestrator）
 * 职责：
 *   1. 初始化基础设施（Logger, Store）
 *   2. 统一管理浏览器引擎实例（Engine Factory）
 *   3. 按顺序调度所有 Stage 模块
 *   4. 处理跨 Stage 的数据流转（Output -> Input Mapping）
 *   5. 维护全局会话状态（SessionHandle）
 *
 * 数据流：
 *   LoginOutput.sessionHandle -> ExploreInput.sessionHandle
 *   ExploreOutput.moduleTree  -> FeatureInput.moduleTree
 *   FeatureOutput.featureTable-> CaseInput.featureTable
 *   CaseOutput.caseWorkbook   -> ExecuteInput.caseWorkbook
 *   ExecuteOutput.executionReport -> DefectInput.executionReport
 */

import { createLogger, type Logger, type LoggerConfig, type LogFileInfo } from '@test-platform/infra-logger';
import { createStore, type ProjectStore } from '@test-platform/infra-store';
import { createCredentialStore, type CredentialStore } from '@test-platform/infra-cred';
import type { McpEngine, EngineConfig, PlaywrightStorageState, SemanticNode } from '@test-platform/engine-mcp';
import { createEngine } from '@test-platform/engine-mcp';

import type {
  LoginInput,
  LoginOutput,
  ExploreInput,
  ExploreOutput,
  FeatureInput,
  FeatureOutput,
  CaseInput,
  CaseOutput,
  CaseSheet,
  CaseGenerationContext,
  ExecuteInput,
  ExecuteOutput,
  DefectInput,
  DefectOutput,
  Project,
  SessionHandle,
  BrowserOS,
  ExploredElement,
  FeatureEvidence,
  FeatureProfile,
  FeatureRow,
  FeatureArtifactV2,
  FeatureProvenance,
  System,
} from '@test-platform/contracts';
import { DEFAULT_FEATURE_COLUMNS } from '@test-platform/contracts';

import { createLoginStage } from '@test-platform/stage-login';
import { getTakeoverEngine, dropTakeoverEngine, detectLoginState, extractDomWithRetry } from '@test-platform/stage-login';
import * as stageExplore from '@test-platform/stage-explore';
import * as stageFeature from '@test-platform/stage-feature';
import * as stageCase from '@test-platform/stage-case';
import * as stageExecute from '@test-platform/stage-execute';
import * as stageDefect from '@test-platform/stage-defect';
import { createAIClient, getDefault, getProvider, type AIClient, type AIVendor, type AIProviderConfig } from '@test-platform/infra-ai';
import { exploreFeatureEvidence, exploreFeatureEvidenceMap, isSafeNavigationUrl } from './featureEvidenceExplorer.js';

function mergeFeatureRows(existing: FeatureRow[][], incoming: FeatureRow[][], retainExistingIds: Set<string> = new Set()): FeatureRow[][] {
  const id = (row: FeatureRow): string => row[DEFAULT_FEATURE_COLUMNS.testPointId] ?? '';
  const replacements = new Map(incoming.flat().filter((row) => id(row) && !retainExistingIds.has(id(row))).map((row) => [id(row), row]));
  const existingIds = new Set(existing.flat().map(id));
  const merged = existing.map((group) => group.map((row) => replacements.get(id(row)) ?? row));
  const additions = incoming.flat().filter((row) => !existingIds.has(id(row)));
  if (additions.length) merged.push(additions);
  return merged;
}

function mergeByFeatureId<T extends { featureId: string }>(existing: T[] | undefined, incoming: T[] | undefined, retainExistingIds: Set<string> = new Set()): T[] | undefined {
  if (!existing?.length && !incoming?.length) return undefined;
  return [...new Map([...(existing ?? []), ...(incoming ?? []).filter((item) => !retainExistingIds.has(item.featureId))].map((item) => [item.featureId, item])).values()];
}

function mergeFeatureEvidence(
  existing: Record<string, FeatureEvidence> | undefined,
  incoming: Record<string, FeatureEvidence> | undefined,
  _existingProfiles?: FeatureProfile[],
  _incomingProfiles?: FeatureProfile[],
): Record<string, FeatureEvidence> {
  const merged = { ...(existing ?? {}) };
  for (const [featureId, evidence] of Object.entries(incoming ?? {})) {
    merged[featureId] = evidence;
  }
  return merged;
}

function mergeFeatureArtifact(existing: FeatureArtifactV2 | undefined, incoming: Pick<FeatureArtifactV2, 'table' | 'featurePaths' | 'featureProfiles' | 'featureEvidence' | 'provenance' | 'designSources'>): FeatureArtifactV2 {
  // Current confirmed input wins for matching feature IDs. Historical metadata
  // is only retained for IDs omitted by this input, never used to override it.
  const retainExistingIds = new Set<string>();
  const incomingPaths = incoming.featurePaths ?? {};
  return {
    version: 2,
    table: existing ? mergeFeatureRows(existing.table, incoming.table, retainExistingIds) : incoming.table,
    featurePaths: { ...(existing?.featurePaths ?? {}), ...incomingPaths },
    featureProfiles: mergeByFeatureId(existing?.featureProfiles, incoming.featureProfiles, retainExistingIds),
    featureEvidence: mergeFeatureEvidence(existing?.featureEvidence, incoming.featureEvidence, existing?.featureProfiles, incoming.featureProfiles),
    // provenance 的对齐在调用方完成（`alignProvenanceToTable`）：它需要「旧表行 ID」才能
    // 判断一条记录是否还属于当前这一代功能点表，并能把 featureRowIndex 重映射到当前表。
    // 这里只做拼接，避免两处各做一半导致索引错位。
    provenance: [...(existing?.provenance ?? []), ...(incoming.provenance ?? [])],
    designSources: [...new Set([...(existing?.designSources ?? []), ...(incoming.designSources ?? [])])],
  };
}

/**
 * 把 provenance 对齐到当前功能点表：只保留**行 ID 仍属于当前表**的记录，
 * 并把 `featureRowIndex` 重映射为当前表（跨组扁平序号）里的行号。
 *
 * 背景（2026-10-30 真机取证）：provenance 只带 `featureRowIndex`（不带 featureId），
 * 旧实现无条件拼接 ⇒ 功能点表换代后，上一代的 provenance 会与新一代的表混存
 * （真实事故：86 行表 + 27 条旧 provenance，来源全是 ai_generated + confirmed=false）
 * ⇒ 溯源失真、确认态永远为 false。
 *
 * 判据是**行 ID 集合比对**（零系统指纹，符合 HARD RULE #0）。
 */
function alignProvenanceToTable(
  provenance: FeatureProvenance[] | undefined,
  existingRows: FeatureRow[][],
  incomingRows: FeatureRow[][],
): FeatureProvenance[] {
  const flatExisting = existingRows.flat();
  const flatIncoming = incomingRows.flat();
  const incomingIndexById = new Map<string, number>();
  flatIncoming.forEach((row, index) => {
    const id = row[DEFAULT_FEATURE_COLUMNS.testPointId] ?? '';
    if (id && !incomingIndexById.has(id)) incomingIndexById.set(id, index);
  });
  const result: FeatureProvenance[] = [];
  for (const item of provenance ?? []) {
    const oldRow = flatExisting[item.featureRowIndex];
    const oldId = oldRow?.[DEFAULT_FEATURE_COLUMNS.testPointId] ?? '';
    if (!oldId) continue;
    const newIndex = incomingIndexById.get(oldId);
    if (newIndex === undefined) continue;
    result.push({ ...item, featureRowIndex: newIndex });
  }
  return result;
}

/**
 * Case generation consumes the confirmed feature table submitted by the caller.
 * Existing artifacts may contribute evidence/profile metadata for matching IDs,
 * but they must never add rows back into the case input.
 */
function alignArtifactToFeatureTable(artifact: FeatureArtifactV2, featureTable: FeatureRow[][]): FeatureArtifactV2 {
  const ids = new Set(featureTable.flat().map((row) => row[DEFAULT_FEATURE_COLUMNS.testPointId] ?? '').filter(Boolean));
  return {
    ...artifact,
    table: featureTable,
    featurePaths: Object.fromEntries(Object.entries(artifact.featurePaths ?? {}).filter(([id]) => ids.has(id))),
    featureProfiles: artifact.featureProfiles?.filter((profile) => ids.has(profile.featureId)),
    featureEvidence: Object.fromEntries(Object.entries(artifact.featureEvidence ?? {}).filter(([id]) => ids.has(id))),
  };
}

function collectMissingFeatureIds(
  featureTable: FeatureRow[][],
  scope: 'all' | 'selected_modules',
  selectedModuleIds: string[] | undefined,
  featurePaths: Record<string, string> | undefined,
  featureProfiles: FeatureProfile[] | undefined,
  featureEvidence: Record<string, FeatureEvidence> | undefined,
  systemId?: string,
  featureRevision?: string,
): Set<string> {
  const profileById = new Map((featureProfiles ?? []).map((profile) => [profile.featureId, profile]));
  const selected = new Set(selectedModuleIds ?? []);
  const missing = new Set<string>();
  for (const row of featureTable.flat()) {
    const featureId = row[DEFAULT_FEATURE_COLUMNS.testPointId] ?? '';
    if (!featureId) continue;
    if (scope === 'selected_modules' && selected.size > 0) {
      const inSelectedModule = selected.has(row[DEFAULT_FEATURE_COLUMNS.mainModule] ?? '')
        || selected.has(row[DEFAULT_FEATURE_COLUMNS.subModule] ?? '');
      if (!inSelectedModule) continue;
    }
    const gate = stageCase.gateFeatureEvidence(
      featureId,
      profileById.get(featureId),
      featureEvidence?.[featureId],
      featurePaths?.[featureId],
      { systemId, featureRevision },
    );
    if (!gate.hasEvidence || !gate.consistent) missing.add(featureId);
  }
  return missing;
}

/**
 * 计算**本轮 case 范围内**的全部功能点 ID（与 scope / selectedModuleIds 一致）。
 *
 * 用途（2026-10-28 OA 真机取证）：清除**历史证据**时必须按「本轮范围」清，
 * 而不是按「缺证据的功能点」清 —— 后者**不含已有历史证据的功能点**，
 * 而那些恰恰是串味的来源（真实事故：OA「回款明细」的用例里混进另一系统的字段文案）。
 */
function collectScopedFeatureIds(
  featureTable: FeatureRow[][],
  scope: 'all' | 'selected_modules',
  selectedModuleIds: string[] | undefined,
): Set<string> {
  const selected = new Set(selectedModuleIds ?? []);
  const ids = new Set<string>();
  for (const row of featureTable.flat()) {
    const featureId = row[DEFAULT_FEATURE_COLUMNS.testPointId] ?? '';
    if (!featureId) continue;
    if (scope === 'selected_modules' && selected.size > 0) {
      const inSelectedModule = selected.has(row[DEFAULT_FEATURE_COLUMNS.mainModule] ?? '')
        || selected.has(row[DEFAULT_FEATURE_COLUMNS.subModule] ?? '');
      if (!inSelectedModule) continue;
    }
    ids.add(featureId);
  }
  return ids;
}

function hasConcreteFeatureEvidence(evidence: FeatureEvidence): boolean {
  return (evidence.fields?.length ?? 0) > 0
    || (evidence.actionEntries?.length ?? 0) > 0
    || (evidence.tables?.length ?? 0) > 0
    || !!evidence.structuredDesign;
}

function retainConcreteEvidence(evidence: Record<string, FeatureEvidence>): Record<string, FeatureEvidence> {
  // Keep explicit review evidence even when no readable fields were found. It
  // must reach the case stage so the feature is reported as needs_review with
  // the concrete unsupported-surface reason, rather than being flattened into
  // an unexplained evidence_missing result.
  return Object.fromEntries(Object.entries(evidence).filter(([, value]) =>
    hasConcreteFeatureEvidence(value) || (value.needsReview === true && !!value.reviewReason),
  ));
}

/** 登录页 URL 判定（token 级匹配，避免误伤 /authority/ 等含 auth 的业务路径） */
function isLoginPageUrl(u: string): boolean {
  try {
    const url = new URL(u);
    const segs = ((url.pathname || '') + '#' + (url.hash || '')).split(/[/#?&._-]+/);
    return segs.some((s) => ['login', 'signin', 'sso', 'logon'].includes(s.toLowerCase()));
  } catch {
    return false;
  }
}

function isUsableAIProvider(config: AIProviderConfig | undefined): config is AIProviderConfig {
  return Boolean(
    config?.enabled
      && config.baseUrl?.trim()
      && config.apiKeyRef?.trim()
      && config.model?.trim(),
  );
}

/** 编排器配置 */
export interface OrchestratorConfig {
  loggerConfig?: LoggerConfig;
  engineConfig?: EngineConfig;
  /** 复用已有 Logger/Store/Engine/CredStore（用于依赖注入或测试） */
  logger?: Logger;
  store?: ProjectStore;
  credStore?: CredentialStore;
  engineFactory?: (config: EngineConfig) => McpEngine;
}

/** 流水线总输出 */
export interface PipelineResult {
  project: Project | null;
  login: LoginOutput;
  explore: ExploreOutput;
  feature: FeatureOutput;
  case: CaseOutput;
  execute: ExecuteOutput;
  defect: DefectOutput;
  /** 会话句柄（供后续步骤复用） */
  session: SessionHandle;
}

/** 流水线各阶段输入（除 login 外的前置数据由编排器自动串联） */
export interface PipelineInput {
  /** 登录输入 */
  login: LoginInput;
  /** 探索输入（可选；缺省由编排器根据 login.output.sessionHandle 生成） */
  explore?: Partial<Omit<ExploreInput, 'sessionHandle'>> & {
    /** AI 兜底配置（受应用层 AI 开关门控；enabled=false 或不传则不启用 AI） */
    aiConfig?: { enabled?: boolean; baseUrl?: string; apiKeyRef?: string; model?: string; temperature?: number; maxTokens?: number };
  };
  /** 功能点输入（可选；缺省由编排器根据 explore.output.moduleTree 生成） */
  feature?: Partial<Omit<FeatureInput, 'moduleTree' | 'systemName'>> & { systemName?: string };
  /** 用例输入（可选；缺省由编排器根据 feature.output.featureTable 生成） */
  case?: Partial<Omit<CaseInput, 'featureTable'>>;
  /** 执行输入（可选；缺省由编排器根据 case.output.caseWorkbook 生成） */
  execute?: Partial<Omit<ExecuteInput, 'caseWorkbook'>> & { browserOSMatrix?: BrowserOS[] };
  /** 缺陷输入（可选；缺省由编排器根据 execute.output.executionReport 生成） */
  defect?: Partial<Omit<DefectInput, 'executionReport'>>;
}

/** 编排器 */
export class PipelineOrchestrator {
  private logger: Logger;
  private store: ProjectStore;
  private credStore: CredentialStore;
  private engineFactory: (config: EngineConfig) => McpEngine;
  private engineConfig: EngineConfig;
  /** 当前会话的 Storage State（用于跨 engine 实例复用） */
  private currentStorageState?: PlaywrightStorageState;

  constructor(config: OrchestratorConfig = {}) {
    this.logger = config.logger ?? createLogger(config.loggerConfig ?? { dir: './logs', retentionDays: 30 });
    this.store = config.store ?? createStore();
    this.credStore = config.credStore ?? createCredentialStore({
      dir: process.env.TEST_PLATFORM_CRED_DIR || './data/credentials',
      masterKey: process.env.TEST_PLATFORM_MASTER_KEY || 'dev-insecure-master-key',
    });
    this.engineConfig = config.engineConfig ?? { headless: true };
    this.engineFactory = config.engineFactory ?? ((cfg) => createEngine(cfg));
  }

  /** 测试用例阶段 AI 客户端解析（支持从 store 持久化配置中获取并解密密钥） */
  private async resolveCaseAiClient(
    aiConfig?: { enabled?: boolean; configId?: string },
  ): Promise<AIClient | undefined> {
    if (aiConfig?.enabled !== true) {
      return undefined;
    }

    let providerConfig: AIProviderConfig | undefined;
    const targetId = aiConfig.configId?.trim();

    // 1. 尝试按 targetId 从 store 中获取已保存的 AI 配置
    if (targetId && targetId !== 'default') {
      const record = await this.store.getAIConfig(targetId).catch(() => null);
      if (record) {
        let apiKey = '';
        if (record.apiKeyRef) {
          const cred = await this.credStore.get(record.apiKeyRef).catch(() => null);
          apiKey = cred?.password || record.apiKeyRef;
        }
        providerConfig = {
          id: record.id,
          name: record.name,
          vendor: (record.vendor as AIVendor) || 'custom',
          baseUrl: record.baseUrl,
          apiKeyRef: apiKey,
          model: record.model,
          enabled: record.enabled,
          temperature: record.temperature,
          maxTokens: record.maxTokens,
        };
      }
    }

    // 2. 若未按 ID 命中，尝试获取 store 中的默认配置或首个启用的配置
    if (!providerConfig) {
      const list = await this.store.listAIConfigs().catch(() => []);
      const matched = (targetId && targetId !== 'default')
        ? list.find((c) => c.id === targetId)
        : (list.find((c) => c.isDefault && c.enabled) || list.find((c) => c.enabled));

      if (matched) {
        let apiKey = '';
        if (matched.apiKeyRef) {
          const cred = await this.credStore.get(matched.apiKeyRef).catch(() => null);
          apiKey = cred?.password || matched.apiKeyRef;
        }
        providerConfig = {
          id: matched.id,
          name: matched.name,
          vendor: (matched.vendor as AIVendor) || 'custom',
          baseUrl: matched.baseUrl,
          apiKeyRef: apiKey,
          model: matched.model,
          enabled: matched.enabled,
          temperature: matched.temperature,
          maxTokens: matched.maxTokens,
        };
      }
    }

    // 3. 兼容 fallback：从 infra-ai 内存 registry 读取（支持单测和外部 mock）
    if (!providerConfig) {
      const memoryCfg = targetId ? getProvider(targetId) : getDefault();
      if (memoryCfg) {
        providerConfig = memoryCfg;
      }
    }

    if (!isUsableAIProvider(providerConfig)) {
      throw new stageCase.CaseGenerationBlockedError(
        `测试用例 AI 已开启但未配置有效模型${targetId ? `（${targetId}）` : '（无默认配置）'}，请在生成前配置后再试`,
      );
    }

    try {
      return createAIClient(providerConfig);
    } catch (e) {
      throw new stageCase.CaseGenerationBlockedError(
        `测试用例 AI 客户端构建失败: ${e instanceof Error ? e.message : e}`,
      );
    }
  }

  /** 探索 AI 配置（与 case 阶段同级；受应用层 AI 开关门控） */
  private buildExploreAi(
    aiConfig?: { enabled?: boolean; baseUrl?: string; apiKeyRef?: string; model?: string; temperature?: number; maxTokens?: number },
  ): AIClient | undefined {
    if (!aiConfig || aiConfig.enabled === false) return undefined;
    if (!aiConfig.baseUrl || !aiConfig.apiKeyRef || !aiConfig.model) return undefined;
    try {
      return createAIClient({
        id: 'explore-ai',
        name: 'explore-ai',
        vendor: 'custom' as AIVendor,
        baseUrl: aiConfig.baseUrl,
        apiKeyRef: aiConfig.apiKeyRef,
        model: aiConfig.model,
        enabled: true,
        temperature: aiConfig.temperature,
        maxTokens: aiConfig.maxTokens,
      });
    } catch {
      return undefined;
    }
  }

  /**
   * 把**可见浏览器窗口**切到前台（尽力而为，失败不影响主流程）。
   *
   * 用途（2026-10-28 真机事故）：等待用户登录时，若窗口不在前台，
   * 用户根本不知道「有个浏览器在等他登录」⇒ 表现为「点了生成没反应」。
   * 正解：等待登录前把窗口置前，让用户立刻看到该在哪登录。
   *
   * 实现：Windows 用 PowerShell 的 `AppActivate`（按窗口标题模糊匹配）；
   * 其它平台与失败情况一律静默忽略（**不阻塞**主流程）。
   */
  private async focusVisibleBrowserWindow(): Promise<void> {
    if (process.platform !== 'win32') return;
    try {
      const { execFile } = await import('node:child_process');
      const { promisify } = await import('node:util');
      const run = promisify(execFile);
      // 优先匹配 playwright-mcp 的可见窗口（标题含 "Google Chrome for Testing"）
      await run('powershell.exe', [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        '$w = Get-Process chrome -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 -and $_.MainWindowTitle -like "*Chrome for Testing*" } | Select-Object -First 1; if ($w) { (New-Object -ComObject WScript.Shell).AppActivate($w.Id) }',
      ], { timeout: 8000, windowsHide: true });
    } catch {
      // 置前失败不影响主流程（用户仍可自行切到窗口）
    }
  }

  /**
   * 持久化用例产物 + 批次元数据 + **功能点处理结果明细**。
   *
   * ⚠ 2026-10-30：明细（featureResults）必须与产物**同时**落库。
   *   `CaseGenerationContext` 是冻结契约、不含 featureResults ⇒ 旧实现只存 generation
   *   ⇒ 实库 19 个批次的 featureResults 全部为 0 ⇒ 前端刷新后看不到任何失败原因。
   *   ⇒ 用独立表承载（infra-store 的 `case_generation_results`），不动冻结契约。
   */
  private async persistCaseProduct(
    systemId: string,
    sheets: CaseSheet[],
    generation: CaseGenerationContext,
    featureResults?: unknown[],
  ): Promise<void> {
    const atomicStore = this.store as ProjectStore & {
      saveCaseProductWithResults?: (
        id: string,
        workbook: CaseSheet[],
        batch: CaseGenerationContext,
        results: unknown[],
      ) => Promise<void>;
      saveCaseGenerationResults?: (id: string, batchId: string, results: unknown[]) => Promise<void>;
    };
    if (atomicStore.saveCaseProductWithResults && featureResults) {
      await atomicStore.saveCaseProductWithResults(systemId, sheets, generation, featureResults);
      return;
    }
    if (atomicStore.saveCaseProduct) {
      await atomicStore.saveCaseProduct(systemId, sheets, generation);
    } else {
      // Compatibility for injected stores created before the atomic API existed.
      await this.store.saveCaseTable(systemId, sheets);
      await this.store.saveCaseGeneration(systemId, generation);
    }
    if (featureResults && atomicStore.saveCaseGenerationResults) {
      await atomicStore.saveCaseGenerationResults(systemId, generation.batchId, featureResults);
    }
  }

  /**
   * T4：按 featureId 隔离的页面证据采集（替代旧 exploreByFeaturePaths 的全局合并）。
   * 委托给 featureEvidenceExplorer.exploreFeatureEvidenceMap，保持编排器方法层薄、可单测。
   * - 逐功能点独立抽取 → Record<featureId, FeatureEvidence>（隔离，杜绝跨功能点串用）；
   * - 保留 click: SPA 定位符路径；外链跳过；任一功能点失败仅告警跳过。
   */
  private async exploreFeatureEvidenceMap(
    engine: McpEngine,
    featurePaths: Record<string, string> | undefined,
    featureTable: FeatureRow[][],
    featureProfiles: FeatureProfile[] | undefined,
    selectedModuleIds: string[] | undefined,
    scope: 'all' | 'selected_modules',
    baseUrl?: string,
    featureIds?: Set<string>,
    systemId?: string,
    featureRevision?: string,
    extra?: { crossPathNavigation?: 'entry_only' | 'allow' },
  ): Promise<{ evidence: Record<string, FeatureEvidence>; elements: ExploredElement[] }> {
    // 「能否二次探索」= **有没有真实落地页**，而不是「功能点从哪来」。
    //
    // ⛔ 2026-10-27 真机修复：旧判据 `source === 'web'` 把 **manual（人工补录）** 也排除了 ——
    //   语义误判：`source` 表达来源（人工补录/设计稿/网页探索），不代表「不可探索」。
    //   人工补录的功能点照样在真实页面上（带真实 URL 与真实按钮 selector），必须能探索。
    //   真实事故：ruoyi 全部功能点为 manual 来源 ⇒ 表/paths/profiles 三处被清空
    //   ⇒ 二次探索零功能点 ⇒ 表现为「只点了菜单、字段与列名全采不到」。
    //
    // 正解（通用判据，不依赖来源名）：
    //   - design: 开头（openapi / workflow）⇒ 来自设计稿，没有可点的页面 ⇒ 排除；
    //   - 有 sourceSelector 或 pageUrl ⇒ 有真实页面 ⇒ 保留（web / manual 均如此）；
    //   - 档案本身无页面线索时，**回落到 featurePaths**（旧数据/测试常只给路径）。
    const hasPageHint = (profile: FeatureProfile | undefined, featureId: string): boolean => {
      if (profile?.sourceSelector?.startsWith('design:')) return false;
      if (profile?.sourceSelector || profile?.pageUrl) return true;
      return !!featurePaths?.[featureId];
    };
    const isWebProfile = (profile: FeatureProfile): boolean => hasPageHint(profile, profile.featureId);
    const profilesById = new Map((featureProfiles ?? []).map((profile) => [profile.featureId, profile]));
    const webProfiles = (featureProfiles ?? []).filter(isWebProfile);
    const webTable = featureTable.map((rows) => rows.filter((row) => {
      const id = row[DEFAULT_FEATURE_COLUMNS.testPointId] ?? '';
      const profile = profilesById.get(id);
      return !profile || hasPageHint(profile, id);
    }));
    const webPaths = featurePaths && Object.fromEntries(
      Object.entries(featurePaths).filter(([featureId]) => {
        const profile = profilesById.get(featureId);
        return !profile || hasPageHint(profile, featureId);
      }),
    );
    // 委托给独立函数（featureEvidenceExplorer 模块），私有方法仅做薄适配
    return exploreFeatureEvidenceMap(engine, {
      featurePaths: webPaths,
      featureTable: webTable,
      featureProfiles: webProfiles,
      selectedModuleIds,
      scope,
      baseUrl,
      logger: this.logger,
      featureIds,
      systemId,
      featureRevision,
      ...(extra?.crossPathNavigation ? { crossPathNavigation: extra.crossPathNavigation } : {}),
    });
  }

  /** 创建项目（可选，用于绑定本次流水线） */
  async createProject(input: { name: string; description?: string; type?: 'standalone' | 'portal' | 'subsystem' }): Promise<Project> {
    const project = await this.store.createProject(input);
    this.logger.info('orchestrator', `project created: ${project.id}`);
    return project;
  }

  /**
   * 按功能点/测试点名称在系统页面找对应功能入口（菜单/按钮/链接）并点击抓取元素。
   * 兜底场景：探索阶段菜单识别失败、featurePaths 为空/无效时使用——用户明确要求
   * "如果没有找到 url 按照功能点名称取找对应功能"。绝不静默模板直出。
   * - 名称取功能点表「功能点」「测试点」两列（去重、去危险词、按长度降序优先精确）；
   * - 在当前页 DOM 中找文本匹配的可交互元素（a/button/role），点击进入后抓当前页元素；
   * - 任一失败仅告警跳过，不中断整体；危险操作文本（退出/注销/删除等）硬性跳过。
   */
  private async exploreByFeatureNames(
    engine: McpEngine,
    featureTable: FeatureRow[][],
    baseUrl?: string,
    featureIds?: Set<string>,
    featureProfiles?: FeatureProfile[],
    systemId?: string,
    featureRevision?: string,
  ): Promise<{ elements: ExploredElement[]; evidence: Record<string, FeatureEvidence> }> {
    const FC = DEFAULT_FEATURE_COLUMNS;
    const DANGEROUS = /退出|注销|登出|logout|sign\s?out|清空|重置|修改密码|解绑|删除/i;
    const profilesById = new Map((featureProfiles ?? []).map((profile) => [profile.featureId, profile]));
    const targets: Array<{ featureId: string; name: string; actionKind?: FeatureProfile['actionKind'] }> = [];
    const seenTargets = new Set<string>();
    for (const r of featureTable.flat()) {
      const featureId = r[FC.testPointId] ?? '';
      if (featureIds && !featureIds.has(featureId)) continue;
      if (!featureId) continue;
      for (const col of [FC.featureName, FC.testPoint]) {
        const t = (r[col] ?? '').trim();
        const targetKey = `${featureId}\u0000${t}`;
        if (!t || t.length < 2 || t.length > 40 || DANGEROUS.test(t) || seenTargets.has(targetKey)) continue;
        seenTargets.add(targetKey);
        targets.push({ featureId, name: t, actionKind: profilesById.get(featureId)?.actionKind });
      }
    }
    if (targets.length === 0) return { elements: [], evidence: {} };

    // 每个功能点单独定位、点击和采证，禁止把名称兜底结果合并成公共证据。
    const targetsByFeature = new Map<string, typeof targets>();
    for (const target of targets) {
      const list = targetsByFeature.get(target.featureId) ?? [];
      list.push(target);
      targetsByFeature.set(target.featureId, list);
    }
    const all: ExploredElement[] = [];
    const evidence: Record<string, FeatureEvidence> = {};

    // 子模块名索引：供「先进入子模块页再找页面内按钮」的二级定位（从入口按路径进入，不直接打开 URL）
    const subModuleNameById = new Map<string, string>();
    // 主模块名索引（一级目录）：RuoYi 等 SPA 的子菜单在父菜单未展开时不可见，
    // 必须先点击主模块展开，否则按子模块名点击必然落空。
    const mainModuleNameById = new Map<string, string>();
    for (const r of featureTable.flat()) {
      const id = r[FC.testPointId] ?? '';
      const sub = (r[FC.subModule] ?? '').trim();
      const main = (r[FC.mainModule] ?? '').trim();
      if (id && sub) subModuleNameById.set(id, sub);
      if (id && main) mainModuleNameById.set(id, main);
    }
    // 判断某个名称在当前页面是否存在「可见」的可点击元素（用于避免重复展开/误收起父菜单）
    const isNodeVisible = async (query: string): Promise<boolean> => {
      if (!query || typeof engine.evaluate !== 'function') return false;
      try {
        const r = await engine.evaluate<{ visible: boolean }>(`(args) => {
          const norm = (v) => (v || '').replace(/\\s+/g, ' ').trim();
          const q = norm(args.name);
          if (!q) return { visible: false };
          for (const el of Array.from(document.querySelectorAll('a, button, li'))) {
            if (el.offsetParent === null) continue;
            const t = norm(el.textContent);
            if (t === q || t.includes(q) || (q.includes(t) && t.length >= 2)) return { visible: true };
          }
          return { visible: false };
        }`, { name: query });
        return r?.visible === true;
      } catch {
        return false;
      }
    };
    // 从功能名/测试点提取核心名词（如「新增用户」→「用户」、「查询角色列表」→「角色」），
    // 供多级菜单进入：父菜单展开后按名词点击匹配的子页面菜单（RuoYi 等「父菜单→子页面→按钮」层级）。
    const extractNoun = (text: string): string | undefined => {
      const cleaned = (text || '')
        .replace(/查询|新增|添加|创建|新建|修改|编辑|删除|批量|导出|导入|重置|刷新|查看|详情|分配|生成|下载|复制|同步|清理|清空|获取|列表|记录|保存|提交|立即执行|预览|监控/gi, '')
        .replace(/[()（）[\]\s]/g, '');
      if (cleaned.length < 2) return undefined;
      // 优先 2 字核心词，避免过长串匹配不到子菜单
      return cleaned.slice(0, 2);
    };
    const findTargetInDom = (dom: SemanticNode[], query: string): SemanticNode | undefined => {
      let found: SemanticNode | undefined;
      const walk = (nodes: SemanticNode[]): void => {
        for (const n of nodes) {
          if (found) return;
          const text = (n.text || n.name || '').trim();
          const tag = n.tag.toLowerCase();
          const safeNativeLink = tag === 'a' && !!n.href && isSafeNavigationUrl(n.href);
          const safeDialogOpener = ['a', 'button'].includes(tag) && (n.ariaHasPopup === 'dialog' || n.safeReadOnlyOpener === true);
          if (n.interactive && !n.isDataControl && text && !DANGEROUS.test(text) && (safeNativeLink || safeDialogOpener)) {
            if (text === query || text.includes(query) || query.includes(text)) {
              found = n;
              return;
            }
          }
          if (n.children.length > 0) walk(n.children);
        }
      };
      walk(dom);
      return found;
    };
    // 在浏览器内给「文本最匹配的可点击元素」打唯一标记后精确点击：
    // 解决真实系统（RuoYi 等）语义 selector 匹配多个 DOM 节点导致的「selector 精确匹配」blocked。
    // 参考 D:\Test：用 XPath contains(text()) 定位可见可交互元素 + el.click() 直接点击（安全动作），
    // 不依赖语义 selector 的精确匹配，解决真实系统（RuoYi 等）「selector 精确匹配一个 DOM 节点」blocked。
    // 危险写操作文本（提交/保存/删除/导入/导出/发布/审核/重置等）一律不点击（只读红线）。
    const markAndClick = async (query: string): Promise<{ performed: boolean; reason?: string }> => {
      if (typeof engine.evaluate !== 'function') {
        return { performed: false, reason: '引擎缺少 evaluate 能力' };
      }
      try {
        const result = await engine.evaluate<{ clicked: boolean; reason?: string; tag?: string }>(`(args) => {
          var __name = function(t, v) { return t; };
          if (typeof window !== 'undefined') { window.__name = __name; }
          if (typeof globalThis !== 'undefined') { globalThis.__name = __name; }
          const { name } = args;
          const norm = (v) => (v || '').replace(/\\s+/g, ' ').trim();
          const DANGEROUS = /提交|保存|删除|移除|导入|导出|发布|审核|重置|清空|注销|退出|approve|reject|submit|save|delete|remove|import|export|publish|reset/i;
          const queryName = norm(name);
          if (!queryName) return { clicked: false, reason: '空文本' };
          if (DANGEROUS.test(queryName)) return { clicked: false, reason: '危险动作文本，只读探索不点击: ' + queryName.slice(0, 20) };
          const iter = Array.from(document.querySelectorAll('a, button, li'));
          let best = null;
          let bestScore = 0;
          for (const el of iter) {
            if (!el || el.offsetParent === null) continue;
            const t = norm(el.textContent);
            if (!t || t.length < 1 || t.length > 60) continue;
            const tag = (el.tagName || '').toLowerCase();
            // 只选最可能是真实可点击入口的标签，避免误点容器/文本节点
            if (!['a', 'button', 'li'].includes(tag)) continue;
            let sc = 0;
            // 外链（a[href] 指向非当前域名）不点击：避免 el.click() 打开新标签导致浏览器上下文混乱
            if (tag === 'a' && el.getAttribute && el.getAttribute('href')) {
              try {
                const target = new URL(el.getAttribute('href'), location.href);
                if (target.origin !== location.origin) continue;
              } catch { continue; }
            }
            if (t === queryName) sc = 3;
            else if (t.includes(queryName)) sc = 2;
            else if (queryName.includes(t) && t.length >= 2) sc = 1;
            if (sc === 0) continue;
            const nestedInteractive = el.querySelectorAll('a, button').length;
            if (sc > bestScore || (sc === bestScore && best && nestedInteractive < (best.querySelectorAll('a, button').length || 0))) {
              best = el;
              bestScore = sc;
            }
          }
          if (!best) return { clicked: false, reason: '未找到匹配的可点击元素' };
          best.click();
          return { clicked: true, tag: best.tagName };
        }`, { name: query });
        return { performed: result?.clicked === true, reason: result?.reason ?? 'clicked' };
      } catch (e) {
        return { performed: false, reason: e instanceof Error ? e.message : String(e) };
      }
    };
    const clickNodeByName = async (query: string): Promise<boolean> => (await markAndClick(query)).performed;

    for (const [featureId, featureTargets] of targetsByFeature) {
      const sorted = featureTargets.slice().sort((a, b) => b.name.length - a.name.length);
      const subModuleName = subModuleNameById.get(featureId);
      const mainModuleName = mainModuleNameById.get(featureId);
      // 只在离开入口时回入口一次；同文档（SPA hash 路由）不 reload，避免首页无限刷新
      try {
        if (baseUrl && isSafeNavigationUrl(baseUrl)) {
          const cur = await engine.getCurrentUrl().catch(() => '');
          let sameDoc = false;
          if (cur) {
            try {
              const a = new URL(cur);
              const b = new URL(baseUrl);
              sameDoc = a.origin === b.origin && a.pathname === b.pathname && a.search === b.search;
            } catch { sameDoc = false; }
          }
          if (!sameDoc) {
            await engine.navigate(baseUrl);
            await engine.waitForTimeout(500);
          }
        }
      } catch { /* 忽略导航失败 */ }
      for (const targetInfo of sorted) {
        const name = targetInfo.name;
        try {
        let target = findTargetInDom(await engine.extractSemanticDom().catch(() => [] as SemanticNode[]), name);
        // 按「主模块(一级目录) → 子模块(二级目录) → 页面内功能按钮」逐级进入（spec §6.3）。
        // RuoYi 等 SPA 的子菜单在父菜单未展开时不可见（offsetParent === null），
        // 必须先展开主模块，否则按子模块名点击必然落空。已展开时不再点击，避免误收起。
        if (!target && mainModuleName) {
          const alreadyOpen = await isNodeVisible(subModuleName || name);
          if (!alreadyOpen) {
            await clickNodeByName(mainModuleName);
            await engine.waitForTimeout(500);
            target = findTargetInDom(await engine.extractSemanticDom().catch(() => [] as SemanticNode[]), name);
          }
        }
        // 二级：主模块展开后，按子模块名进入页面，再找页面内按钮（支持 RuoYi 等「页面内新增/查询」，
        // 从入口按路径进入而非直接打开目标 URL，避免落在登录页/首页）。
        if (!target && subModuleName) {
          const entered = await clickNodeByName(subModuleName);
          if (entered) {
            await engine.waitForTimeout(700);
            target = findTargetInDom(await engine.extractSemanticDom().catch(() => [] as SemanticNode[]), name);
            if (!target) {
              // 三级：父菜单展开后，按功能名核心名词点击匹配的子页面菜单，再找页面内按钮
              const noun = extractNoun(name);
              if (noun) {
                const subEntered = await clickNodeByName(noun);
                if (subEntered) {
                  await engine.waitForTimeout(700);
                  target = findTargetInDom(await engine.extractSemanticDom().catch(() => [] as SemanticNode[]), name);
                }
              }
            }
          }
        }
        if (!target) {
          // 不得静默跳过：未定位到入口必须落 needs_review 并写明具体原因（spec §13）
          evidence[featureId] = {
            featureId,
            ...(systemId ? { systemId } : {}),
            ...(featureRevision ? { featureRevision } : {}),
            pageEntry: baseUrl,
            actionKind: targetInfo.actionKind ?? 'other',
            states: [],
            fields: [],
            tables: [],
            actionEntries: [],
            containers: [],
            evidenceLevel: 'needs_review',
            coverageKeys: [],
            needsReview: true,
            reviewReason: `未定位到功能点入口：主模块「${mainModuleName ?? '无'}」→ 子模块「${subModuleName ?? '无'}」→ 功能「${name}」逐级进入后仍无可见可点击入口`,
            uncovered: [{ kind: 'no_safe_sample', reason: `entry_not_found: ${name}` }],
          };
          continue;
        }
        const matchedTarget = target;
        if (!engine.runReadOnlyClick) {
          this.logger.warn('orchestrator', `case: click-by-name skipped for "${name}"; engine lacks read-only click capability`);
          continue;
        }
        // 用浏览器内精确打标点击（解决真实系统 selector 匹配多个 DOM 节点被 blocked）；
        // 找不到精确目标时回退到语义 selector + has-text 重试。
        const mark = await markAndClick(name);
        let click: { status: string; reason?: string } = mark.performed
          ? { status: 'performed' }
          : { status: 'blocked', reason: mark.reason ?? 'markAndClick 未命中' };
        if (click.status !== 'performed' && matchedTarget.tag && name) {
          const escapeText = (t: string): string => t.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
          const sel = await engine.runReadOnlyClick(matchedTarget.selector, 'action');
          if (sel.status === 'performed') { click = sel; }
          else {
            click = sel; // 保留真实失败原因（如 unsupported: MCP unavailable）
            const ht = await engine.runReadOnlyClick(`${matchedTarget.tag.toLowerCase()}:has-text("${escapeText(name)}")`, 'action');
            if (ht.status === 'performed') { click = ht; }
          }
        }
        if (click.status !== 'performed') {
          const reason = `${click.status}: ${click.reason ?? 'unknown reason'}`;
          this.logger.warn('orchestrator', `case: click-by-name skipped for "${name}"; ${reason}`);
          evidence[featureId] = {
            featureId,
            ...(systemId ? { systemId } : {}),
            ...(featureRevision ? { featureRevision } : {}),
            pageEntry: baseUrl,
            actionKind: targetInfo.actionKind ?? 'other',
            states: [],
            fields: [],
            tables: [],
            actionEntries: [],
            containers: [],
            evidenceLevel: 'needs_review',
            coverageKeys: [],
            needsReview: true,
            reviewReason: `无法执行功能点级只读探索：${reason}`,
            uncovered: [{ kind: 'no_safe_sample', reason }],
          };
          continue;
        }
        await engine.waitForTimeout(700);
        const els = await engine.extractPageElements();
        all.push(...els);
        const pageUrl = typeof engine.getCurrentUrl === 'function'
          ? await engine.getCurrentUrl().catch(() => undefined)
          : undefined;
          const explored = await exploreFeatureEvidence(engine, {
            featureId,
            systemId,
            featureRevision,
            actionKind: targetInfo.actionKind,
          initialState: targetInfo.actionKind === 'create' || targetInfo.actionKind === 'update' || targetInfo.actionKind === 'detail'
            ? targetInfo.actionKind
            : undefined,
            pageUrl,
            pageEntry: pageUrl ?? baseUrl,
          });
        // The name fallback has already clicked the menu entry, so it is no
        // longer present in the target page DOM. Record that clicked entry
        // explicitly instead of asking the collector to click it a second time.
        if (matchedTarget.selector && !explored.evidence.actionEntries.some((entry) =>
          entry.selector === matchedTarget.selector || entry.ref === matchedTarget.selector,
        )) {
          explored.evidence.actionEntries.push({
            actionKind: targetInfo.actionKind ?? 'other',
            ref: matchedTarget.selector,
            selector: matchedTarget.selector,
            text: name,
            triggerable: true,
            observed: true,
          });
        }
        all.push(...explored.raw);
        evidence[featureId] = explored.evidence;
        this.logger.info('orchestrator', `case: click-by-name "${name}" -> ${els.length} elements`);
        break;
      } catch (e) {
        this.logger.warn('orchestrator', `case: click-by-name failed for "${name}": ${e instanceof Error ? e.message : e}`);
      }
      }
      if (!evidence[featureId]) {
        try {
          const curUrl = await engine.getCurrentUrl().catch(() => undefined);
          const explored = await exploreFeatureEvidence(engine, {
            featureId,
            systemId,
            featureRevision,
            actionKind: sorted[0]?.actionKind ?? 'other',
            pageUrl: curUrl ?? baseUrl,
            pageEntry: curUrl ?? baseUrl,
          });
          evidence[featureId] = explored.evidence;
          all.push(...explored.raw);
          this.logger.info('orchestrator', `case: collected ${explored.raw.length} elements from current page for feature ${featureId}`);
        } catch (e) {
          this.logger.warn('orchestrator', `case: current-page evidence fallback failed for feature ${featureId}: ${e instanceof Error ? e.message : e}`);
        }
      }
    }
    this.logger.info('orchestrator', `case fallback by feature names: ${all.length} elements from ${targets.length} feature-bound names`);
    return { elements: all, evidence };
  }

  /** 运行整条流水线 */
  async run(input: PipelineInput): Promise<PipelineResult> {
    this.logger.info('orchestrator', 'pipeline started');
    const project = await this.store.createProject({ name: `pipeline-${Date.now()}` });

    try {
      // 1. Login
      this.logger.info('orchestrator', '[1/6] login started');
      const loginStage = createLoginStage({
        engineFactory: this.engineFactory,
        store: this.store,
      });
      const loginOutput = await loginStage.run(input.login);
      this.logger.info('orchestrator', `[1/6] login finished: status=${loginOutput.loginStatus}`);

      if (loginOutput.loginStatus === 'failed') {
        throw new Error('Login failed');
      }

      // 保存会话到 Store（即使 stage-login 内部已保存，这里也确保持久化）
      if (loginOutput.loginStatus === 'ok') {
        try {
          await this.store.saveSession(input.login.systemId, loginOutput.sessionHandle);
        } catch (err) {
          this.logger.warn('orchestrator', `failed to persist session: ${err instanceof Error ? err.message : err}`);
        }
        // 记录登录后的浏览器 URL 为 capturedUrl（探索目标应为登录后的应用页，而非门户闸门根路径）
        try {
          const loginEngine = getTakeoverEngine(input.login.systemId);
          if (loginEngine) {
            const curUrl = await loginEngine.getCurrentUrl();
            if (curUrl && !isLoginPageUrl(curUrl)) {
              const ownerProjectId = await this.findProjectIdBySystemId(input.login.systemId);
              if (ownerProjectId) {
                await this.store.updateSystem(ownerProjectId, input.login.systemId, { capturedUrl: curUrl } as Partial<System> & { capturedUrl?: string });
                this.logger.info('orchestrator', `[1/6] login capturedUrl saved for ${input.login.systemId}: ${curUrl}`);
              } else {
                this.logger.warn('orchestrator', `[1/6] login capturedUrl not saved, owner project not found for ${input.login.systemId}`);
              }
            }
          }
        } catch (err) {
          this.logger.warn('orchestrator', `failed to save capturedUrl: ${err instanceof Error ? err.message : err}`);
        }
      }

      // 2. Explore
      this.logger.info('orchestrator', '[2/6] explore started');
      // 第一优先级：复用登录阶段的人工接管浏览器（会话随浏览器存活）
      const takeoverEngine = getTakeoverEngine(input.login.systemId);
      
      // 使用保存的 storageState 创建 engine（如果有的话）
      const exploreAi = this.buildExploreAi(input.explore?.aiConfig);
      const engineConfigWithState: EngineConfig = {
        ...this.engineConfig,
        ...(this.currentStorageState ? { storageState: this.currentStorageState } : {}),
        ...(exploreAi ? { ai: exploreAi } : {}),
      };

      const engine = takeoverEngine ?? this.engineFactory(engineConfigWithState);
      let sessionToUse = loginOutput.sessionHandle;
      let reuseActiveSession = false;

      if (takeoverEngine) {
        this.logger.info('orchestrator', `[2/6] explore reusing login browser for ${input.login.systemId}`);
        // 登录浏览器已带活跃会话：跳过会话注入（防止旧快照覆盖有效会话导致登出）
        reuseActiveSession = true;
      } else {
        await engine.launch();

        // 尝试复用会话（如果 login 没有返回有效会话，尝试从 Store 获取）
        if (!sessionToUse || sessionToUse.expiresAt < Date.now()) {
          const storedSession = await this.tryReuseSession(input.login.systemId);
          if (storedSession) {
            sessionToUse = storedSession;
          }
        }

        if (sessionToUse && (sessionToUse.cookies?.length || sessionToUse.headers || sessionToUse.tokens?.length)) {
          // 先导航到目标系统再注入 cookies（about:blank 注入会抛异常）
          const exploreUrl = input.explore?.systemUrl ?? input.login.systemUrl;
          if (exploreUrl) {
            await engine.navigate(exploreUrl);
          }
          await engine.applySession({
            cookies: sessionToUse.cookies,
            headers: sessionToUse.headers,
            tokens: sessionToUse.tokens,
          });
        }
        
        // 保存当前 engine 的 storageState，供后续阶段（如二次探索、execute）复用
        try {
          this.currentStorageState = await engine.getStorageState();
          if (this.currentStorageState) {
            await this.store.saveStorageState(input.login.systemId, this.currentStorageState);
            this.logger.info('orchestrator', `[2/6] saved storage state for session reuse`);
          }
        } catch (e) {
          this.logger.warn('orchestrator', `failed to save storage state: ${e instanceof Error ? e.message : e}`);
        }
      }

      const exploreInput: ExploreInput = {
        sessionHandle: sessionToUse,
        subsystemId: input.explore?.subsystemId ?? input.login.systemId,
        systemUrl: input.explore?.systemUrl ?? input.login.systemUrl,
        manualSupplement: input.explore?.manualSupplement,
        resumeFrom: input.explore?.resumeFrom,
      };
      const exploreOutput = await stageExplore.run(
        exploreInput,
        engine,
        {
          ...(reuseActiveSession ? { engineHasActiveSession: true } : {}),
          ...(exploreAi ? { ai: exploreAi } : {}),
        },
      );
      this.logger.info('orchestrator', `[2/6] explore finished: nodes=${exploreOutput.moduleTree.length}`);

      // 3. Feature
      this.logger.info('orchestrator', '[3/6] feature started');
      const featureInput: FeatureInput = {
        moduleTree: exploreOutput.moduleTree,
        systemName: input.feature?.systemName ?? input.login.systemId,
        confirmedOnly: input.feature?.confirmedOnly ?? false,
        designSources: input.feature?.designSources,
      };
      const featureOutput = await stageFeature.run(featureInput);
      this.logger.info('orchestrator', `[3/6] feature finished: rows=${featureOutput.featureTable.length}`);
      const storedArtifact = await this.store.getFeatureArtifact(input.login.systemId).catch(() => null);
      const existingFeatureArtifact = storedArtifact && !Array.isArray(storedArtifact) && storedArtifact.version === 2 ? storedArtifact : undefined;
      const mergedFeatureArtifact = mergeFeatureArtifact(existingFeatureArtifact, {
        table: featureOutput.featureTable,
        featurePaths: featureOutput.featurePaths,
        featureProfiles: featureOutput.featureProfiles,
        featureEvidence: featureOutput.featureEvidence,
        provenance: featureOutput.provenance,
        designSources: input.feature?.designSources?.map((source) => source.name ?? source.kind),
      });
      const caseFeatureArtifact = alignArtifactToFeatureTable(mergedFeatureArtifact, featureOutput.featureTable);

      // 4. Case
      this.logger.info('orchestrator', '[4/6] case started');

      // === 二次探索：按功能点 featurePaths（来自功能点阶段，根因解法）隔离采集真实页面证据 ===
      // T4：改为按 featureId 隔离的 Record<featureId, FeatureEvidence>，杜绝跨功能点串用
      let featureEvidence: Record<string, FeatureEvidence> = {};
      try {
        const scope = input.case?.scope ?? 'all';
        const selectedModuleIds = input.case?.selectedModuleIds;
        const missingFeatureIds = collectMissingFeatureIds(
          caseFeatureArtifact.table,
          scope,
          selectedModuleIds,
          caseFeatureArtifact.featurePaths,
          caseFeatureArtifact.featureProfiles,
          caseFeatureArtifact.featureEvidence,
          input.login.systemId,
          input.case?.featureRevision,
        );
        if (missingFeatureIds.size > 0) {
          const coll = await this.exploreFeatureEvidenceMap(
            engine,
            caseFeatureArtifact.featurePaths,
            caseFeatureArtifact.table,
            caseFeatureArtifact.featureProfiles,
            selectedModuleIds,
            scope,
            input.login.systemUrl,
          missingFeatureIds,
          input.login.systemId,
          input.case?.featureRevision,
          { crossPathNavigation: 'entry_only' },
          );
          featureEvidence = mergeFeatureEvidence(
            caseFeatureArtifact.featureEvidence,
            retainConcreteEvidence(coll.evidence),
            existingFeatureArtifact?.featureProfiles,
            caseFeatureArtifact.featureProfiles,
          );
          const remainingMissingFeatureIds = collectMissingFeatureIds(
            caseFeatureArtifact.table,
            scope,
            selectedModuleIds,
            caseFeatureArtifact.featurePaths,
            caseFeatureArtifact.featureProfiles,
            featureEvidence,
            input.login.systemId,
            input.case?.featureRevision,
          );
          if (remainingMissingFeatureIds.size > 0) {
            const fallback = await this.exploreByFeatureNames(
              engine,
              caseFeatureArtifact.table,
              input.login.systemUrl,
              remainingMissingFeatureIds,
              caseFeatureArtifact.featureProfiles,
              input.login.systemId,
              input.case?.featureRevision,
            );
            featureEvidence = mergeFeatureEvidence(
              featureEvidence,
              retainConcreteEvidence(fallback.evidence),
              existingFeatureArtifact?.featureProfiles,
              caseFeatureArtifact.featureProfiles,
            );
          }
        }
      } catch (e) {
        this.logger.warn('orchestrator', `case secondary exploration failed: ${e instanceof Error ? e.message : e}`);
      }
      const mergedFeatureEvidence = mergeFeatureEvidence(
        caseFeatureArtifact.featureEvidence,
        featureEvidence,
        existingFeatureArtifact?.featureProfiles,
        mergedFeatureArtifact.featureProfiles,
      );

      // 知识库指令（批次 F）：系统级优先、否则项目级；无则不传（AI 提示词与改动前一致）。
      const knowledgeInstructions = await this.resolveKnowledgeInstructions(input.login.systemId);

      const caseInput: CaseInput = {
        featureTable: caseFeatureArtifact.table,
        systemId: input.login.systemId,
        featureRevision: input.case?.featureRevision,
        scope: input.case?.scope ?? 'all',
        selectedModuleIds: input.case?.selectedModuleIds,
        regenerateSelected: input.case?.regenerateSelected ?? false,
        currentCaseWorkbook: input.case?.currentCaseWorkbook,
        featurePaths: caseFeatureArtifact.featurePaths,
        featureProfiles: caseFeatureArtifact.featureProfiles,
        ...(knowledgeInstructions ? { knowledgeInstructions } : {}),
        metaConfig: input.case?.metaConfig ?? {
          systemName: input.login.systemId,
          testPointId: '',
          testPoint: '',
          testers: '',
          clientStaff: '',
          developerStaff: '',
          firstTestDate: new Date().toISOString().slice(0, 10),
          regressionDate: new Date().toISOString().slice(0, 10),
          conclusionRule: '默认',
          precondition: '系统已登录并可访问',
        },
        aiConfig: input.case?.aiConfig,
        featureEvidence: Object.keys(mergedFeatureEvidence).length > 0
          ? mergedFeatureEvidence
          : undefined,
      };
      // AI 双模：任务级依赖注入（spec §6.5 / §10）。启用但无有效配置 → 生成前阻断，不静默回退无 AI。
      const caseAiClient = await this.resolveCaseAiClient(input.case?.aiConfig);
      const caseOutput = await stageCase.run(caseInput, { aiClient: caseAiClient });
      this.logger.info('orchestrator', `[4/6] case finished: sheets=${caseOutput.caseWorkbook.length}`);

      // 5. Execute
      this.logger.info('orchestrator', '[5/6] execute started');
      const defaultEnv: BrowserOS = { os: 'Windows', browser: 'Chrome', version: '120' };
      const executeInput: ExecuteInput = {
        caseWorkbook: caseOutput.caseWorkbook,
        browserOSMatrix: input.execute?.browserOSMatrix ?? [defaultEnv],
        scope: input.execute?.scope ?? 'all',
        selectedModuleIds: input.execute?.selectedModuleIds,
      };
      let execEngine: McpEngine | undefined;
      let execOutput: ExecuteOutput;
      try {
        // 使用保存的 storageState 创建 engine，确保会话复用
        const execEngineConfig: EngineConfig = {
          ...this.engineConfig,
          ...(this.currentStorageState ? { storageState: this.currentStorageState } : {}),
        };
        execEngine = this.engineFactory(execEngineConfig);
        await execEngine.launch();
        await execEngine.navigate(input.login.systemUrl);
        
        // 使用有效的会话（优先 login 输出，回退到 Store 复用）
        let execSession = loginOutput.sessionHandle;
        if (!execSession || execSession.expiresAt < Date.now()) {
          const stored = await this.tryReuseSession(input.login.systemId);
          if (stored) execSession = stored;
        }
        
        if (execSession?.cookies?.length || execSession?.headers || execSession?.tokens?.length) {
          await execEngine.applySession({
            cookies: execSession?.cookies,
            headers: execSession?.headers,
            tokens: execSession?.tokens,
          });
        }
        execOutput = await stageExecute.run(executeInput, { engine: execEngine });
      } catch {
        execOutput = await stageExecute.run(executeInput);
      }
      // 注意：浏览器永不关闭，保持可视状态
      this.logger.info('orchestrator', `[5/6] execute finished: results=${execOutput.executionReport.length}`);

      // 6. Defect
      this.logger.info('orchestrator', '[6/6] defect started');
      const defectInput: DefectInput = {
        executionReport: execOutput.executionReport,
        moduleFilter: input.defect?.moduleFilter,
      };
      const defectOutput = await stageDefect.run(defectInput);
      this.logger.info('orchestrator', `[6/6] defect finished: groups=${defectOutput.defectTable.length}`);

      // 持久化结果
      await this.store.saveFeatureArtifact(input.login.systemId, {
        ...mergedFeatureArtifact,
        featureEvidence: Object.keys(mergedFeatureEvidence).length > 0 ? mergedFeatureEvidence : undefined,
      });
      if (caseOutput.generation) {
        await this.persistCaseProduct(input.login.systemId, caseOutput.caseWorkbook, caseOutput.generation, caseOutput.featureResults);
      } else {
        await this.store.saveCaseTable(input.login.systemId, caseOutput.caseWorkbook);
      }
      await this.store.saveExecution(input.login.systemId, execOutput.executionReport);

      this.logger.info('orchestrator', 'pipeline completed successfully');

      return {
        project,
        login: loginOutput,
        explore: exploreOutput,
        feature: featureOutput,
        case: caseOutput,
        execute: execOutput,
        defect: defectOutput,
        session: loginOutput.sessionHandle,
      };
    } catch (err) {
      this.logger.error('orchestrator', `pipeline failed: ${err instanceof Error ? err.message : String(err)}`);
      throw err;
    }
  }

  /** 单阶段执行 */
  async runStage(
    stageName: 'login' | 'explore' | 'feature' | 'case' | 'execute' | 'defect',
    input: Record<string, any>,
  ): Promise<any> {
    this.logger.info('orchestrator', `runStage: ${stageName} started`);

    switch (stageName) {
      case 'login': {
        // 已登录复用短路：避免反复登录（反复 launch 新浏览器撞验证码）。
        // 若本系统已有活跃登录浏览器且当前已离开登录页（即已登录态），
        // 直接复用，不再重新 launch 浏览器、不再触发验证码。
        // 注意：仅做 orchestrator 层会话复用判断，不改动 stage-login 业务代码（计划 §15 禁止范围）。
        const loginInputForShortcut = input as LoginInput;
        const shortcutSystemId = loginInputForShortcut.systemId;
        // 子系统登录（parentPortalUrl 存在）不做「已登录即复用」短路：
        // 既有浏览器可能停在门户工作台（门户已登录但尚未进入子系统），DOM 关键词
        // （工作台/控制台）会把它误判为登录成功，短路直接返回 ok 并把**门户 URL** 当
        // capturedUrl —— 正是「子系统登录不跳转、点击探索一直探索门户」的直接根因。
        // 此类请求委托 stage-login 的 confirm 流程完成「整体路径判定当前页是否在子系统 →
        // 检测子系统登录态 → 捕获子系统会话」（见下方委托分支）。
        const subsystemDelegation =
          !!loginInputForShortcut.parentPortalUrl &&
          (loginInputForShortcut.mode === 'credential' || loginInputForShortcut.mode === 'manual-takeover');
        // 已登录/已接管复用短路：避免反复登录（反复 launch 新浏览器撞验证码）。
        // 判定依据：本系统是否已有活跃接管浏览器（无论当前停在登录页还是应用页）。
        // 只要存在，就复用该浏览器检测登录态——绝不再开新浏览器（否则验证码站点会
        // 每次都重撞验证码，正是用户报告的"反复登录"根因）。
        // 注意：仅做 orchestrator 层会话复用判断，不改动 stage-login 业务代码（计划 §15 禁止范围）。
        if (shortcutSystemId && !subsystemDelegation) {
          const existingEngine = getTakeoverEngine(shortcutSystemId);
          if (existingEngine) {
            try {
              const curUrl = await existingEngine.getCurrentUrl();
              const onLoginPage = !!curUrl && isLoginPageUrl(curUrl);
              this.logger.info('orchestrator', `runStage: login reuse existing browser for ${shortcutSystemId} (url=${curUrl}, onLoginPage=${onLoginPage}), skip relaunch`);
              // 免登录模式：本就无登录概念，只要浏览器在即视为已登录，直接复用（不重新检测）。
              if (loginInputForShortcut.mode === 'no-login') {
                const stored = await this.tryReuseSession(shortcutSystemId);
                const reused: LoginOutput & { capturedUrl?: string } = {
                  loginStatus: 'ok',
                  cookies: stored?.cookies ?? [],
                  expiresAt: stored?.expiresAt ?? Date.now() + 8 * 60 * 60 * 1000,
                  sessionHandle: stored ?? {
                    sessionId: 'reused',
                    systemId: shortcutSystemId,
                    loginStatus: 'ok',
                    cookies: [],
                    headers: {},
                    tokens: [],
                    expiresAt: Date.now() + 8 * 60 * 60 * 1000,
                    loginAt: Date.now(),
                    loginMode: 'no-login',
                    detectionReason: '复用既有免登录浏览器',
                  },
                  capturedUrl: curUrl,
                };
                return reused;
              }
              // 复用既有引擎检测登录态：在登录页=待用户补完（barrier），已离开=已登录（ok）。
              const dom = await extractDomWithRetry(existingEngine);
              const det = dom ? detectLoginState({ dom }) : { status: 'barrier' as const, reason: '无法读取登录页' };
              if (det.status === 'ok') {
                const stored = await this.tryReuseSession(shortcutSystemId);
                const reused: LoginOutput & { capturedUrl?: string } = {
                  loginStatus: 'ok',
                  cookies: stored?.cookies ?? [],
                  expiresAt: stored?.expiresAt ?? Date.now() + 8 * 60 * 60 * 1000,
                  sessionHandle: stored ?? {
                    sessionId: 'reused',
                    systemId: shortcutSystemId,
                    loginStatus: 'ok',
                    cookies: [],
                    headers: {},
                    tokens: [],
                    expiresAt: Date.now() + 8 * 60 * 60 * 1000,
                    loginAt: Date.now(),
                    loginMode: loginInputForShortcut.mode,
                  },
                  capturedUrl: curUrl,
                };
                return reused;
              }
              // 仍在登录页：返回 barrier，提示用户在已有浏览器中完成登录后再次确认。
              // 关键：不重新 launch，复用同一浏览器，避免验证码反复出现。
              return {
                loginStatus: 'barrier',
                cookies: [],
                expiresAt: 0,
                sessionHandle: {
                  sessionId: 'reuse-barrier',
                  systemId: shortcutSystemId,
                  loginStatus: 'barrier',
                  cookies: [],
                  headers: {},
                  tokens: [],
                  expiresAt: 0,
                  loginMode: loginInputForShortcut.mode,
                  detectionReason: '已有浏览器在等待登录，请在浏览器中完成登录（含验证码）后再次点击「确认登录」',
                },
              };
            } catch (e) {
              this.logger.warn('orchestrator', `runStage: login reuse check failed for ${shortcutSystemId}: ${e instanceof Error ? e.message : e}`);
            }
          }
        }

        // 子系统登录委托：既有活跃浏览器时，不走上方短路，改由 stage-login 的 confirm
        // 流程处理（复用既有浏览器，不 relaunch、不撞验证码）：
        // confirm 内部按「整体路径前缀（host+pathname+hash）」判定当前页是否已在子系统
        // 中（D:\test 人工接管模式，全程不 navigate）：在子系统且无登录表单 → ok，此时
        // 当前 URL 即子系统入口，capturedUrl 由下方按 getCurrentUrl 记录 → 探索阶段
        // 随之探索子系统；仍在门户 → barrier，提示用户手动进入子系统后再次确认。
        // launch/confirm 两种入口统一转为 confirm：launch 场景下若浏览器已停在子系统则
        // 直接完成（「登录后自动跳转子系统」由用户手动导航完成）；否则返回 barrier 等待。
        if (shortcutSystemId && subsystemDelegation && getTakeoverEngine(shortcutSystemId)) {
          this.logger.info('orchestrator', `runStage: login subsystem delegation for ${shortcutSystemId} (reuse browser, delegate to stage-login confirm for subsystem navigation)`);
          input = { ...input, takeoverAction: 'confirm' };
        }

        const loginStage = createLoginStage({ engineFactory: this.engineFactory, store: this.store });
        const output = await loginStage.run(input as LoginInput);
        this.logger.info('orchestrator', `runStage: login finished: ${output.loginStatus}`);
        let outputWithUrl: LoginOutput & { capturedUrl?: string } = output;
        // 保存登录会话
        if (output.loginStatus === 'ok') {
          const loginSystemId = (input as LoginInput).systemId;
          try {
            await this.store.saveSession(loginSystemId, output.sessionHandle);
          } catch {
            // 会话持久化失败不阻断登录流程
          }
          // 持久化 storageState（cookies+localStorage），供后续独立 explore/execute 无失真复用登录
          await this.persistStorageStateFromEngine(loginSystemId);
          // 记录登录后的浏览器 URL 为 capturedUrl：探索目标应为登录后的应用页，
          // 而非门户闸门根路径（裸根路径重载后会被重定向到登录页，导致「探索后退登出」）。
          // 注意：capturedUrl 非契约 System 字段，但 store 以 JSON 整存 systems，运行时可达
          // （前端 dataApi 类型已含该字段）；此处仅做类型断言，不修改冻结的 contracts。
          // 归属项目按 systemId 全局查找（前端跨项目合并展示，传入的 projectId 可能不匹配）。
          try {
            const loginEngine = getTakeoverEngine(loginSystemId);
            if (loginEngine) {
              const curUrl = await loginEngine.getCurrentUrl();
              if (curUrl && !isLoginPageUrl(curUrl)) {
                const ownerProjectId = await this.findProjectIdBySystemId(loginSystemId);
                if (ownerProjectId) {
                  await this.store.updateSystem(ownerProjectId, loginSystemId, { capturedUrl: curUrl } as Partial<System> & { capturedUrl?: string });
                  this.logger.info('orchestrator', `runStage: login capturedUrl saved for ${loginSystemId}: ${curUrl}`);
                  outputWithUrl = { ...output, capturedUrl: curUrl };
                } else {
                  this.logger.warn('orchestrator', `runStage: login capturedUrl not saved, owner project not found for ${loginSystemId}`);
                }
              }
            }
          } catch (e) {
            this.logger.warn('orchestrator', `runStage: save capturedUrl failed: ${e instanceof Error ? e.message : e}`);
          }
        }
        return outputWithUrl;
      }

      case 'explore': {
        let engine: McpEngine | undefined;
        let finalInput = input as Record<string, any>;
        const rawInput = input as Record<string, any>;
        const systemId: string = rawInput.sessionHandle?.systemId ?? rawInput.systemId ?? rawInput.subsystemId;
        const exploreAi = this.buildExploreAi(rawInput.aiConfig);

        // ===== 第一优先级：复用登录阶段的人工接管浏览器（会话随浏览器存活） =====
        const takeoverEngine = systemId ? getTakeoverEngine(systemId) : undefined;
        if (takeoverEngine) {
          this.logger.info('orchestrator', `runStage: explore reusing login browser for ${systemId}`);
          engine = takeoverEngine;
          // 复用接管浏览器时顺手持久化 storageState：人工接管（验证码）登录成功不回传 ok 的场景
          // 否则永远没有 storageState 落盘（OA 实测：storage_states/sessions 均无记录），
          // 导致接管浏览器一过期就必须重新人工登录、且无法离线复现会话。
          await this.persistStorageStateFromEngine(systemId);
          // 登录浏览器已带活跃会话：engineHasActiveSession=true 使 stage-explore
          // 跳过 ensureSession/applySession（旧会话快照注入会覆盖浏览器内最新有效会话导致登出）
          const output = await stageExplore.run(finalInput as ExploreInput, engine, {
            engineHasActiveSession: true,
            ...(exploreAi ? { ai: exploreAi } : {}),
          });
          this.logger.info('orchestrator', `runStage: explore finished: nodes=${output.moduleTree.length}`);
          return output;
        }

        // ===== 未命中登录浏览器：新建引擎 + 无失真会话恢复 =====
        try {
          // 优先用持久化的 storageState（cookies+localStorage），可无失真恢复 SPA 登录态。
          // 这是避免"探索后退出登录"的关键：cookie-only 的 applySession 无法恢复
          // localStorage 中的 token，导致 SPA 判定为未登录。
          const storedState = systemId ? await this.store.getStorageState(systemId) : null;
          // ⚠ 用**直连引擎**（Playwright）。理由（2026-10-29 真机取证）：
          //   直连引擎的 `exploreModules` 走 `exploreViaMenus(page)` ⇒ **逐 frame 点击式探索**；
          //   而 MCP 侧车的 `exploreModules` 只解析 `browser_snapshot` ⇒ **仅当前 frame**
          //   ⇒ 菜单在 iframe 内的系统（OA）只能采到 1 个「未探测到任何前端路由/菜单」节点。
          //   ⚠ 会话互踢：登录与探索必须**共用同一浏览器实例**（takeover）——
          //   上面的 `getTakeoverEngine` 分支已保证（takeover 活着时直接复用）。
          //   ⚠ execute 阶段**保持独立引擎**（执行测试用例要隔离环境，避免误触真实业务）。
          const engineConfigWithState: EngineConfig = {
            ...this.engineConfig,
            ...(storedState ? { storageState: storedState as PlaywrightStorageState } : {}),
            ...(exploreAi ? { ai: exploreAi } : {}),
            ...(rawInput.readOnlyClickPolicy ? { readOnlyClickPolicy: rawInput.readOnlyClickPolicy } : {}),
          };
          engine = this.engineFactory(engineConfigWithState);
          await engine.launch();

          if (storedState) {
            // 已通过 context.storageState 完整恢复，无需再 applySession（避免覆盖最新有效会话）
            this.logger.info('orchestrator', `runStage: explore restored via storageState for ${systemId}`);
            if (rawInput.systemUrl) await engine.navigate(rawInput.systemUrl);
            // storageState 已是有效会话，透传给 stage-explore 以供合并/校验
            finalInput = { ...rawInput, sessionHandle: { ...(rawInput.sessionHandle ?? {}), systemId } };
          } else {
            // 兜底：cookie-only applySession（旧路径，SPA 可能判定未登录）
            // 关键：前端传入的 sessionHandle 可能是「空壳」——OA/SPA 的登录态未暴露在
            // document.cookie 时，前端仅知道「已登录」而无任何凭证内容。此时注入空壳是
            // 假成功：applySession 什么也不写入，探索会静默落在登录页。故凭证为空时必须
            // 回退到后端 store 的真实会话快照（登录成功时由 saveSession 落盘）。
            let sessionToUse: SessionHandle | undefined;
            const incoming = rawInput.sessionHandle as SessionHandle | undefined;
            const hasSessionMaterial = (s?: SessionHandle): boolean =>
              !!s &&
              ((s.cookies?.length ?? 0) > 0 ||
                (s.tokens?.length ?? 0) > 0 ||
                Object.keys(s.headers ?? {}).length > 0);
            if (incoming && hasSessionMaterial(incoming) && incoming.expiresAt > Date.now()) {
              sessionToUse = incoming;
            } else {
              if (incoming && !hasSessionMaterial(incoming)) {
                this.logger.warn('orchestrator', `runStage: explore incoming sessionHandle is empty-shell, falling back to stored session for ${systemId}`);
              }
              if (rawInput.systemId) {
                const stored = await this.tryReuseSession(rawInput.systemId);
                if (stored) sessionToUse = stored;
              }
            }
            if (sessionToUse) {
              if (rawInput.systemUrl) await engine.navigate(rawInput.systemUrl);
              await engine.applySession({
                cookies: sessionToUse.cookies ?? [],
                headers: sessionToUse.headers,
                tokens: sessionToUse.tokens,
              });
              this.logger.info('orchestrator', `runStage: explore session applied for ${sessionToUse.systemId}`);
              finalInput = { ...rawInput, sessionHandle: sessionToUse };
            } else {
              this.logger.warn('orchestrator', `runStage: explore has no restorable session for ${systemId}, exploration may hit login page`);
            }
          }
        } catch (e) {
          // 引擎已启动但会话注入失败：必须关闭浏览器避免窗口泄漏
          this.logger.warn('orchestrator', `runStage: explore engine/session failed: ${e instanceof Error ? e.message : e}`);
          try {
            await engine?.close();
          } catch {
            // 关闭失败忽略，继续置空引擎
          }
          engine = undefined;
        }
        const output = await stageExplore.run(finalInput as ExploreInput, engine, {
          ...(exploreAi ? { ai: exploreAi } : {}),
        });
        // ⛔ 2026-10-30 真机取证修正：**独立浏览器分支探索后必须回写 storageState**。
        //   真实事故（OA，会话互踢的另一半）：
        //     ① 接管浏览器随后端进程重启丢失 ⇒ explore 回落「独立浏览器 + storageState 恢复」
        //        ⇒ 这一步会与系统**建立一个新的服务端会话**（同账号单会话 ⇒ 顶掉旧会话）；
        //     ② 但**旧的 storageState 没有被更新**（`persistStorageStateFromEngine` 只在
        //        接管浏览器分支调用）⇒ 随后的 case 阶段仍注入**已作废的 cookie**
        //        ⇒ 落到登录页 ⇒ 「侧车浏览器未登录」⇒ 全量 needs_review。
        //   正解：独立浏览器探索结束后也把它当前的 storageState 落盘
        //   ⇒ 后续 case 阶段注入的是**本次探索刚建立的、有效的**会话。
        //   ⚠ 判据是**数据事实**（浏览器当前 storageState），零系统指纹。
        if (systemId && engine && !getTakeoverEngine(systemId)) {
          await this.persistStorageStateFromEngine(systemId);
        }
        this.logger.info('orchestrator', `runStage: explore finished: nodes=${output.moduleTree.length}`);
        return output;
      }

      case 'feature': {
        const output = await stageFeature.run(input as FeatureInput);
        this.logger.info('orchestrator', `runStage: feature finished: rows=${output.featureTable.length}`);
        return output;
      }

      case 'case': {
        const rawInput = input as Record<string, any>;

        const featureTable: FeatureRow[][] = rawInput.featureTable ?? [];
        const scope = (rawInput.scope ?? 'all') as 'all' | 'selected_modules';
        const selectedModuleIds: string[] | undefined = rawInput.selectedModuleIds;
        const featurePaths: Record<string, string> | undefined = rawInput.featurePaths;
        const systemUrl: string | undefined = rawInput.systemUrl;

        // AI 双模：任务级依赖注入（spec §6.5 / §10）。启用但无有效配置 → 生成前阻断，不静默回退无 AI。
        const aiClient = await this.resolveCaseAiClient(rawInput.aiConfig);

        // 二次探索（Playwright MCP）：无 exploredElements 时，按 featurePaths 探索选中模块；
        // featurePaths 缺失/无效时，重跑探索重建 featurePaths，仍失败则按功能点名称在页面找对应功能。
        // 绝不静默模板直出 —— 模板生成必须有明确告警（bug-fixing: 根因=探索未产 url，不能靠用例阶段掩盖）。
        const systemId: string | undefined = rawInput.systemId ?? rawInput.sessionHandle?.systemId;
        // Public exploredElements is compatibility input only; it cannot satisfy the
        // per-feature evidence gate or suppress precise exploration.
        const suppliedEvidence: Record<string, FeatureEvidence> = { ...(rawInput.featureEvidence ?? {}) };
        const existingArtifact = systemId ? await this.store.getFeatureArtifact(systemId).catch(() => null) : null;
        const existingV2 = existingArtifact && !Array.isArray(existingArtifact) && existingArtifact.version === 2 ? existingArtifact : undefined;
        // 本次传入的 featureTable 是生成权威输入（来自 UI 当前选中的功能点表）。
        // 历史 artifact 可能残留其他系统的脏功能点表，必须按本次功能点 ID 对齐过滤，
        // 否则会产生"82 条垃圾功能点 + 0 个有效用例组"的污染（bug-fixing: 脏数据合并）。
        // 仅复用与本次功能点 ID 匹配的 paths/evidence/profiles/provenance/designSources。
        const incomingFeatureIds = new Set(featureTable.flat().map((row) => row[8]).filter(Boolean));
        const alignedExisting = existingV2 && incomingFeatureIds.size > 0 ? {
          ...existingV2,
          table: existingV2.table.filter((group) => group.some((r) => incomingFeatureIds.has(r[8] ?? ''))),
          featurePaths: Object.fromEntries(Object.entries(existingV2.featurePaths ?? {}).filter(([id]) => incomingFeatureIds.has(id))),
          featureProfiles: existingV2.featureProfiles?.filter((p) => incomingFeatureIds.has(p.featureId)),
          featureEvidence: Object.fromEntries(Object.entries(existingV2.featureEvidence ?? {}).filter(([id]) => incomingFeatureIds.has(id))),
          // ⛔ 2026-10-30：provenance 此前**未被过滤**（只过滤了 paths/profiles/evidence）
          //   ⇒ 上一代的 provenance 会与本次的表混存（真实事故：86 行表 + 27 条旧 provenance）
          //   ⇒ 溯源失真 + 确认态永远 false ⇒ 「整体确认」无法落库。
          //   现在按「行 ID 归属」对齐到当前表，并重映射行索引。
          provenance: alignProvenanceToTable(existingV2.provenance, existingV2.table, featureTable),
        } : existingV2;
        const mergedArtifact = mergeFeatureArtifact(alignedExisting, {
          table: featureTable,
          featurePaths,
          featureProfiles: rawInput.featureProfiles as FeatureProfile[] | undefined,
          featureEvidence: suppliedEvidence,
          provenance: undefined,
          designSources: undefined,
        });
        // The submitted confirmed table is the only authoritative case input.
        // Historical artifact rows may provide matching metadata, never extra features.
        const resolvedTable = featureTable;
        const resolvedPaths = mergedArtifact.featurePaths;
        const resolvedProfiles = mergedArtifact.featureProfiles;
        let evidenceMap = mergeFeatureEvidence(
          mergedArtifact.featureEvidence,
          undefined,
          existingV2?.featureProfiles,
          rawInput.featureProfiles as FeatureProfile[] | undefined,
        );
        // ⛔ 2026-10-28 OA 真机取证：**本轮探索范围内的功能点，历史证据不能沿用**。
        //   旧实现把 store 里的历史 artifact 证据当作基线保留，而历史证据可能是
        //   **别的页面/别的系统**采到的（真实事故：OA「回款明细」的用例里混进了
        //   另一系统的字段文案 ——「输入产品名称或卖点信息」「视频描述填写方法…」，
        //   而 OA 该页真实字段是「合同编号/合同名称/客户经理/收款状态…」）。
        //   成因：历史证据对应的**页面早已不同**，继续沿用就是**串味**。
        //
        //   ⚠ 两个边界必须分清：
        //   ① 清空范围 = 「**本轮范围内的全部功能点**」，而不是「缺证据的功能点」
        //      —— 后者**恰好不含已有历史证据的功能点**，而那些才是串味的来源；
        //   ② **本次请求传入的证据（`rawInput.featureEvidence`）必须保留**
        //      —— 那是调用方明确提供的**当前**证据，不是历史残留。
        for (const id of collectScopedFeatureIds(resolvedTable, scope, selectedModuleIds)) {
          if (Object.prototype.hasOwnProperty.call(suppliedEvidence, id)) continue;
          delete evidenceMap[id];
        }
        const missingFeatureIds = collectMissingFeatureIds(
          resolvedTable,
          scope,
          selectedModuleIds,
          resolvedPaths,
          resolvedProfiles,
          evidenceMap,
          systemId,
          rawInput.featureRevision,
        );
        const hasUsablePaths = !!resolvedPaths && Object.values(resolvedPaths).some((u) =>
          /^https?:\/\//i.test(u) || u.startsWith('/') || u.startsWith('click:'),
        );
        // ⛔ 2026-10-30 真机取证修正：**路径探索的启用条件不能只看 featurePaths**。
        //   `exploreFeatureEvidenceMap` 的入口依据是 **profile 的 sourceSelector**（含 `menu:` 菜单路径）
        //   或 pageUrl —— 并不依赖 featurePaths。
        //   真实事故（OA）：菜单 href 是 `javascript:;` ⇒ `resolvePageUrl` 过滤掉 ⇒ featurePaths = 0
        //   ⇒ 旧门 `if (hasUsablePaths)` 把**整块路径探索跳过** ⇒ 只剩「按名称盲找」
        //   ⇒ 37 个功能点只采到 2 个（35 个 needs_review）。
        //   正解：只要**存在带入口线索的 profile**（sourceSelector / pageUrl / clickSelector）就启用路径探索。
        const hasProfileEntryHints = (resolvedProfiles ?? []).some((profile) =>
          !!(profile.sourceSelector || profile.pageUrl || profile.clickSelector),
        );
        const canExploreByEntry = hasUsablePaths || hasProfileEntryHints;
        // ⚠ 2026-10-30 真机取证：把「缺失证据」按**有无入口路径**分类，便于前端区分修法。
        //   ⚠ **不改变探索行为**：既有契约（caseStage.test.ts「无 featurePaths 且不传 exploredElements
        //     时：打开浏览器做名称兜底」）要求**无 path 也要尝试按名称进入页面**。
        //     真实事故：157 个功能点名 0 命中、36 秒空转 —— 这是**低效**，不是**错误**；
        //     修法是「把原因讲清楚 + 提示重新生成功能点」，而不是砍掉这条兜底路径。
        //   ⇒ 这里只做**分类与提示**；探索范围仍是全部缺失功能点。
        const missingWithoutPath = new Set<string>();
        for (const id of missingFeatureIds) {
          if (!resolvedPaths?.[id]) missingWithoutPath.add(id);
        }
        if (missingWithoutPath.size > 0) {
          this.logger.warn(
            'orchestrator',
            `case: ${missingWithoutPath.size} 个功能点缺少入口路径（featurePaths）—— 属上游数据缺失（非系统缺少该入口）；将回退到按名称进入页面查找`,
          );
        }
        // ⛔ 2026-11-06 真机取证：二次探索的引擎调用可能无限挂起（侧车 MCP handshake /
        //   已关闭的接管浏览器 / 登录态失效后空等）⇒ 前端「生成中」7 分钟无响应、日志无任何线索。
        //   正解：所有可能 hang 的调用加超时熔断 + console 阶段标记（this.logger 不写后端日志）。
        //   caseLoginWaitMs 可由调用方放宽，供用户配合登录。
        const withTimeout = <T,>(p: Promise<T>, ms: number, label: string): Promise<T> => {
          let timer: ReturnType<typeof setTimeout> | undefined;
          return Promise.race([
            p,
            new Promise<T>((_, reject) => {
              timer = setTimeout(() => reject(new Error(`${label} 超时（${ms}ms）`)), ms);
            }),
          ]).finally(() => { if (timer) clearTimeout(timer); });
        };
        const engineLaunchMs = Number(rawInput.caseEngineLaunchTimeoutMs ?? 60_000);
        const loginWaitMs = Number(rawInput.caseLoginWaitMs ?? 90_000);
        const mark = (m: string): void => console.log(`[case] ${m}`);
        /**
         * 检测当前页是否在登录页（**带超时**）。
         *
         * ⛔ 2026-11-09 真机取证：`hasLoginForm` 走 MCP 的 `browser_snapshot`，
         *   连接僵死时会挂到 SDK 的 90 秒甚至更久 ⇒ 整段二次探索预算被吃光
         *   （实测「侧车浏览器已启动」后 414 秒零日志输出）。
         *   正解：统一走 15 秒超时的辅助函数；超时按「在登录页」处理（保守但可继续）。
         */
        const detectOnLogin = async (e: McpEngine): Promise<boolean> => {
          const hasForm = await withTimeout(
            Promise.resolve((e as unknown as { hasLoginForm?: () => Promise<boolean> }).hasLoginForm?.())
              .then((v) => v ?? false)
              .catch(() => false),
            15_000,
            '登录表单检测',
          ).catch(() => true);
          if (hasForm) return true;
          return isLoginPageUrl(await withTimeout(
            e.getCurrentUrl().catch(() => ''),
            15_000,
            '当前 URL 读取',
          ).catch(() => ''));
        };
        mark(`开始二次探索：missing=${missingFeatureIds.size} launchTimeout=${engineLaunchMs} loginWait=${loginWaitMs}`);
        // ⛔ 2026-11-09 真机取证修正：预算**按缺失功能点数自适应**，不再固定 120s。
        //   真实事故：OA 有 138 个功能点待采证（二次探索逐个只读点击 + 等待落地），
        //   固定 120s 预算 ⇒ 探索跑到一半被掐断 ⇒ **138 个功能点全部 evidence_missing**
        //   ⇒ 屏④ 只有 1 个用例分组 / 12 步（真机实测 20/21 通过但数据严重不足）。
        //   正解：按「缺失数 × 每点实测耗时」给足预算，并设硬上限防止无限等待。
        //   ⚠ 2026-11-09 真机实测修正系数：每点实测 **16~24 秒**（同页面复用后），
        //   首点 56~66 秒（含首次导航）⇒ 138 个功能点约需 **40~60 分钟**。
        //   旧系数 3s/点 ⇒ 138 点只给 414 秒 ⇒ 必然中途被掐断 ⇒ 全部零证据。
        const perFeatureBudgetMs = 20_000;
        const adaptiveBudgetMs = Math.min(
          Math.max(120_000, missingFeatureIds.size * perFeatureBudgetMs + 120_000),
          60 * 60 * 1000,
        );
        const explorationBudgetMs = Number(rawInput.caseExplorationBudgetMs ?? adaptiveBudgetMs);
        mark(`二次探索总预算 ${explorationBudgetMs}ms（缺失 ${missingFeatureIds.size} 个功能点）`);
        // ⚠ 2026-11-09 真机取证：**心跳日志**（诊断 event loop 是否被阻塞）。
        //   现象：二次探索进入某一步后**长时间零输出**（连超时日志都没有）。
        //   判别：心跳若继续打印 ⇒ event loop 正常 ⇒ 是某个 await 挂住（可再加细打点定位）；
        //         心跳若停止 ⇒ event loop 被同步阻塞（所有 timer 都不触发，超时机制全部失效）。
        //   心跳本身对生产也有价值：二次探索期间能看出「还在跑 / 卡住了 / 跑到哪一步」。
        const caseStartAt = Date.now();
        const heartbeat = setInterval(() => {
          console.log(`[case] 二次探索进行中…（已用 ${Math.round((Date.now() - caseStartAt) / 1000)}s / 预算 ${explorationBudgetMs}ms）`);
        }, 5_000);
        heartbeat.unref?.();
        if (missingFeatureIds.size > 0 && (hasUsablePaths || featureTable.flat().length > 0)) {
          // ⛔ 总预算：内部任何 MCP 调用 hung（登录轮询 / hasLoginForm / 导航）都不能让前端无限「生成中」。
          //   超时后跳过采证，用已有证据继续生成；缺失项由证据门诚实标注 needs_review。
          const runSecondaryExploration = async (): Promise<void> => {
          try {
            // ── 引擎选择（2026-10-28 真机取证修正）──
            // 旧实现**无条件新建侧车 MCP 浏览器**，于是：
            //   ① manual-takeover 系统的登录态在**接管浏览器**里 ⇒ 侧车里必然未登录
            //      ⇒ 每个功能点都要重新撞登录页（真实事故：OA 系统 24 个功能点全灭）；
            //   ② 侧车持久 profile 被别的 chrome 占锁 ⇒ 每次导航都失败
            //      ⇒ 14 分钟空转、前端永久「生成中」。
            // 正解（与 explore 阶段一致）：**优先复用人工接管浏览器**（会话随浏览器存活），
            // 拿不到接管浏览器时才用侧车 MCP —— 侧车是「未登录时的兜底 + 引导用户登录」通道。
            const takeoverEngine = systemId ? getTakeoverEngine(systemId) : undefined;
            let engine: McpEngine;
            let engineKind: 'takeover' | 'sidecar';
            // ⛔ 2026-10-29 真机取证：takeover 浏览器**可能已被关闭**（用户手动关窗口）
            //   但它仍在 Map 里 ⇒ 直接用它 ⇒ 每个功能点都报
            //   `Target page, context or browser has been closed` ⇒ 整体欅零。
            //   正解：先**探测活着吗**（getCurrentUrl 失败 = 浏览器已死），
            //   死了就**回落到侧车**（侧车带持久 profile → 登录态跨后端重启保留）。
            let takeoverAlive = false;
            if (takeoverEngine) {
              mark('探测接管浏览器是否存活');
              takeoverAlive = await withTimeout(
                (takeoverEngine as unknown as McpEngine).getCurrentUrl().then((u) => !!u).catch(() => false),
                8_000,
                '接管浏览器探测',
              ).catch((e) => { mark(`接管浏览器探测失败：${e?.message ?? e}`); return false; });
              if (!takeoverAlive) {
                this.logger.warn('orchestrator', 'case: 人工接管浏览器已不可用（窗口被关闭？），回落到侧车浏览器');
              }
            }
            // ⛔ 2026-11-06 真机取证修正：探测超时 ⇒ **接管引擎已死**（不是「慢」）。
            //   旧实现只把 takeoverAlive=false 后继续跑，但**那个挂起的 getCurrentUrl()
            //   仍在占用该 MCP 通道**（SDK timeout 90s）⇒ 后续所有 MCP 调用排队 ⇒
            //   整段二次探索被 120s 总预算掐断 ⇒ 83 个功能点零证据（真实事故）。
            //   正解：探测失败/超时即**从跟踪表移除该引擎**（浏览器永不关闭，仅解除跟踪），
            //   让后续阶段改走侧车通道。判据是「探测是否在预算内拿到 URL」，零系统指纹。
            if (takeoverEngine && !takeoverAlive && systemId) {
              try {
                dropTakeoverEngine(systemId);
                mark('接管引擎已解除跟踪，改用侧车通道');
              } catch (e) {
                mark(`解除接管引擎跟踪失败：${(e as Error)?.message ?? e}`);
              }
            }
            if (takeoverEngine && takeoverAlive) {
              engine = takeoverEngine as unknown as McpEngine;
              engineKind = 'takeover';
              this.logger.info('orchestrator', 'case: 复用人工接管浏览器进行二次探索（会话已在该浏览器内）');
            } else {
              // playwright-mcp 侧车模式（用户裁定，对齐 D:\Test 参考实现）：
              // 二次探索的点击必须发生在**用户可见的真实 Chrome**里（browser_snapshot →
              // browser_click 循环，等价"测试者手动操作"），页面永远真实渲染；侧车 Chrome
              // 独立 profile，未登录时引导用户在侧车窗口登录（用户已确认配合登录）。
              //
              // ⚠ 2026-10-28 真机取证：**用持久化的 storageState 恢复会话**。
              //   旧实现新建的侧车引擎是**裸的**（无任何会话）⇒ 必然落在登录页；
              //   而登录阶段早已把 storageState（cookies + localStorage）落库
              //   （`storage_states` 表），却**只有 explore/execute 在用，case 从不用**。
              //   正解：与 explore 一致 —— 有 storageState 就注入，
              //   这样「已登录过的系统」不必每次都人工重新登录。
              engine = this.engineFactory({
                ...this.engineConfig,
                engineType: 'mcp',
                // 默认 chromium（本机 playwright 已装，headful 可见）；默认持久 profile —— 登录一次后续轮次保持会话。
                // 注意：0.0.42 的 --browser chrome 在 Windows 上 channel 路径解析损坏（找 MacOS 路径），不可用
                mcpArgs: [],
                // ⛔ 2026-11-09 真机取证：单次 MCP 调用超时（僵死连接下默认 90s 会把整段预算吃光）。
                mcpToolTimeoutMs: 30_000,
              } as EngineConfig);
              engineKind = 'sidecar';
              mark('启动侧车浏览器');
              await withTimeout(engine.launch(), engineLaunchMs, '侧车浏览器启动');
              mark('侧车浏览器已启动');
            }
            // 侧车 Chrome 独立 profile：打开系统入口，若落在登录页则**等待用户在侧车窗口登录**
            // （用户已确认配合登录；轮询最长 3 分钟，登录成功后继续二次探索）。
            // 接管浏览器本身带用户登录态，天然不需要这一步。
            const entryUrl = systemId
              ? ((await this.resolveCaseEntryUrl(systemId)) ?? systemUrl)
              : systemUrl;
            let sessionValid = true;
            try {
              if (engine && entryUrl && isSafeNavigationUrl(entryUrl)) {
                mark('读取侧车当前 URL');
                // ⛔ 2026-11-09 真机取证：getCurrentUrl 走 MCP 的 browser_snapshot，
                //   僵死连接下会挂到 SDK 超时（默认 90s）⇒ 整段预算被吃光。
                //   正解：独立 20s 超时；超时按「不在入口」处理，继续走导航。
                const curBefore = await withTimeout(
                  engine.getCurrentUrl().catch(() => ''),
                  20_000,
                  '读取当前 URL',
                ).catch((e) => { mark(`读取当前 URL 超时：${(e as Error)?.message ?? e}`); return ''; });
                mark(`当前 URL = ${curBefore || '(空)'}`);
                // 已在入口（或其同文档）时不再重复导航，避免无谓重载
                if (!curBefore || curBefore !== entryUrl) {
                  mark('开始入口导航');
                  // ⛔ 2026-11-09：导航加独立超时（目标系统有挂起请求时 load 永不触发 ⇒ 永久挂起）。
                  await withTimeout(
                    engine.navigate(entryUrl).catch((e) => {
                      mark(`入口导航异常：${(e as Error)?.message ?? e}`);
                    }),
                    30_000,
                    '入口导航',
                  ).catch((e) => { mark(`入口导航超时：${(e as Error)?.message ?? e}`); });
                  mark('入口导航结束');
                }
                await engine.waitForTimeout(1500);
                mark('等待结束，开始检测登录态');
                let onLogin = await detectOnLogin(engine);
                mark(`登录态检测完成：onLogin=${onLogin}`);
                // ⚠ 2026-10-28 真机取证修正：**注入持久化会话必须在「导航到目标站之后」**。
                //   旧顺序（launch 后立刻注入）⇒ 此时页面是 about:blank，
                //   localStorage 属于 about:blank 的 origin ⇒ 写入**对目标站无效**；
                //   且 MCP 的 applySession 里 `browser_cookies_set` 工具在本机版本**不存在**
                //   ⇒ 直接抛错 ⇒ 整个注入失败 ⇒ 二次探索必然落在登录页（真实事故：24 功能点全灭）。
                //   正解顺序：**先导航 → 检测未登录 → 注入 → 重新导航**。
                if (onLogin && engineKind === 'sidecar') {
                  mark('开始注入持久化会话');
                  const injected = await this.injectStoredSession(engine, systemId);
                  mark(`会话注入完成：${injected ? '已注入' : '未注入'}`);
                  if (injected) {
                    this.logger.info('orchestrator', 'case: 已注入持久化会话，重新导航入口验证登录态');
                    mark('开始注入后重新导航');
                    // ⛔ 2026-11-09：重新导航同样加超时（挂起请求 ⇒ load 永不触发）。
                    await withTimeout(
                      engine.navigate(entryUrl).catch((e) => {
                        mark(`注入后重新导航异常：${(e as Error)?.message ?? e}`);
                      }),
                      30_000,
                      '注入后重新导航',
                    ).catch((e) => { mark(`注入后重新导航超时：${(e as Error)?.message ?? e}`); });
                    mark('注入后重新导航结束');
                    await engine.waitForTimeout(2000);
                    mark('等待结束，检测注入后登录态');
                    onLogin = await detectOnLogin(engine);
                    mark(`注入后登录态：onLogin=${onLogin}`);
                  }
                }
                if (onLogin) {
                  // ⚠ 2026-10-28 真机事故修正：等待登录时**必须把浏览器窗口置前**。
                  //   真实案例：用户在界面上点「生成测试用例」，后端等登录 3 分钟后超时，
                  //   用户全程不知道「有个 Chrome 窗口在等他登录」⇒ 表现为「点了没反应」。
                  //   正解：① 主动把可见浏览器窗口切到前台；② 等待延长到 5 分钟；
                  //        ③ 失败时给出**可操作**的原因（去那个窗口登录后重试）。
                  // ⛔ 2026-11-06 真机取证修正：**接管浏览器落在登录页时不再等用户登录**。
                  //   场景：接管浏览器是用户自己登录过的窗口，会话隔夜过期 ⇒ 停在登录页。
                  //   此时「等用户在这个窗口重新登录」会占满整个二次探索预算
                  //   （loginWait 90s + 探测，总预算仅 120s）⇒ 二次探索整段被掐断
                  //   ⇒ 功能点全部零证据（真实事故：83 个功能点 needs_review）。
                  //   正解：接管浏览器已登录过 ⇒ 它的持久化会话更可能仍有效 ⇒
                  //   **立即回落到侧车**（侧车带持久 profile + 注入 storageState），
                  //   侧车未登录时才引导用户登录。
                  if (engineKind === 'takeover') {
                    mark('接管浏览器会话已失效（停在登录页），改用侧车通道');
                    this.logger.warn('orchestrator', 'case: 接管浏览器会话已失效（停在登录页）—— 改用侧车浏览器（持久 profile + 会话注入）');
                    const sidecar = this.engineFactory({
                      ...this.engineConfig,
                      engineType: 'mcp',
                      mcpArgs: [],
                      // 单次 MCP 调用超时：浏览器通道已死时尽快失败，避免整段被总预算掐断。
                      mcpToolTimeoutMs: 30_000,
                    } as EngineConfig);
                    await withTimeout(sidecar.launch(), engineLaunchMs, '侧车浏览器启动');
                    mark('侧车浏览器已启动');
                    engine = sidecar;
                    engineKind = 'sidecar';
                    mark('侧车通道已接管，开始导航');
                    // ⛔ 2026-11-09 真机取证修正：**导航必须加超时**。
                    //   真实事故：侧车 `navigate` 等页面 load 事件，而目标系统存在挂起请求
                    //   （心跳/统计/慢外域）时 load 永不触发 ⇒ navigate 永久挂起
                    //   ⇒ **414 秒二次探索预算全卡在这一行**（实测：侧车已启动后无任何日志输出，
                    //   直到预算耗尽）⇒ 138 个功能点全部零证据。
                    //   正解：导航加独立超时；超时后**继续走后续流程**（页面可能已部分加载），
                    //   而不是让整段预算被一个挂起的导航吃掉。
                    const navOk = await withTimeout(
                      engine.navigate(entryUrl).then(() => true).catch((e) => {
                        mark(`侧车导航异常：${(e as Error)?.message ?? e}`);
                        return false;
                      }),
                      30_000,
                      '侧车导航',
                    ).catch((e) => { mark(`侧车导航超时：${(e as Error)?.message ?? e}`); return false; });
                    if (!navOk) mark('侧车导航未完成（超时或异常），继续尝试会话注入');
                    await engine.waitForTimeout(1500);
                    mark('侧车导航结束，检测登录态');
                    onLogin = await detectOnLogin(engine);
                    mark(`侧车登录态检测完成：onLogin=${onLogin}`);
                    if (onLogin) {
                      mark('侧车未登录，注入持久化会话');
                      const injected = await this.injectStoredSession(engine, systemId);
                      mark(`会话注入结果：${injected ? '成功' : '失败/无 storage_state'}`);
                      if (injected) {
                        this.logger.info('orchestrator', 'case: 已注入持久化会话，重新导航入口验证登录态');
                        await withTimeout(
                          engine.navigate(entryUrl).catch((e) => {
                            mark(`注入后重新导航异常：${(e as Error)?.message ?? e}`);
                          }),
                          30_000,
                          '注入后重新导航',
                        ).catch((e) => { mark(`注入后重新导航超时：${(e as Error)?.message ?? e}`); });
                        await engine.waitForTimeout(2000);
                        onLogin = await detectOnLogin(engine);
                      }
                    }
                  }
                }
                if (onLogin && engineKind === 'sidecar') {
                  await this.focusVisibleBrowserWindow();
                  this.logger.info('orchestrator', 'case: 侧车浏览器未登录 —— 已把浏览器窗口切到前台，请在弹出的 Chrome 窗口完成登录（等待最多 5 分钟）');
                  mark(`未登录，等待用户在浏览器窗口登录（最多 ${loginWaitMs}ms）`);
                  const deadline = Date.now() + loginWaitMs;
                  let announced = false;
                  while (Date.now() < deadline) {
                    await engine.waitForTimeout(5000);
                    onLogin = await detectOnLogin(engine);
                    if (!onLogin) break;
                    if (!announced && Date.now() > deadline - 240_000) {
                      announced = true;
                      await this.focusVisibleBrowserWindow();
                    }
                  }
                }
                if (onLogin || isLoginPageUrl(await engine.getCurrentUrl().catch(() => ''))) {
                  this.logger.warn('orchestrator', `case: ${engineKind === 'takeover' ? '接管' : '侧车'}浏览器登录等待超时/失败，跳过二次探索`);
                  sessionValid = false;
                } else {
                  this.logger.info('orchestrator', `case: ${engineKind === 'takeover' ? '接管' : '侧车'}浏览器已登录，开始按功能点点击探索`);
                }
              }
            } catch (e) {
              // ⛔ 入口导航失败：**浏览器实例层面不可用**（profile 被占 / 连接断开）时必须熔断，
              //   否则逐功能点重试会空转十几分钟（真实事故：2026-10-28 前端永久「生成中」）。
              const msg = e instanceof Error ? e.message : String(e);
              const browserDown = /browser is already in use|use --isolated|target (?:page|closed)|browser has been closed|connection closed|session closed|no active browser|context (?:was )?closed/i.test(msg);
              if (browserDown) {
                this.logger.warn('orchestrator', `case: 浏览器实例不可用，终止二次探索（不再空转重试）: ${msg}`);
                sessionValid = false;
                for (const id of missingFeatureIds) {
                  evidenceMap[id] = {
                    featureId: id,
                    ...(systemId ? { systemId } : {}),
                    ...(rawInput.featureRevision ? { featureRevision: rawInput.featureRevision } : {}),
                    pageEntry: entryUrl,
                    actionKind: (resolvedProfiles ?? []).find((p) => p.featureId === id)?.actionKind ?? 'other',
                    states: [],
                    fields: [],
                    tables: [],
                    actionEntries: [],
                    containers: [],
                    evidenceLevel: 'needs_review',
                    coverageKeys: [],
                    needsReview: true,
                    reviewReason: '浏览器实例不可用（浏览器 profile 被占用或实例已断开），本次二次探索无法执行；请关闭占用该浏览器的窗口后重试',
                    uncovered: [{ kind: 'no_safe_sample', reason: '浏览器实例不可用' }],
                  };
                }
                throw new Error(`浏览器实例不可用，终止二次探索: ${msg}`);
              }
              this.logger.warn('orchestrator', `case: 入口导航失败: ${msg}`);
            }
            try {
              if (sessionValid) {
                // ⚠ 2026-10-30：启用条件含「有 profile 入口线索」——paths 为空但 profile 带
                //   `menu:` 菜单路径时，同样要走路径探索（逐级点击进入页面采证）。
                if (canExploreByEntry) {
                  const coll = await this.exploreFeatureEvidenceMap(
                    engine, resolvedPaths, resolvedTable, resolvedProfiles, selectedModuleIds, scope, entryUrl, missingFeatureIds,
                    systemId, rawInput.featureRevision, { crossPathNavigation: 'entry_only' },
                  );
                  evidenceMap = mergeFeatureEvidence(evidenceMap, retainConcreteEvidence(coll.evidence), existingV2?.featureProfiles, resolvedProfiles);
                }

                // ③ 路径探索可能只覆盖部分功能点；名称兜底必须继续处理剩余缺失项（从入口按名称/菜单进入）。
                const remainingMissingFeatureIds = collectMissingFeatureIds(
                  resolvedTable,
                  scope,
                  selectedModuleIds,
                  resolvedPaths,
                  resolvedProfiles,
                  evidenceMap,
                  systemId,
                  rawInput.featureRevision,
                );
                if (remainingMissingFeatureIds.size > 0) {
                  const fallback = await this.exploreByFeatureNames(
                    engine,
                    resolvedTable,
                    entryUrl,
                    remainingMissingFeatureIds,
                    resolvedProfiles,
                    systemId,
                    rawInput.featureRevision,
                  );
                  evidenceMap = mergeFeatureEvidence(evidenceMap, retainConcreteEvidence(fallback.evidence), existingV2?.featureProfiles, resolvedProfiles);
                }
              } else {
                // 会话失效：缺失功能点明确 needs_review（不伪造证据、不反复自动登录）
                for (const id of missingFeatureIds) {
                  evidenceMap[id] = {
                    featureId: id,
                    ...(systemId ? { systemId } : {}),
                    ...(rawInput.featureRevision ? { featureRevision: rawInput.featureRevision } : {}),
                    pageEntry: entryUrl,
                    actionKind: (resolvedProfiles ?? []).find((p) => p.featureId === id)?.actionKind ?? 'other',
                    states: [],
                    fields: [],
                    tables: [],
                    actionEntries: [],
                    containers: [],
                    evidenceLevel: 'needs_review',
                    coverageKeys: [],
                    needsReview: true,
                    reviewReason: '未登录：入口落在登录页。请在弹出的 Chrome 窗口中完成登录后，重新点击「生成测试用例」（平台不会反复自动登录）',
                    uncovered: [{ kind: 'no_safe_sample', reason: '登录会话失效' }],
                  };
                }
              }
            } finally {
              // mcp 侧车浏览器保持运行（shared context，登录会话保留给下一轮），不关闭
            }
          } catch (e) {
            const msg = e instanceof Error ? e.message : String(e);
            mark(`二次探索中止：${msg}`);
            // 区分两类失败：浏览器实例不可用（已在上方写入 needs_review 证据并熔断）
            // vs 其他异常（引擎启动/探索过程失败）—— 措辞要能让人一眼看出是哪一种。
            this.logger.warn('orchestrator', /浏览器实例不可用/.test(msg)
              ? `case: 二次探索已中止（浏览器实例不可用），缺失功能点标记为需人工复核: ${msg}`
              : `case engine launch failed: ${msg}`);
          }
          };
          mark(`二次探索总预算 ${explorationBudgetMs}ms`);
          await withTimeout(runSecondaryExploration(), explorationBudgetMs, '二次探索总预算')
            .catch((e) => mark(`二次探索超出总预算，跳过采证并使用已有证据生成：${e?.message ?? e}`));
          // 清理心跳定时器（避免后续阶段继续打）
          clearInterval(heartbeat);
        }
        const unresolvedFeatureIds = collectMissingFeatureIds(
          resolvedTable,
          scope,
          selectedModuleIds,
          resolvedPaths,
          resolvedProfiles,
          evidenceMap,
          systemId,
          rawInput.featureRevision,
        );
        if (unresolvedFeatureIds.size > 0) {
          this.logger.warn('orchestrator', `case: ${unresolvedFeatureIds.size} 个功能点仍无专属探索证据，阻断对应功能点并保留当前产物`);
        }

        // 知识库指令（批次 F，用户 2026-10-27：知识库中的提示词控制 AI 写测试用例）
        // 解析口径：**系统级优先，缺省则取项目级**（与知识库界面声明的语义一致）。
        // 两者都无 → undefined ⇒ AI 提示词与改动前逐字一致。
        const knowledgeInstructions = await this.resolveKnowledgeInstructions(systemId);

        const caseInput = {
          ...(input as CaseInput),
          featureTable: resolvedTable,
          scope,
          selectedModuleIds,
          featurePaths: resolvedPaths,
          featureProfiles: resolvedProfiles,
          featureEvidence: Object.keys(evidenceMap).length > 0 ? evidenceMap : undefined,
          ...(knowledgeInstructions ? { knowledgeInstructions } : {}),
        } as CaseInput;
        mark(`进入用例生成内核：unresolved=${unresolvedFeatureIds.size}`);
        const output = await stageCase.run(caseInput, { aiClient });
        mark(`用例生成内核返回：sheets=${(output.caseWorkbook ?? []).length} results=${(output.featureResults ?? []).length}`);
        if (systemId && (existingV2 || Object.keys(evidenceMap).length > 0)) {
          await this.store.saveFeatureArtifact(systemId, {
            version: 2,
            table: resolvedTable,
            featurePaths: resolvedPaths,
            featureProfiles: resolvedProfiles,
            // The persisted artifact is the base, while current per-feature evidence wins only for IDs just collected.
            featureEvidence: mergeFeatureEvidence(existingV2?.featureEvidence, evidenceMap, existingV2?.featureProfiles, resolvedProfiles),
            provenance: mergedArtifact.provenance,
            designSources: mergedArtifact.designSources,
          }).catch((error) => this.logger.warn('orchestrator', `case: 保存 feature evidence 失败: ${error instanceof Error ? error.message : error}`));
        }
        // 用例产物落盘（spec §12 / §17.8）：单阶段路径必须持久化合并后的 workbook 与批次元数据，
        // 否则生成的用例组仅停留在内存、刷新即丢失。
        if (systemId) {
          if (output.generation) {
            await this.persistCaseProduct(systemId, output.caseWorkbook, output.generation, output.featureResults);
          } else {
            await this.store.saveCaseTable(systemId, output.caseWorkbook);
          }
        }
        // 任务级 AI 客户端随本次 run 注入，无进程级全局状态，无需复位
        this.logger.info('orchestrator', `runStage: case finished: sheets=${output.caseWorkbook.length}`);
        return output;
      }

      case 'execute': {
        const rawInput = input as Record<string, any>;
        let engine: McpEngine | undefined;
        try {
          engine = this.engineFactory(this.engineConfig);
          await engine.launch();
          if (rawInput.systemUrl) {
            await engine.navigate(rawInput.systemUrl);
          }
          
          // 尝试复用会话
          let sessionCookies = rawInput.cookies as string[] | undefined;
          let sessionHeaders = rawInput.headers as Record<string, string> | undefined;
          let sessionTokens = rawInput.tokens as string[] | undefined;
          
          // 如果没有传入会话，尝试从 Store 获取
          if ((!sessionCookies || sessionCookies.length === 0) && rawInput.systemId) {
            const stored = await this.tryReuseSession(rawInput.systemId);
            if (stored) {
              sessionCookies = stored.cookies;
              sessionHeaders = stored.headers;
              sessionTokens = stored.tokens;
              this.logger.info('orchestrator', `runStage: execute session reused for ${rawInput.systemId}`);
            }
          }
          
          if (sessionCookies?.length || sessionHeaders || sessionTokens?.length) {
            await engine.applySession({
              cookies: sessionCookies ?? [],
              headers: sessionHeaders,
              tokens: sessionTokens,
            });
          }
        } catch {
          engine = undefined;
        }
        const output = await stageExecute.run(input as ExecuteInput, engine ? { engine } : {});
        this.logger.info('orchestrator', `runStage: execute finished: results=${output.executionReport.length}`);
        // 注意：浏览器永不关闭，保持可视状态
        return output;
      }

      case 'defect': {
        const output = await stageDefect.run(input as DefectInput);
        this.logger.info('orchestrator', `runStage: defect finished: groups=${output.defectTable.length}`);
        return output;
      }

      default:
        throw new Error(`Unknown stage: ${stageName}`);
    }
  }

  /** 获取 Logger 实例（供外部使用） */
  getLogger(): Logger {
    return this.logger;
  }

  /** 获取 Store 实例（供外部使用） */
  getStore(): ProjectStore {
    return this.store;
  }

  /** 获取日志文件列表 */
  async listLogFiles(): Promise<LogFileInfo[]> {
    return this.logger.listLogFiles();
  }

  /** 删除单个日志文件 */
  async deleteLogFile(filename: string): Promise<void> {
    return this.logger.deleteLogFile(filename);
  }

  /** 清空所有日志 */
  async clearAllLogs(): Promise<void> {
    return this.logger.clearAllLogs();
  }

  /** 获取日志目录路径 */
  getLogDir(): string {
    return this.logger.getLogDir();
  }

  /**
   * 从当前活跃的接管浏览器（登录阶段保留）抓取 storageState 并持久化到 Store。
   * storageState 含 cookies + localStorage，可在后续独立 explore/execute 阶段无失真恢复登录态。
   */
  /**
   * 解析生效的知识库指令（批次 F，用户 2026-10-27：用知识库中的提示词控制 AI 写测试用例）。
   *
   * 口径：**系统级优先，缺省取项目级**（与知识库界面 `Knowledge.tsx:194` 声明的
   * 「系统级指令会覆盖项目级指令」一致）。
   * 两级都没有 → 返回 undefined ⇒ AI 提示词与改动前**逐字一致**。
   *
   * ⚠ 指令只影响 AI 的文风与组织方式；实体安全校验（isSafeAiRefinement）不受影响。
   */
  private async resolveKnowledgeInstructions(systemId: string | undefined): Promise<string | undefined> {
    try {
      // ① **系统级指令**：按 systemId 直接定位（不依赖「系统是否归属某个项目」）。
      //   ⛔ 2026-10-27 真机取证：系统可能**不属于任何项目**（孤儿系统），
      //   旧实现先 findProjectIdBySystemId 再用 projectId+systemId 查 ⇒ 必然查不到
      //   ⇒ 知识库指令永远为空（真实事故：AI 收不到任何项目指令）。
      const systemEntry = systemId ? await this.store.getSystemKnowledgeEntry(systemId).catch(() => null) : undefined;
      if (systemEntry?.content?.trim()) return systemEntry.content;
      // ② **项目级指令**：回落到该系统归属项目的项目级条目。
      const projectId = systemId ? await this.findProjectIdBySystemId(systemId) : undefined;
      if (!projectId) return undefined;
      const projectEntry = await this.store.getKnowledgeEntry(projectId);
      return projectEntry?.content?.trim() ? projectEntry.content : undefined;
    } catch (e) {
      this.logger.warn('orchestrator', `case: 读取知识库指令失败（忽略）：${e instanceof Error ? e.message : String(e)}`);
      return undefined;
    }
  }

  /**
   * 按 systemId 全局查找归属项目（前端跨项目合并展示系统，登录/探索时传的 projectId
   * 可能不是系统真实归属项目，导致 updateSystem 报 system not found、capturedUrl 存不上）。
   */
  private async findProjectIdBySystemId(systemId: string): Promise<string | undefined> {
    try {
      const summaries = await this.store.listProjects();
      for (const p of summaries) {
        const proj = await this.store.getProject(p.id);
        if (proj?.systems?.some((s) => s.id === systemId)) return p.id;
      }
      return undefined;
    } catch {
      return undefined;
    }
  }

  /** 解析用例阶段二次探索的登录后入口 URL：capturedUrl 优先（登录后应用页），避免落在登录页 */
  private async resolveCaseEntryUrl(systemId: string): Promise<string | undefined> {
    try {
      const pid = await this.findProjectIdBySystemId(systemId);
      if (!pid) return undefined;
      const project = await this.store.getProject(pid);
      const sys = project?.systems?.find((item) => item.id === systemId) as (System & { capturedUrl?: string }) | undefined;
      return sys?.capturedUrl;
    } catch {
      return undefined;
    }
  }

  private async persistStorageStateFromEngine(systemId: string): Promise<void> {
    try {
      const takeover = getTakeoverEngine(systemId);
      if (!takeover) return;
      const state = await takeover.getStorageState();
      if (state) {
        await this.store.saveStorageState(systemId, state);
        this.currentStorageState = state;
        this.logger.info('orchestrator', `persisted storageState for ${systemId}`);
      }
    } catch (e) {
      this.logger.warn('orchestrator', `persistStorageStateFromEngine failed: ${e instanceof Error ? e.message : e}`);
    }
  }

  /**
   * 注入**已持久化**的会话（cookies + localStorage）到当前浏览器。
   *
   * 用途：登录阶段已把会话快照落库（`storage_states`），但 case 阶段的新建浏览器
   * 是**裸的** ⇒ 必然落在登录页。正解是复用这份快照，让「已登录过的系统」
   * 不必每次都人工重新登录。
   *
   * ⚠ 两个硬约束（2026-10-28 真机取证）：
   *   ① **必须在导航到目标站之后调用** —— 否则页面是 about:blank，
   *      localStorage 属于 about:blank 的 origin，写入对目标站**无效**。
   *   ② **localStorage 必须按真实键名写入** —— MCP 的 `applySession` 走
   *      `browser_localstorage_set` 时会把值塞进 `token_N` 这种无意义键名
   *      ⇒ 真实键名丢失 ⇒ SPA 判定未登录。
   *
   * @returns 是否成功注入了任何会话数据
   */
  private async injectStoredSession(engine: McpEngine, systemId: string | undefined): Promise<boolean> {
    if (!systemId) return false;
    try {
      // ⛔ 2026-11-09 真机取证：读取持久化会话也要加超时。
      //   实测卡点就在这一行之前（打点「登录态检测完成：onLogin=true」之后 240 秒零输出，
      //   而注入分支内每一步都有超时 ⇒ 说明卡在进入注入之前）。
      //   正解：10 秒超时；拿不到快照就按「无会话」处理（后续会走用户登录引导）。
      const storedState = await Promise.race([
        this.store.getStorageState(systemId),
        new Promise<null>((_, reject) => setTimeout(() => reject(new Error('读取持久化会话超时（10000ms）')), 10_000)),
      ]).catch((e) => {
        this.logger.warn('orchestrator', `case: 读取持久化会话失败（继续）: ${e instanceof Error ? e.message : String(e)}`);
        return null;
      });
      if (!storedState) return false;
      const cookies = ((storedState as any).cookies ?? []) as any[];
      const origins = ((storedState as any).origins ?? []) as any[];

      // ① cookies：交给引擎的 applySession（内部会按工具可用性降级）
      const cookiePairs = cookies.map((c: any) => `${c.name}=${c.value}`);
      if (cookiePairs.length) {
        // ⛔ 2026-11-09 真机取证：**注入必须加超时**。
        //   实测：侧车接管通道的 MCP 连接僵死时，`applySession` / `evaluate` 都会挂到
        //   SDK 的 90 秒甚至更久 ⇒ 整段二次探索预算被吃光（实测 414 秒零输出）。
        //   正解：每步独立超时（20s），超时按「该步失败」继续，不阻塞整体流程。
        const applyTimeoutMs = 20_000;
        await Promise.race([
          engine.applySession?.({ cookies: cookiePairs, headers: {}, tokens: [] }) ?? Promise.resolve(),
          new Promise((_, reject) => setTimeout(() => reject(new Error(`注入 cookie 超时（${applyTimeoutMs}ms）`)), applyTimeoutMs)),
        ]).catch((e: unknown) => {
          this.logger.warn('orchestrator', `case: 注入持久化 cookie 失败（继续）: ${e instanceof Error ? e.message : String(e)}`);
        });
      }

      // ② localStorage：按真实键名写入（当前页面 origin 已是目标站）
      const lsItems = origins.flatMap((o) => (o.localStorage ?? [])
        .filter((it: any) => it && typeof it.name === 'string')
        .map((it: any) => ({ name: it.name, value: it.value })));
      if (lsItems.length) {
        // ⛔ 2026-11-09：evaluate 同样加超时（僵死连接下 evaluate 会挂死）。
        await Promise.race([
          engine.evaluate((items: any): number => {
            const g = globalThis as any;
            let n = 0;
            for (const it of items ?? []) {
              try { g.localStorage.setItem(it.name, it.value); n += 1; } catch { /* ignore */ }
            }
            return n;
          }, lsItems),
          new Promise((_, reject) => setTimeout(() => reject(new Error('注入 localStorage 超时（20000ms）')), 20_000)),
        ]).catch((e: unknown) => {
          this.logger.warn('orchestrator', `case: 注入 localStorage 失败: ${e instanceof Error ? e.message : String(e)}`);
        });
      }

      const injected = cookiePairs.length > 0 || lsItems.length > 0;
      if (injected) {
        this.logger.info('orchestrator', `case: 已注入持久化会话（cookies=${cookiePairs.length}, localStorage=${lsItems.length}）`);
      }
      return injected;
    } catch (e) {
      this.logger.warn('orchestrator', `case: 读取持久化会话失败: ${e instanceof Error ? e.message : String(e)}`);
      return false;
    }
  }

  /**
   * 尝试从 Store 获取并复用会话
   * @param systemId 系统 ID
   * @returns 有效会话或 null
   */
  private async tryReuseSession(systemId: string): Promise<SessionHandle | null> {
    try {
      const session = await this.store.getSession(systemId);
      if (session && session.expiresAt > Date.now()) {
        this.logger.info('orchestrator', `reusing valid session for system ${systemId}`);
        return session;
      }
      // 会话不存在或已过期
      return null;
    } catch (err) {
      this.logger.warn('orchestrator', `failed to get session: ${err instanceof Error ? err.message : err}`);
      return null;
    }
  }
}

export { BrowserCaptureService } from './browser-capture.js';
export type { CaptureSession, CaptureResult } from './browser-capture.js';
