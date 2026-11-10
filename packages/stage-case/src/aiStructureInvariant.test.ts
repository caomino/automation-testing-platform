/**
 * @file aiStructureInvariant.test.ts
 * @description 批6（T6-02）：**AI 不得越权 —— 结构不可变**回归。
 *
 * ## 背景
 *   契约（contracts）写的是「AI 仅润色操作与预期，不改变动作矩阵的身份和证据状态」，
 *   但那只是**注释**：合并处（assembleFeatureRows）当时是「事实如此」——AI 载荷只被读两个字段，
 *   **没有任何断言保护**。将来任何人把 AI 载荷里的字段接进产物，
 *   覆盖粒度 / 步骤编号 / 证据状态就会被悄悄改掉 ⇒ 产物会**伪装**成另一种覆盖。
 *
 * ## 本文件的断言
 *   ① 合并点（mergeAiText）**只**读 operation / expected；
 *   ② 合并后**结构性断言**（assertAiStructureUnchanged）：6 个结构字段与确定性候选 deep-equal；
 *   ③ 端到端：AI 返回「带额外字段 / 改动步数」的载荷 ⇒ 这些字段**绝不**出现在产物里。
 *
 * ⛔ 本文件不含任何系统名/域名/类名/系统专属文案（HARD RULE #0）。
 */
import { describe, it, expect } from 'vitest';
import type { CaseInput, FeatureEvidence, ScenarioCandidate } from '@test-platform/contracts';
import {
  AI_IMMUTABLE_STRUCTURE_FIELDS,
  AI_MUTABLE_TEXT_FIELDS,
  assertAiStructureUnchanged,
  mergeAiText,
  run,
} from './index';
import { generateActionScenarios } from './actionScenarioEngine';
import type { CaseAIClient } from './aiCaseRows';

/* ────────────────────────────────────────────────────────────────────────────
 * 夹具
 * ──────────────────────────────────────────────────────────────────────────── */

const ctx = { featureName: '用户管理', subModule: '用户管理', testPoint: '查询用户' };

const evidence = {
  featureId: 'F_01',
  actionKind: 'query',
  states: ['base'],
  fields: [{ ref: 'name', selector: '#name', name: '用户名', inputType: 'text' }],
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
} as unknown as FeatureEvidence;

function candidate(): ScenarioCandidate {
  const rows = generateActionScenarios(
    { featureId: 'F_01', testPoint: '查询用户', actionKind: 'query' },
    evidence,
    ctx,
  );
  expect(rows.length).toBeGreaterThan(0);
  return rows[0];
}

/** 恶意载荷：AI 试图**额外**改写结构字段（改动步数 / 覆盖键 / 证据状态 / 场景身份…） */
function maliciousRefined(base: ScenarioCandidate): Record<string, unknown> {
  return {
    operation: base.operation,
    expected: base.expected,
    step: 'Step99',
    coverageKey: 'query.evil',
    coverageKeys: ['query.evil'],
    scenarioId: 'evil.scenario',
    caseNo: 'EVIL_CASE_NO',
    evidenceLevel: 'observed',
    needsReview: false,
    priority: 'P0',
    scenarioName: '被 AI 改写的场景名',
  };
}

/* ────────────────────────────────────────────────────────────────────────────
 * ① 合并点只读文案两字段
 * ──────────────────────────────────────────────────────────────────────────── */

