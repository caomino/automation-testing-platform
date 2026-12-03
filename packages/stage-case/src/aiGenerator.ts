/**
 * @file aiGenerator.ts
 * @description 任务级 AI 润色（spec §6.5 / §10）：AI 只在同快照/证据/风格契约下改写操作与预期，
 *              不新增字段/按钮/编号，不越界。AI 调用失败由调用方转为 ai_failed，不静默降级。
 *
 * ⚠ 批6（T6-01）：**处置口径分层** ——
 *   · 形态不合规（format）⇒ **只拒该条润色**（该候选回退确定性文案），不牵连整个功能点；
 *   · 传输 / 锚点 / 残词 ⇒ 沿用既有口径：抛出让整个功能点标记 ai_failed（不静默降级）。
 * ⭐ R59（2026-11-22 真机）：**任务级熔断不再连坐**。熔断只表示「本批不再调 LLM」，
 *   未调用的功能点按确定性文案正常生成并在 reasons 里写明熔断，不再伪造 ai_failed。
 *   PRD §600 第 7 条约束的「AI 调用失败 ⇒ ai_failed」只针对**真的调用失败**。
 */
import type { FeatureEvidence, ScenarioCandidate } from '@test-platform/contracts';
import {
  refineScenarioTextWithOutcome,
  type AiFailureCategory,
  type CaseAIClient,
} from './aiCaseRows';
import type { ScenarioContext } from './scenarioContext';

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
  /** R49：是否因**任务级熔断**而快速失败（此时未调用 LLM） */
  readonly circuitOpen: boolean;

  constructor(category: AiFailureCategory, scenarioId: string, detail: string, circuitOpen = false) {
    super(detail);
    this.name = 'AiPolishFailure';
    this.category = category;
    this.scenarioId = scenarioId;
    this.circuitOpen = circuitOpen;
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
  /**
   * ⭐ R59：本功能点因任务级熔断**未调用 LLM**，已按确定性文案生成。
   * 非空字符串 = 可观测的熔断说明（必须写进 featureResults.reasons）。
   */
  circuitSkipped?: string;
}

/**
 * 对一组确定性候选调用 AI 润色。
 *
 * ⚠ 处置口径（批6 T6-01）：
 *   · 任一候选**形态**不合规 ⇒ 只拒该条润色（该候选保留确定性文案），功能点仍可生成；
 *   · 任一候选**传输 / 锚点 / 残词**失败 ⇒ 向上抛 AiPolishFailure，由调用方整体标记 ai_failed，
 *     禁止静默显示为成功的无 AI 结果；
 *   · 本批**已熔断** ⇒ 不调用 LLM，返回空润色 + `circuitSkipped` 可观测说明，
 *     调用方按确定性文案继续生成（R59：未调用不伪造失败）。
 */
/**
 * 连续「AI 产出被校验门拒绝」达到该阈值 ⇒ 熔断：本批后续功能点不再调用 LLM。
 *
 * ⭐ R49 真机事故（OA，2026-11-20 17:04）：AI 产出与校验门存在**确定性冲突**
 *   （模型天然写句末句号、常用叙述字不在允许集），74 个功能点逐个白跑 LLM 且必定被拒
 *   ⇒ 前端长时间停在「生成中」。格式冲突已由 normalizeAiRefinement 消除，
 *   这里再给「语义越界 / 传输异常」加**任务级失败预算**，避免整批串行空转。
 *
 * ⚠ 熔断**不改变真失败的状态语义**（已调用且被拒的功能点仍是 ai_failed），
 *   只消除无效等待；未调用 LLM 的功能点不再被连坐标失败（R59）。
 *   ⚠ 阈值只数**连续失败**，任一功能点全部候选通过即清零 ⇒ 偶发抖动不会误熔断。
 */
export const AI_CIRCUIT_THRESHOLD = 3;

/**
 * ⭐ R67（2026-11-23 真机）：单功能点内**候选级分批并发**。
 *
 * 真机取证：AI 开启路径 74 点 × 平均 3+ 候选全部串行 `await` LLM，
 * 整批要约 26 分钟，前端长时间停在「生成中」（用户明确反馈的阻塞体验）。
 * LLM 调用是纯 IO，无状态依赖 ⇒ 分批并发可把整批压到分钟级。
 *
 * ⚠ 不改变任何判定语义：结果**按候选原顺序**逐条处理，
 *   `format` 仍只拒该条、`anchor/residual/transport` 仍整点 ai_failed、
 *   连续失败熔断仍按原顺序累计；只有「同一批内已发出的 LLM 调用」会多几次，
 *   `budget.calls` 按实际调用次数统计。
 */
export const AI_POLISH_CONCURRENCY = 4;

