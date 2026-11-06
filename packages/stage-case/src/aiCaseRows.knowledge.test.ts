import { describe, it, expect, vi } from 'vitest';
import type { FeatureEvidence, FeatureProfile } from '@test-platform/contracts';
import { refineScenarioText, type CaseAIClient } from './aiCaseRows';
import type { ScenarioContext } from './templateScenarioEngine';

/**
 * 批次 F（2026-10-27）：知识库指令控制 AI 写测试用例。
 *
 * 硬约束：
 *  1. **无知识库指令时，送给 AI 的 prompt/system 与改动前逐字一致**（不得引入任何差异）；
 *  2. 有知识库指令时，指令出现在 system 与 prompt 中，且**实体安全校验不被放松**。
 */

const BASELINE_SYSTEM = '你是测试用例文字润色助手。只能改写操作步骤和预期结果，不得新增字段、按钮、规则、场景或编号。只输出 JSON。';

function ctx(overrides: Partial<ScenarioContext> = {}): ScenarioContext {
  return {
    subModule: '用户管理',
    featureName: '用户管理',
    testPoint: '查询',
    precondition: '已登录',
    ...overrides,
  };
}

function _profile(): FeatureProfile {
  return {
    featureId: 'SYS_XGL_YHGL_01',
    testPoint: '查询',
    actionKind: 'query',
    pageUrl: 'https://x.com/system/user',
    sourceLabel: '查询',
    source: 'web',
  };
}

function evidence(): FeatureEvidence {
  return {
    featureId: 'SYS_XGL_YHGL_01',
    systemId: 'SYS',
    featureRevision: 'rev1',
    pageEntry: 'https://x.com/system/user',
    fields: [{ name: '登录名称', selector: 'input', ref: 'input' }],
    tables: [],
    actionEntries: [{ actionKind: 'query', observed: true, text: '查询', selector: 'button', ref: 'button', triggerable: true }],
    containers: [],
    states: ['base'],
    coverageKeys: [],
    uncovered: [],
    evidenceLevel: 'observed',
    needsReview: false,
  } as unknown as FeatureEvidence;
}

const CANDIDATE = {
  operation: '1. 进入【用户管理】页面\n2. 在【登录名称】输入有效查询条件并点击【查询】控件',
  expected: '查询结果与该查询条件匹配。',
};

function clientReturning(text: string): CaseAIClient & { calls: { prompt: string; system?: string }[] } {
  const calls: { prompt: string; system?: string }[] = [];
  return {
    calls,
    complete: vi.fn().mockImplementation(async (req: { prompt: string; system?: string }) => {
      calls.push({ prompt: req.prompt, system: req.system });
      return { text };
    }),
  };
}

describe('批次F：知识库指令注入 AI 提示词', () => {
  it('无知识库指令时：system 与 prompt 与基线逐字一致', async () => {
    const client = clientReturning(JSON.stringify({ operation: CANDIDATE.operation, expected: CANDIDATE.expected }));
    await refineScenarioText(ctx(), CANDIDATE, evidence(), client);

    expect(client.calls).toHaveLength(1);
    expect(client.calls[0].system).toBe(BASELINE_SYSTEM);
    // prompt 里不得出现任何知识库痕迹
    expect(client.calls[0].prompt).not.toContain('知识库');
    expect(client.calls[0].prompt).toContain('严格只返回 JSON');
  });

  it('空字符串/纯空白的知识库指令等同于没有指令', async () => {
    for (const blank of ['', '   ', '\n\t']) {
      const client = clientReturning(JSON.stringify({ operation: CANDIDATE.operation, expected: CANDIDATE.expected }));
      await refineScenarioText(ctx({ knowledgeInstructions: blank }), CANDIDATE, evidence(), client);
      expect(client.calls[0].system).toBe(BASELINE_SYSTEM);
      expect(client.calls[0].prompt).not.toContain('知识库');
    }
  });

  it('有知识库指令时：指令注入 system 与 prompt', async () => {
    const client = clientReturning(JSON.stringify({ operation: CANDIDATE.operation, expected: CANDIDATE.expected }));
    await refineScenarioText(
      ctx({ knowledgeInstructions: '步骤必须逐条写明列名与字段名' }),
      CANDIDATE,
      evidence(),
      client,
    );

    expect(client.calls[0].system).toContain(BASELINE_SYSTEM);
    expect(client.calls[0].system).toContain('步骤必须逐条写明列名与字段名');
    expect(client.calls[0].prompt).toContain('知识库指令');
    expect(client.calls[0].prompt).toContain('步骤必须逐条写明列名与字段名');
  });

  it('安全边界不放松：知识库指令要求引入新字段时仍被实体校验拒绝', async () => {
    // AI 试图引入证据里没有的字段「手机号」—— 指令不能成为绕过实体安全门的后门。
    const client = clientReturning(JSON.stringify({
      operation: '1. 进入【用户管理】页面\n2. 在【手机号】输入内容',
      expected: '查询结果与该查询条件匹配。',
    }));
    const refined = await refineScenarioText(
      ctx({ knowledgeInstructions: '请务必加上手机号字段的校验步骤' }),
      CANDIDATE,
      evidence(),
      client,
    );
    expect(refined).toBeNull();
  });
});