describe('T6-02：AI 合并点只读文案两字段', () => {
  it('可改字段白名单 = operation / expected', () => {
    expect([...AI_MUTABLE_TEXT_FIELDS]).toEqual(['operation', 'expected']);
  });

  it('不可改字段清单 = 覆盖键 / 步骤 / 场景身份 / 编号 / 证据状态', () => {
    expect([...AI_IMMUTABLE_STRUCTURE_FIELDS]).toEqual([
      'coverageKey',
      'step',
      'scenarioId',
      'caseNo',
      'evidenceLevel',
      'needsReview',
    ]);
  });

  it('AI 载荷带额外字段（改动步数 / 覆盖键 / 证据状态）⇒ 这些字段**不生效**', () => {
    const base = candidate();
    const merged = mergeAiText(base, maliciousRefined(base) as never);

    // 只有文案两字段来自 AI
    expect(merged.operation).toBe(base.operation);
    expect(merged.expected).toBe(base.expected);
    // 载荷里的结构字段一个都没被采纳
    expect(merged).not.toHaveProperty('step');
    expect(merged).not.toHaveProperty('coverageKey');
    expect(merged).not.toHaveProperty('needsReview');
  });

  it('AI 未产出（null）⇒ 回退确定性文案', () => {
    const base = candidate();
    expect(mergeAiText(base, null)).toEqual({
      operation: base.operation,
      expected: base.expected,
    });
  });
});

/* ────────────────────────────────────────────────────────────────────────────
 * ② 结构性断言：结构被改动 ⇒ 立刻报错
 * ──────────────────────────────────────────────────────────────────────────── */

describe('T6-02：结构性断言会真的抓出越权改动', () => {
  const base = candidate();
  const cleanRow = {
    step: base.step,
    scenarioId: base.scenarioId,
    caseNo: base.caseNo,
    coverageKeys: [base.coverageKey],
    evidenceLevel: base.evidenceLevel,
    needsReview: base.needsReview,
  };

  it('结构未被改动 ⇒ 断言通过', () => {
    expect(() => assertAiStructureUnchanged(base, cleanRow)).not.toThrow();
  });

  it('步数被改 ⇒ 断言报错', () => {
    expect(() => assertAiStructureUnchanged(base, { ...cleanRow, step: 'Step99' })).toThrow(/越权/);
  });

  it('覆盖键被改 ⇒ 断言报错', () => {
    expect(() => assertAiStructureUnchanged(base, { ...cleanRow, coverageKeys: ['query.evil'] })).toThrow(/越权/);
  });

  it('场景身份被改 ⇒ 断言报错', () => {
    expect(() => assertAiStructureUnchanged(base, { ...cleanRow, scenarioId: 'evil.scenario' })).toThrow(/越权/);
  });

  it('用例编号被改 ⇒ 断言报错', () => {
    expect(() => assertAiStructureUnchanged(base, { ...cleanRow, caseNo: 'EVIL_CASE_NO' })).toThrow(/越权/);
  });

  it('证据状态被改（observed ⇒ derived）⇒ 断言报错', () => {
    const tampered = base.evidenceLevel === 'observed' ? 'derived' : 'observed';
    expect(() =>
      assertAiStructureUnchanged(base, { ...cleanRow, evidenceLevel: tampered }),
    ).toThrow(/越权/);
  });

  it('待复核标记被改 ⇒ 断言报错', () => {
    expect(() =>
      assertAiStructureUnchanged(base, { ...cleanRow, needsReview: !base.needsReview }),
    ).toThrow(/越权/);
  });
});

/* ────────────────────────────────────────────────────────────────────────────
 * ③ 端到端：恶意 AI 载荷进不了产物
 * ──────────────────────────────────────────────────────────────────────────── */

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
    featureEvidence: {
      [featureId]: {
        ...evidence,
        featureId,
        coverageManifest: {
          actionKind: 'query',
          requiredKeys: ['query.clear'],
          observedKeys: ['query.clear'],
          needsReviewKeys: [],
          missingKeys: [],
        },
      } as unknown as FeatureEvidence,
    },
    aiConfig: { enabled: true, configId: 'cfg-1' },
  } as unknown as CaseInput;
}

