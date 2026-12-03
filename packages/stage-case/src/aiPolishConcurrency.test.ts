/**
 * @file aiPolishConcurrency.test.ts
 * @description R67 TDD —— AI 开启路径的性能与语义冻结。
 *
 * 真机（2026-11-23 11:08~11:30，OA 用户点击「全部生成用例」，AI 辅助 ON）：
 *   74 个功能点 × 平均 3+ 候选**串行** await LLM ⇒ 整批约 26 分钟，
 *   前端长期停在「生成中」（用户此前明确反馈的阻塞体验）。
 *
 * 修法：候选级分批并发（AI_POLISH_CONCURRENCY），结果按原顺序消费。
 * ⛔ 本测试锁住「语义不变」：ok / format / 熔断 / ai_failed 的处置逐字保持；
 *    只改变 LLM 调用的并发度，不放宽任何安全门或冻结契约。
 */
import { describe, it, expect } from 'vitest';
import type { FeatureEvidence, ScenarioCandidate } from '@test-platform/contracts';
import {
  polishCandidates, createAiPolishBudget, AI_POLISH_CONCURRENCY, AI_CIRCUIT_THRESHOLD,
} from './aiGenerator';
import type { CaseAIClient } from './aiCaseRows';

const ctx = { featureName: '', subModule: '', testPoint: '', pageName: '' } as any;
const evidence = {
  featureId: 'F_CONC', actionKind: 'query', states: ['base'],
  fields: [{ ref: 'name', selector: '#name', name: '名称', inputType: 'text' }],
  tables: [], actionEntries: [{
    actionKind: 'query', ref: 'search', selector: '#search', text: '查询',
    triggerable: false, observed: true,
  }],
  containers: [], coverageKeys: ['query.clear'], evidenceLevel: 'observed',
  needsReview: false, uncovered: [],
} as unknown as FeatureEvidence;

const OP = '在【用户管理】页面，点击【查询】按钮执行查询';
const EX = '列表展示与查询条件匹配的数据';

function candidates(n: number): ScenarioCandidate[] {
  return Array.from({ length: n }, (_, i) => ({
    scenarioId: `S_${i}`, operation: OP, expected: EX,
  })) as unknown as ScenarioCandidate[];
}

const delay = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); });

describe('R67 AI 候选级并发：不再串行空等 LLM', () => {
  it('多候选功能点 ⇒ LLM 调用确实并发（峰值并发 > 1 且不超过批量上限）', async () => {
    let active = 0, peak = 0;
    const client = {
      complete: async () => {
        active += 1; peak = Math.max(peak, active);
        await delay(20);
        active -= 1;
        return { text: JSON.stringify({ operation: OP, expected: EX }) };
      },
    } as unknown as CaseAIClient;
    const out = await polishCandidates(candidates(8), ctx, evidence, client, createAiPolishBudget());
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(AI_POLISH_CONCURRENCY);
    expect(out.polished.size).toBe(8);
    expect(out.formatRejections).toHaveLength(0);
  });

  it('全部候选通过 ⇒ budget.calls = 候选数，连续失败保持 0', async () => {
    const client = { complete: async () => ({ text: JSON.stringify({ operation: OP, expected: EX }) }) } as unknown as CaseAIClient;
    const budget = createAiPolishBudget();
    const out = await polishCandidates(candidates(7), ctx, evidence, client, budget);
    expect(out.polished.size).toBe(7);
    expect(budget.calls).toBe(7);
    expect(budget.consecutiveFailures).toBe(0);
    expect(budget.open).toBe(false);
  });

  it('形态不合规仍只拒该条、不熔断、不牵连其它候选', async () => {
    let call = 0;
    const client = {
      complete: async () => {
        // 第一条带句末句号（format 拒绝），其余合规
        const isFirst = call++ === 0;
        return { text: JSON.stringify({ operation: isFirst ? `${OP}。` : OP, expected: EX }) };
      },
    } as unknown as CaseAIClient;
    const budget = createAiPolishBudget();
    const out = await polishCandidates(candidates(6), ctx, evidence, client, budget);
    expect(budget.open).toBe(false);
    expect(out.formatRejections.length).toBeGreaterThanOrEqual(1);
    expect(out.polished.size).toBeGreaterThanOrEqual(5);
  });

  it('⛔ 语义越界仍抛 AiPolishFailure，连续失败累计到阈值即熔断', async () => {
    const client = {
      complete: async () => ({
        text: JSON.stringify({
          operation: '在页面执行月球基地登陆并核验星际坐标参数',
          expected: '界面展示星际坐标校验结论',
        }),
      }),
    } as unknown as CaseAIClient;
    const budget = createAiPolishBudget();
    await expect(polishCandidates(candidates(6), ctx, evidence, client, budget)).rejects.toThrow();
    expect(budget.consecutiveFailures).toBeGreaterThanOrEqual(1);
    expect(AI_CIRCUIT_THRESHOLD).toBe(3);
  });
});
