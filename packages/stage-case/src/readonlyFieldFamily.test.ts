/**
 * @file readonlyFieldFamily.test.ts
 * @description R64 真机（batch_7065b1ef）内容级违规红测试。
 *
 * ## 真机事故
 * 用户已登录后 3 个点全部重采成功、真库 74/74 generated、页面零报错，
 * 但导出件里 `OA_JKGL_GHJK_03`（编辑）生成了 **11 步**，违反 PRD D-5「单条 ≤9 步」；
 * 且 Step8 是「在【公户借款】页面，查看 页面带该约束的字段 的只读或禁用状态」——
 * 泛化占位文案，不是可执行测试操作。
 *
 * ## 根因（真库证据直查）
 * `coverageKeys` 里同时存在裸 `update.readonly` 与 5 个 `update.readonly.<字段名>`，
 * 而 `coverageKeyFamily.ts` 的 FAMILY_SPECS 没有 readonly 族
 * ⇒ 6 个键各自成「单成员族」= 6 个 Step；裸键又因没有字段名被渲染成通用占位。
 * 对照：`update.required.*` 已归 `exception.required` 族、`update.enum.*` 已归 `form.enum` 族，
 * 唯独 readonly 漏登记 ⇒ 属**族表遗漏**，不是新业务规则。
 *
 * ## 修法（HARD RULE #0）
 * 只按**键的结构形态**（`*.readonly` / `*.readonly.<任意后缀>`）补一个族，
 * 零系统名 / 零页面名 / 零中文控件词表；族成员携带的真实字段名作为元数据进入文案，
 * 折叠不丢信息。
 *
 * ⛔ 本文件中文串只作测试断言，不进入任何产品判据。
 */
import { describe, expect, it } from 'vitest';
import { familyOfKey, foldCoverageKeys } from './coverageKeyFamily';
import { generateActionScenarios, type ActionScenarioContext } from './actionScenarioEngine';
import { planCoverage } from './coveragePlanner';
import type { FeatureEvidence, FeatureProfile } from '@test-platform/contracts';

const CTX: ActionScenarioContext = {
  featureName: '',
  subModule: '借款管理',
  testPoint: '编辑',
  pageName: '页面甲',
};

const PROFILE = {
  featureId: 'FP_READONLY',
  testPoint: '编辑',
  actionKind: 'update',
} as unknown as FeatureProfile;

/** 真库编辑点形态：9 个字段，5 个只读；coverageKeys 同时含裸键与逐字段键。 */
function readonlyEvidence(): FeatureEvidence {
  return {
    featureId: 'FP_READONLY',
    actionKind: 'update',
    states: ['base', 'update'],
    fields: [
      { name: '借款单据号', readonly: true },
      { name: '借款日期', readonly: true, disabled: true },
      { name: '借款人', readonly: true },
      { name: '所属部门', readonly: true },
      { name: '项目名称', required: true },
      { name: '借款原因', required: true, options: ['业务', '其他'] },
      { name: '借款金额', required: true },
      { name: ' 金额大写', readonly: true },
      { name: '借款说明', required: true },
    ],
    tables: [{
      ref: 't', selector: '#t',
      columns: ['序号', '借款单据号', '项目名称', '借款金额', '借款日期'],
      rowCount: 20, hasFilter: false, hasEmptyState: false, hasPagination: false, hasSorting: false,
    }],
    actionEntries: [{ actionKind: 'update', text: '编辑', observed: true, triggerable: true }],
    containers: [],
    evidenceLevel: 'observed',
    coverageKeys: [
      'update.ready',
      'update.readonly',
      'update.readonly.借款单据号',
      'update.readonly.借款日期',
      'update.readonly.借款人',
      'update.readonly.所属部门',
      'update.required',
      'update.required.项目名称',
      'update.required.借款原因',
      'update.enum',
      'update.enum.借款原因',
      'update.required.借款金额',
      'update.required.金额大写',
      'update.readonly.金额大写',
      'update.required.借款说明',
      'list.display',
      'list.headers',
      'list.column.序号',
      'list.column.借款单据号',
      'list.column.项目名称',
      'list.column.借款金额',
      'list.column.借款日期',
    ],
    needsReview: false,
    uncovered: [],
  } as unknown as FeatureEvidence;
}

const READONLY_KEYS = [
  'update.readonly',
  'update.readonly.借款单据号',
  'update.readonly.借款日期',
  'update.readonly.借款人',
  'update.readonly.所属部门',
  'update.readonly.金额大写',
];

