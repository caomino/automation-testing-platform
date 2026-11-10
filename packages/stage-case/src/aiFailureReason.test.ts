/**
 * @file aiFailureReason.test.ts
 * @description 批6（T6-04）：**AI 失败原因可观测**回归。
 *
 * ## 背景
 *   冻结契约只保证「AI 失败 ⇒ 该功能点 ai_failed，不静默降级」，
 *   但此前 reasons 只写一句「AI 调用失败：<message>」——
 *   **看不出是哪一类失败（传输 / 锚点 / 残词 / 格式）、也看不出是哪个候选**，
 *   排查只能翻 AI 调试日志。
 *
 * ## 本文件的断言
 *   ① 四类失败在 reasons 里都能查到「类别 + 候选」；
 *   ② **行为不变**：AI 失败仍是 ai_failed（不静默降级为模板）—— 冻结契约；
 *   ③ 形态不合规（只拒该条润色）也写进 reasons ⇒ 不是静默降级。
 *
 * ⛔ 本文件不含任何系统名/域名/类名/系统专属文案（HARD RULE #0）。
 */
import { describe, it, expect } from 'vitest';
import type { CaseInput, FeatureEvidence } from '@test-platform/contracts';
import { run } from './index';
import { AI_FAILURE_CATEGORY_LABEL, type CaseAIClient } from './aiCaseRows';

const meta = {
  systemName: 'SYS',
  testPointId: '',
  testPoint: '',
  testers: '',
  clientStaff: '',
  developerStaff: '',
  firstTestDate: '',
  regressionDate: '',
  conclusionRule: '',
  precondition: '已登录',
};

const evidence = {
  featureId: 'F_01',
  actionKind: 'query',
  states: ['base'],
  fields: [{ ref: 'name', selector: '#name', name: '名称', inputType: 'text' }],
  tables: [],
  actionEntries: [
    {
      actionKind: 'query',
      ref: 'search',
      selector: '#search',
      text: '查询',
      triggerable: false,
      observed: true,
    },
  ],
  containers: [],
  coverageKeys: ['query.clear'],
  evidenceLevel: 'observed',
  needsReview: false,
  uncovered: [],
  coverageManifest: {
    actionKind: 'query',
    requiredKeys: ['query.clear'],
    observedKeys: ['query.clear'],
    needsReviewKeys: [],
    missingKeys: [],
  },
} as unknown as FeatureEvidence;

function input(featureId: string): CaseInput {
  return {
    featureTable: [
      [
        [
          '1',
          '功能性测试',
          '1.0.0',
          'SYS',
          '用户管理',
          '用户管理',
          '用户管理-查询用户',
          '查询用户',
          featureId,
        ],
      ],
    ],
    scope: 'all',
    metaConfig: meta,
    featureProfiles: [{ featureId, testPoint: '查询用户', actionKind: 'query' }],
    featureEvidence: { [featureId]: { ...evidence, featureId } as unknown as FeatureEvidence },
    aiConfig: { enabled: true, configId: 'cfg-1' },
  } as unknown as CaseInput;
}

/** 从 prompt 里取出候选的操作/预期（与生产链路同一份格式） */
function pickCandidate(request: { prompt: string }): { operation: string; expected: string } {
  return {
    operation: request.prompt.match(/现有操作步骤：\n([\s\S]*?)\n现有预期结果：/)?.[1] ?? '',
    expected: request.prompt.match(/现有预期结果：\n([\s\S]*?)\n允许证据：/)?.[1] ?? '',
  };
}

