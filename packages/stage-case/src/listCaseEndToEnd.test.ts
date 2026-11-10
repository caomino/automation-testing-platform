import { describe, it, expect } from 'vitest';
import type { FeatureEvidence, FeatureProfile, FeatureRow, MetaHeader } from '@test-platform/contracts';
import { run } from './index';
import { observedListCoverageKeys } from './actionScenarioEngine';
import { normalizeCoverageKeyFamilies } from './coverageKeyFamily';

/**
 * 列表用例**端到端产物核对**（批2 · T2-05）。
 *
 * 跑**完整引擎**（run()：证据 → 场景 → 用例行 → 工作簿），用**真实 OA 形状**的
 * 列表证据（10 个列名）核对最终产物：
 *   ① 该列表功能点只产出 1~3 步（旧实现按列展开成 12 步）；
 *   ② expected 含全部 10 个列名（列名不丢）；
 *   ③ operation 不含机械序号前缀、单行、句末无句号。
 *
 * ⚠ 单测必须**离线**：证据为构造数据，不依赖实库。
 */

const META: MetaHeader = {
  systemName: 'OA',
  testPointId: 'F_LIST_E2E',
  testPoint: '列表展示',
  testers: '测试员',
  clientStaff: '',
  developerStaff: '',
  firstTestDate: '2026-11-11',
  regressionDate: '',
  conclusionRule: '默认',
  precondition: '已登录',
};

/** 真实 OA 列表形状的 10 个列名（对应用户截图里的列表列） */
const OA_COLUMNS = [
  '序号', '流程名称', '流程编号', '流程类型', '申请人',
  '申请时间', '当前处理人', '状态', '耗时', '操作',
];

const FEATURE_ID = 'F_LIST_E2E';

function featureRow(): FeatureRow {
  return ['1', '功能性测试', '1.0.0', 'OA', '我的流程', '我的流程', '我的流程', '列表展示', FEATURE_ID];
}

function oaListEvidence(): FeatureEvidence {
  return {
    featureId: FEATURE_ID,
    systemId: 'OA',
    featureRevision: 'rev1',
    pageEntry: 'https://oa.invalid/my-flow',
    pageUrl: 'https://oa.invalid/my-flow',
    actionKind: 'list',
    states: ['base'],
    fields: [],
    tables: [{
      ref: 'flow-table',
      selector: 'table',
      columns: OA_COLUMNS,
      rowCount: 12,
      hasPagination: false,
      hasSorting: false,
      hasFilter: false,
      sortableColumns: [],
      filterFields: [],
    }],
    actionEntries: [],
    containers: [],
    evidenceLevel: 'observed',
    coverageKeys: [],
    needsReview: false,
    uncovered: [],
  } as unknown as FeatureEvidence;
}

describe('T2-05：列表用例端到端产物核对（OA 形状，10 列）', () => {
  it('折叠前后步数对照：折叠前 12 个候选键 ⇒ 折叠后 1 步', () => {
    const evidence = oaListEvidence();
    // 折叠前的候选覆盖键（旧实现「1 键 = 1 步」⇒ 12 步，与用户截图一致：
    // Step1 list.display / Step2 list.headers / Step3~12 list.column.*）
    const rawKeys = observedListCoverageKeys(evidence);
    expect(rawKeys).toHaveLength(12);
    expect(rawKeys.filter((key) => key.startsWith('list.column.'))).toHaveLength(10);
    // 折叠后：1 个族 ⇒ 1 步
    const families = normalizeCoverageKeyFamilies(rawKeys, evidence);
    expect(families).toHaveLength(1);
    expect(families[0].familyKey).toBe('list.display');
    // 列名集合完整保留
    expect(families[0].labels).toEqual(OA_COLUMNS);
  });

  it('该列表功能点只产出 1~3 步（旧实现为 12 步）', async () => {
    const output = await run({
      featureTable: [[featureRow()]],
      scope: 'all',
      metaConfig: META,
      featureProfiles: [
        { featureId: FEATURE_ID, testPoint: '列表展示', actionKind: 'list' } as FeatureProfile,
      ],
      featureEvidence: { [FEATURE_ID]: oaListEvidence() },
    });
    const rows = output.caseRows.flat().filter((row) => row.featureId === FEATURE_ID);
    expect(rows.length).toBeGreaterThanOrEqual(1);
    expect(rows.length).toBeLessThanOrEqual(3);
  });

  it('expected 含全部 10 个列名（列名不丢、不截断）', async () => {
    const output = await run({
      featureTable: [[featureRow()]],
      scope: 'all',
      metaConfig: META,
      featureProfiles: [
        { featureId: FEATURE_ID, testPoint: '列表展示', actionKind: 'list' } as FeatureProfile,
      ],
      featureEvidence: { [FEATURE_ID]: oaListEvidence() },
    });
    const rows = output.caseRows.flat().filter((row) => row.featureId === FEATURE_ID);
    const listStep = rows.find((row) => row.coverageKeys?.includes('list.display'));
    expect(listStep).toBeDefined();
    for (const column of OA_COLUMNS) {
      expect(listStep!.expected).toContain(column);
    }
    // 10 个列名全部出现在**同一句** expected 里（不拆散到多步）
    expect(listStep!.expected).toContain(OA_COLUMNS.join('、'));
  });

  it('operation 不含机械序号前缀、单行、句末无句号', async () => {
    const output = await run({
      featureTable: [[featureRow()]],
      scope: 'all',
      metaConfig: META,
      featureProfiles: [
        { featureId: FEATURE_ID, testPoint: '列表展示', actionKind: 'list' } as FeatureProfile,
      ],
      featureEvidence: { [FEATURE_ID]: oaListEvidence() },
    });
    const rows = output.caseRows.flat().filter((row) => row.featureId === FEATURE_ID);
    for (const row of rows) {
      expect(row.operation).not.toMatch(/^\s*\d+\s*[.、]/);
      expect(row.operation).not.toContain('\n');
      expect(row.operation).not.toMatch(/[。.]\s*$/);
      expect(row.expected).not.toMatch(/[。.]\s*$/);
    }
  });

  it('Step 编号连续且与用例编号绑定（一个功能点 = 一个用例编号 + 连续 Step）', async () => {
    const output = await run({
      featureTable: [[featureRow()]],
      scope: 'all',
      metaConfig: META,
      featureProfiles: [
        { featureId: FEATURE_ID, testPoint: '列表展示', actionKind: 'list' } as FeatureProfile,
      ],
      featureEvidence: { [FEATURE_ID]: oaListEvidence() },
    });
    const rows = output.caseRows.flat().filter((row) => row.featureId === FEATURE_ID);
    expect(rows.map((row) => row.step)).toEqual(rows.map((_, index) => `Step${index + 1}`));
    expect(rows.every((row) => row.caseNo === FEATURE_ID)).toBe(true);
  });

  it('产物中不再出现逐列覆盖键（list.column.* 已折叠）', async () => {
    const output = await run({
      featureTable: [[featureRow()]],
      scope: 'all',
      metaConfig: META,
      featureProfiles: [
        { featureId: FEATURE_ID, testPoint: '列表展示', actionKind: 'list' } as FeatureProfile,
      ],
      featureEvidence: { [FEATURE_ID]: oaListEvidence() },
    });
    const rows = output.caseRows.flat().filter((row) => row.featureId === FEATURE_ID);
    const keys = rows.flatMap((row) => row.coverageKeys ?? []);
    expect(keys.some((key) => key.startsWith('list.column.'))).toBe(false);
    expect(keys).toContain('list.display');
  });
});
