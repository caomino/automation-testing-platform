/**
 * @file index.ts
 * @description 测试用例生成 stage（feature-driven 重写，spec §6）：
 *   功能点快照 → 证据门 → (可选二次探索由编排器负责) → 五类覆盖 → 无AI/有AI生成 → 公司风格强校验 → scope 合并 → 有序产物。
 *   硬契约：一个功能点 = 一个用例编号(=testPointId) = 一组连续 Step；五类是覆盖维度不是五条；证据按 featureId 隔离；
 *           AI 客户端任务级注入，不得进程级共享；scope 与模式正交。
 * @frozen v1.0 签名延伸（可选 opts 注入任务级 AI 客户端，向后兼容）
 */
import { createHash, randomUUID } from 'node:crypto';
import {
  CASE_COLUMN_WIDTHS,
  type CaseInput,
  type CaseOutput,
  type CaseRow,
  type CaseFeatureResult,
  type CaseGenerationContext,
  type CaseGenerationMode,
  type CoverageCategory,
  type FeatureProfile,
  type MetaHeader,
  type QualityGateIssue,
  type ScenarioCandidate,
} from '@test-platform/contracts';
import {
  buildFeatureSnapshot,
  inferActionKind,
  type FeatureSnapshotItem,
} from './featureSnapshot';
import { gateFeatureEvidence } from './evidenceGate';
import { resolveFeatureScope } from './featureScope';
import { resolvePageRealName } from './pageIdentity';
import { generateActionScenarios, buildCoverageManifest } from './actionScenarioEngine';
import { QUERY_MERGED_REASON, buildQueryLandingIndex, hasListQueryKeys, resolveQueryLanding, stripListQueryKeys } from './queryAttribution';
import type { ScenarioContext } from './scenarioContext';
import { planCoverage } from './coveragePlanner';
import { polishCandidates, AiPolishFailure, createAiPolishBudget, AI_FEATURE_CONCURRENCY, type AiFormatRejection } from './aiGenerator';
import { mergeCaseProducts, extractCaseRows } from './merge';
import { strongValidate } from './strongValidation';
import { bindReusedScenariosToTestPoint, bindReusedExpectedToTestPoint } from './reusedScenarioBinding';
import { buildUncoveredFeatureIssues, partitionCandidates, renumberSteps } from './deliveryPolicy';
// ⚠ 批7（T7-04）：失败原因入库前清洗不可读字符（U+FFFD 等）。
import { hasUnreadableChars, sanitizeText, sanitizeTexts, stripUnreadableChars } from './textSanitizer';
import { AI_FAILURE_CATEGORY_LABEL, type CaseAIClient } from './aiCaseRows';
import { createEvidenceDigest } from './evidenceDigest';

export { gateFeatureEvidence } from './evidenceGate';
export { hasDeliverableCandidates } from './evidenceDeliverability';

// ⚠ 批3（T3-05）：公共 API 导出面 —— **覆盖键族归一** + **查询维度落位**。
//   这两组能力被 stage-case 内部多处消费（覆盖规划器 / 用例产出 / 覆盖清单核对），
//   对外导出为**单一真源**，避免下游各算各的、也避免回退成私有副本。
export {
  familyOfKey,
  findCoverageKeyFamily,
  foldCoverageKeys,
  normalizeCoverageKeyFamilies,
} from './coverageKeyFamily';
export type {
  CoverageKeyFamily,
  FamilyMember,
  FamilyMemberRole,
  KeyFamilyMatch,
} from './coverageKeyFamily';

export {
  QUERY_MERGED_REASON,
  buildQueryLandingIndex,
  hasListQueryKeys,
  isListQueryKey,
  resolveQueryLanding,
  stripListQueryKeys,
} from './queryAttribution';
export type {
  QueryLanding,
  QueryLandingIndex,
  QueryLandingInput,
  QueryLandingSource,
} from './queryAttribution';

/** AI 模式已启用但缺少有效客户端时的阻断错误（spec §10） */
export class CaseGenerationBlockedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CaseGenerationBlockedError';
  }
}

/** 任务级运行选项：AI 客户端随本次 run 注入，不共享进程级全局状态 */
export interface CaseRunOptions {
  aiClient?: CaseAIClient;
  logger?: { warn: (m: string) => void; info?: (m: string) => void };
}

const STYLE_VERSION = 'v1';

function createFeatureRevision(fingerprints: string[]): string {
  return `rev_sha256:${createHash('sha256').update(JSON.stringify(fingerprints)).digest('hex')}`;
}

function cloneMeta(meta: MetaHeader): MetaHeader {
  return structuredClone(meta);
}

function emptyDecision(): Record<CoverageCategory, 'covered' | 'not_applicable' | 'needs_review'> {
  return { normal: 'not_applicable', boundary: 'not_applicable', exception: 'not_applicable', process: 'not_applicable', permission: 'not_applicable' };
}

function makeResult(
  item: FeatureSnapshotItem,
  inputIndex: number,
  status: CaseFeatureResult['status'],
  reasons: string[],
  coverageDecisions: Record<CoverageCategory, 'covered' | 'not_applicable' | 'needs_review'>,
): CaseFeatureResult {
  const base = {
    featureId: item.featureId,
    inputIndex,
    featureFingerprint: item.fingerprint,
    coverageDecisions,
    // ⚠ 批7（T7-04）：**入库前清洗不可读字符** —— 失败原因会原样落进
    //   `case_generation_results`（并透传到前端/导出件）。
    //   实库曾有 6 条原因含 U+FFFD（形如「未��位到功能点入口」）⇒ 用户看到的是乱码。
    //   ⇒ 损坏位置换成可读占位，**不静默删掉**。
    reasons: sanitizeTexts(reasons),
  };
  if (status === 'generated') return { ...base, status, generatedCaseGroup: true };
  return { ...base, status, generatedCaseGroup: false };
}

