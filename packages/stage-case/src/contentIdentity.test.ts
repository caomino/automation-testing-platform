/**
 * @file contentIdentity.test.ts
 * @description R62 内容级红测试（对齐用户三张截图与 PRD FR-09 r3 / FR-10 / FR-11）：
 *   ① 真库 OA_WDBG_YBRW_01 的 tables 里混进「列 = 数据行」的伪表头
 *      ⇒ 用例 expected 把 `1 / 童琳 / 2026-11-16 10:13:24 / 4小时21分29秒…` 当列名贴出来；
 *   ② 字段标签带装饰符 `*撤回原因：\n 必填` / 纯「必填」/ DOM 路径 `cust.custNature`
 *      ⇒ 用例写出「在【*撤回原因： 必填】查询条件中…」「保持【必填】为空」；
 *   ③ `create.entry` 与 `create.ready` 两步文案与 expected 几乎逐字相同
 *      ⇒ 用户反复反馈的「重复问题」。
 *
 * ⛔ 全部判据只用结构/格式事实（数字日期形态、装饰标点、键前缀），零系统名、零中文控件词表。
 */
import { describe, expect, it } from 'vitest';
import { generateActionScenarios, type ActionScenarioContext } from './actionScenarioEngine';
import type { FeatureEvidence, FeatureProfile } from '@test-platform/contracts';

function profile(actionKind: string, point = '功能点'): FeatureProfile {
  return {
    featureId: 'FP_TEST_01', testPoint: point, actionKind,
    pageUrl: 'https://example.test/page',
  } as unknown as FeatureProfile;
}

function ctx(point = '功能点'): ActionScenarioContext {
  return { featureName: '', subModule: '', testPoint: point, pageName: '页面甲' };
}

function baseEvidence(overrides: Record<string, unknown> = {}): FeatureEvidence {
  return {
    featureId: 'FP_TEST_01', actionKind: 'list', states: ['base'], fields: [], tables: [],
    actionEntries: [], containers: [], evidenceLevel: 'observed', needsReview: false,
    coverageKeys: [], uncovered: [],
    ...overrides,
  } as unknown as FeatureEvidence;
}

const REAL_COLUMNS = ['序号', '流程名称', '项目名称', '申请人', '开始时间', '完成时间', '类型', '审批意见'];
const DATA_ROW_AS_COLUMNS = ['1', '工资确认', '工资申请确认', '童琳', '-', '2026-11-16 10:13:24', '2026-11-16 14:34:54', '4小时21分29秒362毫秒'];

describe('R62-① 数据行不得冒充表头列', () => {
  const ev = baseEvidence({
    tables: [
      { columns: REAL_COLUMNS, rowCount: 24 },
      { columns: DATA_ROW_AS_COLUMNS, rowCount: 0 },
    ],
    actionEntries: [{ actionKind: 'list', text: '列表', observed: true, triggerable: true }],
    coverageKeys: [
      'list.display',
      ...REAL_COLUMNS.map((c) => `list.column.${c}`),
      ...DATA_ROW_AS_COLUMNS.map((c) => `list.column.${c}`),
    ],
  });

  it('⛔ expected 不得出现数据值列名（日期 / 时长 / 纯数字 / 人名值）', () => {
    const rows = generateActionScenarios(profile('list', '列表'), ev, ctx('列表'));
    const text = rows.map((r) => `${r.operation} ${r.expected}`).join('\n');
    expect(text).not.toContain('2026-11-16');
    expect(text).not.toContain('4小时21分29秒');
    expect(text).not.toContain('童琳');
    expect(text).not.toContain('工资申请确认');
  });

  it('真实列名仍必须保留，且列数按真实列统计', () => {
    const rows = generateActionScenarios(profile('list', '列表'), ev, ctx('列表'));
    const text = rows.map((r) => r.expected).join('\n');
    expect(text).toContain('流程名称');
    expect(text).toContain('类型');
    expect(text).toContain(`等 ${REAL_COLUMNS.length} 列`);
  });
});

describe('R62-② 字段名装饰与 DOM 路径标识符不得进文案', () => {
  const ev = baseEvidence({
    actionKind: 'query',
    fields: [
      { name: '*撤回原因：\n                \n                      必填', selector: '#a', ref: '#a' },
      { name: '必填', selector: '#b', ref: '#b', required: true },
      { name: 'cust.custNature', selector: '#c', ref: '#c' },
      { name: '客户名称', selector: '#d', ref: '#d' },
    ],
    coverageKeys: [
      'query.field.*撤回原因：\n                \n                      必填',
      'query.field.必填',
      'query.field.cust.custNature',
      'query.field.客户名称',
    ],
  });

  it('⛔ 不得写出「*…必填」「保持【必填】为空」「cust.custNature」', () => {
    const rows = generateActionScenarios(profile('query', '查询'), ev, ctx('查询'));
    const text = rows.map((r) => `${r.operation} ${r.expected}`).join('\n');
    expect(text).not.toContain('*撤回原因');
    expect(text).not.toContain('cust.custNature');
    expect(text).not.toMatch(/【必填】/);
  });

  it('真实字段名仍要出现（归一化不是一刀切丢弃）', () => {
    const rows = generateActionScenarios(profile('query', '查询'), ev, ctx('查询'));
    const text = rows.map((r) => `${r.operation} ${r.expected}`).join('\n');
    expect(text).toContain('撤回原因');
  });
});

describe('R62-③ 新增入口 / 新增准备不得是同一条用例', () => {
  const ev = baseEvidence({
    actionKind: 'create',
    states: ['base', 'create'],
    fields: [{ name: '名称', selector: '#name', ref: '#name', required: true }],
    actionEntries: [{ actionKind: 'create', text: '新增', observed: true, triggerable: false }],
    coverageKeys: ['create.entry', 'create.ready'],
  });

  it('⛔ 两条 Step 的 expected 不得逐字相同（用户反馈的重复问题）', () => {
    const rows = generateActionScenarios(profile('create', '新增'), ev, ctx('新增'));
    const exps = rows.map((r) => r.expected);
    expect(new Set(exps).size).toBe(exps.length);
  });

  it('新增准备应是「核对表单字段/按钮」的前置场景，而非再一次提交', () => {
    const rows = generateActionScenarios(profile('create', '新增'), ev, ctx('新增'));
    const prepare = rows.find((r) => r.coverageKey === 'create.ready');
    expect(prepare).toBeDefined();
    expect(prepare?.operation).not.toContain('后执行提交');
    expect(prepare?.expected).not.toContain('提交成功后');
  });

  it('⛔ 字段名只是「必填」标记时，必填校验场景不得因占位符残留被整条丢弃', () => {
    const markerEv = baseEvidence({
      actionKind: 'create', states: ['base', 'create'],
      fields: [{ name: '必填', selector: '#m', ref: '#m', required: true }],
      actionEntries: [{ actionKind: 'create', text: '新增', observed: true }],
      coverageKeys: ['create.entry', 'create.ready', 'create.required.必填'],
    });
    const rows = generateActionScenarios(profile('create', '新增'), markerEv, ctx('新增'));
    const required = rows.find((r) => r.coverageKey === 'exception.required');
    expect(required).toBeDefined();
    expect(required?.operation).not.toMatch(/【必填】|\[\]/);
    expect(required?.operation).toContain('必填');
    expect(rows.length).toBeGreaterThanOrEqual(3);
  });
});