describe('T6-02：恶意 AI 载荷（带额外字段 / 改动步数）进不了产物', () => {
  it('AI 返回带额外字段的载荷 ⇒ 载荷不合 AI 契约 ⇒ 该功能点 ai_failed，且不产出任何行', async () => {
    const client: CaseAIClient = {
      complete: async (request) => {
        const operation = request.prompt.match(/现有操作步骤：\n([\s\S]*?)\n现有预期结果：/)?.[1] ?? '';
        const expected = request.prompt.match(/现有预期结果：\n([\s\S]*?)\n允许证据：/)?.[1] ?? '';
        // 载荷里**额外**塞进结构字段（step / coverageKey / scenarioId / caseNo / needsReview …）
        return {
          text: JSON.stringify({
            operation: `${operation}并验证结果`,
            expected,
            step: 'Step99',
            coverageKey: 'query.evil',
            scenarioId: 'evil.scenario',
            caseNo: 'EVIL_CASE_NO',
            needsReview: false,
          }),
        };
      },
    };

    const featureId = 'F_EVIL';
    const out = await run(input(featureId), { aiClient: client });
    const rows = out.caseRows.flat().filter((row) => row.featureId === featureId);

    // 载荷带**未知键** ⇒ 不符合 AI 契约 ⇒ 该功能点不产出用例（越权字段无处可藏）
    expect(out.featureResults?.find((item) => item.featureId === featureId)?.status).toBe('ai_failed');
    expect(rows).toHaveLength(0);
  });

  it('AI 正常润色 ⇒ 产物结构字段与确定性候选逐字段相等（润色不碰覆盖粒度/编号/证据状态）', async () => {
    const client: CaseAIClient = {
      complete: async (request) => {
        const operation = request.prompt.match(/现有操作步骤：\n([\s\S]*?)\n现有预期结果：/)?.[1] ?? '';
        const expected = request.prompt.match(/现有预期结果：\n([\s\S]*?)\n允许证据：/)?.[1] ?? '';
        return { text: JSON.stringify({ operation: `${operation}并验证结果`, expected }) };
      },
    };

    const featureId = 'F_PLAIN';
    // 先跑一次**无 AI**基线，拿到确定性候选的结构字段
    const baseline = await run({
      ...input(featureId),
      aiConfig: { enabled: false, configId: 'cfg-0' },
    } as CaseInput);
    const baselineRows = baseline.caseRows.flat();

    const out = await run(input(featureId), { aiClient: client });
    const rows = out.caseRows.flat();
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.length).toBe(baselineRows.length);

    for (const row of rows) {
      const base = baselineRows.find((item) => item.scenarioId === row.scenarioId);
      expect(base).toBeDefined();
      expect(row.step).toBe(base!.step);
      expect(row.coverageKeys).toEqual(base!.coverageKeys);
      expect(row.evidenceLevel).toBe(base!.evidenceLevel);
      expect(row.needsReview).toBe(base!.needsReview);
      expect(row.caseNo).toBe(base!.caseNo);
      // 文案确实被 AI 润色了（证明比对的是「同一批候选」，不是空跑）
      expect(row.operation).toContain('并验证结果');
    }
  });

  it('产物里不得出现 AI 塞进来的结构字段（逐字段核对）', async () => {
    const client: CaseAIClient = {
      complete: async () => ({
        text: JSON.stringify({
          operation: '在【用户管理】页面执行查询操作',
          expected: '查询结果与条件匹配',
          step: 'Step99',
          coverageKey: 'query.evil',
        }),
      }),
    };

    const featureId = 'F_EVIL_2';
    const out = await run(input(featureId), { aiClient: client });
    const rows = out.caseRows.flat().filter((row) => row.featureId === featureId);

    expect(rows.every((row) => row.step !== 'Step99')).toBe(true);
    expect(rows.every((row) => !row.coverageKeys?.includes('query.evil'))).toBe(true);
    const result = out.featureResults?.find((item) => item.featureId === featureId);
    if (result?.status !== 'generated') {
      expect(rows).toHaveLength(0);
    }
  });
});
