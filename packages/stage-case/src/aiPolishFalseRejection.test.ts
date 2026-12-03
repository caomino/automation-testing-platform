/**
 * @file aiPolishFalseRejection.test.ts
 * @description R59 TDD：真机（2026-11-22 23:59，OA 正常点击「全部生成」）取证 ——
 *   AI 开启路径 74 个功能点里 64 个 `ai_failed`、仅 6 个 generated，导出 sheets=27→4。
 *
 *   日志与 `logs/ai_rejected_terms.log` 逐条样本显示两类**误杀**，不是真越界：
 *     ① residual：AI 写「各列均正常展示 / 共 7 列 / 无列缺失或错位 / 其余需人工复核 /
 *        筛选项 / 必填标识」——全是通用描述词，却被判「越界词：各、共、缺、失、错、位、
 *        余、人、筛、工、识、复、况」。
 *     ② anchor：真机字段名带装饰符「*撤回原因：」，AI 原样引用却被判越界锚点，
 *        因为 normalizeAnchorTerm 只剥首尾标点、不剥装饰符 `*`。
 *     ③ R49 熔断把**根本没调用 LLM** 的后续功能点也标成 `ai_failed`
 *        （真机 52/64 条 reason 是「AI 润色已熔断」）—— 属于伪造「AI 调用失败」。
 *        PRD §600 第 7 条约束的是「AI 调用失败 ⇒ ai_failed」，未调用不构成失败。
 *
 *   ⛔ 守门边界不变：AI 发明证据外业务实体（手机号 / 星际坐标…）仍必须 `ai_failed`。
 *   ⛔ 不改 PRD §511 的 ai_failed 定义、不改 T6-01 形态分层、不改 AI 配置冻结契约。
 */
import { describe, it, expect, vi } from 'vitest';
import type { CaseInput, FeatureEvidence } from '@test-platform/contracts';
import { run } from './index';
import { AI_FAILURE_CATEGORY_LABEL, type CaseAIClient } from './aiCaseRows';
import { AI_CIRCUIT_THRESHOLD } from './aiGenerator';

const meta = {
  systemName: 'SYS', testPointId: '', testPoint: '', testers: '', clientStaff: '',
  developerStaff: '', firstTestDate: '', regressionDate: '', conclusionRule: '',
  precondition: '已登录',
};

function evidence(featureId: string, fields: string[] = ['名称']): FeatureEvidence {
  return {
    featureId, actionKind: 'query', states: ['base'],
    fields: fields.map((name, i) => ({ ref: `f${i}`, selector: `#f${i}`, name, inputType: 'text' })),
    tables: [], actionEntries: [{
      actionKind: 'query', ref: 'search', selector: '#search', text: '查询',
      triggerable: false, observed: true,
    }],
    containers: [], coverageKeys: ['query.clear'], evidenceLevel: 'observed',
    needsReview: false, uncovered: [], coverageManifest: {
      actionKind: 'query', requiredKeys: ['query.clear'], observedKeys: ['query.clear'],
      needsReviewKeys: [], missingKeys: [],
    },
  } as unknown as FeatureEvidence;
}

function makeInput(featureIds: string[], fields: string[] = ['名称']): CaseInput {
  const rows = featureIds.map((id, i) => [
    String(i + 1), '功能性测试', '1.0.0', 'SYS', '用户管理', '用户管理',
    '用户管理-查询用户', '查询用户', id,
  ]);
  return {
    featureTable: [rows],
    scope: 'all',
    metaConfig: meta,
    featureProfiles: featureIds.map((id) => ({ featureId: id, testPoint: '查询用户', actionKind: 'query' })),
    featureEvidence: Object.fromEntries(featureIds.map((id) => [id, evidence(id, fields)])),
    aiConfig: { enabled: true, configId: 'cfg-1' },
  } as unknown as CaseInput;
}

function pickCandidate(req: { prompt: string }): { operation: string; expected: string } {
  return {
    operation: req.prompt.match(/现有操作步骤：\n([\s\S]*?)\n现有预期结果：/)?.[1] ?? '',
    expected: req.prompt.match(/现有预期结果：\n([\s\S]*?)\n允许证据：/)?.[1] ?? '',
  };
}

