/**
 * @file placeholderFreeContent.test.ts
 * @description R65 内容级审计发现的 5 行违规红测试（真库 74 点离线审计）。
 *
 * ## 违规样本
 * ① 3 行 `exception.required`：「保持页面带必填约束的字段为空后执行提交」——
 *    证据里唯一 required 字段的名字是纯标记「必填」（采集侧把弹窗 label 抄了进来），
 *    归一后为空 ⇒ 族成员没有可用实体名 ⇒ 渲染层回落成泛化占位文案。
 * ② 2 行查询变体：「在【请选择时间】查询条件中录入…」——
 *    采集侧把控件 placeholder 当成字段名，写进用例后既不是真实字段、也不可执行。
 *
 * ## 修法（HARD RULE #0）
 * · 纯标记名（归一后为空）**不派生字段级覆盖键** ⇒ 不臆造「必填字段」；
 * · UI 通用提示前缀（placeholder 惯例，跨系统 / 跨语言）只在**展示名**层剥离，
 *   与既有「必填 / 必选」通用约定同源，不是任何系统的文案清单；
 * · ⛔ 不按「名字重复」过滤：真库里「项目名称」「申请人姓名」重复 2 次是**真实字段**，
 *   按重复过滤会误杀真证据（五次「修过头」教训）。
 *
 * ⛔ 本文件中文串只作测试断言，不进入任何产品判据。
 */
import { describe, expect, it } from 'vitest';
import { generateActionScenarios, type ActionScenarioContext } from './actionScenarioEngine';
import { normalizeDisplayEntityName } from './companyStyle';
import { planCoverage } from './coveragePlanner';
import type { FeatureEvidence, FeatureProfile } from '@test-platform/contracts';

const CTX: ActionScenarioContext = {
  featureName: '', subModule: '我的办公', testPoint: '新增申请', pageName: '页面甲',
};

const profile = (actionKind: FeatureProfile['actionKind']): FeatureProfile => ({
  featureId: 'FP_R65', testPoint: '测试点', actionKind,
}) as unknown as FeatureProfile;

function baseEvidence(): FeatureEvidence {
  return {
    featureId: 'FP_R65', actionKind: 'create', states: ['base'],
    fields: [], tables: [], actionEntries: [], containers: [],
    evidenceLevel: 'observed', coverageKeys: [], needsReview: false, uncovered: [],
  } as unknown as FeatureEvidence;
}

/** 真库 OA_WDBG_BZJSQ_02 形态：唯一 required 字段叫「必填」（纯标记）。 */
function dirtyRequiredEvidence(): FeatureEvidence {
  const ev = baseEvidence();
  ev.fields = [
    { name: '*撤回原因：\n                \n                      必填' },
    { name: '必填', required: true },
  ] as any;
  ev.tables = [{
    ref: 't', selector: '#t', columns: ['序号', '流程名称', '申请人', '申请时间'],
    rowCount: 12, hasFilter: false, hasEmptyState: false, hasPagination: false, hasSorting: false,
  }] as any;
  return ev;
}

/** 真库 OA_WDBG_QJSQ_03 形态：placeholder 被当成查询字段名（且重复出现）。 */
function placeholderQueryEvidence(): FeatureEvidence {
  const ev = baseEvidence();
  ev.actionKind = 'list';
  ev.fields = [
    { name: '请选择时间', inputType: 'text' },
    { name: '请选择时间', inputType: 'text' },
    { name: '必填', required: true },
  ] as any;
  ev.tables = [{
    ref: 't', selector: '#t', columns: ['序号', '角色名称', '开始时间', '完成时间', '任务耗时'],
    rowCount: 12, hasFilter: false, hasEmptyState: false, hasPagination: false, hasSorting: false,
  }] as any;
  ev.coverageKeys = [
    'list.display', 'list.headers', 'list.column.序号', 'list.column.角色名称',
    'list.column.开始时间', 'list.column.完成时间', 'list.column.任务耗时',
    'list.query.field.请选择时间', 'list.query.field.必填',
  ];
  return ev;
}

describe('R65 内容级：泛化占位与 placeholder 字段名不得进用例', () => {
  it('纯标记名「必填」不派生字段级键，也不写「页面带必填约束的字段」', () => {
    const ev = dirtyRequiredEvidence();
    const rows = generateActionScenarios(profile('create'), ev, CTX);
    const text = rows.map((r) => `${r.operation} ${r.expected}`).join('\n');
    expect(text).not.toContain('页面带必填约束的字段');
    expect(text).not.toContain('页面对应字段');
    expect(text).not.toContain('【必填】');
    // 诚实降级：没有真实必填字段 ⇒ 不臆造 required 场景
    expect(rows.some((r) => r.coverageKey === 'exception.required')).toBe(false);
    // 覆盖清单与产物同源：不得出现「清单要但没产出」
    expect(planCoverage('create', ev).decisions.exception).not.toBe('covered');
  });

  it('UI 通用提示前缀在展示名层剥离：请选择时间 ⇒ 时间', () => {
    expect(normalizeDisplayEntityName('请选择时间')).toBe('时间');
    expect(normalizeDisplayEntityName('请输入名称')).toBe('名称');
    expect(normalizeDisplayEntityName('Please select date')).toBe('date');
    // 真实字段名不得被误伤
    expect(normalizeDisplayEntityName('项目名称')).toBe('项目名称');
    expect(normalizeDisplayEntityName('申请人姓名')).toBe('申请人姓名');
    // 带格式串的 placeholder 仍整条丢弃（R63 已锁）
    expect(normalizeDisplayEntityName('请选择时间,格式：yyyy-MM-dd HH:mm:ss')).toBe('');
  });

  it('查询变体不写「请选择时间」，且反向/正向场景都保留', () => {
    const rows = generateActionScenarios(profile('list'), placeholderQueryEvidence(), CTX);
    const text = rows.map((r) => `${r.operation} ${r.expected}`).join('\n');
    expect(text).not.toContain('请选择时间');
    expect(rows.some((r) => r.coverageKey === 'boundary.empty_result')).toBe(true);
    expect(rows.some((r) => r.coverageKey === 'list.query.existing')).toBe(true);
    expect(text).toContain('【时间】');
  });

  it('防误杀：真实字段名重复出现时仍进文案（不按重复名过滤）', () => {
    const ev = baseEvidence();
    ev.actionKind = 'create';
    ev.fields = [
      { name: '项目名称', required: true },
      { name: '项目名称', required: true },
      { name: '申请人姓名' },
    ] as any;
    ev.coverageKeys = ['create.required.项目名称', 'create.required.申请人姓名'];
    ev.states = ['base', 'create'];
    ev.actionEntries = [{ actionKind: 'create', text: '新建', observed: true, triggerable: true }] as any;
    const rows = generateActionScenarios(profile('create'), ev, CTX);
    const text = rows.map((r) => `${r.operation} ${r.expected}`).join('\n');
    expect(text).toContain('项目名称');
    expect(rows.length).toBeGreaterThan(0);
  });
});