/**
 * AI **允许**改写的字段（仅文案两列）。
 *
 * ⚠ 白名单而非黑名单：AI 载荷里的其它键一律**不读**（合并点只取这两个字段）。
 */
export const AI_MUTABLE_TEXT_FIELDS = ['operation', 'expected'] as const;

/**
 * AI **不得**改写的结构字段（覆盖粒度 / 步骤编号 / 场景身份 / 证据状态）。
 *
 * ⚠ 这组字段决定「一条用例覆盖什么、排在第几步、证据是实测还是推导」——
 *   一旦被 AI 改写，产物就会**伪装**成另一种覆盖粒度（不可接受）。
 */
export const AI_IMMUTABLE_STRUCTURE_FIELDS = [
  'coverageKey',
  'step',
  'scenarioId',
  'caseNo',
  'evidenceLevel',
  'needsReview',
] as const;

/**
 * 合并 AI 文案：**只**取 operation / expected 两个字段。
 *
 * ⚠ 这是 AI 文案进入产物的**唯一入口**（批6 T6-02）：
 *   合并点只读两个文案字段 ⇒ AI 载荷里的任何其它字段（step / coverageKey /
 *   evidenceLevel / needsReview …）**结构上无法生效**。
 */
export function mergeAiText(
  candidate: Pick<ScenarioCandidate, 'operation' | 'expected'>,
  refined: { operation: string; expected: string } | null | undefined,
): { operation: string; expected: string } {
  // ⭐ R84（用户真机「用例存在乱码」）：交付文案**零编码损坏字符**硬闸。
  //   · AI 文案含不可读字符 ⇒ 回退平台自己的确定性候选（语义完整、离线实测干净）；
  //   · 候选也损坏 ⇒ 删除损坏码元，绝不把 U+FFFD 交给页面 / 导出件；
  //   · 判据只认字符形态，零系统名 / 零中文文案清单（HARD RULE #0）。
  //   ⚠ 不改变 T6-02 冻结契约：仍只取 operation / expected 两个字段，结构字段一律来自候选。
  const deliveryText = (aiText: string | undefined, fallback: string): string => {
    const base = aiText != null && !hasUnreadableChars(aiText) ? aiText : fallback;
    return stripUnreadableChars(base);
  };
  return {
    operation: deliveryText(refined?.operation, candidate.operation),
    expected: deliveryText(refined?.expected, candidate.expected),
  };
}

/**
 * **结构性断言**：AI 合并后，结构字段必须与确定性候选**完全一致**（deep-equal）。
 *
 * ⚠ 这条断言比「AI 改不了粒度」的注释更可靠 —— 注释不会失败，断言会：
 *   将来若有人把 AI 载荷里的字段接进产物，这里会**立刻报错**，
 *   而不是悄悄改掉覆盖粒度 / 步骤编号 / 证据状态（那会让产物伪装成另一种覆盖）。
 *
 * @throws 任何结构字段不一致时抛错（宁可不产出，也不产出被篡改的用例）
 */
export function assertAiStructureUnchanged(
  candidate: ScenarioCandidate,
  row: Pick<CaseRow, 'step' | 'scenarioId' | 'caseNo' | 'coverageKeys' | 'evidenceLevel' | 'needsReview'>,
): void {
  const mismatches: string[] = [];
  if (row.step !== candidate.step) {
    mismatches.push(`step(${row.step} ≠ ${candidate.step})`);
  }
  if (row.scenarioId !== candidate.scenarioId) {
    mismatches.push(`scenarioId(${row.scenarioId} ≠ ${candidate.scenarioId})`);
  }
  if (row.caseNo !== candidate.caseNo) {
    mismatches.push(`caseNo(${row.caseNo} ≠ ${candidate.caseNo})`);
  }
  const expectedCoverageKeys = [candidate.coverageKey];
  if (
    !Array.isArray(row.coverageKeys)
    || row.coverageKeys.length !== expectedCoverageKeys.length
    || row.coverageKeys.some((key, index) => key !== expectedCoverageKeys[index])
  ) {
    mismatches.push(`coverageKeys(${JSON.stringify(row.coverageKeys)} ≠ ${JSON.stringify(expectedCoverageKeys)})`);
  }
  if (row.evidenceLevel !== candidate.evidenceLevel) {
    mismatches.push(`evidenceLevel(${row.evidenceLevel} ≠ ${candidate.evidenceLevel})`);
  }
  if (row.needsReview !== candidate.needsReview) {
    mismatches.push(`needsReview(${String(row.needsReview)} ≠ ${String(candidate.needsReview)})`);
  }
  if (mismatches.length) {
    throw new Error(`AI 越权修改了结构字段：${mismatches.join('；')}（候选 ${candidate.scenarioId}）`);
  }
}

