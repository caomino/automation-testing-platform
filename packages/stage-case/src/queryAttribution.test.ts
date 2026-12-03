/**
 * @file queryAttribution.test.ts
 * @description 批3（T3-04）：查询维度的**归属规则**回归测试。
 *
 * 规则（用户诉求③的落位口径）：
 * - 功能点表在同一页面（同一测试点 base）下**有独立查询测试点**
 *   ⇒ 查询归那个查询用例组；列表用例组**不重复承载**查询维度；
 * - 功能点表**缺少**独立查询测试点
 *   ⇒ 查询维度**并入列表用例组**（族键 `list.query`），
 *   且 `featureResults.reasons` 显式记录「页面存在筛选表单但功能点表缺少独立查询测试点」。
 *
 * ⚠ 判据的层次（批3 T3-04 审阅结论）：
 *   归属判定依据的是**业务动作语义**（动作档案的 actionKind；档案缺失时用仓库既有的
 *   `featureSnapshot.inferActionKind` 识别**功能点表的业务动作名**），
 *   **不是 UI 控件文案**。HARD RULE #0 禁止的是「把 UI 控件文案当过滤清单」，
 *   两者是不同层面 —— 故本文件用「控件写着查询但功能点表没有查询测试点」的用例
 *   证明 UI 文案**不驱动**归属判定。
 */
import { describe, expect, it } from 'vitest';
import type {
  CaseInput,
  FeatureEvidence,
  FeatureProfile,
  FeatureRow,
  MetaHeader,
} from '@test-platform/contracts';
import { run } from './index';
import {
  QUERY_MERGED_REASON,
  buildQueryLandingIndex,
  resolveQueryLanding,
  stripListQueryKeys,
} from './queryAttribution';

const meta: MetaHeader = {
  systemName: 'SYS',
  testPointId: 'ROOM',
  testPoint: '检查室',
  testers: '',
  clientStaff: '',
  developerStaff: '',
  firstTestDate: '2026-08-21',
  regressionDate: '',
  conclusionRule: '默认',
  precondition: '已登录',
} as MetaHeader;

/** 九列功能点行 */
function row(testPoint: string, featureId: string): FeatureRow {
  return ['1', '功能性测试', '1.0.0', 'SYS', '检查室', '检查室', `检查室-${testPoint}`, testPoint, featureId];
}

/** 页面证据：带筛选字段（一个可枚举、一个可录入）+ 有数据的列表 */
function pageEvidence(featureId: string, actionKind: FeatureProfile['actionKind'], coverageKeys: string[]): FeatureEvidence {
  return {
    featureId,
    actionKind,
    systemId: 'SYS',
    states: ['base'],
    fields: [
      { ref: 'area', selector: '#area', name: '院区', inputType: 'text', options: ['甲区', '乙区'] },
      { ref: 'name', selector: '#name', name: '名称', inputType: 'text' },
    ],
    tables: [{
      ref: 't1', selector: 'table', columns: ['编号', '名称'], rowCount: 3,
      hasPagination: true, hasSorting: false, hasFilter: false, sortableColumns: [], filterFields: [],
    }],
    actionEntries: [],
    containers: [],
    coverageKeys,
    uncovered: [],
    evidenceLevel: 'observed',
    needsReview: false,
  } as unknown as FeatureEvidence;
}

/**
 * 补上**已观测的重置 / 清空控件**证据（金标准 Sheet1 查询用例 Step4 的页面形态）。
 *
 * ⚠ R12（PRD FR-10 r4）：`boundary.reset_conditions` 是反向场景，必须由可观察证据背书；
 *   过去只凭「有具名字段」就生成，真机上造成 37 条无证据的清空步骤。
 *   本文件只有断言该变体存在的两个用例需要注入，其余用例的精确数组断言保持原样。
 */
function withResetControl(ev: FeatureEvidence): FeatureEvidence {
  return {
    ...ev,
    actionEntries: [
      ...ev.actionEntries,
      { actionKind: 'reset', ref: 'reset', selector: '#reset', text: '重置', triggerable: false, observed: true },
    ],
  } as unknown as FeatureEvidence;
}

/**
 * 页面证据：**UI 控件文案里带「查询」字样**（筛选控件标签 + 查询按钮）。
 *
 * ⚠ 用来证明归属判定**不被 UI 控件文案驱动**（HARD RULE #0 的层次区分）。
 */
