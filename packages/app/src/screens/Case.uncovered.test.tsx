/**
 * @file Case.uncovered.test.tsx
 * @description 批7（T7-02）：屏④ 首屏必须**显式**告诉用户「有 N 个功能点没产出用例」。
 *
 * ## 背景（真实事故）
 *   功能点表 10 条、实际有用例的只有 6 条 —— 另外 4 个功能点**一条用例都没有**，
 *   而用例表内没有任何「此处应有却为空」的痕迹 ⇒ 用户以为「全部生成成功」。
 *
 * ## 本文件的断言
 *   ① 提示存在且文案含**数量**；
 *   ② 提示含**原因摘要**；
 *   ③ 全部功能点都产出用例时**不出现**该提示（不制造噪音）。
 *
 * ⛔ 本文件不含任何系统名/域名/类名/系统专属文案（HARD RULE #0）。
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

/** 构造一个批次记录（含功能点级明细） */
function generation(batchId: string, featureResults: Array<{ featureId: string; status: string; reasons?: string[] }>) {
  return {
    batchId,
    systemId: 'SYS',
    featureRevision: 'rev',
    orderedFeatureIds: featureResults.map((item) => item.featureId),
    styleVersion: 'v1',
    taskId: `task_${batchId}`,
    evidenceDigest: `digest_${batchId}`,
    mode: 'no_ai' as const,
    scope: 'all' as const,
    regenerateSelected: false as const,
    featureResults,
  };
}

function setupCase(overrides: Partial<AppState> = {}): void {
  mockedUseApp.mockReturnValue({
    ...initialState,
    featureRows: [
      {
        seq: '1',
        type: '功能性测试',
        chapter: '',
        system: 'SYS',
        mainModule: 'M',
        subModule: 'S',
        feature: 'F',
        testPoint: '新增',
        testPointId: 'F_01',
      },
      {
        seq: '2',
        type: '功能性测试',
        chapter: '',
        system: 'SYS',
        mainModule: 'M',
        subModule: 'S',
        feature: 'F',
        testPoint: '查询',
        testPointId: 'F_02',
      },
      {
        seq: '3',
        type: '功能性测试',
        chapter: '',
        system: 'SYS',
        mainModule: 'M',
        subModule: 'S',
        feature: 'F',
        testPoint: '导出',
        testPointId: 'F_03',
      },
    ],
    featureConfirmed: true,
    featureEvidence: {},
    caseGroups: [],
    caseGenerations: [
      generation('b1', [
        { featureId: 'F_01', status: 'generated', reasons: [] },
        { featureId: 'F_02', status: 'evidence_missing', reasons: ['未定位到功能点入口：页面不可见'] },
      ]),
    ],
    getFeatureModules: () => ({ subModules: ['S'], mainModules: ['M'] }),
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

describe('批7（T7-02）：未产出用例的功能点提示', () => {
  it('首屏提示存在，文案含数量与原因摘要', () => {
    setupCase();
    render(<Case />);
    expect(screen.getByText('未产出用例 1')).toBeInTheDocument();
    expect(screen.getByText(/有 1 个功能点未产出用例/)).toBeInTheDocument();
    expect(screen.getByText(/原因摘要/)).toBeInTheDocument();
  });

  it('多个功能点未产出时，数量正确', () => {
    setupCase({
      caseGenerations: [
        generation('b1', [
          { featureId: 'F_01', status: 'generated', reasons: [] },
          { featureId: 'F_02', status: 'evidence_missing', reasons: ['未定位到功能点入口：页面不可见'] },
          { featureId: 'F_03', status: 'needs_review', reasons: ['无可生成的覆盖场景'] },
        ]),
      ],
    });
    render(<Case />);
    expect(screen.getByText('未产出用例 2')).toBeInTheDocument();
    expect(screen.getByText(/有 2 个功能点未产出用例/)).toBeInTheDocument();
  });

  it('全部功能点都产出用例时，不显示该提示', () => {
    setupCase({
      caseGenerations: [
        generation('b1', [{ featureId: 'F_01', status: 'generated', reasons: [] }]),
      ],
    });
    render(<Case />);
    expect(screen.queryByText('未产出用例 1')).not.toBeInTheDocument();
    expect(screen.queryByText(/个功能点未产出用例/)).not.toBeInTheDocument();
  });

  it('⛔ R74 回归锁：全部生成但存在一条质量明细时，不得显示「0 个功能点未生成用例」', () => {
    setupCase({
      caseGenerations: [
        generation('b1', [{ featureId: 'F_01', status: 'generated', reasons: [] }]),
      ],
      caseQualityGateIssues: [
        { caseRowId: 'F_01', type: '泛化', message: '存在空白的八列用例字段', blocking: true },
      ],
    });
    render(<Case />);
    expect(screen.queryByText(/0 个功能点未生成用例/)).not.toBeInTheDocument();
    expect(screen.getByText(/1 条生成质量明细待复核/)).toBeInTheDocument();
  });
});