describe('R59 ① 通用描述词不得被判成「证据外业务实体」', () => {
  it('AI 写「各列…无列缺失或错位」⇒ 功能点仍 generated，不产生残词越界', async () => {
    const complete = vi.fn(async (req: { prompt: string }) => {
      const c = pickCandidate(req);
      return {
        text: JSON.stringify({
          operation: c.operation,
          expected: `${c.expected}，各列均正常展示，无列缺失或错位`,
        }),
      };
    });
    const out = await run(makeInput(['F_GENERIC']), { aiClient: { complete } as CaseAIClient });
    const r = out.featureResults?.find((x) => x.featureId === 'F_GENERIC');
    expect(r?.status).toBe('generated');
    expect(r?.reasons.join('；')).not.toContain(AI_FAILURE_CATEGORY_LABEL.residual);
  });

  it('AI 写「其余…待人工复核 / 筛选项 / 必填标识」⇒ 也不得误判越界', async () => {
    const complete = vi.fn(async (req: { prompt: string }) => {
      const c = pickCandidate(req);
      return {
        text: JSON.stringify({
          operation: `${c.operation}，核对筛选项与必填标识`,
          expected: `${c.expected}，其余内容待人工复核`,
        }),
      };
    });
    const out = await run(makeInput(['F_GENERIC2']), { aiClient: { complete } as CaseAIClient });
    const r = out.featureResults?.find((x) => x.featureId === 'F_GENERIC2');
    expect(r?.status).toBe('generated');
    expect(r?.reasons.join('；')).not.toContain(AI_FAILURE_CATEGORY_LABEL.residual);
  });

  it('⛔ R59 第二轮真机词（至/他/误/变/更/败/仍/化/留）不得再造成 ai_failed', async () => {
    const complete = vi.fn(async (req: { prompt: string }) => {
      const c = pickCandidate(req);
      return {
        text: JSON.stringify({
          operation: `${c.operation}，其他条件甚至保持不变`,
          expected: `${c.expected}，错误时仍然保留变更记录，避免失败`,
        }),
      };
    });
    const out = await run(makeInput(['F_GENERIC3']), { aiClient: { complete } as CaseAIClient });
    const r = out.featureResults?.find((x) => x.featureId === 'F_GENERIC3');
    expect(r?.status).toBe('generated');
    expect(r?.reasons.join('；')).not.toContain(AI_FAILURE_CATEGORY_LABEL.residual);
  });
});

describe('R59 ② 带装饰符的真实字段名不得被判成越界锚点', () => {
  it('证据字段「撤回原因」，AI 原样写「【*撤回原因：】」⇒ 锚点应命中', async () => {
    const complete = vi.fn(async (req: { prompt: string }) => {
      const c = pickCandidate(req);
      return {
        text: JSON.stringify({
          operation: `${c.operation}【*撤回原因：】`,
          expected: c.expected,
        }),
      };
    });
    const out = await run(makeInput(['F_ANCHOR_DEC'], ['名称', '撤回原因']), {
      aiClient: { complete } as CaseAIClient,
    });
    const r = out.featureResults?.find((x) => x.featureId === 'F_ANCHOR_DEC');
    expect(r?.status).toBe('generated');
    expect(r?.reasons.join('；')).not.toContain(AI_FAILURE_CATEGORY_LABEL.anchor);
  });
});

describe('R59 ③ 守门负例（不得放松安全边界）', () => {
  it('AI 发明证据外业务实体 ⇒ 仍按 PRD §600 标 ai_failed', async () => {
    const complete = vi.fn(async (req: { prompt: string }) => {
      const c = pickCandidate(req);
      return {
        text: JSON.stringify({
          operation: `${c.operation}，并录入手机号`,
          expected: c.expected,
        }),
      };
    });
    const out = await run(makeInput(['F_LEAK']), { aiClient: { complete } as CaseAIClient });
    const r = out.featureResults?.find((x) => x.featureId === 'F_LEAK');
    expect(r?.status).toBe('ai_failed');
  });
});

describe('R59 ④ 熔断后未调用 LLM 的功能点不得伪造「AI 调用失败」', () => {
  it('连续越界触发熔断 ⇒ 真失败点仍 ai_failed，后续点跳过润色但正常产出', async () => {
    const ids = Array.from({ length: 8 }, (_, i) => `F_CB_${i}`);
    const complete = vi.fn(async () => ({
      text: JSON.stringify({
        operation: '在页面执行月球基地登陆并核验星际坐标参数。',
        expected: '界面展示星际坐标校验结论。',
      }),
    }));
    const out = await run(makeInput(ids), { aiClient: { complete } as CaseAIClient });

    // 熔断本身仍生效：不再无限白跑 LLM
    expect(complete.mock.calls.length).toBeLessThanOrEqual(AI_CIRCUIT_THRESHOLD);
    const results = out.featureResults ?? [];
    expect(results.length).toBe(ids.length);
    expect(results.slice(0, AI_CIRCUIT_THRESHOLD).every((r) => r.status === 'ai_failed')).toBe(true);
    // ⛔ 关键：后续功能点根本没调用 LLM，不得被标成「AI 调用失败」
    expect(results.slice(AI_CIRCUIT_THRESHOLD).some((r) => r.status === 'ai_failed')).toBe(false);
    expect(results.slice(AI_CIRCUIT_THRESHOLD).every((r) => r.status === 'generated')).toBe(true);
    // 熔断必须可观测，不能静默
    expect(results.slice(AI_CIRCUIT_THRESHOLD).some((r) => r.reasons.some((x) => x.includes('熔断')))).toBe(true);
    // 后续功能点必须真的产出用例行
    expect(out.caseRows.flat().filter((row) => row.featureId === 'F_CB_7')).not.toHaveLength(0);
  });
});
