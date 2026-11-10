import { describe, it, expect } from 'vitest';
import type { FeatureEvidence, FeatureProfile } from '@test-platform/contracts';
import { generateActionScenarios } from './actionScenarioEngine';

/**
 * 列表用例形态（批2 · T2-02）回归测试。
 *
 * 目标形态（公司金标准 Sheet1 纯「列表展示」类 15 条实测，步数分布 {1:6, 2:7, 3:2}）：
 *   - 列表用例收敛到 **1~3 步**（旧实现按列展开：一个 10 列的列表功能点被摊成 12 步）；
 *   - operation 是**一句动作**，不带机械序号前缀、单行、句末无句号；
 *   - expected 复述**全部列名**（列名不丢）。
 *
 * ⚠ 本文件使用**构造的假列名**，证明形态判据与具体系统无关（HARD RULE #0）。
 */

function listProfile(featureId = 'F_LIST_SHAPE'): FeatureProfile {
  return {
    featureId,
    testPoint: '列表展示',
    actionKind: 'list',
    pageUrl: 'https://example.invalid/list',
    source: 'web',
  };
}

interface TableOptions {
  columns?: string[];
  hasPagination?: boolean;
  hasSorting?: boolean;
  sortableColumns?: string[];
  hasFilter?: boolean;
  filterFields?: string[];
  hasEmptyState?: boolean;
}

function listEvidence(options: TableOptions = {}, featureId = 'F_LIST_SHAPE'): FeatureEvidence {
  return {
    featureId,
    actionKind: 'list',
    states: ['base'],
    fields: [],
    tables: [{
      ref: 't1',
      selector: 'table',
      columns: options.columns ?? [],
      rowCount: 3,
      hasPagination: options.hasPagination ?? false,
      hasSorting: options.hasSorting ?? false,
      hasFilter: options.hasFilter ?? false,
      sortableColumns: options.sortableColumns ?? [],
      filterFields: options.filterFields ?? [],
      hasEmptyState: options.hasEmptyState ?? false,
    }],
    actionEntries: [],
    containers: [],
    evidenceLevel: 'observed',
    coverageKeys: [],
    needsReview: false,
    uncovered: [],
  } as unknown as FeatureEvidence;
}

const ctx = { featureName: '列表展示', subModule: '列表展示', testPoint: '列表展示' };

/** 10 个列名（构造的假列名，非任何真实系统） */
const TEN_COLUMNS = ['列一', '列二', '列三', '列四', '列五', '列六', '列七', '列八', '列九', '列十'];

describe('列表用例形态：步数收敛', () => {
  it('10 列的列表功能点产出 1~3 步（不再按列展开）', () => {
    const candidates = generateActionScenarios(listProfile(), listEvidence({ columns: TEN_COLUMNS }), ctx);
    expect(candidates.length).toBeGreaterThanOrEqual(1);
    expect(candidates.length).toBeLessThanOrEqual(3);
  });

  it('列族折叠为单一步（不再出现逐列的 list.column.* 步）', () => {
    const candidates = generateActionScenarios(listProfile(), listEvidence({ columns: TEN_COLUMNS }), ctx);
    expect(candidates.filter((candidate) => candidate.coverageKey.startsWith('list.column.'))).toHaveLength(0);
    expect(candidates.filter((candidate) => candidate.coverageKey === 'list.headers')).toHaveLength(0);
    expect(candidates.filter((candidate) => candidate.coverageKey === 'list.display')).toHaveLength(1);
  });

  it('expected 复述全部列名（列名不丢）', () => {
    const candidates = generateActionScenarios(listProfile(), listEvidence({ columns: TEN_COLUMNS }), ctx);
    const display = candidates.find((candidate) => candidate.coverageKey === 'list.display');
    expect(display).toBeDefined();
    for (const column of TEN_COLUMNS) {
      expect(display!.expected).toContain(column);
    }
  });

  it('列名清单不截断（列名多时也全量列出）', () => {
    const many = Array.from({ length: 30 }, (_, index) => `列${index + 1}`);
    const candidates = generateActionScenarios(listProfile(), listEvidence({ columns: many }), ctx);
    const display = candidates.find((candidate) => candidate.coverageKey === 'list.display');
    expect(display!.expected).toContain('列1、列2、列3');
    expect(display!.expected).toContain('列29、列30');
  });
});

