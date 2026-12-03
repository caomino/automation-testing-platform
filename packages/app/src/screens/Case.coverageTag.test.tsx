/**
 * @file Case.coverageTag.test.tsx
 * @description 2026-11-17 修 B 类：屏④「覆盖」Tag 口径 + 用例表格最小宽度的渲染回归。
 *
 * 真机事故：
 *  - 分母掺入 837 个未折叠的逐列 list.column.* 计划键，分子只算折叠后的族键
 *    ⇒ 屏④ 显示「覆盖 73/890」，看似覆盖率仅 8%，实为口径错配且不是 G-1。
 *  - 末三列表头 + 操作列在窄内容区里互相挤压重叠（真机截图可见）。
 */
import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { Case } from './Case';
import { initialState } from '../context';
import type { AppState } from '../context';

const mockedUseApp = vi.hoisted(() => vi.fn());

vi.mock('../context', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return { ...actual, useApp: mockedUseApp };
});

const PLAN_KEYS = Array.from({ length: 30 }, (_, i) => `list.column.列${i}`);

function step(overrides: Record<string, unknown> = {}) {
  return {
    stepId: 'step-1',
    stepNumber: 'Step1',
    operation: '查看列表',
    expected: '列表显示',
    firstResult: '\\',
    regressionResult: '\\',
    conclusion: '\\',
    featureId: 'X_A_01',
    scenarioId: 'X_A_01.list.01',
    coverageKeys: ['list.display'],
    evidenceLevel: 'observed',
    needsReview: false,
    ...overrides,
  };
}

function setupCase(overrides: Partial<AppState> = {}): void {
  mockedUseApp.mockReturnValue({
    ...initialState,
    featureRows: [{
      seq: '1', type: '功能性测试', chapter: '', system: 'SYS',
      mainModule: '业务域', subModule: '页面甲', feature: '页面甲',
      testPoint: '列表', testPointId: 'X_A_01',
    }],
    featureConfirmed: true,
    featureEvidence: {
      X_A_01: {
        featureId: 'X_A_01',
        actionKind: 'list',
        states: [], fields: [], tables: [], actionEntries: [], containers: [],
        evidenceLevel: 'observed',
        coverageKeys: PLAN_KEYS,
        needsReview: false,
        uncovered: [],
        coverageManifest: {
          actionKind: 'list',
          requiredKeys: PLAN_KEYS,
          observedKeys: [],
          needsReviewKeys: [],
          missingKeys: [],
        },
      },
    },
    caseGroups: [
      {
        groupId: 'g1', caseNo: 'X_A_01', content: '列表', moduleName: '页面甲', precondition: '',
        featureId: 'X_A_01', scenarioId: 'X_A_01.list.01', coverageKeys: ['list.display'],
        evidenceLevel: 'observed', needsReview: false, steps: [step()],
      },
      {
        groupId: 'g2', caseNo: 'X_A_02', content: '列表', moduleName: '页面乙', precondition: '',
        featureId: 'X_A_02', scenarioId: 'X_A_02.list.01', coverageKeys: ['list.display'],
        evidenceLevel: 'needs_review', needsReview: true, reviewReason: '采集超时',
        steps: [step({ stepId: 'step-2', featureId: 'X_A_02' })],
      },
    ],
    getFeatureModules: () => ({ subModules: ['页面甲', '页面乙'], mainModules: ['业务域'] }),
    runPipelineCase: vi.fn(),
    caseGroupAdd: vi.fn(),
    caseGroupRemove: vi.fn(),
    caseStepAdd: vi.fn(),
    caseStepRemove: vi.fn(),
    caseStepUpdate: vi.fn(),
    caseGroupUpdate: vi.fn(),
    caseUpdateMeta: vi.fn(),
    caseSetSelection: vi.fn(),
    caseToggleAi: vi.fn(),
    toast: vi.fn(),
    addActivity: vi.fn(),
    ...overrides,
  });
}

describe('屏④ 覆盖键 Tag（分子分母同源）', () => {
  it('分母不含 featureEvidence 的 30 个逐列计划键 ⇒ 显示「覆盖键 1/2」而非「覆盖 1/32」', () => {
    setupCase();
    render(<Case />);
    expect(screen.getByText('覆盖键 1/2')).toBeInTheDocument();
    expect(screen.queryByText(/^覆盖 1\/32$/)).not.toBeInTheDocument();
  });

  it('Tag 悬浮说明标明非 G-1、批次与系统（PRD 硬规则 3）', () => {
    setupCase();
    const { container } = render(<Case />);
    const wrapper = container.querySelector('span[title*="覆盖键维度"]');
    expect(wrapper).toBeTruthy();
    expect(wrapper?.getAttribute('title')).toContain('非 G-1 功能点覆盖率');
    expect(wrapper?.getAttribute('title')).toContain('批次:');
    expect(wrapper?.getAttribute('title')).toContain('系统:');
  });
});

describe('屏④ 用例表格列宽', () => {
  it('数据表有固定最小宽度且外层可横向滚动，末三列不再挤压重叠', () => {
    setupCase();
    const { container } = render(<Case />);
    const table = container.querySelector('table[style*="min-width"]') as HTMLTableElement | null;
    expect(table).toBeTruthy();
    expect(table?.style.minWidth).toBe('1080px');
    expect((table?.parentElement as HTMLElement | null)?.style.overflowX).toBe('auto');
  });
});
