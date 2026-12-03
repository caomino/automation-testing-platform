/**
 * @file explorationBudget.test.ts
 * @description 二次探索总预算（2026-11-14 R11 真机取证修复）。
 *
 * 事故：OA 已登录态下逐功能点采证，实测每个功能点 **38~40 秒**（日志
 *   `1/85 @5s` → `24/85 @915s`），而生产端 `perFeatureBudgetMs = 20_000`
 *   只给 `85 × 20s + 120s = 1820s` ⇒ 约 46/85 就被 `withTimeout` 掐断。
 *   更糟的是：掐断后证据只落库一部分，`missing` 变小 ⇒ 下一轮预算也按
 *   20s/点缩小 ⇒ 几何式收敛，要跑 4 轮以上才能采完，用户看到的是
 *   「一直点全部生成、一直不出当前代用例」。
 *
 * 正解：预算按**实测单功能点成本 + 余量**给，且保留 1 小时硬上限与外部覆盖。
 *   ⛔ 判据与系统无关：只看「缺失功能点数 × 单功能点成本」，零系统名/页面名。
 */
import { describe, expect, it } from 'vitest';
import {
  EXPLORATION_SETUP_MS,
  EXPLORATION_BUDGET_CAP_MS,
  MEASURED_PER_FEATURE_MS,
  adaptiveExplorationBudgetMs,
  resolveExplorationBudgetMs,
} from './explorationBudget';

describe('adaptiveExplorationBudgetMs — 按实测采证成本给足预算', () => {
  it('单功能点预算必须覆盖真机实测的 40 秒成本', () => {
    expect(MEASURED_PER_FEATURE_MS).toBeGreaterThanOrEqual(40_000);
  });

  it('85 个缺失功能点的预算足够跑完全部（按 38s/点估算也要够）', () => {
    const budget = adaptiveExplorationBudgetMs(85);
    expect(budget).toBeGreaterThanOrEqual(85 * 38_000 + EXPLORATION_SETUP_MS);
  });

  it('0 个缺失功能点仍保留启动/导航的固定预算，且不低于下限', () => {
    expect(adaptiveExplorationBudgetMs(0)).toBeGreaterThanOrEqual(120_000);
  });

  it('极端规模仍受绝对上限约束，不会无限等待', () => {
    expect(adaptiveExplorationBudgetMs(10_000)).toBe(EXPLORATION_BUDGET_CAP_MS);
    // 绝对上限必须足够大，不能把常见全量规模掐断（2026-11-15 / 11-16 真机事故）。
    expect(EXPLORATION_BUDGET_CAP_MS).toBeGreaterThanOrEqual(5 * 60 * 60 * 1000);
  });

  it('39 个剩余功能点（第二轮）预算足够一轮采完', () => {
    expect(adaptiveExplorationBudgetMs(39)).toBeGreaterThanOrEqual(39 * 38_000 + EXPLORATION_SETUP_MS);
  });

  it('134 个功能点（真机全量首次采集）预算必须够一轮采完，不得被固定上限掐断', () => {
    // 2026-11-15 真机事故：ruoyi 换代后 142 点、missing=134，预算被 1 小时 cap 掐到
    // 3600000ms ⇒ 只采到 76/134 点就熔断 ⇒ 58 个功能点直接 evidence_missing，
    // 批次变成 generated 78 / evidence_missing 60 / needs_review 4。
    // ⛔ 固定 1 小时上限与「按点数自适应」自相矛盾：点数越大越必然掐断。
    expect(adaptiveExplorationBudgetMs(134)).toBeGreaterThanOrEqual(134 * 38_000 + EXPLORATION_SETUP_MS);
  });

  it('63 个功能点按真机实测 100s/点的慢页面成本也必须一轮采完', () => {
    // 2026-11-16 真机：`missing=63` 预算 2955000ms（45s/点），而逐点日志实测
    // 63s / 78s / 68s，后续更慢（16 分钟仅 11 点 ≈ 87s/点）⇒ 49 分钟必然掐断在 ~34 点，
    // 掐断后 missing 变小、下一轮预算同步缩小 ⇒ 几何式收敛、又要多轮。
    // 正解：单功能点预算按**实测上沿**留余量，而不是按历史平均值。
    expect(adaptiveExplorationBudgetMs(63)).toBeGreaterThanOrEqual(63 * 100_000 + EXPLORATION_SETUP_MS);
  });

  it('134 点全量按 120s/点估算也不得被 5 小时上限掐断', () => {
    expect(adaptiveExplorationBudgetMs(134)).toBeGreaterThanOrEqual(134 * 120_000 + EXPLORATION_SETUP_MS);
  });
});

describe('resolveExplorationBudgetMs — 外部覆盖优先', () => {
  it('显式传入 caseExplorationBudgetMs 时以它为准', () => {
    expect(resolveExplorationBudgetMs(85, 900_000)).toBe(900_000);
  });

  it('未显式传入或传 0 / 非法值时使用自适应预算', () => {
    expect(resolveExplorationBudgetMs(85, undefined)).toBe(adaptiveExplorationBudgetMs(85));
    expect(resolveExplorationBudgetMs(85, 0)).toBe(adaptiveExplorationBudgetMs(85));
    expect(resolveExplorationBudgetMs(85, 'abc')).toBe(adaptiveExplorationBudgetMs(85));
  });
});
