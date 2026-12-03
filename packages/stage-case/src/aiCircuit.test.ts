/**
 * @file aiCircuit.test.ts
 * @description R49 TDD：根治「AI 辅助开启后任务一半卡在生成中」。
 *
 * 真机事故（2026-11-20 17:04，OA）：后端日志 `[case] 进入用例生成内核` 之后
 * 连续 35 次 `[ai-case] AI 产出未通过…`、0 次成功，日志每几十秒才动一次 ⇒
 * 每个功能点白跑一次 LLM 且必定被拒，前端永远「生成中」。该批次最终跑完却把
 * 真库产物从 generated 70 拖成 `ai_failed 37 / generated 33`。
 *
 * 三类确定性失败：
 *   · 形态关：AI 天然写句末句号 ⇒ 14 次（只回退单条候选，**不**让功能点失败）；
 *   · residual：常用叙述字（共/依/次/供/各/写）不在允许集 ⇒ 11 次；
 *   · anchor：AI 发明证据外实体 ⇒ 9 次（安全门正确拦截，不该靠重试解决）。
 *
 * 根因 = **AI 润色链没有任务级失败预算**：`polishCandidates` 对每个候选串行调用
 * LLM，`run` 对每个功能点再跑一遍，74 点 × N 候选全部空转。
 *
 * 本文件锁住三条根部行为：
 *   ① R49 不得「修过头」：撤回曾加入的确定性格式归一化，T6-01 冻结边界不变
 *      （形态不合规仍判 format 拒绝 + 回退确定性文案；语义越界仍 ai_failed）；
 *   ② 连续失败达到阈值即**熔断**，本批后续功能点不再调用 LLM（不再无限等待）；
 *      ⚠ R59 修正：真调用失败的点仍 ai_failed，但**未调用 LLM 的点不再连坐标失败**
 *      （PRD §600 第 7 条只约束「调用失败」；case.verify.ts:1547 transport 断言不变）；
 *   ③ 熔断原因必须**可观测**（写进 reasons），不能静默快速失败。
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

const evidence = {
  featureId: 'F_01', actionKind: 'query', states: ['base'],
  fields: [{ ref: 'name', selector: '#name', name: '名称', inputType: 'text' }],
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

function makeInput(featureIds: string[]): CaseInput {
  const rows = featureIds.map((id, i) => [
    String(i + 1), '功能性测试', '1.0.0', 'SYS', '用户管理', '用户管理',
    '用户管理-查询用户', '查询用户', id,
  ]);
  return {
    featureTable: [rows],
    scope: 'all',
    metaConfig: meta,
    featureProfiles: featureIds.map((id) => ({ featureId: id, testPoint: '查询用户', actionKind: 'query' })),
    featureEvidence: Object.fromEntries(featureIds.map((id) => [id, { ...evidence, featureId: id }])),
    aiConfig: { enabled: true, configId: 'cfg-1' },
  } as unknown as CaseInput;
}

/** 从 prompt 里取候选原文（与生产 prompt 同一份格式） */
function pickCandidate(req: { prompt: string }): { operation: string; expected: string } {
  return {
    operation: req.prompt.match(/现有操作步骤：\n([\s\S]*?)\n现有预期结果：/)?.[1] ?? '',
    expected: req.prompt.match(/现有预期结果：\n([\s\S]*?)\n允许证据：/)?.[1] ?? '',
  };
}

describe('R49 ① 不破坏 T6-01 冻结边界（撤回「修过头」的格式归一化）', () => {
  it('AI 文案带句末句号 ⇒ 仍判 format 拒绝并回退确定性文案，功能点 generated 且可观测', async () => {
    const complete = vi.fn(async (req: { prompt: string }) => {
      const c = pickCandidate(req);
      return { text: JSON.stringify({ operation: `${c.operation}。`, expected: c.expected }) };
    });
    const out = await run(makeInput(['F_FMT']), { aiClient: { complete } as CaseAIClient });
    const r = out.featureResults?.find((x) => x.featureId === 'F_FMT');
    expect(r?.status).toBe('generated');
    expect(r?.reasons.join('；')).toContain(`类别=${AI_FAILURE_CATEGORY_LABEL.format}`);
    expect(r?.reasons.join('；')).toContain('已回退确定性文案');
  });

  it('AI 文案语义越界（证据外实体）⇒ 仍按冻结契约 ai_failed，不静默放行', async () => {
    const complete = vi.fn(async () => ({
      text: JSON.stringify({
        operation: '在页面执行月球基地登陆并核验星际坐标参数',
        expected: '界面展示星际坐标校验结论',
      }),
    }));
    const out = await run(makeInput(['F_SAFE']), { aiClient: { complete } as CaseAIClient });
    const r = out.featureResults?.find((x) => x.featureId === 'F_SAFE');
    expect(r?.status).toBe('ai_failed');
  });
});

describe('R49 ② 连续失败熔断（不再无限「生成中」）', () => {
  it('AI 产出连续被校验门拒绝 ⇒ 熔断限制 LLM 调用；真失败点 ai_failed，后续未调用点仍产出（R59 修正 R49 连坐）', async () => {
    const ids = Array.from({ length: 8 }, (_, i) => `F_CB_${i}`);
    const complete = vi.fn(async () => ({
      // 含大量证据外叙述字 ⇒ residual 拒绝（不是 format，会抛 AiPolishFailure）
      text: JSON.stringify({
        operation: '在页面执行月球基地登陆并核验星际坐标参数。',
        expected: '界面展示星际坐标校验结论。',
      }),
    }));
    const out = await run(makeInput(ids), { aiClient: { complete } as CaseAIClient });

    expect(complete.mock.calls.length).toBeLessThanOrEqual(AI_CIRCUIT_THRESHOLD);
    const results = out.featureResults ?? [];
    expect(results.length).toBe(ids.length);
    // ⭐ R59：真机 2026-11-22 正常点击 74 点里 52 点的 reason 是「AI 润色已熔断」，
    //   但它们**根本没调用 LLM** ⇒ 旧断言把「未调用」伪造成「AI 调用失败」。
    //   PRD §600 第 7 条只约束「AI 调用失败 ⇒ ai_failed」；case.verify.ts:1547 的
    //   transport 失败断言仍保持不变。⇒ 真失败的前 3 点仍 ai_failed，后续点正常产出。
    expect(results.slice(0, AI_CIRCUIT_THRESHOLD).every((r) => r.status === 'ai_failed')).toBe(true);
    expect(results.slice(AI_CIRCUIT_THRESHOLD).some((r) => r.status === 'ai_failed')).toBe(false);
    // 熔断必须可观测，不能静默
    expect(results.some((r) => r.reasons.some((reason) => reason.includes('熔断')))).toBe(true);
  });

  it('AI 产出与候选一致、仅多一个句号 ⇒ 按 T6-01 回退确定性文案，功能点仍 generated', async () => {
    const complete = vi.fn(async (req: { prompt: string }) => {
      const c = pickCandidate(req);
      return { text: JSON.stringify({ operation: `${c.operation}。`, expected: `${c.expected}。` }) };
    });
    const out = await run(makeInput(['F_OK']), { aiClient: { complete } as CaseAIClient });
    const r = out.featureResults?.find((x) => x.featureId === 'F_OK');
    expect(r?.status).toBe('generated');
  });
});