/**
 * ⭐ R70（2026-11-23 真机）：**功能点级**并发度。
 *
 * 候选级并发只解决「一个功能点内多个候选串行空等 LLM」，但 stage-case 主循环
 * 仍逐功能点 `await polishCandidates` ⇒ 74 点 × 单次 LLM 往返 ≈ 23 分钟，
 * 页面长期停在「生成中」（用户明确反馈的阻塞体验）。
 * 功能点之间无状态依赖（候选由确定性内核生成，产物按 inputIndex 排序），
 * 唯一共享的是任务级熔断预算（JS 单线程读写原子）⇒ 可分批并发。
 *
 * ⚠ 与候选级并发同口径：结果按原顺序消费 / 合并，
 *   唯一差异是「同一批内已发出的 LLM 调用」可能多几次，
 *   不改变 generated / ai_failed 的任何判定语义。
 *
 * ⚠ R70 全量回归（aiCircuit / aiPolishFalseRejection 的冻结断言）：
 *   并发在途上限**必须 ≤ 熔断阈值**。否则第一批就发出 4 次调用，
 *   而 `AI_CIRCUIT_THRESHOLD = 3` 要求「连续 3 次失败后不再调用 LLM」，
 *   在途的第 4 次会让「熔断限制调用次数」的契约失效（实测 4 > 3）。
 *   ⇒ 取阈值本身作为上限，既保住 3 倍并发收益，又让熔断语义逐字不变。
 */
export const AI_FEATURE_CONCURRENCY = AI_CIRCUIT_THRESHOLD;

/** 任务级 AI 润色预算（跨功能点共享，由 run 的一次调用创建） */
export interface AiPolishBudget {
  /** 本批实际 LLM 调用次数 */
  calls: number;
  /** 连续「产出被校验门拒绝 / 传输异常」次数（成功即清零） */
  consecutiveFailures: number;
  /** 是否已熔断 */
  open: boolean;
  /** 熔断原因（写进日志与 featureResults.reasons） */
  reason?: string;
}

export function createAiPolishBudget(): AiPolishBudget {
  return { calls: 0, consecutiveFailures: 0, open: false };
}

export async function polishCandidates(
  candidates: ScenarioCandidate[],
  ctx: ScenarioContext,
  evidence: FeatureEvidence | undefined,
  aiClient: CaseAIClient,
  budget?: AiPolishBudget,
): Promise<PolishOutcome> {
  const polished: PolishedMap = new Map();
  const formatRejections: AiFormatRejection[] = [];
  // ⭐ R59（2026-11-22 真机）：熔断只代表「本批不再调用 LLM」，**不代表本功能点调用失败**。
  //   旧实现在此抛 AiPolishFailure ⇒ 上层把后续 52 个根本没调 LLM 的功能点全部标 ai_failed
  //   （真机 74 点里 64 点失败、导出 sheets 27→4）。PRD §600 第 7 条约束的是
  //   「AI **调用失败** ⇒ ai_failed」，未调用不构成失败；把它标成失败属于伪造失败态。
  //   ⇒ 返回空润色 + 可观测说明，由调用方继续按确定性文案生成（reasons 明确写出熔断）。
  if (budget?.open) {
    return {
      polished,
      formatRejections,
      circuitSkipped: `AI 润色已熔断（${budget.reason ?? '连续失败达到阈值'}）：本功能点未调用 LLM，已使用确定性文案`,
    };
  }
  for (let offset = 0; offset < candidates.length; offset += AI_POLISH_CONCURRENCY) {
    const chunk = candidates.slice(offset, offset + AI_POLISH_CONCURRENCY);
    if (budget) budget.calls += chunk.length;
    const outcomes = await Promise.all(
      chunk.map((candidate) => refineScenarioTextWithOutcome(ctx, candidate, evidence, aiClient)),
    );
    // ⚠ 结果按原顺序消费，保证熔断 / 失败语义与串行实现逐字一致。
    for (let i = 0; i < chunk.length; i += 1) {
      const candidate = chunk[i];
      const outcome = outcomes[i];
      if (outcome.status === 'ok') {
        polished.set(candidate.scenarioId, outcome.text);
        // 一个候选通过 ⇒ 说明 AI 链路可用，连续失败清零（避免偶发抖动误熔断）。
        if (budget) budget.consecutiveFailures = 0;
        continue;
      }
      if (outcome.category === 'format') {
        // ⚠ 形态不合规：**只拒该条润色**（该候选回退确定性文案），不牵连整个功能点，
        //   也**不计入熔断**（R49 已由确定性归一化消除绝大多数形态冲突）。
        formatRejections.push({ scenarioId: candidate.scenarioId, detail: outcome.detail });
        continue;
      }
      // 语义越界 / 传输异常 ⇒ 累计连续失败并判定熔断，然后按既有口径抛出。
      if (budget) {
        budget.consecutiveFailures += 1;
        if (!budget.open && budget.consecutiveFailures >= AI_CIRCUIT_THRESHOLD) {
          budget.open = true;
          budget.reason = `连续 ${budget.consecutiveFailures} 次 AI 产出未通过校验或调用异常（末次类别=${outcome.category}）`;
        }
      }
      throw new AiPolishFailure(outcome.category, candidate.scenarioId, outcome.detail);
    }
  }
  return { polished, formatRejections };
}
