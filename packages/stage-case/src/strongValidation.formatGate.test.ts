/**
 * @file strongValidation.formatGate.test.ts
 * @description 批6（T6-03）：**全量产物形态关**回归（非 AI 路径同样受约束）。
 *
 * ## 背景
 *   批6 T6-01 给 AI 产出加了形态闸门（第三关），但那只管 **AI 写出来的文案**。
 *   **模板路径 / 降级路径**（无 AI、或 AI 文案被拒后回退确定性文案）产出的用例
 *   从未受过形态约束 ⇒ 「1. 打开页面」这种机械序号前缀、句末句号、占位符残留
 *   可以一路走进导出的用例表（金标准口径：887 条实测 0 条带序号前缀、0 条带句末句号）。
 *
 * ## 本文件的断言
 *   ① 产物行的**句末句号 / 机械序号前缀 / 占位符残留**都会被 strongValidate 拦下；
 *   ② 这些规则**不重复**批1 已有的 Step 文本形态规则（STEP_FORMAT_INVALID）；
 *   ③ 端到端：**非 AI 路径**（无 AI 生成）产出的形态违规同样会被拦下。
 *
 * ⚠ 判据只依赖**文本形态**（通用），零系统指纹（HARD RULE #0）。
 */
import { describe, it, expect } from 'vitest';
import type { CaseInput, CaseOutput, CaseRow, FeatureEvidence } from '@test-platform/contracts';
import { strongValidate } from './strongValidation';
import { run } from './index';

/* ────────────────────────────────────────────────────────────────────────────
 * 夹具
 * ──────────────────────────────────────────────────────────────────────────── */

function row(featureId: string, step: string, index: number, operation: string, expected: string): CaseRow {
  return {
    caseNo: featureId,
    content: '查询',
    step,
    operation,
    expected,
    firstResult: '\\',
    regressionResult: '\\',
    conclusion: '\\',
    id: `${featureId}__${index}`,
    featureId,
    targetTestPoint: '查询',
  };
}

function output(rows: CaseRow[]): CaseOutput {
  return {
    caseWorkbook: [],
    caseRows: [rows],
    metaHeader: {
      systemName: '', testPointId: '', testPoint: '', testers: '', clientStaff: '',
      developerStaff: '', firstTestDate: '', regressionDate: '', conclusionRule: '', precondition: '',
    },
    qualityGateIssues: [],
    complexLogicDetected: false,
    featureResults: [],
    generation: undefined,
  } as unknown as CaseOutput;
}

const CLEAN_OPERATION = '在【列表】页面，查看列表区域显示的【名称】列内容';
const CLEAN_EXPECTED = '列表区域显示当前页面的数据内容';

/* ────────────────────────────────────────────────────────────────────────────
 * ① 产物形态关：三类违规逐条被拦
 * ──────────────────────────────────────────────────────────────────────────── */