/** 将确定性候选组装为同一 caseNo 下连续 Step 的 CaseRow 组（spec §5.2 / §5.3） */
function assembleFeatureRows(
  item: FeatureSnapshotItem,
  profile: FeatureProfile,
  candidates: ReturnType<typeof generateActionScenarios>,
  mode: CaseGenerationMode,
  polished: Map<string, { operation: string; expected: string }> | null,
  batchId: string,
): CaseRow[] {
  return candidates.map((c) => {
    const refined = polished?.get(c.scenarioId);
    // ⚠ 批6（T6-02）：AI **只**能改文案（operation / expected）——
    //   合并点单一化，其余结构字段一律来自确定性候选。
    const { operation, expected } = mergeAiText(c, refined);
    const row = {
      caseNo: item.featureId,
      // 文档 §字段映射（核心）：功能点表「测试点」→ 用例「测试内容」。
      // 质量闸门会校验 content == targetTestPoint，不一致将判为阻断级"缺证据"。
      content: item.testPoint || item.featureName,
      step: c.step,
      operation,
      expected,
      firstResult: '\\',
      regressionResult: '\\',
      conclusion: '\\',
      id: `${item.featureId}__${c.coverageKey}`,
      featureId: item.featureId,
      targetTestPoint: item.testPoint,
      scenarioId: c.scenarioId,
      scenarioName: c.scenarioName,
      priority: c.priority,
      coverageKeys: [c.coverageKey],
      evidenceLevel: c.evidenceLevel,
      needsReview: c.needsReview,
      // ⚠ 批7（T7-04）：行级复核原因同样清洗（它来自证据的 reviewReason，可能已损坏）。
      ...(c.needsReview ? { reviewReason: sanitizeText(c.reviewReason ?? '') } : {}),
      origin: 'system_generated',
      confidence: c.evidenceLevel === 'observed' ? 1 : (mode === 'ai' ? 0.6 : 0.5),
      batchId,
    } satisfies CaseRow;
    // ⚠ 批6（T6-02）：**结构性断言** —— 合并后的结构字段必须与确定性候选完全一致。
    assertAiStructureUnchanged(c, row);
    return row;
  });
}

function detectComplexity(featureTable: CaseInput['featureTable']): { detected: boolean; issues: QualityGateIssue[] } {
  const flat = featureTable.flat();
  const issues: QualityGateIssue[] = [];
  if (flat.length >= 5) {
    issues.push({ caseRowId: 'complexity_1', type: '泛化', message: `功能点数量较多（${flat.length} 个）`, blocking: false });
  }
  return { detected: issues.length > 0, issues };
}

/**
 * 生成测试用例（feature-driven 内核）。
 * @param input  CaseInput
 * @param opts   任务级选项：aiClient 随本次调用注入（无 AI 模式不构造/不调用 AI）
 */
