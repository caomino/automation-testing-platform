/**
 * @file listViewIdentity.test.ts
 * @description R58 红测试：FR-09 r2「同页多功能点不得压缩成同一组通用列表模板」。
 *
 * ## 真机事实（2026-11-22 `oa-r57-table.png` 目视 + `oa-export-r57.xls` 实解析）
 *   屏④ 同一页面「列表 / 跟踪 / 撤回」三个功能点的 Step 文案高度雷同：
 *     Step1 expected：进入【X】对应的视图，列表展示序号、流程名称、项目名称等字段，可返回原页面
 *     Step2 expected：列表正确展示序号、流程名称、项目名称等 10/23/16 列
 *   三个视图实际是**列数不同、后段列不同**的表格（10 / 23 / 16 列），
 *   但 `actionScenarioEngine.ts` 的 `list.display` 分支固定 `columns.slice(0, 3)`
 *   ⇒ 前 3 个公共列被反复复述，各自视图的真实列信息全部丢失。
 *
 * ## 判据通用性（HARD RULE #0）
 *   只依赖「证据里的表格列名集合」这一结构事实，零系统名、零页面名、
 *   零中文列名清单（测试里的列名只是任意字符串样本，产品代码不得硬编码它们）。
 *
 * ## 边界
 *   只改文案内容，**不新增 Step、不改覆盖键、不改编号**（AC-33 / FR-12 冻结契约）。
 */
import { describe, expect, it } from 'vitest';
import { generateActionScenarios, type ActionScenarioContext } from './actionScenarioEngine';
import type { FeatureEvidence, FeatureProfile } from '@test-platform/contracts';

const COMMON = ['序号', '流程名称', '项目名称'];

function ctx(point: string): ActionScenarioContext {
  return { featureName: '', subModule: '', testPoint: point, pageName: '页面甲' };
}

function profile(point: string): FeatureProfile {
  return {
    featureId: `FP_${point}`, testPoint: point, actionKind: 'list',
    pageUrl: 'https://example.test/list',
  } as unknown as FeatureProfile;
}

function evidence(point: string, columns: string[]): FeatureEvidence {
  return {
    featureId: `FP_${point}`, actionKind: 'list', states: ['base'],
    fields: [],
    tables: [{ columns, rowCount: 3 }],
    actionEntries: [{ actionKind: 'list', text: point, observed: true, triggerable: true }],
    containers: [], evidenceLevel: 'observed', needsReview: false,
    coverageKeys: ['list.display', ...columns.map((c) => `list.column.${c}`)],
  } as unknown as FeatureEvidence;
}

const VIEW_A_COLUMNS = [...COMMON, '申请人', '申请日期', '当前节点', '状态'];
const VIEW_B_COLUMNS = [...COMMON, '跟踪时间', '跟踪人', '跟踪结果'];

describe('FR-09 r2：同页不同视图必须各自绑定真实列集合', () => {
  it('⛔ 红：两个视图的 expected 不得只复述公共前 3 列', () => {
    const rowsA = generateActionScenarios(profile('列表'), evidence('列表', VIEW_A_COLUMNS), ctx('列表'));
    const rowsB = generateActionScenarios(profile('跟踪'), evidence('跟踪', VIEW_B_COLUMNS), ctx('跟踪'));
    const textA = rowsA.map((r) => r.expected).join('\n');
    const textB = rowsB.map((r) => r.expected).join('\n');

    // 各自视图独有的真实列名必须出现在自己的预期结果里
    expect(textA).toContain('当前节点');
    expect(textB).toContain('跟踪结果');
    // 不得把另一个视图的独有列串进来（跨功能点信息泄漏）
    expect(textA).not.toContain('跟踪结果');
    expect(textB).not.toContain('当前节点');
  });

  it('列数不同的两个视图，预期结果必须可区分', () => {
    const rowsA = generateActionScenarios(profile('列表'), evidence('列表', VIEW_A_COLUMNS), ctx('列表'));
    const rowsB = generateActionScenarios(profile('跟踪'), evidence('跟踪', VIEW_B_COLUMNS), ctx('跟踪'));
    expect(rowsA.map((r) => r.expected).join('\n')).not.toBe(rowsB.map((r) => r.expected).join('\n'));
  });

  it('⛔ 不新增 Step、不破坏编号连续性、expected 不带句末句号（AC-33 / FR-12）', () => {
    for (const [point, cols] of [['列表', VIEW_A_COLUMNS], ['跟踪', VIEW_B_COLUMNS]] as const) {
      const rows = generateActionScenarios(profile(point), evidence(point, cols), ctx(point));
      expect(rows.length).toBeLessThanOrEqual(9);
      expect(rows.length).toBeGreaterThan(0);
      for (const row of rows) {
        expect(row.expected).not.toMatch(/[。.]\s*$/);
        expect(row.expected.length).toBeLessThanOrEqual(200);
      }
      expect(rows.map((r) => r.coverageKey)).toEqual([...new Set(rows.map((r) => r.coverageKey))]);
    }
  });
});
