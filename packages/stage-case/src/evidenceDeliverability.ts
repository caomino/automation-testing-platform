/**
 * @file evidenceDeliverability.ts
 * @description 「已有证据是否值得复用」的可交付性判定（单一真源）。
 *
 * ## 为什么需要它
 *   `gateFeatureEvidence` 判的是**证据身份**（featureId / 系统 / 版本 / 动作入口是否对得上），
 *   只要 fields / actionEntries / tables / structuredDesign 任一非空就视为 `consistent`。
 *   但生成侧 `generateActionScenarios` + `partitionCandidates` 判的是**证据能否产出至少一条
 *   可交付候选**（实测覆盖键 / observed 动作入口 / 具名字段 / 表格列等结构事实）。
 *   两套口径不相等 ⇒ 存在一类「有壳无实」的证据：gate 说可复用，生成侧却一条用例都产不出，
 *   于是该证据永远不会被重新采集，功能点永久停在 needs_review。
 *
 *   ⭐ 2026-11-15 真机取证（ruoyi，batch_bf7a4619…）：30 条未产出用例的功能点里
 *     30/30 `coverageKeys=[]`、30/30 `coverageManifest.observedKeys` 为空、
 *     30/30 `actionEntries[0].observed=false`；其中 19 条的 `tables[0].columns` 是
 *     **入口首页的公告文本** —— 菜单未落地时采到的串页脏证据，pageUrl 却写成功能页。
 *     A 路线修好 iframe 菜单落地后，同一轮真机有 15 条经二次探索重采转为 generated、0 条回归
 *     ⇒ 正解是让这批旧脏证据进入二次探索，而不是放宽任何证据门或伪造覆盖键。
 *
 * ## 纪律
 *   - 本函数**直接复用生成侧的两个函数**，不另写一套阈值 ⇒ 判据同源，可证等价。
 *   - 离线预演（真库 117 条证据 × 真机批次状态）：误杀 0 / 漏判 0 / 同源 missing=30。
 *   - 这是**收紧**（更多功能点被判需重采），不是放宽；不写 `gate.reasons`（verify 精确断言）。
 *   - 判据只依赖**数据结构**，零系统名、零中文控件清单（HARD RULE #0）。
 *   - `ctx` 只参与文案渲染，不参与 `needsReview` 级别判定；缺省空上下文已由预演验证等价。
 */
import type { FeatureEvidence, FeatureProfile } from '@test-platform/contracts';
import { generateActionScenarios, type ActionScenarioContext } from './actionScenarioEngine';
import { partitionCandidates } from './deliveryPolicy';

const NEUTRAL_CONTEXT: ActionScenarioContext = {
  featureName: '',
  subModule: '',
  testPoint: '',
};

/**
 * 该证据在生成内核里是否至少能产出一条可交付（非 needs_review）候选。
 *
 * @returns false ⇒ 证据虽存在但无实测覆盖，应由编排层纳入二次探索重新采集。
 */
export function hasDeliverableCandidates(
  profile: FeatureProfile,
  evidence: FeatureEvidence | undefined,
  ctx: ActionScenarioContext = NEUTRAL_CONTEXT,
): boolean {
  if (!evidence) return false;
  try {
    const candidates = generateActionScenarios(profile, evidence, ctx);
    return partitionCandidates(candidates).deliverable.length > 0;
  } catch {
    // 生成内核异常时保守判为「需重采」，绝不把异常证据当可复用证据。
    return false;
  }
}
