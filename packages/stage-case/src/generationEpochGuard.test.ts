/**
 * @file generationEpochGuard.test.ts
 * @description 回归测试：2026-10-30「生成测试用例表格与实际功能点不符 + 大批量报错」修复。
 *
 * 背景（真实事故，OA 系统）：
 *   功能点表 86 行（前端本地转换产出，ID 形如 OA_XZGL_GSGL_01）
 *   vs featurePaths/provenance 27 条（后端 stage-feature，ID 形如 OA_WDBG_WDLC_01）
 *   vs 已落库用例 149 行（上一代，ID 形如 OA_DHQH_WDLC_01）
 *   ⇒ 三代 ID 命名空间互不相交 ⇒ 二次探索只采到 5 个功能点 ⇒ 全量 needs_review
 *   ⇒ 命中「保留当前产物」分支 ⇒ **上一代 149 行被当本代结果返回**（用户看到的直接症状）。
 *
 * 本文件覆盖：
 *   修 2 —— 代际守卫：历史产物与当前功能点表不同代时**不得**保留。
 *   修 3 —— 无入口路径（上游数据缺失）的功能点**不得**进入浏览器探索范围。
 */
import { describe, it, expect } from 'vitest';
import { run } from './index.js';
import type { CaseInput, CaseRow, CaseSheet } from '@test-platform/contracts';

/** 构造一张九列功能点表（只用契约的 9 列，索引 8 = 测试点标识） */
function featureTableRow(seq: number, testPointId: string, testPoint: string): string[] {
  return [String(seq), '功能性测试', '', 'oa', '行政管理', '工时管理', '工时填报', testPoint, testPointId];
}

const metaConfig = {
  systemName: 'oa',
  testPointId: 'OA_XZGL_GSGL',
  testPoint: '工时填报',
  testers: '测试员',
  clientStaff: '委托单位人员',
  developerStaff: '开发单位人员',
  firstTestDate: '2026-10-30',
  regressionDate: '2026-10-30',
  conclusionRule: '一致则通过',
  precondition: '已登录',
};

function makeSheet(name: string, rows: CaseRow[]): CaseSheet {
  return {
    sheetName: name,
    meta: { ...metaConfig },
    rows,
    colWidths: [18, 16, 8, 34, 34, 14, 14, 12],
  };
}

/** 上一代产物行（ID 不属于当前功能点表） */
function legacyRow(caseNo: string): CaseRow {
  return {
    caseNo,
    content: '列表',
    step: 'Step 1',
    operation: '1. 进入【旧页面】的【列表】页面',
    expected: '旧页面的列表正常展示',
    firstResult: '\\',
    regressionResult: '\\',
    conclusion: '\\',
    id: `${caseNo}__list.display`,
    featureId: caseNo,
    targetTestPoint: '列表',
    scenarioId: `${caseNo}__list.display`,
    scenarioName: '列表默认展示',
    priority: 'P0',
    coverageKeys: ['list.display'],
    evidenceLevel: 'observed',
    needsReview: false,
    origin: 'system_generated',
    confidence: 1,
  };
}

describe('代际守卫（修 2）：功能点换代后不得保留上一代用例产物', () => {
  const currentTable = [[featureTableRow(1, 'OA_XZGL_GSGL_01', '列表')]];

  it('历史产物的 caseNo 不属于当前功能点表 ⇒ 不得被当成本批结果返回', async () => {
    const legacyWorkbook = [makeSheet('旧页面', [legacyRow('OA_DHQH_WDLC_01')])];
    const output = await run({
      featureTable: currentTable,
      scope: 'all',
      metaConfig,
      systemId: 'sys-1',
      featurePaths: {},
      featureProfiles: [],
      featureEvidence: {},
      currentCaseWorkbook: legacyWorkbook,
    } as unknown as CaseInput);

    const returnedCaseNos = output.caseWorkbook.flatMap((s) => s.rows.map((r) => r.caseNo));
    expect(returnedCaseNos).not.toContain('OA_DHQH_WDLC_01');
    // 同一代（当前表 ID）时才允许保留
    expect(returnedCaseNos.every((id) => currentTable.flat().some((row) => row[8] === id))).toBe(true);
  });

  it('历史产物的 caseNo 属于当前功能点表（同代）⇒ 允许保留', async () => {
    const sameGenWorkbook = [makeSheet('工时填报', [legacyRow('OA_XZGL_GSGL_01')])];
    const output = await run({
      featureTable: currentTable,
      scope: 'all',
      metaConfig,
      systemId: 'sys-1',
      featurePaths: {},
      featureProfiles: [],
      featureEvidence: {},
      currentCaseWorkbook: sameGenWorkbook,
    } as unknown as CaseInput);

    const returnedCaseNos = output.caseWorkbook.flatMap((s) => s.rows.map((r) => r.caseNo));
    expect(returnedCaseNos).toContain('OA_XZGL_GSGL_01');
  });
});

describe('needs_review 原因分类（修 3）：无入口路径 vs 证据不足', () => {
  it('功能点既无 featurePaths 也无证据 ⇒ 状态为 needs_review（不伪造用例行）', async () => {
    const output = await run({
      featureTable: [[featureTableRow(1, 'OA_XZGL_GSGL_01', '列表')]],
      scope: 'all',
      metaConfig,
      systemId: 'sys-1',
      featurePaths: {},
      featureProfiles: [],
      featureEvidence: {},
    } as unknown as CaseInput);

    const result = output.featureResults?.[0];
    expect(result?.status).not.toBe('generated');
    // 不得产生任何用例行（无证据不生成占位内容）
    expect(output.caseWorkbook.flatMap((s) => s.rows)).toHaveLength(0);
  });
});
