/**
 * @file queryVariants.test.ts
 * @description 批3（T3-03）：查询族**展开为业务动作变体**的单元测试。
 *
 * ## 目标
 * 金标准实测：查询类用例的步骤是**业务动作变体**（随机取值 / 用已有数据反查 /
 * 查不存在的数据 / 清空条件），**不是**「一个字段一步」。本文件钉死：
 * ① 变体集合由**证据**决定（缺可枚举控件 ⇒ 无随机取值变体；缺列表数据 ⇒ 无已有数据变体）；
 * ② 变体文案使用**证据里的真实字段名**，⛔ 不硬编码控件名；
 * ③ 预期结果**可判定**（含可观察判断，不是「功能正常」类空泛）；
 * ④ 覆盖清单与用例产出**同一套键**（清单↔产出同源不漂移）。
 */
import { describe, it, expect } from 'vitest';
import type { FeatureEvidence, FeatureProfile } from '@test-platform/contracts';
import { buildCoverageManifest, generateActionScenarios } from './actionScenarioEngine';

const ctx = { featureName: '检查室', subModule: '检查室', testPoint: '查询' };

/** 造一个证据包：字段（可枚举 / 可录入）+ 可选表格 */
function evidenceOf(options: {
  fields?: FeatureEvidence['fields'];
  tables?: FeatureEvidence['tables'];
  coverageKeys?: string[];
  actionKind?: FeatureEvidence['actionKind'];
  /**
   * 是否**观测到**「重置 / 清空」控件。默认 true —— 本文件夹具模拟金标准
   * Sheet1 查询用例的页面（含【重置】按钮）。R12 起 `boundary.reset_conditions`
   * 必须以此结构化证据为前提（FR-10 r4）；传 false 可验证无证据时的诚实降级。
   */
  withResetControl?: boolean;
}): FeatureEvidence {
  return {
    featureId: 'TP_QUERY',
    actionKind: options.actionKind ?? 'query',
    systemId: 'SYS',
    featureRevision: 'rev_1',
    pageEntry: 'https://demo.example.com/room',
    fields: options.fields ?? [],
    tables: options.tables ?? [],
    actionEntries: options.withResetControl === false ? [] : [
      { actionKind: 'reset', ref: 'reset', selector: '#reset', text: '重置', triggerable: false, observed: true },
    ],
    containers: [],
    states: ['base'],
    coverageKeys: options.coverageKeys ?? [],
    uncovered: [],
    evidenceLevel: 'observed',
    needsReview: false,
  } as unknown as FeatureEvidence;
}

/** 有可选项的下拉字段 */
function enumField(name: string, options: string[] = ['甲', '乙']): FeatureEvidence['fields'][number] {
  return { ref: name, selector: `#${name}`, name, options, inputType: 'text' } as unknown as FeatureEvidence['fields'][number];
}

/** 可录入的文本字段 */
function textField(name: string): FeatureEvidence['fields'][number] {
  return { ref: name, selector: `#${name}`, name, inputType: 'text' } as unknown as FeatureEvidence['fields'][number];
}

/** 有数据的列表 */
function listTable(rowCount = 3): FeatureEvidence['tables'][number] {
  return {
    ref: 't1', selector: 'table', columns: ['编号', '名称'], rowCount,
    hasPagination: false, hasSorting: false, hasFilter: false, sortableColumns: [], filterFields: [],
  } as unknown as FeatureEvidence['tables'][number];
}

const queryProfile: FeatureProfile = {
  featureId: 'TP_QUERY', testPoint: '查询', actionKind: 'query',
} as unknown as FeatureProfile;

const listProfile: FeatureProfile = {
  featureId: 'TP_LIST', testPoint: '列表', actionKind: 'list',
} as unknown as FeatureProfile;