describe('T6-03：全量产物形态关（非 AI 路径同样受约束）', () => {
  it('operation 句末带句号 ⇒ 被拦下', () => {
    const issues = strongValidate(output([
      row('F_01', 'Step1', 1, `${CLEAN_OPERATION}。`, CLEAN_EXPECTED),
    ]));
    const found = issues.filter((issue) => issue.code === 'TRAILING_PERIOD');
    expect(found.length).toBeGreaterThan(0);
    expect(found[0].blocking).toBe(true);
    expect(found[0].message).toContain('operation');
  });

  it('expected 句末带句号 ⇒ 被拦下', () => {
    const issues = strongValidate(output([
      row('F_01', 'Step1', 1, CLEAN_OPERATION, `${CLEAN_EXPECTED}。`),
    ]));
    const found = issues.filter((issue) => issue.code === 'TRAILING_PERIOD');
    expect(found.length).toBeGreaterThan(0);
    expect(found[0].message).toContain('expected');
  });

  it('operation 带机械序号前缀 ⇒ 被拦下', () => {
    const issues = strongValidate(output([
      row('F_01', 'Step1', 1, `1. ${CLEAN_OPERATION}`, CLEAN_EXPECTED),
    ]));
    const found = issues.filter((issue) => issue.code === 'MECHANICAL_NUMBER_PREFIX');
    expect(found.length).toBeGreaterThan(0);
    expect(found[0].blocking).toBe(true);
  });

  it('文案含占位符残留 ⇒ 被拦下', () => {
    for (const residue of ['【】', '[]', '{{名称}}', '${name}']) {
      const issues = strongValidate(output([
        row('F_01', 'Step1', 1, `${CLEAN_OPERATION}${residue}`, CLEAN_EXPECTED),
      ]));
      expect(issues.some((issue) => issue.code === 'PLACEHOLDER_RESIDUE')).toBe(true);
    }
  });

  it('形态合规的产物 ⇒ 三类形态规则零违规', () => {
    const issues = strongValidate(output([
      row('F_01', 'Step1', 1, CLEAN_OPERATION, CLEAN_EXPECTED),
    ]));
    expect(issues.some((issue) => issue.code === 'TRAILING_PERIOD')).toBe(false);
    expect(issues.some((issue) => issue.code === 'MECHANICAL_NUMBER_PREFIX')).toBe(false);
    expect(issues.some((issue) => issue.code === 'PLACEHOLDER_RESIDUE')).toBe(false);
  });

  it('Step 文本形态规则仍只由批1 的 STEP_FORMAT_INVALID 负责（不重复添加）', () => {
    const issues = strongValidate(output([
      row('F_01', 'Step 1', 1, CLEAN_OPERATION, CLEAN_EXPECTED),
    ]));
    expect(issues.some((issue) => issue.code === 'STEP_FORMAT_INVALID')).toBe(true);
    // 形态关**没有**另立一条 Step 文本规则
    expect(issues.filter((issue) => issue.code === 'STEP_FORMAT_INVALID')).toHaveLength(1);
  });

  it('句中标点不算违规（只看句末）', () => {
    const issues = strongValidate(output([
      row('F_01', 'Step1', 1, `${CLEAN_OPERATION}，并核对数据`, `${CLEAN_EXPECTED}，与条件一致`),
    ]));
    expect(issues.some((issue) => issue.code === 'TRAILING_PERIOD')).toBe(false);
  });
});

/* ────────────────────────────────────────────────────────────────────────────
 * ② 端到端：非 AI 路径（模板路径）产出的形态违规同样被拦下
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

const evidence: FeatureEvidence = {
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
    aiConfig: { enabled: false, configId: 'cfg-0' },
  } as unknown as CaseInput;
}

describe('T6-03：非 AI 路径（模板路径）也受同一形态约束', () => {
  it('无 AI 生成的确定性文案本身形态合规 ⇒ 强校验零形态违规', async () => {
    const out = await run(input('F_CLEAN'));
    const rows = out.caseRows.flat();
    expect(rows.length).toBeGreaterThan(0);
    expect(out.qualityGateIssues.filter((issue) =>
      issue.message.includes('句末不得带句号')
      || issue.message.includes('机械序号前缀')
      || issue.message.includes('占位符残留'),
    )).toEqual([]);
  });

  it('把一条**人工产物**（带形态违规）并进当前产物 ⇒ 强校验照样拦下（模板路径不受 AI 关保护）', async () => {
    const featureId = 'F_NEW';
    // 人工行：**不在**本次生成范围 ⇒ 合并后仍留在产物里 ⇒ 只能由产物形态关兜住
    const dirtyRow: CaseRow = {
      ...row('F_MANUAL', 'Step1', 1, `1. ${CLEAN_OPERATION}。`, CLEAN_EXPECTED),
      featureId: 'F_MANUAL',
      caseNo: 'F_MANUAL',
      content: '查询用户',
      targetTestPoint: '查询用户',
      origin: 'user_edited',
      manualEdited: true,
    };
    const out = await run({
      ...input(featureId),
      scope: 'selected_modules',
      selectedModuleIds: ['用户管理'],
      currentCaseWorkbook: [
        {
          sheetName: 'S',
          meta,
          rows: [dirtyRow],
          colWidths: [],
        },
      ],
    } as unknown as CaseInput);

    const messages = out.qualityGateIssues.map((issue) => issue.message);
    expect(messages.some((message) => message.includes('机械序号前缀'))).toBe(true);
    expect(messages.some((message) => message.includes('句末不得带句号'))).toBe(true);
  });
});