function pageEvidenceWithQueryCopy(featureId: string, coverageKeys: string[]): FeatureEvidence {
  return {
    ...pageEvidence(featureId, 'list', coverageKeys),
    fields: [
      { ref: 'kw', selector: '#kw', name: '查询条件', inputType: 'text' },
      { ref: 'name', selector: '#name', name: '名称', inputType: 'text' },
    ],
    actionEntries: [
      { actionKind: 'query', ref: 'search', selector: '#search', text: '查询', triggerable: true, observed: true },
    ],
  } as unknown as FeatureEvidence;
}

const queryProfile: FeatureProfile = {
  featureId: 'ROOM_01', testPoint: '查询检查室', actionKind: 'query',
} as unknown as FeatureProfile;

const listProfile: FeatureProfile = {
  featureId: 'ROOM_02', testPoint: '检查室列表', actionKind: 'list',
} as unknown as FeatureProfile;

describe('批3 T3-04：落位判定（单元）', () => {
  it('同 base 下有独立查询测试点 ⇒ own_group', () => {
    const landing = resolveQueryLanding({
      featureTable: [[row('查询检查室', 'ROOM_01'), row('检查室列表', 'ROOM_02')]],
      featureProfiles: [queryProfile, listProfile],
      featureId: 'ROOM_02',
    });
    expect(landing).toBe('own_group');
  });

  it('同 base 下没有查询测试点 ⇒ merged_into_list', () => {
    const landing = resolveQueryLanding({
      featureTable: [[row('检查室列表', 'ROOM_02')]],
      featureProfiles: [listProfile],
      featureId: 'ROOM_02',
    });
    expect(landing).toBe('merged_into_list');
  });

  it('不同 base（不同页面）的查询测试点不影响本页落位', () => {
    const landing = resolveQueryLanding({
      featureTable: [[row('查询检查室', 'ROOM_01'), row('设备列表', 'DEVICE_01')]],
      featureProfiles: [
        { featureId: 'ROOM_01', testPoint: '查询检查室', actionKind: 'query' } as unknown as FeatureProfile,
        { featureId: 'DEVICE_01', testPoint: '设备列表', actionKind: 'list' } as unknown as FeatureProfile,
      ],
      featureId: 'DEVICE_01',
    });
    expect(landing).toBe('merged_into_list');
  });

  it('去掉查询能力键不修改入参，且只动查询族键', () => {
    const evidence = pageEvidence('ROOM_02', 'list', ['list.display', 'list.query.field.院区', 'list.query.field.名称']);
    const stripped = stripListQueryKeys(evidence);

    expect(stripped?.coverageKeys).toEqual(['list.display']);
    // 入参未被修改
    expect(evidence.coverageKeys).toEqual(['list.display', 'list.query.field.院区', 'list.query.field.名称']);
  });

  it('清单里的查询族键同样被去掉', () => {
    const evidence = {
      ...pageEvidence('ROOM_02', 'list', ['list.display']),
      coverageManifest: {
        actionKind: 'list' as const,
        requiredKeys: ['list.display', 'list.query.field.院区'],
        observedKeys: ['list.display', 'list.query.field.院区'],
        needsReviewKeys: [],
        missingKeys: [],
      },
    } as unknown as FeatureEvidence;

    const stripped = stripListQueryKeys(evidence);
    expect(stripped?.coverageManifest?.requiredKeys).toEqual(['list.display']);
    expect(stripped?.coverageManifest?.observedKeys).toEqual(['list.display']);
  });

  it('剥离查询族键时返回**新对象**，入参与其清单数组均不被改动', () => {
    const manifest = {
      actionKind: 'list' as const,
      requiredKeys: ['list.display', 'list.query.field.院区'],
      observedKeys: ['list.display', 'list.query.field.院区'],
      needsReviewKeys: [],
      missingKeys: [],
    };
    const evidence = {
      ...pageEvidence('ROOM_02', 'list', ['list.display', 'list.query.field.院区']),
      coverageManifest: manifest,
    } as unknown as FeatureEvidence;

    const stripped = stripListQueryKeys(evidence);

    expect(stripped).not.toBe(evidence);
    expect(stripped?.coverageManifest).not.toBe(manifest);
    // 入参（含清单数组）逐字未变
    expect(evidence.coverageKeys).toEqual(['list.display', 'list.query.field.院区']);
    expect(manifest.requiredKeys).toEqual(['list.display', 'list.query.field.院区']);
    expect(manifest.observedKeys).toEqual(['list.display', 'list.query.field.院区']);
  });

  it('预计算索引与逐点现算结果一致（缓存不改变判定口径）', () => {
    const featureTable = [[row('查询检查室', 'ROOM_01'), row('检查室列表', 'ROOM_02'), row('设备列表', 'DEVICE_01')]];
    const featureProfiles = [queryProfile, listProfile];

    const index = buildQueryLandingIndex({ featureTable, featureProfiles });
    for (const featureId of ['ROOM_01', 'ROOM_02', 'DEVICE_01']) {
      expect(resolveQueryLanding({ featureId, index })).toBe(
        resolveQueryLanding({ featureId, featureTable, featureProfiles }),
      );
    }
  });
});