export const run = async (input: CaseInput, opts?: CaseRunOptions): Promise<CaseOutput> => {
  const logger = opts?.logger;
  const meta = input.metaConfig;
  // T3：交付件「系统名称」取功能点表第 4 列（数据驱动，零系统名硬编码）。
  // 全局 metaConfig 里该字段常为空 ⇒ 真机 R33 导出件的系统名称行是空白。
  const systemNameFallback = input.featureTable
    .flat()
    .map((row) => String(row[3] ?? '').trim())
    .find((name) => name.length > 0) ?? '';
  const stableSystemId = input.systemId?.trim() || meta.systemName;
  const inputFeatureRevision = input.featureRevision?.trim();
  const stableStyleVersion = input.styleVersion ?? STYLE_VERSION;
  const stableEvidenceDigest = createEvidenceDigest(input.featureEvidence, input.featureProfiles);
  const scope = input.scope;
  const regenerateSelected = input.regenerateSelected === true;
  const mode: CaseGenerationMode = input.aiConfig?.enabled === true ? 'ai' : 'no_ai';
  const aiConfigId = input.aiConfig?.enabled ? input.aiConfig.configId : undefined;

  // 本批生成批次 ID（spec §6.5 / §17.8：每组用例可追溯其生成来源 batchId/mode/aiConfigId）
  const batchId = `batch_${randomUUID()}`;

  // 阻断：AI 模式但无有效客户端（spec §10：不静默回退无 AI）
  if (mode === 'ai' && (!opts?.aiClient || !aiConfigId)) {
    throw new CaseGenerationBlockedError('AI 模式已启用但缺少有效 AI 配置/客户端，生成前阻断');
  }

  // ⭐ R49：任务级 AI 润色预算（**跨功能点共享**）。连续失败达阈值即熔断，
  //   避免「每个功能点白跑一次 LLM」把整批拖成前端长时间「生成中」。
  //   ⚠ 只影响调用次数，不改变状态语义（失败仍是 ai_failed，不静默降级）。
  const aiPolishBudget = mode === 'ai' ? createAiPolishBudget() : undefined;

  // 1. 功能点快照（冻结顺序、拒绝缺失/重复、scope 过滤、普通选中跳过已存在）
  const currentFeatureIds = new Set(extractCaseRows(input.currentCaseWorkbook).map((r) => r.featureId));
  const snapshot = buildFeatureSnapshot(input.featureTable, {
    scope,
    systemId: stableSystemId,
    selectedModuleIds: input.selectedModuleIds,
    existingFeatureIds: currentFeatureIds,
    regenerateSelected,
    featureProfiles: input.featureProfiles,
    featurePaths: input.featurePaths,
  });

  // Keep result indexes tied to the original frozen input positions, while the
  // generation ID list remains limited to the scope-filtered snapshot.
  const inputFeatureOrder = input.featureTable.flat().map((row) => row[8] ?? '');
  const inputOrder = new Map(inputFeatureOrder.map((featureId, index) => [featureId, index]));
  const orderedSnapshotItems = [...snapshot.toGenerate, ...snapshot.skippedExisting].sort(
    (a, b) => (inputOrder.get(a.featureId) ?? 0) - (inputOrder.get(b.featureId) ?? 0),
  );
  const orderedFeatureIds = orderedSnapshotItems.map((item) => item.featureId);
  const snapshotIndex = inputOrder;
  const stableFeatureRevision = inputFeatureRevision
    || createFeatureRevision(orderedSnapshotItems.map((item) => item.fingerprint));

  const featureIdModuleMap: Record<string, string> = {};
  const batchRows: CaseRow[] = [];
  const featureResults: CaseFeatureResult[] = [];

  // ⚠ 2026-11-11 批3（T3-04）：查询维度的**落位索引**一次构建、整批复用。
  //   「同 base（同一页面）下是否存在独立查询测试点」是**页面级**事实 ⇒ 一次遍历即可定论；
  //   逐功能点现算会让每个功能点重扫整张功能点表 ⇒ O(n²)（实测 OA 138 个功能点 ≈ 1.9 万次行扫描）。
  const queryLandingIndex = buildQueryLandingIndex({
    featureTable: input.featureTable,
    featureProfiles: input.featureProfiles,
  });

  // ⭐ R70（2026-11-23 真机）：AI ON 全量 74 点实测约 23 分钟，页面长期停在「生成中」。
  //   候选级并发（aiGenerator.AI_POLISH_CONCURRENCY）只解决「单个功能点内多候选串行空等」，
  //   主循环仍逐功能点 `await` LLM ⇒ 整批 ≈ 74 × 单次 LLM 往返。
  //   ⇒ 功能点级分批并发：每个功能点只写自己的 slot，全部完成后**按原 idx 顺序**
  //     合并回共享状态 ⇒ 产物顺序 / caseNo / 批次追溯 / 覆盖决策逐字不变。
  //   ⚠ 只在 AI 路径启用；无 AI 路径仍逐点顺序执行（零行为变化）。
  //   ⚠ 任务级熔断预算仍共享（JS 单线程读写原子）；与候选级并发同口径：
  //     唯一差异是「同批内已发出的 LLM 调用」多几次，不改变 generated / ai_failed 判定。
  type PerFeatureSlot = {
    rows: CaseRow[];
    results: CaseFeatureResult[];
    scope?: { featureId: string; name: string };
  };
  const slots: PerFeatureSlot[] = snapshot.toGenerate.map(() => ({ rows: [], results: [] }));

  const processOne = async (item: FeatureSnapshotItem, idx: number): Promise<void> => {
    const resultIndex = snapshotIndex.get(item.featureId) ?? idx;
    // 分组块名 = 页面身份（用户口径：功能点 → 子模块 → 主模块 → 系统名称 逐级回退）。
    // 金标准用例表以**页面为块**：一块 = 该页面下各测试点（添加/修改/删除…）各一条用例。
    slots[idx].scope = {
      featureId: item.featureId,
      name: resolveFeatureScope({
        feature: item.featureName,
        subModule: item.subModule,
        mainModule: item.mainModule,
        systemName: stableSystemId,
      }) || 'DEFAULT',
    };
    const evidence = input.featureEvidence?.[item.featureId];
    // ⚠ 2026-11-11 批3（T3-04）：**查询维度的落位**。
    //   同 base（同一页面）下若有独立查询测试点 ⇒ 查询归那个查询用例组，
    //   本组（列表组）**不再重复承载**查询维度（否则同一页面的查询会被写两遍）；
    //   若没有 ⇒ 查询并入本组（族键 list.query），并显式记录原因，绝不静默丢弃。
    const queryLanding = resolveQueryLanding({
      featureId: item.featureId,
      index: queryLandingIndex,
    });
    const effectiveEvidence = queryLanding === 'own_group' ? stripListQueryKeys(evidence) : evidence;
    // ⚠ 证据门（gateFeatureEvidence）刻意用**原始 evidence**：它判的是「证据身份是否
    //   与本功能点相符」（featureId / 系统 / 版本 / 动作入口），与查询维度归属无关；
    //   而落位只剥离**覆盖键**，不触碰任何身份字段 ⇒ 两者对 gate 而言可证等价。
    // ⚠ 批8（D-05）：**页面真名**（证据侧页面身份：导航路径末段 / 证据页面入口）。
    //   页面标签优先用它（金标准写的是「在【检查室】页面」这种页面真名，不是「子模块的测试点」拼接）；
    //   ⚠ 拿不到 ⇒ 空串 ⇒ 页面标签诚实降级回旧拼接（**不臆造**，见 pageIdentity）。
    const pageRealName = resolvePageRealName({ profile: item.profile, evidence });
    const ctx: ScenarioContext = {
      subModule: item.subModule,
      featureName: item.featureName,
      testPoint: item.testPoint,
      precondition: input.metaConfig.precondition ?? '',
      ...(pageRealName ? { pageName: pageRealName } : {}),
      // 知识库指令（批次 F）：透传给 AI 润色；为空时提示词与改动前逐字一致。
      ...(input.knowledgeInstructions ? { knowledgeInstructions: input.knowledgeInstructions } : {}),
    };

    // 2. 功能点证据门
    const gate = gateFeatureEvidence(
      item.featureId,
      item.profile,
      evidence,
      input.featurePaths?.[item.featureId],
      { systemId: input.systemId, featureRevision: inputFeatureRevision },
    );
    // ⚠ 2026-10-30：原因分类（无入口路径 vs 有路径但没采到证据）**在消费侧做**
    //   （前端按 featurePaths 是否有该 ID 标注「无入口路径（上游数据缺失）」），
    //   **不注入 gate.reasons** —— 既有契约（verify/case.verify.ts）对 reasons 做精确断言，
    //   在此追加会破坏契约。stage-case 的 status 语义保持不变（evidence_missing / needs_review）。
    if (!gate.hasEvidence) {
      slots[idx].results.push(makeResult(item, resultIndex, 'evidence_missing', gate.reasons, emptyDecision()));
      logger?.warn?.(`case: 功能点 ${item.featureId} 证据缺失，标记 evidence_missing`);
      return;
    }
    // ⚠️ 2026-11-15（PRD §8.2 第 4 条 / §6.6 状态表）：
    //   **入口未定位** ⇒ `evidence_missing`（「未定位当前功能点入口 / 页面，或证据包为空」）；
    //   **入口已定位但证据不全** ⇒ `needs_review`（「有部分证据，但存在无法安全确认的场景」）。
    //   判据 = 证据包上的显式标记 `entryLocated`（生产侧在「未定位到功能点入口」时置 false）。
    //   ⚠ 缺省（undefined）⇒ **不改变既有判定**（旧产物零行为变化）。
    //   ⚠ 这不是「放宽证据门」：判定依据是**入口是否定位**这一客观事实，
    //     且 `evidence_missing` 同样**不产出用例行**（质量不受影响）。
    if (effectiveEvidence?.entryLocated === false) {
      slots[idx].results.push(makeResult(
        item,
        resultIndex,
        'evidence_missing',
        [
          ...gate.reasons,
          ...(effectiveEvidence.reviewReason ? [effectiveEvidence.reviewReason] : []),
        ],
        emptyDecision(),
      ));
      logger?.warn?.(`case: 功能点 ${item.featureId} 入口未定位，标记 evidence_missing`);
      return;
    }
    // ⭐ 2026-11-17：与二次探索侧（orchestrator）**同源**使用结构化 `identityConsistent`。
    //   ⛔ 旧实现用中文原因文案子串清单（'版本' / '系统' / '入口不一致' …）筛「硬冲突」，
    //      两处危害：① 判据靠文案 ⇒ 新增/改写原因文案就静默漏判（真机实测：
    //      「证据动作入口与功能点档案不一致」是 `identityReason` 却不在清单里 ⇒ 身份冲突
    //      证据被放行生成用例）；② 违反 HARD RULE #0（中文文案清单做放行/阻断判据）。
    //   ✅ 语义边界不变：`consistent=false` 但 `identityConsistent=true` 只是质量瑕疵，
    //      **绝不删证据**（2026-11-15 裁定，OA 85 点真机事故）；只有身份串味才阻断。
    if (!gate.identityConsistent) {
      const status: CaseFeatureResult['status'] = gate.revisionConflict
        ? 'revision_conflict'
        : 'evidence_missing';
      slots[idx].results.push(makeResult(item, resultIndex, status, gate.reasons, emptyDecision()));
      logger?.warn?.(`case: 功能点 ${item.featureId} 证据身份冲突，标记 ${status}`);
      return;
    }

    // 动作档案：缺失时关键词兜底（仅在无明确动作语义时）。
    //
    // ⚠ 2026-10-26：档案里的 actionKind='other' 视为「尚未识别」，需按测试点文本重判。
    // 理由：档案可能来自历史探索产物（探索侧词典与功能点侧词典不同源，旧产物把
    // 「新建AI智能视频制作任务」「删除废弃工程」等真实按钮全判成 other）。
    // 不重判 → 覆盖键退化为 other.entry → 用例退化为「查看结构化设计证据」占位文案。
    // 只有档案缺失、或档案与文本都判不出时，才落到 other。
    const profileKind = item.profile?.actionKind;
    const profile: FeatureProfile = {
      ...(item.profile ?? { featureId: item.featureId, testPoint: item.testPoint }),
      actionKind: profileKind && profileKind !== 'other'
        ? profileKind
        : (inferActionKind(item.testPoint, item.featureName) ?? 'other'),
    };

    // 3/4/5. 五类覆盖 + 确定性候选（无 AI 基础）
    //    ⚠ 用**落位后的证据**：查询维度归独立查询组时，本组不再承载查询覆盖键。
    const candidates = generateActionScenarios(profile, effectiveEvidence, ctx);
    // 阻断条件（严格按设计文档 §13「写操作在只读探索下必然 evidence_missing，属正常诚实标注」）：
    // 已观测到真实内容（字段/表格/动作入口）时，只有**真实写入风险**才阻断 —— uncovered 里的
    // 「写操作入口按红线拒绝」「个别可选按钮未执行/快照定位失败」都是正常诚实标注，
    // 此前一律判 unsafe 会把真实表格列证据的用例候选全部清空（真实事故：0 张用例）。
    // 无任何观测内容时维持原判定：诚实 needs_review。
    const hasObservedContent = (effectiveEvidence?.fields?.length ?? 0) > 0
      || (effectiveEvidence?.tables?.length ?? 0) > 0
      || (effectiveEvidence?.actionEntries?.length ?? 0) > 0;
    const unsafeEvidence = hasObservedContent
      ? effectiveEvidence?.reviewReason?.includes('写入风险') === true
      : effectiveEvidence?.needsReview === true
        || effectiveEvidence?.evidenceLevel === 'needs_review'
        || (effectiveEvidence?.reviewReason?.includes('写入风险') === true
          || effectiveEvidence?.uncovered?.some((item) => item.kind === 'write_required_state' || item.kind === 'no_safe_sample' || item.kind === 'cross_origin_iframe' || item.kind === 'closed_shadow_dom'));
    // ⚠ 2026-11-11 批5（T5-03）：**放行 `derived`**（结构推导的反向分支）。
    //   `derived` = 该场景的行为由**结构性质**推导（字段必填属性 / 弹窗容器 / 可写动作…），
    //   只读探索无法直接观测 ⇒ 它**不是实测**，但它是**可执行的结构事实**，必须可见。
    //   ⛔ `needsReview === true` 的候选**一律不得放行**（无依据 ⇒ 必须人工补充）。
    // ⚠ 2026-11-12 批7（T7-01）：**降级可见** —— 生成侧状态必须传导到产物行。
    //   旧实现把 `needs_review` 的候选**直接丢弃** ⇒ `CaseRow.needsReview` / `reviewReason`
    //   （契约里早已存在）**从未被使用** ⇒ 实库 1677 行 100% 是 `needsReview=false`，
    //   用户看到的是「全部生成成功」，而生成侧 81.7% 其实是 `evidence_missing`。
    //   正解（两级语义严格区分）：
    //     · 行级「这一行存在但证据不足」⇒ **该功能点已有可交付内容**时，
    //       证据不足的覆盖点也**作为行交付**并打上待复核标记（不再静默丢弃）；
    //     · 功能点级「这个功能点一条用例都没有」⇒ 行级无法表达（根本没有行），
    //       落在 `featureResults`（status + reasons），并在产物质量门里显式提示。
    const partition = unsafeEvidence
      ? { deliverable: [], pending: [] }
      : partitionCandidates(candidates);
    const deliverableCandidates = partition.deliverable;
    const pendingCandidates = partition.pending;
    if (deliverableCandidates.length === 0) {
      slots[idx].results.push(makeResult(
        item,
        resultIndex,
        'needs_review',
        [
          ...gate.reasons,
          ...(effectiveEvidence?.reviewReason ? [effectiveEvidence.reviewReason] : []),
          ...candidates.flatMap((candidate) => candidate.needsReview && candidate.reviewReason ? [candidate.reviewReason] : []),
          '无可生成的覆盖场景',
        ],
        emptyDecision(),
      ));
      return;
    }

    // ⚠ 2026-11-11 批5（T5-02）：**覆盖清单在 stage-case 侧生产**。
    //   此前 `planCoverage` 只读 `evidence.coverageManifest`，而该槽位在探索侧**零生产点**
    //   ⇒ 覆盖维度判定永远拿不到 required / observed 集合
    //   ⇒ `case_generation_results` 的 exception / permission / process 三维恒为 not_applicable。
    //   现由本包的生产端（buildCoverageManifest，与用例产出**同一份草稿**）构造完整清单并喂给规划器。
    const coverageManifest = buildCoverageManifest(profile, effectiveEvidence, ctx);
    const coverage = planCoverage(profile.actionKind, effectiveEvidence, coverageManifest);
    const extraReasons = gate.consistent ? [] : [`证据一致性待复核：${gate.reasons.join('；')}`];
    // ⚠ 批3（T3-04）：并入列表组时**显式落账**「页面有筛选表单但功能点表缺少独立查询测试点」。
    //   绝不静默丢弃查询维度 —— 落账后前端/验收可按字符串核对。
    const attributionReasons = queryLanding === 'merged_into_list' && hasListQueryKeys(effectiveEvidence)
      ? [QUERY_MERGED_REASON]
      : [];
    const coverageReasons = [...coverage.reasons, ...extraReasons, ...attributionReasons];

    // 6. 有 AI 模式：任务级润色（失败则整体 ai_failed，不静默降级）
    let polished: Map<string, { operation: string; expected: string }> | null = null;
    // ⚠ 批6（T6-01）：被**形态闸门**拒绝的候选（只拒该条润色 ⇒ 回退确定性文案）。
    //   这里先记日志；T6-04 起会同时写进 featureResults.reasons（可观测）。
    const aiFormatRejections: AiFormatRejection[] = [];
    // ⭐ R59：熔断后未调用 LLM 的功能点按确定性文案生成，但必须可观测（不静默跳过 AI）。
    const aiCircuitReasons: string[] = [];
    if (mode === 'ai' && opts?.aiClient) {
      try {
        const outcome = await polishCandidates(
          deliverableCandidates, ctx, effectiveEvidence, opts.aiClient, aiPolishBudget,
        );
        polished = outcome.polished;
        aiFormatRejections.push(...outcome.formatRejections);
        if (outcome.circuitSkipped) aiCircuitReasons.push(outcome.circuitSkipped);
        for (const rejection of aiFormatRejections) {
          logger?.warn?.(
            `case: 功能点 ${item.featureId} 候选 ${rejection.scenarioId} 的 AI 润色未通过形态校验，`
            + `已回退确定性文案：${rejection.detail}`,
          );
        }
      } catch (e) {
        // ⚠ 批6（T6-04）：AI 失败原因必须**可观测** —— 写清「哪一类失败 + 哪个候选」。
        //   ⛔ **行为不变**：仍是 ai_failed、不静默降级为模板（冻结契约，verify/case.verify.ts 保护）。
        const failure = e instanceof AiPolishFailure ? e : null;
        const category = failure?.category ?? 'transport';
        const scenarioId = failure?.scenarioId ?? '-';
        const detail = e instanceof Error ? e.message : String(e);
        // ⭐ R49：熔断是**任务级**状态，不能写成「某候选调用失败」误导排查；
        //   同时必须可观测（featureResults.reasons + 后端日志都带「熔断」字样）。
        const circuitOpen = failure?.circuitOpen === true;
        const reason = circuitOpen
          ? `AI 润色已熔断：${detail}；连续失败 ${aiPolishBudget?.consecutiveFailures ?? 0} 次，本批后续功能点不再调用 LLM`
          : `AI 调用失败（类别=${AI_FAILURE_CATEGORY_LABEL[category]}；候选=${scenarioId}）：${detail}`;
        slots[idx].results.push(makeResult(item, resultIndex, 'ai_failed', [reason], emptyDecision()));
        logger?.warn?.(
          circuitOpen
            ? `case: 功能点 ${item.featureId} AI 润色已熔断（连续失败 ${aiPolishBudget?.consecutiveFailures ?? 0} 次）`
            : `case: 功能点 ${item.featureId} AI 调用失败（类别=${category}，候选=${scenarioId}）`,
        );
        return;
      }
    }

    // ⚠ 批6（T6-04）：被**形态闸门**拒绝的候选也要**可观测** ——
    //   它们没有让功能点失败（只拒该条润色 ⇒ 该候选回退确定性文案），
    //   但「哪一条被拒、为什么」必须写进 reasons，否则就是**静默降级**。
    const aiFormatReasons = aiFormatRejections.map((rejection) =>
      `AI 润色被拒（类别=${AI_FAILURE_CATEGORY_LABEL.format}；候选=${rejection.scenarioId}）：${rejection.detail}；该步已回退确定性文案`,
    );

    // ⚠ 批7（T7-01）：交付集合 = **全部候选**（含待复核项），并**重新连续编号**。
    //   · 待复核项也进产物 ⇒ 行级带上 `needsReview=true` + `reviewReason`
    //     （语义：「这一行存在但证据不足」），不再静默消失；
    //   · 重编号 ⇒ 剔除候选后不会留下 Step 空洞（原实现会产出 Step1/Step3 这类不连续编号）。
    //   ⚠ AI 只润色**可交付**候选（待复核项的内容尚未证实，不应由 AI 改写）。
    const deliveredCandidates = renumberSteps(candidates);
    const rows = assembleFeatureRows(item, profile, deliveredCandidates, mode, polished, batchId);
    for (const row of rows) {
      row.featureFingerprint = item.fingerprint;
      row.generationMode = mode;
      if (aiConfigId) row.aiConfigId = aiConfigId;
    }
    slots[idx].rows.push(...rows);

    // ⚠ 批7（T7-01）：**部分覆盖**也要落账 —— 哪些覆盖点证据不足、已以待复核步骤交付。
    const pendingReasons = pendingCandidates.length > 0
      ? [`待人工复核的覆盖点（证据不足，已作为待复核步骤交付）：${pendingCandidates.map((candidate) => candidate.coverageKey).join('、')}`]
      : [];
    slots[idx].results.push(makeResult(item, resultIndex, 'generated', [...coverageReasons, ...pendingReasons, ...aiFormatReasons, ...aiCircuitReasons], coverage.decisions));
  };

  // ⭐ R70：AI 路径分批并发（LLM 是纯 IO），无 AI 路径保持逐点顺序执行。
  //   chunk 按 offset 递增 ⇒ slots 天然按原输入顺序；合并点再顺序写回共享状态。
  if (mode === 'ai' && opts?.aiClient) {
    for (let offset = 0; offset < snapshot.toGenerate.length; offset += AI_FEATURE_CONCURRENCY) {
      const chunk = snapshot.toGenerate.slice(offset, offset + AI_FEATURE_CONCURRENCY);
      await Promise.all(chunk.map((featureItem, i) => processOne(featureItem, offset + i)));
    }
  } else {
    for (let idx = 0; idx < snapshot.toGenerate.length; idx += 1) {
      await processOne(snapshot.toGenerate[idx], idx);
    }
  }
  // ⚠ 合并点：按原 idx 顺序写回 ⇒ featureResults / batchRows / featureIdModuleMap
  //   与串行实现逐字一致（featureResults 末尾还会按 inputIndex 重排）。
  for (const slot of slots) {
    if (slot.scope) featureIdModuleMap[slot.scope.featureId] = slot.scope.name;
    featureResults.push(...slot.results);
    batchRows.push(...slot.rows);
  }

  // ⚠ 2026-11-16 根因 B 保守修：同页多个功能点复用同一套 coverageKeys 时，
  //   把重复场景的文案绑定到**该功能点自身的测试点名**（数据，非文案清单）。
  //   ⛔ 只改文案、**不删场景、不改步数** ⇒ 覆盖率与 AC-42 语义完全不变。
  const scenarioBoundRows = bindReusedScenariosToTestPoint(batchRows, input.featurePaths ?? {});
  // ⭐ 2026-11-17 第二步：expected 侧的复用泛化同样绑定到功能点自身身份。
  //   与上一行同口径（只改文案、不删场景、不改步数/覆盖键），两侧对称后
  //   expected 重复率才可能贴近金标准（R33 实测 55.1% vs 9.7%）。
  const boundBatchRows = bindReusedExpectedToTestPoint(scenarioBoundRows, input.featurePaths ?? {});

  // 普通选中生成跳过的已存在功能点 → skipped_existing（不覆盖、不重复）
  snapshot.skippedExisting.forEach((item) => {
    featureResults.push(makeResult(item, snapshotIndex.get(item.featureId) ?? 0, 'skipped_existing', ['已存在，普通选中生成跳过'], emptyDecision()));
  });
  featureResults.sort((a, b) => a.inputIndex - b.inputIndex);

  // 7. scope 合并
  const mergedWorkbook = mergeCaseProducts({
    current: input.currentCaseWorkbook ?? [],
    batchGenerated: boundBatchRows,
    scope,
    regenerateSelected,
    featureIdModuleMap,
    meta,
    colWidths: CASE_COLUMN_WIDTHS,
    allowedFeatureIds: new Set(input.featureTable.flat().map((row) => row[8] ?? '').filter(Boolean)),
    systemNameFallback,
  });

  const generationBase = {
    batchId,
    systemId: stableSystemId,
    featureRevision: stableFeatureRevision,
    orderedFeatureIds,
    evidenceDigest: stableEvidenceDigest,
    styleVersion: stableStyleVersion,
    taskId: `task_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
  };
  const generation: CaseGenerationContext = mode === 'ai'
    ? (() => {
      if (!aiConfigId) throw new CaseGenerationBlockedError('AI 模式缺少冻结的 AI 配置 ID');
      return scope === 'all'
        ? { ...generationBase, mode: 'ai', aiConfigId, scope: 'all', regenerateSelected: false }
        : { ...generationBase, mode: 'ai', aiConfigId, scope: 'selected_modules', regenerateSelected };
    })()
    : scope === 'all'
      ? { ...generationBase, mode: 'no_ai', scope: 'all', regenerateSelected: false }
      : { ...generationBase, mode: 'no_ai', scope: 'selected_modules', regenerateSelected };

  const outputBase: CaseOutput = {
    caseWorkbook: mergedWorkbook,
    caseRows: mergedWorkbook.map((s) => s.rows),
    metaHeader: cloneMeta(meta),
    qualityGateIssues: [],
    complexLogicDetected: false,
    featureResults,
    generation,
  };

  // 强校验
  const strongIssues = strongValidate(outputBase);
  const { detected: complexLogicDetected, issues: complexityIssues } = detectComplexity(input.featureTable);
  outputBase.qualityGateIssues = [
    ...complexityIssues,
    ...strongIssues.map((i) => ({
      caseRowId: i.featureId ?? 'unknown',
      type: (i.code === 'COMPANY_STYLE' ? '泛化' : '缺证据') as QualityGateIssue['type'],
      message: i.message,
      blocking: i.blocking,
    })),
    // ⚠ 批7（T7-01）：**功能点级降级也必须在产物里留痕**。
    //   「这个功能点一条用例都没有」是功能点级事实 —— `case_tables` 里**没有行**可承载，
    //   若只写进 `featureResults`，则只看用例表/导出件的用户依然看不到降级信号。
    //   ⇒ 追加为**阻断级**质量门问题（产物输出的一部分，前端与导出链路都能读到）。
    //   ⚠ 不参与 `strongIssues` 的阻断判定（那是「产物行本身不合法」），
    //     故**不改变**「全量生成失败时保留历史产物」的既有语义。
    ...buildUncoveredFeatureIssues(featureResults),
  ];
  outputBase.complexLogicDetected = complexLogicDetected;

  // 全量生成**本批零成功组**且强校验存在阻断问题 → 不替换当前完整产物（spec §12）。
  // ⚠ 2026-11-16 真机事故修正：旧判据是「只要有一个功能点不是 generated」就整批回退，
  //   ruoyi 全量 142 点里 78 个 generated 的用例组因此**全部被丢弃**，屏④ 只剩上一代 8 个用例。
  //   正解：回退仅用于「本批什么都没产出」时保护用户既有成果；
  //   只要本批有可交付用例，就必须让它们可见，失败点仍由 featureResults / qualityGateIssues 诚实标注。
  //   ⛔ 不放宽证据门、不伪造证据、不输出泛化占位用例（PRD 硬规则 1）。
  //
  // ⛔ 2026-10-30 真机取证修正：**保留历史产物前必须校验代际**。
  //   真实事故：功能点表换代（86 行新 ID）后，本批 86 个功能点全 needs_review ⇒ 命中此分支 ⇒
  //   直接返回 `input.currentCaseWorkbook`（**上一代**的 149 行用例）
  //   ⇒ 用户看到「生成测试用例表格与实际功能点不符」（ID 交集 = 0）。
  //   正解：历史产物里**系统生成**的行必须属于当前功能点表（同代）才允许保留；
  //   不同代的系统行一律剔除。
  //   ⚠ **人工编辑的行无条件保留**（`manualEdited` / `origin==='user_edited'`）——
  //     那是人的劳动成果，绝不能因功能点表换代而丢失（与 merge.ts 的 isCanonicalRow 同口径，
  //     也是 verify/case.verify.ts「all-scope failure preservation」契约的要求）。
  //   判据是**ID 集合比对**（零系统指纹，符合 HARD RULE #0）。
  const allFeaturesGenerated = featureResults.every((result) => result.status === 'generated');
  const currentTableFeatureIds = new Set(input.featureTable.flat().map((row) => row[8] ?? '').filter(Boolean));
  const preserved = input.currentCaseWorkbook ?? [];
  const isManualRow = (row: CaseRow): boolean => row.manualEdited === true || row.origin === 'user_edited';
  const preservedRows = preserved.flatMap((sheet) => sheet.rows);
  const hasStaleSystemRows = preservedRows.some((row) =>
    !isManualRow(row) && !currentTableFeatureIds.has(row.caseNo ?? ''),
  );
  // 有异代系统行 ⇒ 剔除它们（人工行与同代行保留）；无异代系统行 ⇒ 原样保留。
  const preservedUsable = hasStaleSystemRows
    ? preserved
      .map((sheet) => ({
        ...sheet,
        rows: sheet.rows.filter((row) => isManualRow(row) || currentTableFeatureIds.has(row.caseNo ?? '')),
      }))
      .filter((sheet) => sheet.rows.length > 0)
    : preserved;
  const batchHasGeneratedRows = batchRows.length > 0;
  if (scope === 'all' && !batchHasGeneratedRows && (!allFeaturesGenerated || strongIssues.some((i) => i.blocking))) {
    const hasPreserved = preservedUsable.some((sheet) => sheet.rows.length > 0);
    const visible = hasPreserved
      ? preservedUsable
      : mergedWorkbook.filter((sheet) => sheet.rows.length > 0);
    if (hasStaleSystemRows) {
      logger?.warn?.('case: 历史用例产物含与当前功能点表不同代的系统生成行，已剔除（人工编辑行已保留）');
    } else {
      logger?.warn?.(`case: 全量生成强校验未通过，保留当前完整产物（${hasPreserved ? '有历史产物' : '无历史产物，返回本批成功组 ' + visible.length + ' 个 sheet'}）`);
    }
    return {
      caseWorkbook: visible,
      caseRows: visible.map((s) => s.rows),
      metaHeader: cloneMeta(meta),
      qualityGateIssues: outputBase.qualityGateIssues,
      complexLogicDetected,
      featureResults,
      generation: outputBase.generation,
    };
  }

  return outputBase;
};

export default run;
