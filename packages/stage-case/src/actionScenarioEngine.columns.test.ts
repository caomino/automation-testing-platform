import { describe, it, expect } from 'vitest';
import type { FeatureEvidence, FeatureProfile } from '@test-platform/contracts';
import { generateActionScenarios } from './actionScenarioEngine';

/**
 * 批次 E（2026-10-27）：Step 精细度 —— 把**实测到的真实列名**写进 Step 文案。
 *
 * 目标形态（用户截图）：列表类用例的「输入及操作说明」与「预期结果」都要复述真实列名，
 * 例如「查看列表区域显示的审核名称、权限子菜单…列和内容」/
 * 「列表区域正常展示，列显示完整，审核名称、权限子菜单…等列均可正常显示」。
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

describe('批次E：Step 注入真实列名', () => {
  it('list.display 的操作说明与预期结果都复述真实列名', () => {
    const columns = ['审核名称', '权限子菜单', '审核申请', '列表显示'];
    const candidates = generateActionScenarios(profile('list'), evidenceWithColumns(columns), ctx);
    const display = candidates.find((c) => c.coverageKey === 'list.display');
    expect(display).toBeDefined();
    expect(display!.operation).toContain('审核名称');
    expect(display!.operation).toContain('权限子菜单');
    expect(display!.expected).toContain('审核名称');
    expect(display!.expected).toContain('列显示完整');
  });

  it('list.headers 复述真实列标题', () => {
    const columns = ['用户ID', '登录名称'];
    const candidates = generateActionScenarios(profile('list'), evidenceWithColumns(columns), ctx);
    const headers = candidates.find((c) => c.coverageKey === 'list.headers');
    expect(headers).toBeDefined();
    expect(headers!.operation).toContain('用户ID');
    expect(headers!.expected).toContain('登录名称');
  });

  it('无实测列名时，文案与改动前一致（不出现空清单）', () => {
    const candidates = generateActionScenarios(profile('list'), evidenceWithColumns([]), ctx);
    const display = candidates.find((c) => c.coverageKey === 'list.display');
    expect(display).toBeDefined();
    expect(display!.operation).toContain('查看列表区域的默认数据、加载状态和提示信息');
    expect(display!.operation).not.toContain('等列');
    // ⚠ 预期结果句末不带句号（金标准口径，T1-03）：「列表区域可读取，页面无异常」
    expect(display!.expected).toBe('列表区域可读取，页面无异常');
  });

  it('list.column.X 逐列生成 Step（列名逐条出现）', () => {
    const columns = ['用户ID', '登录名称', '所属部门'];
    const candidates = generateActionScenarios(profile('list'), evidenceWithColumns(columns), ctx);
    const columnSteps = candidates.filter((c) => c.coverageKey.startsWith('list.column.'));
    expect(columnSteps.map((c) => c.coverageKey).sort())
      .toEqual(['list.column.所属部门', 'list.column.用户ID', 'list.column.登录名称']);
    for (const step of columnSteps) {
      // 公司风格用中文方括号：【用户ID】
      expect(step.operation).toMatch(/查看表格列 【.+?】 的列标题和单元格内容/);
    }
  });
});