describe('列表用例形态：文案句式', () => {
  it('operation 是一句动作：无机械序号前缀、单行、句末无句号', () => {
    const candidates = generateActionScenarios(listProfile(), listEvidence({ columns: TEN_COLUMNS }), ctx);
    for (const candidate of candidates) {
      expect(candidate.operation).not.toMatch(/^\s*\d+\s*[.、]/);
      expect(candidate.operation).not.toContain('\n');
      expect(candidate.operation).not.toMatch(/[。.]\s*$/);
      expect(candidate.operation.startsWith('在【')).toBe(true);
    }
  });

  it('expected 句末无句号（金标准口径）', () => {
    const candidates = generateActionScenarios(listProfile(), listEvidence({ columns: TEN_COLUMNS }), ctx);
    for (const candidate of candidates) {
      expect(candidate.expected).not.toMatch(/[。.]\s*$/);
    }
  });

  it('expected 以「列表正常展示」起头并以「等字段信息」收尾（金标准句式）', () => {
    const candidates = generateActionScenarios(listProfile(), listEvidence({ columns: TEN_COLUMNS }), ctx);
    const display = candidates.find((candidate) => candidate.coverageKey === 'list.display');
    expect(display!.expected).toMatch(/^列表正常展示.+等字段信息$/);
  });

  it('operation 走「查看当前页面的列表数据内容」这一句动作（金标准句式）', () => {
    const candidates = generateActionScenarios(listProfile(), listEvidence({ columns: TEN_COLUMNS }), ctx);
    const display = candidates.find((candidate) => candidate.coverageKey === 'list.display');
    expect(display!.operation).toContain('查看当前页面的列表数据内容');
  });

  it('无实测列名时不臆造列名清单', () => {
    const candidates = generateActionScenarios(listProfile(), listEvidence({ columns: [] }), ctx);
    const display = candidates.find((candidate) => candidate.coverageKey === 'list.display');
    expect(display).toBeDefined();
    expect(display!.expected).not.toContain('等字段信息');
    expect(display!.operation).toContain('查看当前页面的列表数据内容');
  });
});

describe('列表用例形态：族键继承成员的观测状态', () => {
  it('历史证据带逐列键时，折叠出的族键仍是「已观测」（不得降级为待复核）', () => {
    const evidence = {
      ...listEvidence({ columns: TEN_COLUMNS }),
      coverageKeys: ['list.display', 'list.headers', 'list.column.列一', 'list.search.筛选字段'],
    } as unknown as FeatureEvidence;
    const candidates = generateActionScenarios(listProfile(), evidence, ctx);
    for (const candidate of candidates) {
      expect(candidate.needsReview).toBe(false);
      expect(candidate.evidenceLevel).toBe('observed');
    }
    // 逐字段筛选键折叠成的族键同样是已观测
    const search = candidates.find((candidate) => candidate.coverageKey === 'list.search');
    expect(search).toBeDefined();
    expect(search!.needsReview).toBe(false);
  });

  it('清单 observedKeys 带逐列键、但无表格证据时，族键仍继承已观测状态', () => {
    // 回归用例：族键本身不在 observedKeys 里，只有它的成员在 ⇒ 必须继承成员的观测状态。
    // 若不继承，该用例会被误降级为待复核（列表用例明明已观测却标成待复核）。
    const evidence = {
      featureId: 'F_LIST_SHAPE',
      actionKind: 'list',
      states: ['base'],
      fields: [],
      tables: [],
      actionEntries: [],
      containers: [],
      evidenceLevel: 'observed',
      coverageKeys: [],
      coverageManifest: {
        actionKind: 'list' as const,
        requiredKeys: ['list.column.列一'],
        observedKeys: ['list.column.列一'],
        needsReviewKeys: [],
      },
      needsReview: false,
      uncovered: [],
    } as unknown as FeatureEvidence;
    const candidates = generateActionScenarios(listProfile(), evidence, ctx);
    const display = candidates.find((candidate) => candidate.coverageKey === 'list.display');
    expect(display).toBeDefined();
    expect(display!.needsReview).toBe(false);
    expect(display!.evidenceLevel).toBe('observed');
  });
});

describe('列表用例形态：其它列表子键保持独立步', () => {
  it('分页 / 排序 / 空态 / 筛选各成独立 Step', () => {
    const candidates = generateActionScenarios(
      listProfile(),
      listEvidence({
        columns: TEN_COLUMNS,
        hasPagination: true,
        hasSorting: true,
        sortableColumns: ['列一'],
        hasFilter: true,
        filterFields: ['筛选字段'],
        hasEmptyState: true,
      }),
      ctx,
    );
    const keys = candidates.map((candidate) => candidate.coverageKey);
    expect(keys).toContain('list.pagination');
    expect(keys).toContain('list.sort');
    expect(keys).toContain('list.empty');
    expect(keys).toContain('list.search');
    // 逐列排序键 / 逐字段筛选键不再单独成步
    expect(keys.some((key) => key.startsWith('list.sort.'))).toBe(false);
    expect(keys.some((key) => key.startsWith('list.search.'))).toBe(false);
    // 列表族 + 4 个独立子键 ⇒ 仍在 1~3 之外时必须显式说明，这里只断言族收敛
    expect(keys.filter((key) => key === 'list.display')).toHaveLength(1);
  });

  it('排序步的 expected 保留可排序列名（折叠不丢信息）', () => {
    const candidates = generateActionScenarios(
      listProfile(),
      listEvidence({ columns: TEN_COLUMNS, hasSorting: true, sortableColumns: ['列三'] }),
      ctx,
    );
    const sort = candidates.find((candidate) => candidate.coverageKey === 'list.sort');
    expect(sort).toBeDefined();
    expect(sort!.expected).toContain('列三');
  });

  it('筛选步的 expected 保留筛选字段名（折叠不丢信息）', () => {
    const candidates = generateActionScenarios(
      listProfile(),
      listEvidence({ columns: TEN_COLUMNS, hasFilter: true, filterFields: ['筛选字段'] }),
      ctx,
    );
    const search = candidates.find((candidate) => candidate.coverageKey === 'list.search');
    expect(search).toBeDefined();
    expect(search!.expected).toContain('筛选字段');
  });
});
