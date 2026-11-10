/**
 * @file aiGenerator.ts
 * @description 任务级 AI 润色（spec §6.5 / §10）：AI 只在同快照/证据/风格契约下改写操作与预期，
 *              不新增字段/按钮/编号，不越界。AI 调用失败由调用方转为 ai_failed，不静默降级。
 *
 * ⚠ 批6（T6-01）：**处置口径分层** ——
 *   · 形态不合规（format）⇒ **只拒该条润色**（该候选回退确定性文案），不牵连整个功能点；
 *   · 传输 / 锚点 / 残词 ⇒ 沿用既有口径：抛出让整个功能点标记 ai_failed（不静默降级）。
 */
import type { FeatureEvidence, ScenarioCandidate } from '@test-platform/contracts';
import {
  refineScenarioTextWithOutcome,
  type AiFailureCategory,
  type CaseAIClient,
} from './aiCaseRows';
import type { ScenarioContext } from './templateScenarioEngine';

export type PolishedMap = Map<string, { operation: string; expected: string }>;

/**
 * AI 润色失败（携带**失败分类**与**候选标识**）。
 *
 * ⚠ 上层据此写 featureResults.reasons ⇒ AI 失败原因**可观测**（批6 T6-04）。
 */
export class AiPolishFailure extends Error {
  /** 失败分类：传输 / 锚点越界 / 残词越界 */
  readonly category: AiFailureCategory;
  /** 出问题的候选（scenarioId） */
  readonly scenarioId: string;

  constructor(category: AiFailureCategory, scenarioId: string, detail: string) {
    super(detail);
    this.name = 'AiPolishFailure';
    this.category = category;
    this.scenarioId = scenarioId;
  }
}

/** 被**形态闸门**拒绝的候选（只拒该条润色 ⇒ 该候选回退确定性文案） */
export interface AiFormatRejection {
  /** 被拒候选（scenarioId） */
  scenarioId: string;
  /** 违规明细（形态问题） */
  detail: string;
}

/** 一次 AI 润色的结果 */
export interface PolishOutcome {
  /** 通过三关的润色结果（scenarioId -> 文案） */
  polished: PolishedMap;
  /** 被形态闸门拒绝的候选（**未**进入 polished） */
  formatRejections: AiFormatRejection[];
}

/**
 * 对一组确定性候选调用 AI 润色。
 *
 * ⚠ 处置口径（批6 T6-01）：
 *   · 任一候选**形态**不合规 ⇒ 只拒该条润色（该候选保留确定性文案），功能点仍可生成；
 *   · 任一候选**传输 / 锚点 / 残词**失败 ⇒ 向上抛 AiPolishFailure，由调用方整体标记 ai_failed，
 *     禁止静默显示为成功的无 AI 结果。
 */
export async function polishCandidates(
  candidates: ScenarioCandidate[],
  ctx: ScenarioContext,
  evidence: FeatureEvidence | undefined,
  aiClient: CaseAIClient,
): Promise<PolishOutcome> {
  const polished: PolishedMap = new Map();
  const formatRejections: AiFormatRejection[] = [];
  for (const candidate of candidates) {
    const outcome = await refineScenarioTextWithOutcome(ctx, candidate, evidence, aiClient);
    if (outcome.status === 'ok') {
      polished.set(candidate.scenarioId, outcome.text);
      continue;
    }
    if (outcome.category === 'format') {
      // ⚠ 形态不合规：**只拒该条润色**（该候选回退确定性文案），不牵连整个功能点。
      formatRejections.push({ scenarioId: candidate.scenarioId, detail: outcome.detail });
      continue;
    }
    throw new AiPolishFailure(outcome.category, candidate.scenarioId, outcome.detail);
  }
  return { polished, formatRejections };
}