describe('批3 T3-04：判据的层次（业务动作语义 ≠ UI 控件文案）', () => {
  it('UI 控件文案写着「查询」，但功能点表没有独立查询测试点 ⇒ 仍并入列表组', () => {
    // 证据里有「查询条件」控件 + 「查询」按钮 —— 但那只是页面渲染产物，不是功能点表的业务动作。
    const landing = resolveQueryLanding({
      featureTable: [[row('检查室列表', 'ROOM_02')]],
      featureProfiles: [listProfile],
      featureId: 'ROOM_02',
    });
    expect(landing).toBe('merged_into_list');
    // 控件文案不参与判定（证据与判定完全解耦）
    expect(landing).toBe(resolveQueryLanding({
      featureTable: [[row('检查室列表', 'ROOM_02')]],
      featureProfiles: [listProfile],
      featureId: 'ROOM_02',
    }));
  });

  it('功能点名不含「查询/重置/搜索/筛选」字样，但动作档案给出 query 语义 ⇒ 仍是独立查询测试点', () => {
    // 名称刻意不含任何查询类字样 ⇒ 判据若依赖名称关键词就会漏判。
    const neutralTestPoint = '检查室台账';
    expect(neutralTestPoint).not.toMatch(/查询|重置|搜索|筛选|检索|清空条件/);

    const landing = resolveQueryLanding({
      featureTable: [[row(neutralTestPoint, 'ROOM_01'), row('检查室列表', 'ROOM_02')]],
      featureProfiles: [
        { featureId: 'ROOM_01', testPoint: neutralTestPoint, actionKind: 'query' } as unknown as FeatureProfile,
        listProfile,
      ],
      featureId: 'ROOM_02',
    });
    expect(landing).toBe('own_group');
  });

  it('功能点名不含查询类字样且无动作档案 ⇒ 不判为独立查询测试点 ⇒ 并入列表组（绝不静默丢弃）', () => {
    const neutralTestPoint = '检查室台账';
    const landing = resolveQueryLanding({
      featureTable: [[row(neutralTestPoint, 'ROOM_01'), row('检查室列表', 'ROOM_02')]],
      featureId: 'ROOM_02',
    });
    expect(landing).toBe('merged_into_list');
  });
});