describe('T6-04：AI 失败原因写进 featureResults.reasons（类别 + 候选）', () => {
  it('传输失败（调用异常）⇒ reasons 含「类别=传输」与候选标识', async () => {
    const client: CaseAIClient = {
      complete: async () => {
        throw new Error('network down');
      },
    };
    const featureId = 'F_TRANSPORT';
    const out = await run(input(featureId), { aiClient: client });
    const result = out.featureResults?.find((item) => item.featureId === featureId);

    expect(result?.status).toBe('ai_failed');
    expect(result?.reasons.join('；')).toContain(`类别=${AI_FAILURE_CATEGORY_LABEL.transport}`);
    expect(result?.reasons.join('；')).toContain('候选=');
    expect(result?.reasons.join('；')).toContain('network down');
  });

  it('传输失败（响应不可解析）⇒ 同样归入传输类并写明候选', async () => {
    const client: CaseAIClient = { complete: async () => ({ text: '这不是 JSON' }) };
    const featureId = 'F_PARSE';
    const out = await run(input(featureId), { aiClient: client });
    const result = out.featureResults?.find((item) => item.featureId === featureId);

    expect(result?.status).toBe('ai_failed');
    expect(result?.reasons.join('；')).toContain(`类别=${AI_FAILURE_CATEGORY_LABEL.transport}`);
    expect(result?.reasons.join('；')).toContain('候选=');
  });

  it('锚点越界 ⇒ reasons 含「类别=锚点越界」与越界锚点', async () => {
    const client: CaseAIClient = {
      complete: async (request) => {
        const { expected } = pickCandidate(request);
        return {
          text: JSON.stringify({
            operation: '在【用户管理的查询用户】页面，点击【导出】按钮',
            expected,
          }),
        };
      },
    };
    const featureId = 'F_ANCHOR';
    const out = await run(input(featureId), { aiClient: client });
    const result = out.featureResults?.find((item) => item.featureId === featureId);

    expect(result?.status).toBe('ai_failed');
    expect(result?.reasons.join('；')).toContain(`类别=${AI_FAILURE_CATEGORY_LABEL.anchor}`);
    expect(result?.reasons.join('；')).toContain('导出');
  });

  it('残词越界 ⇒ reasons 含「类别=残词越界」与越界词', async () => {
    const client: CaseAIClient = {
      complete: async (request) => {
        const { operation, expected } = pickCandidate(request);
        return {
          text: JSON.stringify({
            operation: `${operation}，患者变为已出院`,
            expected,
          }),
        };
      },
    };
    const featureId = 'F_RESIDUAL';
    const out = await run(input(featureId), { aiClient: client });
    const result = out.featureResults?.find((item) => item.featureId === featureId);

    expect(result?.status).toBe('ai_failed');
    expect(result?.reasons.join('；')).toContain(`类别=${AI_FAILURE_CATEGORY_LABEL.residual}`);
  });

  it('形态不合规 ⇒ 功能点仍 generated，但 reasons 写明「类别=格式不合规」与候选（不是静默降级）', async () => {
    const client: CaseAIClient = {
      complete: async (request) => {
        const { operation, expected } = pickCandidate(request);
        return {
          text: JSON.stringify({
            operation: `${operation}。`,
            expected,
          }),
        };
      },
    };
    const featureId = 'F_FORMAT';
    const out = await run(input(featureId), { aiClient: client });
    const result = out.featureResults?.find((item) => item.featureId === featureId);

    expect(result?.status).toBe('generated');
    expect(result?.reasons.join('；')).toContain(`类别=${AI_FAILURE_CATEGORY_LABEL.format}`);
    expect(result?.reasons.join('；')).toContain('候选=');
    expect(result?.reasons.join('；')).toContain('已回退确定性文案');
  });
});

describe('T6-04：冻结契约不变（AI 失败不静默降级为模板）', () => {
  it('AI 调用失败 ⇒ 该功能点 ai_failed 且**不产出任何用例行**', async () => {
    const client: CaseAIClient = {
      complete: async () => {
        throw new Error('network down');
      },
    };
    const featureId = 'F_NO_FALLBACK';
    const out = await run(input(featureId), { aiClient: client });

    expect(out.featureResults?.find((item) => item.featureId === featureId)?.status).toBe('ai_failed');
    expect(out.caseRows.flat().filter((row) => row.featureId === featureId)).toHaveLength(0);
  });
});
