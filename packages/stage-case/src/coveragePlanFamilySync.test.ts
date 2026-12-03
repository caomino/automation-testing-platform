import { describe, expect, it } from 'vitest';
import type { CaseRow, FeatureEvidence, FeatureProfile, FeatureRow } from '@test-platform/contracts';
import { planCoverage } from './coveragePlanner';
import { sanitizeCaseRowsAgainstFeatureRows } from './caseRows';
import { buildCoverageManifest, generateActionScenarios } from './actionScenarioEngine';

/**
 * 覆盖规划器 / 用例行 与族键真源同步（批2 · T2-03）回归测试。
 *
 * 目标：`coveragePlanner`、`caseRows`、`actionScenarioEngine` 三处**共用同一个**
 * 族键归一真源（coverageKeyFamily），避免出现第三套派生实现、各算各的。
 */

const COLUMNS = ['列一', '列二', '列三'];

function listEvidence(featureId = 'LIST_FAMILY', columns: string[] = COLUMNS): FeatureEvidence {
  return {
    featureId,
    actionKind: 'list',
    states: ['base'],
    fields: [],
    tables: [{
      ref: 't1',
      selector: 'table',
      columns,
      rowCount: 2,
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

function listProfile(featureId = 'LIST_FAMILY'): FeatureProfile {
  return { featureId, testPoint: '列表', actionKind: 'list' };
}

const ctx = { featureName: '列表', subModule: '列表', testPoint: '列表' };

describe('T2-03：覆盖规划器与族键真源同源', () => {
  it('normal 类分母按**族级**计（3 列列表只占 1 个分母位）', () => {
    const plan = planCoverage('list', listEvidence());
    const normalReason = plan.reasons.find((reason) => reason.startsWith('[normal]'));
    expect(normalReason).toBeDefined();
    expect(normalReason).toContain('list.display');
    // 折叠后不再出现逐列键
    expect(normalReason).not.toContain('list.column.');
    expect(plan.decisions.normal).toBe('covered');
  });

  it('证据 manifest 里带 raw list.column.* 时归一为族键', () => {
    const evidence = {
      ...listEvidence(),
      coverageManifest: {
        actionKind: 'list' as const,
        requiredKeys: ['list.display', 'list.headers', 'list.column.列一', 'list.column.列二'],
        observedKeys: ['list.display', 'list.headers', 'list.column.列一', 'list.column.列二'],
        needsReviewKeys: [],
      },
    } as unknown as FeatureEvidence;
    const plan = planCoverage('list', evidence);
    const normalReason = plan.reasons.find((reason) => reason.startsWith('[normal]')) ?? '';
    expect(normalReason).toContain('list.display');
    expect(normalReason).not.toContain('list.column.');
  });

  it('清单与用例产出**完全同一套**覆盖键（口径同源，无第三套派生）', () => {
    const evidence = listEvidence();
    const profile = listProfile();
    const manifest = buildCoverageManifest(profile, evidence, ctx);
    const candidates = generateActionScenarios(profile, evidence, ctx);
    expect(new Set(manifest.requiredKeys)).toEqual(new Set(candidates.map((c) => c.coverageKey)));
    expect(new Set(manifest.observedKeys)).toEqual(
      new Set(candidates.filter((c) => c.evidenceLevel === 'observed').map((c) => c.coverageKey)),
    );
  });
});

describe('T2-03：用例行与族键真源同源', () => {
  const featureRow: FeatureRow = [
    '1', '功能性测试', '1.0.0', 'SYS', '模块', '模块', '模块-列表', '列表', 'LIST_FAMILY',
  ];

  function caseRow(coverageKeys: string[]): CaseRow {
    return {
      caseNo: 'LIST_FAMILY',
      content: '列表',
      step: 'Step1',
      operation: '在【列表】页面，查看当前页面的列表数据内容',
      expected: '列表正常展示列一、列二、列三等字段信息',
      firstResult: '\\',
      regressionResult: '\\',
      conclusion: '\\',
      id: 'LIST_FAMILY__list.display',
      featureId: 'LIST_FAMILY',
      targetTestPoint: '列表',
      scenarioId: 'LIST_FAMILY__list.display',
      coverageKeys,
      evidenceLevel: 'observed',
      needsReview: false,
    };
  }

  it('行带 raw list.column.* 键时，不报「缺少 coverageKey」（族键口径一致）', () => {
    const issues = sanitizeCaseRowsAgainstFeatureRows(
      [[caseRow(['list.column.列一'])]],
      [[featureRow]],
      [listProfile()],
      { LIST_FAMILY: listEvidence('LIST_FAMILY', COLUMNS.slice(0, 2)) },
    );
    expect(issues.filter((issue) => issue.message.includes('缺少 coverageKey'))).toEqual([]);
  });

  it('行带族键时同样通过（幂等）', () => {
    const issues = sanitizeCaseRowsAgainstFeatureRows(
      [[caseRow(['list.display'])]],
      [[featureRow]],
      [listProfile()],
      { LIST_FAMILY: listEvidence('LIST_FAMILY', COLUMNS.slice(0, 2)) },
    );
    expect(issues.filter((issue) => issue.message.includes('缺少 coverageKey'))).toEqual([]);
  });
});
