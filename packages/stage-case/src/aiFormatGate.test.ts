/**
 * @file aiFormatGate.test.ts
 * @description 批6（T6-01）：AI 产出**格式闸门**（第三关）回归。
 *
 * ## 背景
 *   AI 安全门此前只有**语义两关**（锚点越界 / 残词越界）—— 它们判「AI 有没有编造实体」，
 *   但**不判文案的形态**：AI 返回「1. 在…页面\n2. …」这种带序号前缀的多行文案、
 *   或句末带句号的文案，都能**畅通无阻**地进入用例表（金标准口径：887 条实测 0 条带序号前缀、
 *   0 条句末带句号、0 条多行）。
 *   ⇒ 新增**第三关：形态关**（只判形态，不判语义实体 —— 语义实体由前两关负责）。
 *
 * ## 判据口径（零系统指纹）
 *   · 全部是**通用形态判据**：机械序号前缀 / `Step` 字样 / 句末句号 / 多行 / 长度区间；
 *   · 长度阈值是**通用数值**（宽松区间），不按系统、不按字段调参；
 *   · ⛔ **不引入「按中文单字查残留」的语义类断言** —— 安全门原理上不可行
 *     （形态相同的合法词与越界词无法区分，见 aiCaseRows.collectAllowedNarrativeChars 的四轮实测结论）。
 *
 * ## 处置口径（分层）
 *   · 形态不合规 ⇒ **只拒该条润色**（该候选回退确定性文案），**不牵连整个功能点**；
 *   · 传输 / 锚点 / 残词 ⇒ 沿用既有口径：整个功能点 `ai_failed`（不静默降级为模板）。
 *
 * ⛔ 本文件不含任何系统名/域名/类名/系统专属文案（HARD RULE #0）。
 */
import { describe, it, expect } from 'vitest';
import type { CaseInput, FeatureEvidence } from '@test-platform/contracts';
import {
  checkAiRefinementFormat,
  refineScenarioTextWithOutcome,
  type CaseAIClient,
} from './aiCaseRows';
import { run } from './index';

/* ────────────────────────────────────────────────────────────────────────────
 * 测试夹具
 * ──────────────────────────────────────────────────────────────────────────── */

const ctx = {
  subModule: '用户管理',
  featureName: '用户管理',
  testPoint: '列表',
  precondition: '已登录',
} as never;

const evidence = {
  featureId: 'F_01',
  actionKind: 'list',
  states: ['base'],
  fields: [{ ref: 'f1', selector: '#name', name: '用户名', inputType: 'text' }],
  tables: [
    {
      ref: 't1',
      selector: '#table',
      columns: ['用户名'],
      rowCount: 2,
      hasPagination: false,
      hasSorting: false,
      hasFilter: false,
      hasEmptyState: true,
    },
  ],
  actionEntries: [],
  containers: [],
  coverageKeys: [],
  evidenceLevel: 'observed',
  needsReview: false,
  uncovered: [],
} as unknown as FeatureEvidence;

/** 形态与语义都合规的基准文案 */
const BASE = {
  operation: '在【用户管理的列表】页面，查看列表区域显示的【用户名】列内容',
  expected: '列表区域显示当前页面的列表数据内容',
};

const aiReturning = (text: string): CaseAIClient => ({
  complete: async () => ({ text }),
});

/* ────────────────────────────────────────────────────────────────────────────
 * ① 6 类格式断言：逐条被拦
 * ──────────────────────────────────────────────────────────────────────────── */

