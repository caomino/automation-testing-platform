/**
 * 用例产物的「代际失效」提示（2026-11-03 真机取证修复）：
 *
 * 真实事故（OA 项目）：功能点表换代（78 → 32 行，testPointId 全变）后，
 * **旧代用例产物与旧代明细滞留库中** ⇒ 屏③「测试用例」显示上一代用例 +
 * 上一代阻塞问题（几十行 `OA_XXX needs_review`），而屏②「功能点审核」显示当前代
 * ⇒ **两屏完全对不上**，且界面**没有任何说明**。
 *
 * 正解：屏③按「用例编号是否属于当前功能点 ID 集合」判定代际
 *   ⇒ 不同代则显式提示「已失效，请重新生成」，不再让用户对着对不上的数据发呆。
 *
 * 判据是**行 ID 集合比对**（零系统指纹，符合 HARD RULE #0）。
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

function featureRow(testPointId: string, testPoint = '新增') {
  return {
    seq: '1',
    type: '功能性测试',
    chapter: '',
    system: 'OA',
    mainModule: '用户',
    subModule: '用户',
    feature: '用户管理',
    testPoint,
    testPointId,
  };
}

function caseGroup(caseNo: string) {
  return {
    groupId: `group-${caseNo}`,
    caseNo,
    content: '新增',
    moduleName: '用户',
    precondition: '',
    featureId: caseNo,
    scenarioId: `${caseNo}.create.01`,
    coverageKeys: ['create.ready'],
    evidenceLevel: 'observed' as const,
    needsReview: false,
    reviewReason: '',
    steps: [
      {
        stepId: `step-${caseNo}`,
        stepNumber: 'Step_1',
        operation: '查看表单',
        expected: '表单可读',
        firstResult: '\\',
        regressionResult: '\\',
        conclusion: '\\',
      },
    ],
  };
}

function setupCase(overrides: Partial<AppState> = {}): void {
  mockedUseApp.mockReturnValue({
    ...initialState,
    featureRows: [featureRow('OA_NEW_1')],
    featureConfirmed: true,
    featureEvidence: {},
    caseGroups: [caseGroup('OA_NEW_1')],
    getFeatureModules: () => ({ subModules: ['用户'], mainModules: ['用户'] }),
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

describe('Case 代际失效提示', () => {
  it('用例编号不在当前功能点表中 ⇒ 显示「已失效」提示与数量', () => {
    setupCase({
      // 用例是旧代的（OA_OLD_1），当前功能点表是 OA_NEW_1
      caseGroups: [caseGroup('OA_OLD_1'), caseGroup('OA_OLD_2')],
    });
    render(<Case />);
    expect(screen.getByText('用例产物已失效 2')).toBeInTheDocument();
    expect(
      screen.getByText(/当前用例产物与「功能点审核」不是同一代，已失效/),
    ).toBeInTheDocument();
    expect(screen.getByText(/请回到「功能点审核」页重新确认功能点/)).toBeInTheDocument();
  });

  it('同代（用例编号 ∈ 当前功能点表）⇒ 不显示失效提示', () => {
    setupCase({
      caseGroups: [caseGroup('OA_NEW_1')],
    });
    render(<Case />);
    expect(screen.queryByText(/用例产物已失效/)).not.toBeInTheDocument();
  });

  it('没有用例产物 ⇒ 不显示失效提示', () => {
    setupCase({ caseGroups: [] });
    render(<Case />);
    expect(screen.queryByText(/用例产物已失效/)).not.toBeInTheDocument();
  });
});
