import { describe, it, expect } from 'vitest';
import type { FeatureEvidence, FeatureProfile } from '@test-platform/contracts';
import { generateActionScenarios } from './actionScenarioEngine';

/**
 * 批次 E（2026-10-27）：Step 精细度 —— 把**实测到的真实列名**写进 Step 文案。
 *
 * ⚠ 批2（T2-02）形态更新：列表用例**收敛为族级步数**后，
 *   「真实列名」的落点从 operation + expected 两处，改为**只落在 expected**
 *   （金标准句式：operation 一句动作，expected 复述列名清单）。
 *   逐列成步已不再成立（list.display / list.headers / list.column.* 折叠为 1 步）。
 */

function profile(actionKind: FeatureProfile['actionKind'] = 'list'): FeatureProfile {
  return {
    featureId: 'SYS_XGL_YHGL_01',
    testPoint: '列表展示',
    actionKind,
    pageUrl: 'https://x.com/system/user',
    source: 'web',
  };
}

function evidenceWithColumns(columns: string[]): FeatureEvidence {
  return {
    featureId: 'SYS_XGL_YHGL_01',
    systemId: 'SYS',
    featureRevision: 'rev1',
    pageEntry: 'https://x.com/system/user',
    fields: [],
    tables: [{
      ref: 't1', selector: 'table',
      columns,
      rowCount: 3, hasPagination: true, hasSorting: false, hasFilter: false,
      sortableColumns: [], filterFields: [],
    }],
    actionEntries: [],
    containers: [],
    states: ['base'],
    coverageKeys: [],
    uncovered: [],
    evidenceLevel: 'observed',
    needsReview: false,
  } as unknown as FeatureEvidence;
}

const ctx = { subModule: '用户管理', featureName: '用户管理', testPoint: '列表展示', precondition: '已登录' };

describe('批次E：Step 注入真实列名（批2 族级步数形态）', () => {
  it('list.display 的预期结果复述真实列名', () => {
    const columns = ['审核名称', '权限子菜单', '审核申请', '列表显示'];
    const candidates = generateActionScenarios(profile('list'), evidenceWithColumns(columns), ctx);
    const display = candidates.find((c) => c.coverageKey === 'list.display');
    expect(display).toBeDefined();
    expect(display!.expected).toContain('审核名称');
    expect(display!.expected).toContain('权限子菜单');
    expect(display!.expected).toContain('等字段信息');
  });

  it('list.display 的操作说明是**一句动作**（不再把列名塞进 operation）', () => {
    const columns = ['用户ID', '登录名称'];
    const candidates = generateActionScenarios(profile('list'), evidenceWithColumns(columns), ctx);
    const display = candidates.find((c) => c.coverageKey === 'list.display');
    expect(display!.operation).toContain('查看当前页面的列表数据内容');
    expect(display!.operation).not.toMatch(/^\s*\d+\s*[.、]/);
    expect(display!.operation).not.toContain('\n');
  });

  it('表头与列名合并进同一 Step（list.headers 不再单独成步）', () => {
    const columns = ['用户ID', '登录名称'];
    const candidates = generateActionScenarios(profile('list'), evidenceWithColumns(columns), ctx);
    expect(candidates.filter((c) => c.coverageKey === 'list.headers')).toHaveLength(0);
    const display = candidates.find((c) => c.coverageKey === 'list.display');
    expect(display!.expected).toContain('用户ID');
    expect(display!.expected).toContain('登录名称');
  });

  it('无实测列名时，文案不出现空清单', () => {
    const candidates = generateActionScenarios(profile('list'), evidenceWithColumns([]), ctx);
    const display = candidates.find((c) => c.coverageKey === 'list.display');
    expect(display).toBeDefined();
    expect(display!.operation).toContain('查看当前页面的列表数据内容');
    expect(display!.expected).not.toContain('等字段信息');
    // ⚠ 预期结果句末不带句号（金标准口径，T1-03）
    expect(display!.expected).not.toMatch(/[。.]\s*$/);
  });

  it('list.column.X 列族折叠为 1 步，列名全量出现在 expected', () => {
    const columns = ['用户ID', '登录名称', '所属部门'];
    const candidates = generateActionScenarios(profile('list'), evidenceWithColumns(columns), ctx);
    // 逐列键不再单独成步
    expect(candidates.filter((c) => c.coverageKey.startsWith('list.column.'))).toHaveLength(0);
    // 列族只产出 1 步
    const columnFamily = candidates.filter((c) => c.coverageKey === 'list.display');
    expect(columnFamily).toHaveLength(1);
    // 列名全量落在 expected 里（一个不少）
    for (const column of columns) {
      expect(columnFamily[0].expected).toContain(column);
    }
    expect(columnFamily[0].expected).toContain('用户ID、登录名称、所属部门');
  });
});