describe('T6-01：AI 产出格式闸门（第三关）—— 6 类形态违规逐条被拦', () => {
  const violations: Array<{
    name: string;
    operation: string;
    expected: string;
    field: 'operation' | 'expected';
    rule: string;
  }> = [
    {
      name: '① operation 带机械序号前缀',
      operation: '1. 在【用户管理的列表】页面，查看列表区域显示的【用户名】列内容',
      expected: BASE.expected,
      field: 'operation',
      rule: 'number_prefix',
    },
    {
      name: '② operation 含 Step 字样（大小写不敏感）',
      operation: '在【用户管理的列表】页面，执行 Step 查看列表区域显示的【用户名】列内容',
      expected: BASE.expected,
      field: 'operation',
      rule: 'step_word',
    },
    {
      name: '③ operation 句末带句号',
      operation: `${BASE.operation}。`,
      expected: BASE.expected,
      field: 'operation',
      rule: 'trailing_period',
    },
    {
      name: '③ operation 多行（步骤编号写进了操作说明）',
      operation: `${BASE.operation}\n并查看内容`,
      expected: BASE.expected,
      field: 'operation',
      rule: 'multiline',
    },
    {
      name: '④ expected 句末带句号',
      operation: BASE.operation,
      expected: `${BASE.expected}。`,
      field: 'expected',
      rule: 'trailing_period',
    },
    {
      name: '⑤ operation 长度低于下限（空泛到没有信息量）',
      operation: '查看',
      expected: BASE.expected,
      field: 'operation',
      rule: 'length',
    },
    {
      name: '⑥ expected 长度低于下限',
      operation: BASE.operation,
      expected: '成功',
      field: 'expected',
      rule: 'length',
    },
  ];

  for (const violation of violations) {
    it(`${violation.name} ⇒ 被形态关拦下`, () => {
      const found = checkAiRefinementFormat({
        operation: violation.operation,
        expected: violation.expected,
      });
      expect(found.some((item) => item.rule === violation.rule && item.field === violation.field)).toBe(true);
    });
  }

  it('operation 长度高于上限（搬运整段原文 / 失控输出）⇒ 被拦下', () => {
    const found = checkAiRefinementFormat({
      operation: '查'.repeat(201),
      expected: BASE.expected,
    });
    expect(found.some((item) => item.rule === 'length' && item.field === 'operation')).toBe(true);
  });

  it('正常文案 ⇒ 形态关零违规', () => {
    expect(checkAiRefinementFormat(BASE)).toEqual([]);
  });

  it('句中标点不算违规（只看句末）', () => {
    expect(
      checkAiRefinementFormat({
        operation: '在【用户管理的列表】页面，查看列表区域显示的【用户名】列内容，并核对数据',
        expected: '列表区域显示当前页面的列表数据内容，与查询条件一致',
      }),
    ).toEqual([]);
  });
});

/* ────────────────────────────────────────────────────────────────────────────
 * ② 形态关在真实链路上生效（语义两关通过 ⇒ 形态关接手）
 * ──────────────────────────────────────────────────────────────────────────── */

describe('T6-01：形态关在 AI 链路上生效（分类可观测）', () => {
  it('AI 文案句末带句号 ⇒ 分类为「格式」并被拒', async () => {
    const outcome = await refineScenarioTextWithOutcome(
      ctx,
      BASE,
      evidence,
      aiReturning(JSON.stringify({ operation: `${BASE.operation}。`, expected: BASE.expected })),
    );
    expect(outcome.status).toBe('rejected');
    expect(outcome.status === 'rejected' && outcome.category).toBe('format');
  });

  it('AI 文案多行 ⇒ 分类为「格式」并被拒', async () => {
    const outcome = await refineScenarioTextWithOutcome(
      ctx,
      BASE,
      evidence,
      aiReturning(JSON.stringify({ operation: `${BASE.operation}\n并查看内容`, expected: BASE.expected })),
    );
    expect(outcome.status).toBe('rejected');
    expect(outcome.status === 'rejected' && outcome.category).toBe('format');
  });

  it('AI 文案形态合规 ⇒ 通过', async () => {
    const outcome = await refineScenarioTextWithOutcome(
      ctx,
      BASE,
      evidence,
      aiReturning(JSON.stringify({ operation: `${BASE.operation}并验证结果`, expected: BASE.expected })),
    );
    expect(outcome.status).toBe('ok');
  });

  it('语义越界仍分类为「锚点越界」（形态关不吞掉语义关的判定）', async () => {
    const outcome = await refineScenarioTextWithOutcome(
      ctx,
      BASE,
      evidence,
      aiReturning(JSON.stringify({ operation: '在【用户管理的列表】页面，点击【导出】按钮', expected: BASE.expected })),
    );
    expect(outcome.status).toBe('rejected');
    expect(outcome.status === 'rejected' && outcome.category).toBe('anchor');
  });

  it('语义越界仍分类为「残词越界」', async () => {
    const outcome = await refineScenarioTextWithOutcome(
      ctx,
      BASE,
      evidence,
      aiReturning(JSON.stringify({ operation: `${BASE.operation}，患者变为已出院`, expected: BASE.expected })),
    );
    expect(outcome.status).toBe('rejected');
    expect(outcome.status === 'rejected' && outcome.category).toBe('residual');
  });

  it('调用异常 ⇒ 分类为「传输」', async () => {
    const outcome = await refineScenarioTextWithOutcome(ctx, BASE, evidence, {
      complete: async () => {
        throw new Error('network down');
      },
    });
    expect(outcome.status).toBe('rejected');
    expect(outcome.status === 'rejected' && outcome.category).toBe('transport');
  });
});