describe('R64 只读字段键：归族 + 消除占位文案 + 单条 ≤9 步', () => {
  it('裸键与逐字段键折叠成单一族键，成员携带的真实字段名不丢', () => {
    expect(foldCoverageKeys(READONLY_KEYS)).toEqual(['form.readonly']);
    expect(familyOfKey('update.readonly')?.familyKey).toBe('form.readonly');
    expect(familyOfKey('update.readonly.借款日期')?.familyKey).toBe('form.readonly');
    expect(familyOfKey('detail.readonly.编号')?.familyKey).toBe('form.readonly');
    expect(familyOfKey('create.readonly.编号')?.familyKey).toBe('form.readonly');
  });

  it('真机形态：只读只产出一条 form.readonly，不再逐字段成步', () => {
    const rows = generateActionScenarios(PROFILE, readonlyEvidence(), CTX);
    const readonlyRows = rows.filter((row) =>
      row.coverageKey === 'form.readonly' || row.coverageKey.includes('readonly'));
    expect(readonlyRows).toHaveLength(1);
    expect(readonlyRows[0].coverageKey).toBe('form.readonly');
    expect(readonlyRows[0].needsReview).toBe(false);
  });

  it('PRD D-5：单条用例步数 ≤9（真机 11 步的根因是 readonly 逐字段膨胀）', () => {
    const rows = generateActionScenarios(PROFILE, readonlyEvidence(), CTX);
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.length).toBeLessThanOrEqual(9);
  });

  it('FR-09 r3：不得出现泛化占位文案，且真实只读字段名进入 operation', () => {
    const rows = generateActionScenarios(PROFILE, readonlyEvidence(), CTX);
    const text = rows.map((row) => `${row.operation} ${row.expected}`).join('\n');
    expect(text).not.toContain('页面带该约束的字段');
    expect(text).not.toContain('的只读或禁用状态');
    expect(text).not.toContain('页面带约束的字段');
    const row = rows.find((item) => item.coverageKey === 'form.readonly');
    expect(row).toBeDefined();
    expect(row!.operation).toContain('借款单据号');
    expect(row!.operation).toContain('借款日期');
    expect(row!.expected).toContain('只读');
  });

  it('防误杀：无只读字段、无 readonly 键 ⇒ 不凭空产出该族', () => {
    const ev = readonlyEvidence();
    ev.fields = [{ name: '项目名称', required: true }] as any;
    ev.coverageKeys = ['update.ready', 'update.required', 'update.required.项目名称'];
    const rows = generateActionScenarios(PROFILE, ev, CTX);
    expect(rows.some((row) => row.coverageKey === 'form.readonly')).toBe(false);
  });

  it('防误杀：detail 视图的只读键同样折叠为一条，不逐字段成步', () => {
    const p = { ...PROFILE, actionKind: 'detail' } as FeatureProfile;
    const ev = readonlyEvidence();
    ev.actionKind = 'detail';
    ev.states = ['base', 'detail'];
    ev.coverageKeys = ['detail.view', 'detail.readonly', 'detail.readonly.借款单据号', 'detail.readonly.借款人'];
    const rows = generateActionScenarios(p, ev, CTX);
    expect(rows.filter((row) => row.coverageKey.includes('readonly'))).toHaveLength(1);
    expect(rows.every((row) => row.coverageKey !== 'detail.readonly')).toBe(true);
  });

  it('R66：只读字段清单按展示名去重，数量不得虚报', () => {
    const ev = readonlyEvidence();
    // 真库形态：同一个字段的原始名带前导空格 ⇒ 产生两个不同键，但归一后同名。
    ev.coverageKeys = [
      'update.ready', 'update.readonly',
      'update.readonly.借款单据号', 'update.readonly.借款日期', 'update.readonly.借款人',
      'update.readonly.所属部门', 'update.readonly.金额大写', 'update.readonly. 金额大写',
    ];
    const rows = generateActionScenarios(PROFILE, ev, CTX);
    const row = rows.find((item) => item.coverageKey === 'form.readonly');
    expect(row).toBeDefined();
    const m = /等 (\d+) 个字段/.exec(row!.operation);
    expect(m).not.toBeNull();
    expect(Number(m![1])).toBe(5);
    expect(row!.operation).toContain('借款单据号');
    expect(row!.operation).not.toContain('页面带');
  });

  it('族归一后其它族与五类覆盖决策不受影响（boundary 仍已覆盖）', () => {
    const ev = readonlyEvidence();
    const rows = generateActionScenarios(PROFILE, ev, CTX);
    expect(rows.some((row) => row.coverageKey === 'exception.required')).toBe(true);
    expect(rows.some((row) => row.coverageKey === 'form.enum')).toBe(true);
    const plan = planCoverage('update', ev);
    expect(plan.decisions.boundary).not.toBe('needs_review');
    expect(plan.decisions.normal).toBe('covered');
  });
});
