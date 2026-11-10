/**
 * @file uncoveredFeatures.ts
 * @description 功能点级「未产出用例」的可见提示（批7 · T7-02，纯函数，可离线单测）。
 *
 * ## 为什么需要这个模块
 *   真实事故：功能点表 10 条，实际有用例的只有 6 条 —— 另外 **4 个功能点一条用例都没有**，
 *   而用例表内**没有任何「此处应有却为空」的痕迹**（失败原因只存在于生成侧明细表）。
 *   ⇒ 用户看到的是「6 个用例分组，一切正常」，**根本不知道有 4 个功能点被漏掉**。
 *
 * ## 数据来源（不需要改 contracts）
 *   后端 `GET /api/store/projects/:id/case-generation` 已经把**功能点级明细**
 *   （`featureResults`）挂到每个批次记录上返回（`case_generation_results` 表 ⇒ 明细不丢）。
 *   ⇒ 前端直接读批次记录上的 `featureResults` 即可，**无需改动冻结契约**。
 *
 * ## 语义
 *   `generated` / `skipped_existing` = 该功能点**有用例组**（skipped_existing 是「已存在，跳过」）。
 *   其余状态（`evidence_missing` / `needs_review` / `ai_failed` / …）= **一条用例都没有**。
 *
 * ⛔ 文案只含**状态标签 + 平台自己的原因前缀**，零系统名 / 页面名 / 控件名（HARD RULE #0）。
 */
import type { CaseGenerationContext } from '@test-platform/contracts';
import { aggregateBlockingReasons } from './blockingSummary';

/** 单条功能点级生成结果（`case_generation_results` 明细的形状） */
export interface FeatureLevelResult {
  featureId?: string;
  status?: string;
  reasons?: string[];
  generatedCaseGroup?: boolean;
}

/**
 * 批次记录 + 功能点级明细（**最小结构**：汇总只需要这两个字段）。
 *
 * ⚠ `CaseGenerationContext` 是**冻结契约**，本身**不含** `featureResults`
 *   （明细存独立表 `case_generation_results`，由后端接口挂到批次记录上返回）。
 *   ⇒ 汇总函数只依赖这里的最小结构，**不改冻结契约**。
 */
export interface GenerationWithResults {
  batchId?: string;
  featureResults?: FeatureLevelResult[];
}

/**
 * 完整批次记录（应用层状态用）：冻结契约 + 应用层补的**可选**明细槽位。
 */
export type GenerationRecord = CaseGenerationContext & {
  featureResults?: FeatureLevelResult[];
};

/** 「未产出用例」的摘要 */
export interface UncoveredSummary {
  /** 未产出用例的功能点数量 */
  count: number;
  /** 按状态分组的计数（按条数降序） */
  byStatus: Array<{ status: string; count: number }>;
  /** 原因摘要（形如「原因标题（N）」，按条数降序） */
  reasonSummary: string[];
  /** 逐条明细（功能点标识 + 状态 + 原因） */
  items: string[];
}

/** 「该功能点有用例组」的状态集合 */
const STATUS_WITH_GROUP = new Set(['generated', 'skipped_existing']);

/** 空摘要 */
const EMPTY: UncoveredSummary = { count: 0, byStatus: [], reasonSummary: [], items: [] };

/**
 * 汇总「未产出用例」的功能点。
 *
 * ## 批次如何合并
 *   批次记录按**新 → 旧**排列 ⇒ 同一功能点只保留**最新一次**结果
 *   （早期批次说 `evidence_missing`、新批次说 `generated` 时，以新的为准）。
 *   ⇒ 「选中模块生成」这类局部批次不会让统计失真。
 *
 * ## 同代过滤
 *   `currentFeatureIds` 非空时，只统计**当前功能点表**里的功能点 ——
 *   功能点表换代后，旧代明细不得再出现在提示里（零系统指纹的 ID 集合比对）。
 *
 * @param generations 批次记录（新 → 旧）
 * @param options.currentFeatureIds 当前功能点 ID 集合（可选；空则不过滤）
 */
export function summarizeUncoveredFeatures(
  generations: GenerationWithResults[],
  options?: { currentFeatureIds?: Set<string> },
): UncoveredSummary {
  const latestByFeature = new Map<string, FeatureLevelResult>();
  for (const generation of generations ?? []) {
    const results = Array.isArray(generation?.featureResults) ? generation.featureResults : [];
    for (const result of results) {
      const featureId = String(result?.featureId ?? '').trim();
      if (!featureId) continue;
      if (latestByFeature.has(featureId)) continue;
      latestByFeature.set(featureId, result);
    }
  }

  const currentIds = options?.currentFeatureIds;
  const useCurrent = !!currentIds && currentIds.size > 0;
  const uncovered: FeatureLevelResult[] = [];
  for (const [featureId, result] of latestByFeature) {
    if (useCurrent && !currentIds!.has(featureId)) continue;
    const status = String(result.status ?? '').trim();
    if (!status || STATUS_WITH_GROUP.has(status)) continue;
    uncovered.push(result);
  }
  if (uncovered.length === 0) return EMPTY;

  const statusCount = new Map<string, number>();
  const reasonMessages: string[] = [];
  const items: string[] = [];
  for (const result of uncovered) {
    const status = String(result.status).trim();
    statusCount.set(status, (statusCount.get(status) ?? 0) + 1);
    const reasons = Array.isArray(result.reasons) ? result.reasons.filter((item) => String(item ?? '').trim()) : [];
    for (const reason of reasons) reasonMessages.push(reason);
    const featureId = String(result.featureId ?? '').trim();
    items.push(`${featureId} ${status}${reasons.length ? `｜${reasons.join('；')}` : ''}`);
  }

  const byStatus = Array.from(statusCount.entries())
    .map(([status, count]) => ({ status, count }))
    .sort((a, b) => b.count - a.count || a.status.localeCompare(b.status));

  // ⚠ 原因归类复用 `blockingSummary`（单一真源）—— 同一批原因在两处用同一套分类规则。
  const groups = aggregateBlockingReasons(reasonMessages);
  const reasonSummary = groups.map((group) => `${group.title}（${group.count}）`);

  return { count: uncovered.length, byStatus, reasonSummary, items };
}

/**
 * 首屏提示文案：一行说清「多少个功能点没产出用例」。
 *
 * ⛔ 不含任何系统名 / 功能点名 / 页面名（HARD RULE #0）。
 */
export function summarizeUncoveredText(summary: UncoveredSummary): string {
  if (summary.count === 0) return '';
  const statusPart = summary.byStatus.map((item) => `${item.status} ${item.count}`).join('，');
  return `有 ${summary.count} 个功能点未产出用例（${statusPart}）`;
}