/* ────────────────────────────────────────────────────────────────────────────
 * ③ 端到端：形态不合规 ⇒ 只拒该条润色，**不**变成整个功能点 ai_failed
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

function queryEvidence(featureId: string): FeatureEvidence {
  return {
    featureId,
    actionKind: 'query',
    states: ['base'],
    fields: [
      { ref: 'name', selector: '#qname', name: '姓名', inputType: 'text' },
      { ref: 'date', selector: '#qdate', name: '日期', inputType: 'date' },
    ],
    tables: [
      {
        ref: 't',
        selector: '#t',
        columns: ['姓名'],
        rowCount: 0,
        hasPagination: false,
        hasSorting: false,
        hasFilter: false,
        hasEmptyState: true,
      },
    ],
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
    evidenceLevel: 'observed',
    coverageKeys: ['query.clear', 'query.empty', 'query.combination'],
    needsReview: false,
    uncovered: [],
    coverageManifest: {
      actionKind: 'query',
      requiredKeys: ['query.clear', 'query.empty', 'query.combination'],
      observedKeys: ['query.clear', 'query.empty', 'query.combination'],
      needsReviewKeys: [],
      missingKeys: [],
    },
  } as unknown as FeatureEvidence;
}

function queryInput(featureId: string): CaseInput {
  return {
    // ⚠ 功能点表形状 = FeatureRow[][]（外层再包一层：flat() 后才是一行行 FeatureRow）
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
    featureEvidence: { [featureId]: queryEvidence(featureId) },
    aiConfig: { enabled: true, configId: 'cfg-1' },
  } as unknown as CaseInput;
}

describe('T6-01：形态不合规只拒该条润色（不牵连整个功能点）', () => {
  it('第一个候选形态不合规 ⇒ 该条回退确定性文案，其余候选照常润色，功能点仍 generated', async () => {
    let call = 0;
    const client: CaseAIClient = {
      complete: async (request) => {
        call += 1;
        const operation = request.prompt.match(/现有操作步骤：\n([\s\S]*?)\n现有预期结果：/)?.[1] ?? '';
        const expected = request.prompt.match(/现有预期结果：\n([\s\S]*?)\n允许证据：/)?.[1] ?? '';
        // 第 1 次调用返回**形态不合规**（多行）⇒ 该条被拒；
        // 其余调用返回**形态合规**的单行改写。
        const text = call === 1 ? `${operation}\n并查看内容` : `${operation}并验证结果`;
        return { text: JSON.stringify({ operation: text, expected }) };
      },
    };

    const out = await run(queryInput('F_QUERY'), { aiClient: client });
    const rows = out.caseRows.flat();

    // ⛔ 关键断言：形态不合规**不得**把功能点打成 ai_failed。
    const result = out.featureResults?.find((item) => item.featureId === 'F_QUERY');
    expect(result?.status).toBe('generated');
    expect(rows.length).toBeGreaterThan(1);

    // 被拒的那条保留确定性文案（不含 AI 追加的措辞），其余条带 AI 改写。
    const rejected = rows.filter((row) => !row.operation.includes('并验证结果'));
    const polished = rows.filter((row) => row.operation.includes('并验证结果'));
    expect(rejected).toHaveLength(1);
    expect(polished.length).toBe(rows.length - 1);
    // 回退的是**确定性文案**（单行、无序号前缀）
    expect(rejected[0].operation).not.toContain('\n');
    expect(rejected[0].operation).not.toMatch(/^\s*\d+[.、]/);
  });

  it('全部候选形态不合规 ⇒ 功能点仍 generated（每条各自回退），不产生 ai_failed', async () => {
    const client: CaseAIClient = {
      complete: async (request) => {
        const operation = request.prompt.match(/现有操作步骤：\n([\s\S]*?)\n现有预期结果：/)?.[1] ?? '';
        const expected = request.prompt.match(/现有预期结果：\n([\s\S]*?)\n允许证据：/)?.[1] ?? '';
        return { text: JSON.stringify({ operation: `${operation}\n并查看内容`, expected }) };
      },
    };

    const out = await run(queryInput('F_QUERY_ALL'), { aiClient: client });
    const rows = out.caseRows.flat();
    expect(out.featureResults?.find((item) => item.featureId === 'F_QUERY_ALL')?.status).toBe('generated');
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((row) => !row.operation.includes('\n'))).toBe(true);
  });
});
