/**
 * @file Case.screenshotSlot.test.tsx
 * @description 屏④ 截图占位行「按块渲染」回归（2026-11-10）
 *
 * 事实基线：
 *   · 后端已按块写好 `CaseSheet.screenshotRef`（实库 4/4 个 sheet 都有）；
 *   · 旧实现是**全局追加 1 行**硬编码占位 ⇒ 4 个 sheet 只显示 1 行，
 *     与金标准「每块末尾独立截图位」及导出件都不一致。
 *
 * 本测试锁定：
 *   ① 每个用例块（sheet）末尾各渲染 1 行截图占位（块数 = 占位行数）；
 *   ② 占位内容取自**该块**的 screenshotRef，缺省时用金标准默认文案。
 */
import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { Case } from './Case';
import { initialState } from '../context';
import type { AppState, CaseGroupView } from '../context';

const mockedUseApp = vi.hoisted(() => vi.fn());

vi.mock('../context', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return { ...actual, useApp: mockedUseApp };
});

function makeGroup(overrides: Partial<CaseGroupView>): CaseGroupView {
  return {
    groupId: 'group-1',
    caseNo: 'SYS_USER_01',
    content: '列表',
    moduleName: '用户',
    precondition: '',
    featureId: 'SYS_USER_01',
    scenarioId: 'SYS_USER_01.list.01',
    coverageKeys: ['list.display'],
    evidenceLevel: 'observed',
    steps: [
      {
        stepId: 'step-1',
        stepNumber: 'Step1',
        operation: '查看列表',
        expected: '列表显示',
        firstResult: '\\',
        regressionResult: '\\',
        conclusion: '\\',
      },
    ],
    ...overrides,
  };
}

function setupCase(overrides: Partial<AppState> = {}): void {
  mockedUseApp.mockReturnValue({
    ...initialState,
    featureRows: [],
    featureConfirmed: true,
    featureEvidence: {},
    caseGroups: [],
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

describe('屏④ 截图占位行按块渲染（2026-11-10）', () => {
  it('每个用例块末尾各渲染**自己的**截图占位（4 个 sheet ⇒ 4 行各自的内容，不再是全局同一行硬编码）', () => {
    setupCase({
      caseGroups: [
        makeGroup({ groupId: 'g1', caseNo: 'SYS_USER_01', moduleName: '用户', screenshotRef: '块一截图位' }),
        makeGroup({ groupId: 'g2', caseNo: 'SYS_USER_02', moduleName: '排班', screenshotRef: '块二截图位' }),
        makeGroup({ groupId: 'g3', caseNo: 'SYS_USER_03', moduleName: '设备', screenshotRef: '块三截图位' }),
        makeGroup({ groupId: 'g4', caseNo: 'SYS_USER_04', moduleName: '统计', screenshotRef: '块四截图位' }),
      ],
    });
    render(<Case />);

    // 每块渲染自己的占位内容（硬编码的同一句「软件截图」不该再出现）
    expect(screen.getByText('块一截图位')).toBeInTheDocument();
    expect(screen.getByText('块二截图位')).toBeInTheDocument();
    expect(screen.getByText('块三截图位')).toBeInTheDocument();
    expect(screen.getByText('块四截图位')).toBeInTheDocument();
    expect(screen.queryByText('软件截图')).not.toBeInTheDocument();
  });

  it('占位内容取自该块的 screenshotRef；缺省时用金标准默认文案', () => {
    setupCase({
      caseGroups: [
        makeGroup({
          groupId: 'g1',
          caseNo: 'SYS_USER_01',
          moduleName: '用户',
          screenshotRef: '用户块截图位\n在此贴图',
        }),
        makeGroup({ groupId: 'g2', caseNo: 'SYS_USER_02', moduleName: '排班' }),
      ],
    });
    render(<Case />);

    // 块自带引用 ⇒ 用自带的文案
    expect(screen.getByText('用户块截图位')).toBeInTheDocument();
    expect(screen.getByText('在此贴图')).toBeInTheDocument();
    // 缺省块 ⇒ 金标准默认两行
    expect(screen.getAllByText('软件截图')).toHaveLength(1);
    expect(screen.getAllByText('[请在此处粘贴截图]')).toHaveLength(1);
  });

  it('只有一个块时只渲染一行占位（不重复追加）', () => {
    setupCase({
      caseGroups: [makeGroup({ groupId: 'g1', caseNo: 'SYS_USER_01', moduleName: '用户' })],
    });
    render(<Case />);

    expect(screen.getAllByText('软件截图')).toHaveLength(1);
    expect(screen.getAllByText('[请在此处粘贴截图]')).toHaveLength(1);
  });
});
