/**
 * @file Case.contentLabel.test.tsx
 * @description 屏④ 用例列表「content 列不再渲染蓝色场景标签」回归（2026-11-10）
 *
 * 用户诉求原文：「这些都属于列表功能，**取消蓝色的字**，比如『列表默认展示 P0』、
 * 『查询条件-流程名称 P1』。」
 *
 * 两个例子是**同一个蓝字块**（scenarioName + priority）⇒ 只去 priority 不满足诉求。
 * 本测试锁定：
 *   ① content 列不再出现场景名/优先级蓝色标签；
 *   ② needs_review 的「待复核」标记**必须保留**（它是可见性信号，不是装饰字）。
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

/** 构造一个带场景名/优先级的用例分组（模拟用户点名的「列表默认展示 P0」形态）。 */
function setupCase(overrides: Partial<AppState> = {}): void {
  mockedUseApp.mockReturnValue({
    ...initialState,
    featureRows: [
      {
        seq: '1',
        type: '功能性测试',
        chapter: '',
        system: 'SYS',
        mainModule: '用户',
        subModule: '用户',
        feature: '用户管理',
        testPoint: '列表',
        testPointId: 'SYS_USER_01',
      },
    ],
    featureConfirmed: true,
    featureEvidence: {},
    caseGroups: [
      {
        groupId: 'group-1',
        caseNo: 'SYS_USER_01',
        content: '列表',
        moduleName: '用户',
        precondition: '',
        featureId: 'SYS_USER_01',
        scenarioId: 'SYS_USER_01.list.01',
        scenarioName: '列表默认展示',
        priority: 'P0',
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
      },
    ],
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

describe('屏④ content 列的蓝色标签（用户诉求：取消蓝色的字）', () => {
  it('不再渲染场景名与优先级标签（数据仍在用例分组里，不丢）', () => {
    setupCase();
    render(<Case />);

    // 表格本身要渲染出来（否则断言无意义）——用例操作文本可见
    expect(screen.getByText('查看列表')).toBeInTheDocument();
    // 用户点名的两个蓝字样例都不应出现
    expect(screen.queryByText('列表默认展示')).not.toBeInTheDocument();
    expect(screen.queryByText('P0')).not.toBeInTheDocument();
    // 组合形态（scenarioName + priority 拼在同一个 Tag 里）同样不得出现
    expect(screen.queryByText('列表默认展示 P0')).not.toBeInTheDocument();
  });

  it('保留 needs_review 的「待复核」标记（可见性信号，不是装饰字）', () => {
    setupCase({
      caseGroups: [
        {
          groupId: 'group-review',
          caseNo: 'SYS_USER_01',
          content: '列表',
          moduleName: '用户',
          precondition: '',
          featureId: 'SYS_USER_01',
          scenarioId: 'SYS_USER_01.list.01',
          scenarioName: '查询条件-流程名称',
          priority: 'P1',
          coverageKeys: ['list.display'],
          evidenceLevel: 'needs_review',
          needsReview: true,
          reviewReason: '缺少安全样例',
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
        },
      ],
    });
    render(<Case />);

    expect(screen.getAllByText('待复核').length).toBeGreaterThan(0);
    // 待复核态下场景名/优先级同样不得渲染
    expect(screen.queryByText('查询条件-流程名称')).not.toBeInTheDocument();
    expect(screen.queryByText('P1')).not.toBeInTheDocument();
    expect(screen.queryByText('查询条件-流程名称 P1')).not.toBeInTheDocument();
  });
});
