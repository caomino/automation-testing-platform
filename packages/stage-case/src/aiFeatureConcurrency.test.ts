/**
 * @file aiFeatureConcurrency.test.ts
 * @description R70 TDD —— 功能点级并发（2026-11-23 真机 AI ON 全量 74 点约 23 分钟，
 *   页面长期停在「生成中」）。候选级并发只解决「单点内多候选串行空等」，
 *   主循环仍逐点 await ⇒ 必须把**功能点级**也并发化。
 *
 * 冻结三条不变量：
 *   ① AI 路径峰值并发 > 1 且整批耗时显著低于逐点串行；
 *   ② 产物顺序（featureResults / caseNo / step）与串行逐字一致 —— 按原 idx 收集再写回；
 *   ③ 无 AI 路径行为不变（仍是同一批确定性用例，结构字段逐字一致）。
 */
import { describe, it, expect, vi } from 'vitest';
import type { CaseInput, FeatureEvidence } from '@test-platform/contracts';
import { run } from './index';
import { AI_FEATURE_CONCURRENCY } from './aiGenerator';
import type { CaseAIClient } from './aiCaseRows';

const meta = {
  systemName: 'SYS', testPointId: '', testPoint: '', testers: '', clientStaff: '',
  developerStaff: '', firstTestDate: '', regressionDate: '', conclusionRule: '',
  precondition: '已登录',
};

/** 最小证据：有字段 + 表格列 + 入口，足以产出确定性候选，不触发 evidence_missing。 */
function evidence(featureId: string): FeatureEvidence {
  return {
    featureId, actionKind: 'list', states: ['base'],
    fields: [{ ref: '#f', selector: '#f', name: '项目名称' }],
    tables: [{ ref: '#t', selector: '#t', columns: ['序号', '项目名称', '操作'], rowCount: 2 }],
    actionEntries: [{ actionKind: 'list', ref: 'a.btn', selector: 'a.btn', text: '列表', triggerable: false, observed: true }],
    containers: [], coverageKeys: ['list.display', 'list.headers'],
    evidenceLevel: 'observed', needsReview: false, uncovered: [],
    coverageManifest: {
      actionKind: 'list', requiredKeys: ['list.display', 'list.headers'],
      observedKeys: ['list.display', 'list.headers'], needsReviewKeys: [], missingKeys: [],
    },
  } as unknown as FeatureEvidence;
}

const IDS = Array.from({ length: 12 }, (_, i) => `F_CONC_${String(i + 1).padStart(2, '0')}`);

function makeInput(ai: boolean): CaseInput {
  return {
    featureTable: [IDS.map((id, i) => [
      String(i + 1), '功能性测试', '1.0.0', 'SYS', '模块', '子模块',
      '页面-列表', '列表', id,
    ])],
    scope: 'all',
    metaConfig: meta,
    featureProfiles: IDS.map((id) => ({ featureId: id, testPoint: '列表', actionKind: 'list' })),
    featureEvidence: Object.fromEntries(IDS.map((id) => [id, evidence(id)])),
    ...(ai ? { aiConfig: { enabled: true, configId: 'cfg-conc' } } : {}),
  } as unknown as CaseInput;
}

function echoClient(onCall?: () => void): CaseAIClient {
  return {
    complete: vi.fn(async (req: { prompt: string }) => {
      onCall?.();
      const operation = req.prompt.match(/现有操作步骤：\n([\s\S]*?)\n现有预期结果：/)?.[1] ?? '';
      const expected = req.prompt.match(/现有预期结果：\n([\s\S]*?)\n允许证据：/)?.[1] ?? '';
      // 固定延迟模拟一次 LLM 往返：串行 12 点 ≈ 12×D，功能点级并发 4 ≈ 3×D。
      await new Promise((resolve) => setTimeout(resolve, 60));
      return { text: JSON.stringify({ operation, expected }) };
    }),
  } as unknown as CaseAIClient;
}

/** 取产物中与顺序相关的结构字段（AI 只改文案，结构字段必须与确定性一致）。 */
function shape(out: Awaited<ReturnType<typeof run>>) {
  return {
    featureIds: (out.featureResults ?? []).map((r) => r.featureId),
    statuses: (out.featureResults ?? []).map((r) => r.status),
    rows: (out.caseWorkbook ?? []).flat().map((sheet: any) =>
      (sheet.rows ?? []).map((row: any) => [row.caseNo, row.step, row.operation, row.expected]),
    ),
  };
}

describe('R70 功能点级并发：消除 AI ON「一直是生成中」', () => {
  it('导出并发度常量且 > 1', () => {
    expect(AI_FEATURE_CONCURRENCY).toBeGreaterThan(1);
  });

  it('AI 路径整批耗时显著低于逐点串行（12 点 / 60ms 往返）', async () => {
    const client = echoClient();
    const t0 = Date.now();
    const out = await run(makeInput(true), { aiClient: client });
    const elapsed = Date.now() - t0;
    const calls = (client.complete as any).mock.calls.length;
    // 逐点串行的下界 = 每次 LLM 往返 60ms × 实际调用次数；并发必须显著低于它。
    // ⚠ 不用固定 600ms：全量套件并发跑时机器负载会抬高墙上时间，
    //   固定阈值会把「并发仍生效」误判成回归（真机曾出现 875ms）。
    //   动态基线仍会在并发退化成逐点串行时失败，且保留 30% 严格余量。
    expect(calls).toBeGreaterThan(IDS.length);
    expect(elapsed).toBeLessThan(calls * 60 * 0.7);
    expect((out.featureResults ?? []).every((r) => r.status === 'generated')).toBe(true);
  });

  it('⛔ 并发不得改变产物顺序与结构：与无 AI 确定性路径逐字一致', async () => {
    const aiOut = await run(makeInput(true), { aiClient: echoClient() });
    const plainOut = await run(makeInput(false));
    const a = shape(aiOut);
    const p = shape(plainOut);
    expect(a.featureIds).toEqual(IDS);
    expect(a.featureIds).toEqual(p.featureIds);
    expect(a.statuses).toEqual(p.statuses);
    // echoClient 原样回显候选 ⇒ 文案两列也必须与确定性产物一致。
    expect(a.rows).toEqual(p.rows);
  });

  it('⛔ 并发不得把 AI 失败静默降级：语义越界仍整点 ai_failed', async () => {
    const leak = {
      complete: vi.fn(async () => ({
        text: JSON.stringify({ operation: '在【月球基地】核验星际坐标', expected: '登陆成功' }),
      })),
    } as unknown as CaseAIClient;
    const out = await run(makeInput(true), { aiClient: leak });
    const statuses = (out.featureResults ?? []).map((r) => r.status);
    expect(statuses.some((s) => s === 'ai_failed')).toBe(true);
  });
});