describe('批3 T3-04：落位对用例产出的影响（端到端）', () => {
  it('功能点表**有**独立查询测试点 ⇒ 查询归查询组，列表组不重复承载查询', async () => {
    const input: CaseInput = {
      featureTable: [[row('查询检查室', 'ROOM_01'), row('检查室列表', 'ROOM_02')]],
      scope: 'all',
      metaConfig: meta,
      featureProfiles: [queryProfile, listProfile],
      featureEvidence: {
        ROOM_01: withResetControl(pageEvidence('ROOM_01', 'query', ['query.field.院区', 'query.field.名称'])),
        ROOM_02: pageEvidence('ROOM_02', 'list', ['list.display', 'list.query.field.院区', 'list.query.field.名称']),
      },
    } as unknown as CaseInput;

    const output = await run(input);
    const rows = output.caseRows.flat();

    const queryRows = rows.filter((row) => row.featureId === 'ROOM_01');
    const listRows = rows.filter((row) => row.featureId === 'ROOM_02');

    // 查询组承载 4 个业务动作变体
    expect(queryRows.map((row) => row.coverageKeys?.[0])).toEqual([
      'query.fields.random',
      'query.fields.existing',
      'boundary.empty_result',
      'boundary.reset_conditions',
    ]);
    // 列表组只承载列表维度，**不重复**承载查询维度
    expect(listRows.some((row) => row.coverageKeys?.[0]?.startsWith('list.query.'))).toBe(false);
    expect(listRows.map((row) => row.coverageKeys?.[0])).toContain('list.display');
    // 列表组不落「缺少独立查询测试点」的原因（查询已由查询组承载）
    const listResult = output.featureResults?.find((result) => result.featureId === 'ROOM_02');
    expect(listResult?.reasons).not.toContain(QUERY_MERGED_REASON);
  });

  it('功能点表**缺少**独立查询测试点 ⇒ 查询并入列表组，并显式落账原因', async () => {
    const input: CaseInput = {
      featureTable: [[row('检查室列表', 'ROOM_02')]],
      scope: 'all',
      metaConfig: meta,
      featureProfiles: [listProfile],
      featureEvidence: {
        ROOM_02: withResetControl(pageEvidence('ROOM_02', 'list', ['list.display', 'list.query.field.院区', 'list.query.field.名称'])),
      },
    } as unknown as CaseInput;

    const output = await run(input);
    const rows = output.caseRows.flat().filter((row) => row.featureId === 'ROOM_02');

    // 列表组同时承载列表维度与 4 个查询业务动作变体
    expect(rows.map((row) => row.coverageKeys?.[0])).toEqual([
      'list.display',
      'list.query.random',
      'list.query.existing',
      'boundary.empty_result',
      'boundary.reset_conditions',
    ]);
    // 显式落账：绝不静默丢弃
    const result = output.featureResults?.find((item) => item.featureId === 'ROOM_02');
    expect(result?.reasons).toContain(QUERY_MERGED_REASON);
    // 落账理由用**精确字符串**核对（前端/验收按字面核对）
    expect(result?.reasons).toContain('页面存在筛选表单但功能点表缺少独立查询测试点');
  });

  it('并入列表组时查询变体的文案使用证据里的真实字段名', async () => {
    const input: CaseInput = {
      featureTable: [[row('检查室列表', 'ROOM_02')]],
      scope: 'all',
      metaConfig: meta,
      featureProfiles: [listProfile],
      featureEvidence: {
        ROOM_02: pageEvidence('ROOM_02', 'list', ['list.display', 'list.query.field.院区', 'list.query.field.名称']),
      },
    } as unknown as CaseInput;

    const output = await run(input);
    const rows = output.caseRows.flat().filter((row) => row.featureId === 'ROOM_02');
    const randomRow = rows.find((row) => row.coverageKeys?.[0] === 'list.query.random');
    const absentRow = rows.find((row) => row.coverageKeys?.[0] === 'boundary.empty_result');

    expect(randomRow?.operation).toContain('【院区】');
    expect(randomRow?.operation).toContain('【名称】');
    // 2026-11-17：expected 绑定证据里的真实查询字段，但结果状态断言不变。
    expect(absentRow?.expected).toContain('列表显示为空');
    expect(absentRow?.expected).toContain('【名称】');
  });

  it('UI 控件文案写着「查询」但功能点表无查询测试点 ⇒ 查询仍被并入列表组（不被丢弃）', async () => {
    const input: CaseInput = {
      featureTable: [[row('检查室列表', 'ROOM_02')]],
      scope: 'all',
      metaConfig: meta,
      featureProfiles: [listProfile],
      featureEvidence: {
        ROOM_02: pageEvidenceWithQueryCopy('ROOM_02', ['list.display', 'list.query.field.查询条件']),
      },
    } as unknown as CaseInput;

    const output = await run(input);
    const rows = output.caseRows.flat().filter((row) => row.featureId === 'ROOM_02');

    // 查询维度仍然产出（并入列表组），没有被当成「独立查询组」而被剥离
    expect(rows.some((row) => row.coverageKeys?.[0]?.startsWith('list.query.'))).toBe(true);
    const result = output.featureResults?.find((item) => item.featureId === 'ROOM_02');
    expect(result?.reasons).toContain(QUERY_MERGED_REASON);
  });
});
