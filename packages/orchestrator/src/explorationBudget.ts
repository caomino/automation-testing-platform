/**
 * @file explorationBudget.ts
 * @description 二次探索总预算的唯一真源（2026-11-14 R11 真机取证修复）。
 *
 * ⛔ 判据与系统无关：只看「缺失功能点数 × 单功能点实测成本」，
 *    不含任何系统名、页面名、控件名或菜单文案（HARD RULE #0）。
 *
 * 真机证据：OA 已登录态逐功能点采证，`1/85 @5s` → `24/85 @915s`
 *    ⇒ 约 **38~40 秒/功能点**。旧系数 20s/点使 85 点只拿到 1820s 预算，
 *    约 46/85 就被 `withTimeout` 掐断；掐断后 `missing` 变小，下一轮预算
 *    又按 20s/点同步缩小 ⇒ 几何式收敛，需要 4 轮以上才能采完证据。
 *
 * 正解：把预算抬到「实测成本 + 余量」，并保留 1 小时硬上限防止无限等待。
 */
export const EXPLORATION_SETUP_MS = 120_000;

/**
 * 单点预算：按**真机实测上沿**留余量，不按历史平均值。
 *
 * 2026-11-16 ruoyi 真机逐点日志：63s / 78s / 68s（iframe 菜单落地 + 只读点击重试 +
 * 表格/弹窗采证），而旧值 45_000 只覆盖「OA 平均 38~40s/点」。
 * ⇒ `missing=63` 只给 2955000ms（49 分钟），实际约需 58 分钟 ⇒ 必然掐断在 ~58 点；
 *   掐断后 `missing` 变小、下一轮预算同步缩小 ⇒ 几何式收敛，又要多轮才能采完。
 * 取 120s/点：覆盖 2026-11-16 真机 16 分钟采 11 点（约 87s/点）的慢页面形态，
 * 63 点 128 分钟、134 点 270 分钟，均在 5 小时绝对上限与前端 6 小时超时内。
 * ⚠ 预算只是上限，采得快不会用满；宁可留时间余量，也不可硬掐采证过程。
 */
export const MEASURED_PER_FEATURE_MS = 120_000;

/**
 * 绝对上限：只用来防「无限等待」，**绝不能小于按点数算出的真实采集成本**。
 *
 * ⚠ 2026-11-15 真机事故：旧值固定 60 分钟，而 ruoyi 换代后 `missing=134`
 *   按 45s/点需要 `134×45s+120s = 6150s ≈ 103 分钟` ⇒ 预算被 cap 成 60 分钟
 *   ⇒ 只采到 76/134 点就熔断，58 个点直接 `evidence_missing`，批次变成
 *   `generated 78 / evidence_missing 60 / needs_review 4`。
 *   ⛔ 固定 1 小时上限与「按点数自适应」自相矛盾：点数越大越必然掐断，
 *      而掐断后 missing 变小又让下一轮预算同步缩小 ⇒ 几何式收敛（旧坑复现）。
 *
 * 正解：绝对上限抬到 5 小时（覆盖按 120s/点估算的 134 点全量 270 分钟），
 * 真正的兜底是**逐点超时 + `isCancelled` 提前停止逐点循环**，而不是用总预算硬掐采证过程。
 */
export const EXPLORATION_BUDGET_CAP_MS = 5 * 60 * 60 * 1000;

/** 下限：即使只缺 1 个功能点也要给足浏览器启动 / 入口导航 / 登录态检测的时间。 */
export const EXPLORATION_BUDGET_FLOOR_MS = 120_000;

/**
 * 按缺失功能点数自适应给预算。
 *
 * @param missing 本轮缺证据的功能点数
 * @param perFeatureMs 单功能点预算（默认真机实测值，便于测试注入）
 */
export function adaptiveExplorationBudgetMs(
  missing: number,
  perFeatureMs: number = MEASURED_PER_FEATURE_MS,
): number {
  const count = Number.isFinite(missing) && missing > 0 ? Math.floor(missing) : 0;
  const adaptive = Math.max(
    EXPLORATION_BUDGET_FLOOR_MS,
    count * perFeatureMs + EXPLORATION_SETUP_MS,
  );
  return Math.min(adaptive, EXPLORATION_BUDGET_CAP_MS);
}

/**
 * 解析最终预算：调用方显式覆盖优先（用于脚本 / 验收注入），
 * 未传或非法值回落到自适应预算。
 */
export function resolveExplorationBudgetMs(
  missing: number,
  override: unknown,
): number {
  const n = Number(override);
  if (override !== undefined && override !== null && override !== '' && Number.isFinite(n) && n > 0) {
    return n;
  }
  return adaptiveExplorationBudgetMs(missing);
}
