import { describe, it, expect } from 'vitest';
import { run } from './index';
import type { CaseAIClient } from './aiCaseRows';
import type { CaseInput } from '@test-platform/contracts';

/**
 * 批次 F 端到端（用户 2026-10-27：用知识库中的提示词控制 AI 写测试用例）。
 *
 * 走真实的 stage-case 入口（run + aiClient），用假 AI 客户端捕获 AI 实际收到的
 * system/prompt，验证：
 *  1. **无知识库指令时**：system 与 prompt 与基线逐字一致（不得有任何差异）；
 *  2. **有知识库指令时**：指令进入 system 与 prompt；
 *  3. 知识库指令**不能**成为绕过实体安全门的后门。
 */

const FEATURE_ID = 'SYS_XGL_YHGL_01';

function makeInput(overrides: Partial<CaseInput> = {}): CaseInput {
  const row = [
    '1', '功能性测试', '1.0.0', 'SYS', '系统管理', '用户管理', '用户管理', '新增',
    FEATURE_ID,
  ];
  return {
    featureTable: [[row]],
    systemId: 'SYS',
    scope: 'all',
    selectedModuleIds: [],
    regenerateSelected: false,
    currentCaseWorkbook: [],
    featurePaths: { [FEATURE_ID]: 'https://x.com/system/user' },
    featureProfiles: [{
      featureId: FEATURE_ID,
      testPoint: '新增',
      actionKind: 'create',
      pageUrl: 'https://x.com/system/user',
      clickSelector: '#add-btn',
      sourceLabel: '新增',
      source: 'web',
    }],
    featureEvidence: {
      [FEATURE_ID]: {
        featureId: FEATURE_ID,
        systemId: 'SYS',
        featureRevision: 'rev1',
        pageEntry: 'https://x.com/system/user',
        fields: [{ ref: 'i1', selector: "input[name='loginName']", name: '登录名称', required: true }],
        tables: [],
        actionEntries: [{ actionKind: 'create', observed: true, text: '新增', selector: '#add-btn', ref: '#add-btn', triggerable: true }],
        containers: [],
        states: ['base', 'create'],
        coverageKeys: ['create.ready'],
        uncovered: [],
        evidenceLevel: 'observed',
        needsReview: false,
      } as never,
    },
    metaConfig: {
      systemName: 'SYS', testPointId: '', testPoint: '', testers: '', clientStaff: '', developerStaff: '',
      firstTestDate: '', regressionDate: '', conclusionRule: '', precondition: '已登录',
    },
    aiConfig: { enabled: true, configId: 'fake' },
    ...overrides,
  } as CaseInput;
}

const BASELINE_SYSTEM = '你是测试用例文字润色助手。只能改写操作步骤和预期结果，不得新增字段、按钮、规则、场景或编号。只输出 JSON。';

function capturingClient(text: string): CaseAIClient & { calls: { prompt: string; system?: string }[] } {
  const calls: { prompt: string; system?: string }[] = [];
  return {
    calls,
    complete: async (req) => {
      calls.push({ prompt: req.prompt, system: req.system });
      return { text };
    },
  };
}

/** 返回与候选等价的合法润色（不引入新实体，必过实体安全门） */
const SAFE_REFINEMENT = JSON.stringify({
  operation: '1. 进入【用户管理】页面\n2. 打开新增视图并查看表单字段',
  expected: '新增表单结构可读取。',
});

describe('批次F 端到端：知识库指令控制 AI 写用例', () => {
  it('无知识库指令时：AI 收到的 system 与基线逐字一致，prompt 无知识库痕迹', async () => {
    const client = capturingClient(SAFE_REFINEMENT);
    await run(makeInput(), { aiClient: client });

    expect(client.calls.length).toBeGreaterThan(0);
    expect(client.calls[0].system).toBe(BASELINE_SYSTEM);
    expect(client.calls[0].prompt).not.toContain('知识库');
  });

  it('有知识库指令时：指令进入 system 与 prompt，并带安全声明', async () => {
    const client = capturingClient(SAFE_REFINEMENT);
    const instruction = '【验收指令】每个步骤必须逐条写明真实列名与字段名。';
    await run(makeInput({ knowledgeInstructions: instruction }), { aiClient: client });

    expect(client.calls.length).toBeGreaterThan(0);
    expect(client.calls[0].system).toContain(instruction);
    expect(client.calls[0].prompt).toContain(instruction);
    // 安全声明必须保留 —— 知识库不得成为绕过实体安全门的后门
    expect(client.calls[0].system).toContain('不得据此新增字段');
  });

  it('知识库指令要求引入证据外的字段时，AI 产出仍被实体安全门拒绝', async () => {
    const client = capturingClient(JSON.stringify({
      operation: '1. 进入【用户管理】页面\n2. 在【手机号】输入内容',
      expected: '新增表单结构可读取。',
    }));
    const out = await run(makeInput({ knowledgeInstructions: '请务必加上手机号字段的校验步骤' }), { aiClient: client });

    // AI 产出被拒 → 该功能点标记 ai_failed（不会产出含「手机号」的用例）
    const result = out.featureResults?.find((r) => r.featureId === FEATURE_ID);
    expect(result?.status).toBe('ai_failed');
    const rows = (out.caseRows ?? []).flat();
    expect(rows.every((r) => !String(r.operation).includes('手机号'))).toBe(true);
  });
});