describe('批3 T3-03：查询族展开为业务动作变体', () => {
  it('证据齐备（可枚举控件 + 可录入控件 + 列表数据）⇒ 展开出 4 个业务动作变体', () => {
    const evidence = evidenceOf({
      fields: [enumField('院区'), textField('名称')],
      tables: [listTable()],
      coverageKeys: ['query.field.院区', 'query.field.名称'],
    });

    const candidates = generateActionScenarios(queryProfile, evidence, ctx);
    const keys = candidates.map((c) => c.coverageKey);

    expect(keys).toEqual([
      'query.fields.random',
      'query.fields.existing',
      'boundary.empty_result',
      'boundary.reset_conditions',
    ]);
    // 步号连续
    expect(candidates.map((c) => c.step)).toEqual(['Step1', 'Step2', 'Step3', 'Step4']);
  });

  it('无可枚举控件 ⇒ 不生成「随机取值」变体（诚实降级，不臆造下拉框）', () => {
    const evidence = evidenceOf({
      fields: [textField('名称')],
      tables: [listTable()],
      coverageKeys: ['query.field.名称'],
    });

    const keys = generateActionScenarios(queryProfile, evidence, ctx).map((c) => c.coverageKey);
    expect(keys).not.toContain('query.fields.random');
    expect(keys).toContain('query.fields.existing');
    expect(keys).toContain('boundary.empty_result');
    expect(keys).toContain('boundary.reset_conditions');
  });

  it('无列表数据 ⇒ 不生成「用已有数据反查」变体', () => {
    const evidence = evidenceOf({
      fields: [enumField('院区'), textField('名称')],
      tables: [],
      coverageKeys: ['query.field.院区', 'query.field.名称'],
    });

    const keys = generateActionScenarios(queryProfile, evidence, ctx).map((c) => c.coverageKey);
    expect(keys).not.toContain('query.fields.existing');
    expect(keys).toContain('query.fields.random');
    expect(keys).toContain('boundary.empty_result');
    expect(keys).toContain('boundary.reset_conditions');
  });

  it('只读字段不可录入 ⇒ 不生成「查不存在的数据 / 用已有数据反查」变体', () => {
    const readonly = {
      ref: '名称', selector: '#名称', name: '名称', inputType: 'text', readonly: true,
    } as unknown as FeatureEvidence['fields'][number];
    const evidence = evidenceOf({
      fields: [enumField('院区'), readonly],
      tables: [listTable()],
      coverageKeys: ['query.field.院区', 'query.field.名称'],
    });

    const keys = generateActionScenarios(queryProfile, evidence, ctx).map((c) => c.coverageKey);
    expect(keys).not.toContain('boundary.empty_result');
    expect(keys).not.toContain('query.fields.existing');
    // 清空条件由**夹具里已观测的重置控件**支撑 ⇒ 仍成立（R12：旧注释「只要求有具名字段」已作废）
    expect(keys).toContain('boundary.reset_conditions');
  });

  it('变体文案使用证据里的真实字段名（⛔ 不硬编码控件名）', () => {
    const evidence = evidenceOf({
      fields: [enumField('所属单位'), textField('业务名称')],
      tables: [listTable()],
      coverageKeys: ['query.field.所属单位', 'query.field.业务名称'],
    });

    const candidates = generateActionScenarios(queryProfile, evidence, ctx);
    const random = candidates.find((c) => c.coverageKey === 'query.fields.random');
    const absent = candidates.find((c) => c.coverageKey === 'boundary.empty_result');
    const reset = candidates.find((c) => c.coverageKey === 'boundary.reset_conditions');

    expect(random?.operation).toContain('【所属单位】');
    expect(random?.operation).toContain('【业务名称】');
    expect(absent?.operation).toContain('【业务名称】');
    expect(reset?.operation).toContain('【所属单位】');
  });

  it('预期结果可判定（含可观察判断，不是空泛表达）', () => {
    const evidence = evidenceOf({
      fields: [enumField('院区'), textField('名称')],
      tables: [listTable()],
      coverageKeys: ['query.field.院区', 'query.field.名称'],
    });

    const candidates = generateActionScenarios(queryProfile, evidence, ctx);
    const expectedOf = (key: string) => candidates.find((c) => c.coverageKey === key)?.expected ?? '';

    // 2026-11-17：expected 改为绑定证据里的真实字段名（降低跨功能点重复率）。
    // 这里按「可判定 + 携带真实字段名」做语义断言，不固化整句措辞。
    expect(expectedOf('query.fields.random')).toContain('【院区】');
    expect(expectedOf('query.fields.random')).toContain('显示匹配的数据');
    expect(expectedOf('query.fields.existing')).toContain('显示匹配的数据');
    expect(expectedOf('boundary.empty_result')).toContain('显示为空');
    expect(expectedOf('boundary.reset_conditions')).toContain('全量数据记录');
    // 不得出现公司明令禁止的空泛表达
    for (const candidate of candidates) {
      expect(candidate.expected).not.toMatch(/功能正常|结果正确|系统正常/);
      expect(candidate.operation).not.toMatch(/点击相关按钮|输入相关信息|填写相关信息/);
    }
  });

  it('无表格证据时不说「列表」（不臆造列表）', () => {
    const evidence = evidenceOf({
      fields: [textField('名称')],
      tables: [],
      coverageKeys: ['query.field.名称'],
    });

    const candidates = generateActionScenarios(queryProfile, evidence, ctx);
    const absent = candidates.find((c) => c.coverageKey === 'boundary.empty_result');
    expect(absent?.expected).toContain('结果区显示为空');
  });

  it('并入列表组的查询族同样展开为变体（场景名区分落位）', () => {
    const evidence = evidenceOf({
      actionKind: 'list',
      fields: [enumField('院区'), textField('名称')],
      tables: [listTable()],
      coverageKeys: ['list.display', 'list.query.field.院区', 'list.query.field.名称'],
    });

    const candidates = generateActionScenarios(listProfile, evidence, ctx);
    const keys = candidates.map((c) => c.coverageKey);
    expect(keys).toContain('list.display');
    expect(keys).toContain('list.query.random');
    expect(keys).toContain('list.query.existing');
    expect(keys).toContain('boundary.empty_result');
    expect(keys).toContain('boundary.reset_conditions');
    expect(candidates.find((c) => c.coverageKey === 'list.query.random')?.scenarioName).toContain('列表内查询');
  });

  it('覆盖清单与用例产出是**同一套键**（清单↔产出不漂移）', () => {
    const evidence = evidenceOf({
      fields: [enumField('院区'), textField('名称')],
      tables: [listTable()],
      coverageKeys: ['query.field.院区', 'query.field.名称'],
    });

    const manifest = buildCoverageManifest(queryProfile, evidence, ctx);
    const candidates = generateActionScenarios(queryProfile, evidence, ctx);
    expect(new Set(manifest.requiredKeys)).toEqual(new Set(candidates.map((c) => c.coverageKey)));
    expect(new Set(manifest.observedKeys)).toEqual(
      new Set(candidates.filter((c) => c.evidenceLevel === 'observed').map((c) => c.coverageKey)),
    );
  });

  it('变体键不会被折回父族（族与变体是不同层级）', () => {
    const evidence = evidenceOf({
      fields: [textField('名称')],
      tables: [],
      coverageKeys: ['query.field.名称'],
    });

    const manifest = buildCoverageManifest(queryProfile, evidence, ctx);
    expect(manifest.requiredKeys).not.toContain('query.fields');
    // ⚠ 2026-11-13（反向场景独立成条）：正向变体在查询族，反向变体在边界族
    //   ⇒ 变体键**不会**被折回父族，但也不再寄生在父族名下。
    expect(manifest.requiredKeys).toContain('boundary.empty_result');
    expect(manifest.requiredKeys).toContain('boundary.reset_conditions');
    expect(manifest.requiredKeys.every((key) => key.startsWith('query.fields.') || key.startsWith('boundary.'))).toBe(true);
  });
});
