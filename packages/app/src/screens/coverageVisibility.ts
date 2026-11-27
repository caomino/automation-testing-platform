/**
 * @file coverageVisibility.ts
 * @description 把生成侧隐藏的五类覆盖决策（CaseFeatureResult.coverageDecisions + reasons）
 *   汇总成用户可审核的可见信息（2026-11-27 用户裁定「补齐五类决策可见性」）。
 *
 * ## 为什么需要它
 *   真机 OA 最新批次（batch_468eae52，74 功能点）里，`process` / `permission` 两类
 *   覆盖键为 0 —— 这是**按 PRD §4.7 / FR-08 的合法裁决**：金标准这两类 0 覆盖，
 *   故 `not_applicable`，理由已在 `featureResults[].reasons` 里逐类写明。
 *   但前端 `Case.tsx` 从未消费 `coverageDecisions` ⇒ 用户只看到「没覆盖」，
 *   看不到「为什么没覆盖」⇒ 误以为漏生成。
 *
 * ## 设计纪律
 *   - **零改生成逻辑、零改契约、零伪造场景**：只把后端已落库的决策呈现出来；
 *   - 文案只含维度标签 + 平台自己的分类词，**零系统名 / 页面名 / 控件名**（HARD RULE #0）；
 *   - 依据按「类别 + 结论 + 具体理由」聚合去重，避免 74 个功能点刷屏；
 *   - 批次合并口径与 `summarizeUncoveredFeatures` 同源：新→旧、每功能点只取最新、同代过滤。
 */
import type { CoverageCategory, CoverageDecision } from '@test-platform/contracts';

/** 五类维度的稳定展示顺序（与 PRD §4.7 一致，非系统指纹） */
export const COVERAGE_CATEGORIES: CoverageCategory[] = [
  'normal', 'boundary', 'exception', 'process', 'permission',
];

/** 单条功能点级生成结果里与覆盖决策相关的部分 */
export interface CoverageFeatureResult {
  featureId?: string;
  coverageDecisions?: Record<string, string>;
  reasons?: string[];
  status?: string;
}

export interface CoverageWithResults {
  batchId?: string;
  featureResults?: CoverageFeatureResult[];
}

/** 一类覆盖维度的汇总 */
export interface CoverageCategorySummary {
  category: CoverageCategory;
  /** 各结论的功能点数量 */
  counts: Record<CoverageDecision, number>;
  /** 非 covered 的具体依据（去重，形如「[process] 不适用（依据=gold_standard_zero）：…」） */
  basis: string[];
}

export interface CoverageDecisionSummary {
  /** 参与统计的功能点数 */
  featureCount: number;
  categories: CoverageCategorySummary[];
  /** 是否存在任何非 covered 决策（用于 UI 决定是否展示面板） */
  hasNonCovered: boolean;
}

const EMPTY_COUNTS: Record<CoverageDecision, number> = {
  covered: 0, not_applicable: 0, needs_review: 0,
};

const isDecision = (value: unknown): value is CoverageDecision =>
  value === 'covered' || value === 'not_applicable' || value === 'needs_review';

/**
 * 从 reasons 里取某一类别的具体依据。
 *
 * 后端固定格式：`[类别] 结论（依据=xxx）：原因`（见 stage-case 生成内核）。
 * 只用这个结构前缀归类，不做中文文案匹配（HARD RULE #0：文案不能当过滤器）。
 */
function basisForCategory(reasons: string[] | undefined, category: CoverageCategory): string[] {
  if (!Array.isArray(reasons)) return [];
  const prefix = `[${category}]`;
  return reasons
    .map((reason) => String(reason ?? '').trim())
    .filter((reason) => reason.startsWith(prefix))
    .filter((reason) => !/待确认|信息不足|证据不足$/.test(reason)); // 与 contracts 的通用占位拒绝同源
}

/**
 * 汇总最新批次里每类覆盖决策的分布与非 covered 依据。
 *
 * @param generations 批次记录（新→旧）
 * @param options.currentFeatureIds 当前代功能点 ID 集合（非空时过滤旧代）
 */
export function summarizeCoverageDecisions(
  generations: CoverageWithResults[],
  options?: { currentFeatureIds?: Set<string> },
): CoverageDecisionSummary {
  // 与 summarizeUncoveredFeatures 同源：每功能点只保留最新一次结果。
  const latestByFeature = new Map<string, CoverageFeatureResult>();
  for (const generation of generations ?? []) {
    const results = Array.isArray(generation?.featureResults) ? generation.featureResults : [];
    for (const result of results) {
      const featureId = String(result?.featureId ?? '').trim();
      if (!featureId || latestByFeature.has(featureId)) continue;
      latestByFeature.set(featureId, result);
    }
  }
  const currentIds = options?.currentFeatureIds;
  const useCurrent = !!currentIds && currentIds.size > 0;
  const results = [...latestByFeature.entries()]
    .filter(([featureId]) => !useCurrent || currentIds!.has(featureId))
    .map(([, result]) => result);

  const categories: CoverageCategorySummary[] = COVERAGE_CATEGORIES.map((category) => ({
    category,
    counts: { ...EMPTY_COUNTS },
    basis: [],
  }));
  const basisSets = new Map<CoverageCategory, Set<string>>();
  for (const category of COVERAGE_CATEGORIES) basisSets.set(category, new Set());

  for (const result of results) {
    const decisions = result?.coverageDecisions ?? {};
    for (const summary of categories) {
      const decision = decisions[summary.category];
      if (isDecision(decision)) summary.counts[decision] += 1;
      // 只收集非 covered 的依据 —— covered 的理由是「已覆盖哪些键」，不属「为什么没覆盖」。
      if (decision === 'not_applicable' || decision === 'needs_review') {
        const set = basisSets.get(summary.category)!;
        for (const reason of basisForCategory(result?.reasons, summary.category)) set.add(reason);
      }
    }
  }
  for (const summary of categories) summary.basis = [...basisSets.get(summary.category)!];

  return {
    featureCount: results.length,
    categories,
    hasNonCovered: categories.some((c) => c.counts.not_applicable > 0 || c.counts.needs_review > 0),
  };
}

/** 一类的展示文案（维度标签 + 结论计数，零系统指纹） */
export function formatCoverageCategoryLine(summary: CoverageCategorySummary): string {
  const parts = (['covered', 'not_applicable', 'needs_review'] as CoverageDecision[])
    .filter((decision) => summary.counts[decision] > 0)
    .map((decision) => `${decision} ${summary.counts[decision]}`);
  return `${summary.category}：${parts.join('，') || '无数据'}`;
}
