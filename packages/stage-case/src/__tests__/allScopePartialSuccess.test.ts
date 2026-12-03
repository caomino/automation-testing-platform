/**
 * R30 回归：全量生成「部分失败」时，本批已成功产出的用例组必须可见。
 *
 * 真机事故（2026-11-16，ruoyi 全量 142 点）：
 *   featureResults = generated 78 / evidence_missing 60 / needs_review 4，
 *   但 scope='all' 命中 `!allFeaturesGenerated` ⇒ 直接返回 input.currentCaseWorkbook
 *   ⇒ 78 个本批成功组全部被丢弃，屏④ 仍显示上一代 8 个用例。
 *
 * 契约边界：
 *   - 本批**零**成功组 ⇒ 仍保留历史产物（不得因全量失败清空用户成果）；
 *   - 本批**有**成功组 ⇒ 成功组必须出现在产物中，历史只保留人工编辑行。
 */
import { describe, it, expect } from 'vitest';
import { run } from '../index';
import type {
  CaseRow,
  CaseSheet,
  FeatureEvidence,
  FeatureProfile,
  FeatureRow,
  MetaHeader,
} from '@test-platform/contracts';

const meta: MetaHeader = {
  systemName: '演示系统',
  testPointId: 'DEMO_M_S',
  testPoint: '演示页',
  testers: ' tester',
  clientStaff: ' client',
  developerStaff: ' developer',
  firstTestDate: '2026-11-16',
  regressionDate: '',
  conclusionRule: '全部通过为合格',
  precondition: '已登录',
};

function fp(testPointId: string, testPoint: string): FeatureRow {
  return ['1', '功能性测试', '3.1', '演示系统', 'M', 'S', testPoint, testPoint, testPointId];
}

function evidence(featureId: string): FeatureEvidence {
  return {
    featureId,
    actionKind: 'create',
    states: ['base', 'create'],
    fields: [
      { ref: 'name', selector: '#name', name: '姓名', required: true },
      { ref: 'phone', selector: '#phone', name: '手机号', pattern: '^1\\d{10}$' },
    ],
    tables: [],
    actionEntries: [
      { actionKind: 'create', ref: 'save', selector: '#save', text: '保存', triggerable: false, observed: true },
    ],
    containers: [],
    evidenceLevel: 'observed',
    coverageKeys: ['create.ready', 'create.required.姓名', 'create.pattern.手机号'],
    needsReview: false,
    uncovered: [],
  };
}

const profile = (featureId: string, testPoint: string): FeatureProfile => ({
  featureId,
  testPoint,
  actionKind: 'create',
});

/** 上一代产物：一条人工编辑行 + 一条系统生成行（都属当前功能点表，避免异代剔除干扰）。 */
function historicalWorkbook(): CaseSheet[] {
  const row = (caseNo: string, manual: boolean): CaseRow => ({
    caseNo,
    content: '列表',
    step: 'Step1',
    operation: `在【${caseNo}】页面，查看当前页面的列表数据内容`,
    expected: '列表正常展示数据',
    firstResult: '\\',
    regressionResult: '\\',
    conclusion: '\\',
    id: `historical-${caseNo}`,
    featureId: caseNo,
    targetTestPoint: '历史测试点',
    scenarioId: `${caseNo}__list.display`,
    coverageKeys: ['list.display'],
    evidenceLevel: 'observed' as const,
    needsReview: false,
    origin: manual ? 'user_edited' : 'system_generated',
    ...(manual ? { manualEdited: true } : {}),
  });
  return [
    {
      sheetName: 'S',
      meta,
      rows: [row('HISTORY_MANUAL', true), row('READY', false)],
    },
  ];
}

const caseNos = (sheets: CaseSheet[]): string[] =>
  [...new Set(sheets.flatMap((sheet) => sheet.rows.map((r) => r.caseNo)))];

describe('全量生成部分失败时的产物可见性', () => {
  it('1 成功 + 1 失败且有历史产物 ⇒ 本批成功组必须出现在 caseWorkbook', async () => {
    const out = await run({
      featureTable: [[fp('READY', '新增'), fp('MISSING', '导出')]],
      scope: 'all',
      metaConfig: meta,
      featureProfiles: [profile('READY', '新增'), profile('MISSING', '导出')],
      featureEvidence: { READY: evidence('READY') },
      currentCaseWorkbook: historicalWorkbook(),
    });

    expect((out.featureResults ?? []).map((r) => r.status).sort()).toEqual(['evidence_missing', 'generated']);
    // 本批生成的 READY 组必须可见；不能只剩上一代产物。
    const generatedRows = out.caseWorkbook.flatMap((s) => s.rows)
      .filter((r) => r.featureId === 'READY' && r.origin !== 'user_edited');
    expect(generatedRows.length).toBeGreaterThan(0);
    expect(generatedRows.every((r) => r.batchId === out.generation?.batchId)).toBe(true);
  });

  it('部分失败时历史人工编辑行不得丢失', async () => {
    const out = await run({
      featureTable: [[fp('READY', '新增'), fp('MISSING', '导出')]],
      scope: 'all',
      metaConfig: meta,
      featureProfiles: [profile('READY', '新增'), profile('MISSING', '导出')],
      featureEvidence: { READY: evidence('READY') },
      currentCaseWorkbook: historicalWorkbook(),
    });

    const manual = out.caseWorkbook.flatMap((s) => s.rows).filter((r) => r.origin === 'user_edited');
    expect(manual.map((r) => r.id)).toContain('historical-HISTORY_MANUAL');
  });

  it('本批零成功组 ⇒ 保留历史产物（守住全量失败不清空的契约）', async () => {
    const current = historicalWorkbook();
    const before = structuredClone(current);
    const out = await run({
      featureTable: [[fp('READY', '新增'), fp('MISSING', '导出')]],
      scope: 'all',
      metaConfig: meta,
      featureProfiles: [profile('READY', '新增'), profile('MISSING', '导出')],
      featureEvidence: {},
      currentCaseWorkbook: current,
    });

    expect((out.featureResults ?? []).every((r) => r.status === 'evidence_missing')).toBe(true);
    expect(caseNos(out.caseWorkbook).sort()).toEqual(caseNos(before).sort());
  });
});
