/**
 * @file aiShapeRecovery.test.ts
 * @description R84 TDD：AI 输出**结构漂移**的一次格式纠错重问。
 *
 * 真机 batch_9710381a… 唯一 ai_failed 根因：AI 返回
 *   `{"step":"在【待办任务】页面…","expected":"列表正常展示…"}`
 * 而不是 `{"operation":…,"expected":…}` ⇒ strict schema 解析失败 ⇒ 整功能点 ai_failed，
 * 页面出现「1 个功能点未生成用例 / 阻塞问题 / 原因摘要」。
 *
 * ✅ 正解不是放宽安全门、不是静默降级、不是把失败伪装成 AI 成功，而是
 *    **让 AI 自己纠错一次**：真实第二次调用，第二次输出仍要过完整三关；
 *    二次仍失败 ⇒ 沿用 `transport/parse` 可见失败（PRD §16 第 7 条不变）。
 * ⚠ 只对「可解析成 JSON 对象」的形状漂移重问；纯文本 / 服务异常不重问，
 *    每个候选最多 2 次 LLM 调用（不破坏 AI_CIRCUIT_THRESHOLD 冻结契约）。
 */
import { describe, it, expect, vi } from 'vitest';
import type { CaseInput, FeatureEvidence } from '@test-platform/contracts';
import { refineScenarioTextWithOutcome, type CaseAIClient } from './aiCaseRows';
import { run } from './index';

const ctx = { subModule: '子模块', featureName: '页面', testPoint: '列表', precondition: '已登录' } as any;
const candidate = {
  operation: '在【页面】页面，查看列表区域显示的【名称】列内容',
  expected: '列表区域展示序号、名称、更新时间等字段信息',
};
const SHAPE_DRIFT = JSON.stringify({ step: candidate.operation, expected: candidate.expected });
const VALID = JSON.stringify(candidate);

const evidence: FeatureEvidence = {
  featureId: 'MOD_SUB_PAGE_01', actionKind: 'list', states: ['base'],
  fields: [{ ref: '#f', selector: '#f', name: '名称', inputType: 'text' }],
  tables: [{ ref: '#t', selector: '#t', columns: ['序号', '名称', '更新时间'], rowCount: 2 }],
  actionEntries: [{ actionKind: 'list', ref: 'a', selector: 'a', text: '列表', triggerable: false, observed: true }],
  containers: [], coverageKeys: ['list.display'],
  evidenceLevel: 'observed', needsReview: false, uncovered: [],
} as unknown as FeatureEvidence;

const clientReturning = (...texts: string[]): CaseAIClient => {
  let i = 0;
  return {
    complete: vi.fn(async () => ({ text: texts[Math.min(i++, texts.length - 1)] })),
  } as unknown as CaseAIClient;
};

describe('R84 AI 输出结构漂移：一次纠错重问（真实第二次调用）', () => {
  it('第一次键名漂移、第二次合法 ⇒ ok，且第二次 prompt 明确约束键名', async () => {
    const client = clientReturning(SHAPE_DRIFT, VALID);
    const out = await refineScenarioTextWithOutcome(ctx, candidate, evidence, client);
    expect(out.status).toBe('ok');
    if (out.status === 'ok') expect(out.text).toEqual(candidate);
    expect((client.complete as any).mock.calls.length).toBe(2);
    const secondPrompt = String((client.complete as any).mock.calls[1][0].prompt);
    expect(secondPrompt).toContain('键名只能是 operation');
    expect(secondPrompt).toContain('不要输出多余字段');
  });

  it('第二次仍漂移 ⇒ transport/parse 可见失败，绝不伪装成 AI 成功', async () => {
    const client = clientReturning(SHAPE_DRIFT, SHAPE_DRIFT);
    const out = await refineScenarioTextWithOutcome(ctx, candidate, evidence, client);
    expect(out.status).toBe('rejected');
    if (out.status === 'rejected') {
      expect(out.category).toBe('transport');
      expect(out.cause).toBe('parse');
    }
    expect((client.complete as any).mock.calls.length).toBe(2);
  });

  it('纯文本 / 服务异常不是结构漂移 ⇒ 不重问（LLM 调用次数冻结契约）', async () => {
    const client = clientReturning('upstream error: insufficient balance');
    const out = await refineScenarioTextWithOutcome(ctx, candidate, evidence, client);
    expect(out.status).toBe('rejected');
    expect((client.complete as any).mock.calls.length).toBe(1);
  });

  it('重问后的输出仍须过内容完整性闸（业务数据仍被拦成 format）', async () => {
    const dirty = JSON.stringify({
      operation: candidate.operation,
      expected: `${candidate.expected}，数据行展示 13709158328`,
    });
    const client = clientReturning(SHAPE_DRIFT, dirty);
    const out = await refineScenarioTextWithOutcome(ctx, candidate, evidence, client);
    expect(out.status).toBe('rejected');
    if (out.status === 'rejected') expect(out.category).toBe('format');
  });

  it('端到端 run：结构漂移不再造成 ai_failed / 页面失败提示', async () => {
    const meta = {
      systemName: 'SYS', testPointId: '', testPoint: '', testers: '', clientStaff: '',
      developerStaff: '', firstTestDate: '', regressionDate: '', conclusionRule: '',
      precondition: '已登录',
    };
    const input = {
      featureTable: [[['1', '功能性测试', '1.0.0', 'SYS', '模块', '子模块', '页面-列表', '列表', 'MOD_SUB_PAGE_01']]],
      scope: 'all', metaConfig: meta,
      featureProfiles: [{ featureId: 'MOD_SUB_PAGE_01', testPoint: '列表', actionKind: 'list' }],
      featureEvidence: { MOD_SUB_PAGE_01: evidence },
      aiConfig: { enabled: true, configId: 'cfg-1' },
    } as unknown as CaseInput;
    const out = await run(input, { aiClient: clientReturning(SHAPE_DRIFT, VALID) });
    const r = out.featureResults?.find((x) => x.featureId === 'MOD_SUB_PAGE_01');
    expect(r?.status).toBe('generated');
    expect(out.qualityGateIssues.filter((i) => i.blocking)).toEqual([]);
    expect(r?.reasons.join('；')).not.toContain('AI 调用失败');
  });
});
