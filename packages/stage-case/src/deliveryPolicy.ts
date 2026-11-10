/**
 * @file deliveryPolicy.ts
 * @description 产物交付策略（批7 · T7-01）：生成侧状态 → 产物行的**无损映射**。
 *
 * ## 为什么需要这个模块（真实事故）
 *   实库 `case_tables` 1677 行 **100%** 是 `needsReview=false`，
 *   而同一批次的生成侧 `case_generation_results` 里 **81.7%** 的功能点是 `evidence_missing`、
 *   **11.2%** 是 `needs_review` —— 产物侧**看不到任何降级信号**，用户以为「全部生成成功」。
 *   根因：生成侧候选中 `needs_review` 的那部分在交付前被**直接丢弃**，
 *   于是 `CaseRow` 上早已存在的 `needsReview` / `reviewReason` 两个字段**从未被使用**。
 *
 * ## 两条承载通道（语义严格区分，不可混用）
 *   - **行级**（`CaseRow.needsReview` / `CaseRow.reviewReason`）：
 *     语义 = 「**这一行存在，但证据不足**」。
 *     ⇒ 只在该功能点**已有可交付内容**时启用：证据不足的覆盖点也**作为行交付**并打上待复核标记。
 *   - **功能点级**（`CaseFeatureResult.status` / `reasons`）：
 *     语义 = 「**这个功能点一条用例都没有**」。
 *     ⇒ 行级**无法表达**（根本没有行），只能落在功能点级；
 *       并且必须让用户在产物输出里看得见（质量门问题，见 `buildUncoveredFeatureIssues`）。
 *
 * ## 为什么「全待复核」的功能点不产出行
 *   契约（`CaseFeatureResult` 是冻结的判别联合）规定：
 *   `status='generated'` ⟺ `generatedCaseGroup=true` ⟺ **该功能点有用例组**。
 *   若一个功能点的全部候选都证据不足，却交付出行，状态就必须谎报为 `generated`，
 *   于是「这个功能点一条用例都没有」这条**功能点级事实**反而被掩盖 ——
 *   与本批目标（让降级可见）正好相反。
 *   ⇒ 全待复核 ⇒ **0 行** + 功能点级 `needs_review`；宁可少覆盖，不可产出假内容。
 *
 * ⚠ 判据只依赖**数据结构**（候选的证据级别 / 状态），零系统指纹（HARD RULE #0）。
 */
import type { CaseFeatureResult, QualityGateIssue, ScenarioCandidate } from '@test-platform/contracts';

/** 候选按「证据是否充分」二分 */
export interface CandidatePartition {
  /** 可交付：证据充分（实测 `observed` 或结构推导 `derived`） */
  deliverable: ScenarioCandidate[];
  /** 待复核：证据不足（`needs_review`），行级语义为「这一行存在但证据不足」 */
  pending: ScenarioCandidate[];
}

/**
 * 把候选按证据级别二分。
 *
 * ⚠ 判据用 `needsReview` 标记（= `evidenceLevel === 'needs_review'`），
 *   与生成侧 `generateActionScenarios` 的派生口径完全一致（单一真源）。
 */
export function partitionCandidates(candidates: ScenarioCandidate[]): CandidatePartition {
  const deliverable: ScenarioCandidate[] = [];
  const pending: ScenarioCandidate[] = [];
  for (const candidate of candidates) {
    if (candidate.needsReview) pending.push(candidate);
    else deliverable.push(candidate);
  }
  return { deliverable, pending };
}

/**
 * 重新连续编号（`Step1`…`StepN`）。
 *
 * ⚠ 为什么必须重编号：生成侧按**极性**给全部候选连续编号（批5 T5-04：反向 · 异常永不打头），
 *   交付时若剔除了部分候选（原实现的「丢弃待复核候选」），
 *   剩余行的 Step 就会出现**空洞**（如 Step1 / Step3）——
 *   既违反 `strongValidate` 的「Step 连续」阻断规则，也让产物看起来像坏了。
 *   ⇒ 交付前按**交付顺序**重新连续编号。
 *
 * ⚠ 编号文本沿用金标准形态：`Step` + 纯数字、**无空格**（批1 T1-01）。
 */
export function renumberSteps(candidates: ScenarioCandidate[]): ScenarioCandidate[] {
  return candidates.map((candidate, index) => ({ ...candidate, step: `Step${index + 1}` }));
}

/**
 * 功能点级「未产出用例」的质量门问题（**产物侧可见痕迹**）。
 *
 * ⚠ 只覆盖 `generatedCaseGroup === false` 的功能点 ——
 *   `skipped_existing` 表示用例组早已存在（普通选中生成跳过），**不是**「没产出」。
 * ⚠ 文案只含**功能点标识 + 状态 + 原因**，零系统名 / 页面名 / 控件名（HARD RULE #0）。
 * ⚠ `blocking: true` —— 「这个功能点没有用例」是**必须让人看见**的事实，
 *   不是提示性建议。
 *
 * @param results 本批功能点级生成结果
 */
export function buildUncoveredFeatureIssues(results: CaseFeatureResult[]): QualityGateIssue[] {
  const issues: QualityGateIssue[] = [];
  for (const result of results) {
    if (result.generatedCaseGroup) continue;
    if (result.status === 'skipped_existing') continue;
    const reasons = result.reasons.join('；');
    issues.push({
      caseRowId: result.featureId,
      type: '缺证据',
      message: `功能点 ${result.featureId} 未产出用例（${result.status}）${reasons ? `：${reasons}` : ''}`,
      blocking: true,
    });
  }
  return issues;
}
