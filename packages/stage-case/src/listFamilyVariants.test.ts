/**
 * 列表族 / 查询族的「按真实证据差异化」回归测试（先红后绿）。
 *
 * 背景：真机 OA 批次平均 2.77 步（AC-33 要求 3~6）、expected 重复率 71.71%
 * （金标准 9.7%）。根因不是采集不足，而是 `coverageKeyFamily` 把列表族折叠成
 * 「一族一步」，以及查询变体 expected 全用通用句、不携带任何真实字段名。
 *
 * ⛔ HARD RULE #0：判据只用覆盖键结构形态 + 证据里已有的真实字段名 / 列名，
 *    不含系统名、页面名、中文控件清单。字段名由测试构造，产品代码不认识它们。
 */

import { describe, expect, it } from 'vitest';
import { generateActionScenarios, type ActionScenarioContext } from './actionScenarioEngine';
import type { FeatureEvidence, FeatureProfile } from '@test-platform/contracts';

const CTX: ActionScenarioContext = {
  featureName: '',
  subModule: '',
  testPoint: '列表',
  pageName: '页面甲',
};

function profile(actionKind: string): FeatureProfile {
  return {
    featureId: 'FP_01',
    testPoint: '列表',
    actionKind,
    pageUrl: 'https://example.test/page',
  } as unknown as FeatureProfile;
}

function evidence(patch: Partial<FeatureEvidence>): FeatureEvidence {
  return {
    featureId: 'FP_01',
    actionKind: 'list',
    states: ['base'],
    fields: [],
    tables: [],
    actionEntries: [],
    containers: [],
    evidenceLevel: 'observed',
    coverageKeys: [],
    needsReview: false,
    ...patch,
  } as unknown as FeatureEvidence;
}

function listEvidence(columns: string[], extraKeys: string[] = []): FeatureEvidence {
  return evidence({
    coverageKeys: ['list.display', 'list.headers', ...columns.map((c) => `list.column.${c}`), ...extraKeys],
    tables: [{ columns, hasPagination: false, rowCount: 3 }] as unknown as FeatureEvidence['tables'],
  });
}

describe('列表族按真实列名展开（AC-33 粒度）', () => {
  it('有 ≥3 个真实列名时：除 list.display 外还应产出 list.headers，且至少 2 步', () => {
    const ev = listEvidence(['甲列', '乙列', '丙列', '丁列']);
    const out = generateActionScenarios(profile('list'), ev, CTX);
    const keys = out.map((r) => r.coverageKey);
    expect(keys).toContain('list.display');
    expect(keys).toContain('list.display.header_check');
    expect(out.length).toBeGreaterThanOrEqual(2);
    const header = out.find((r) => r.coverageKey === 'list.display.header_check');
    expect(header?.expected).toMatch(/甲列|乙列|丙列|丁列/);
    expect(header?.needsReview).toBe(false);
  });

  it('列名不足 3 个时不得补表头 Step（不伪造场景）', () => {
    const out = generateActionScenarios(profile('list'), listEvidence(['甲列']), CTX);
    expect(out.map((r) => r.coverageKey)).not.toContain('list.display.header_check');
  });

  it('无表格证据的功能点不受影响（表单族不回归）', () => {
    const ev = evidence({
      actionKind: 'create',
      coverageKeys: ['create.ready'],
      states: ['base', 'create'],
      fields: [{ name: '名称', required: true }] as unknown as FeatureEvidence['fields'],
    });
    const out = generateActionScenarios(profile('create'), ev, CTX);
    expect(out.map((r) => r.coverageKey)).not.toContain('list.display.header_check');
    expect(out.length).toBeGreaterThan(0);
  });

  it('新增 Step 的文案不带句末句号、不带【…按钮】形态', () => {
    const out = generateActionScenarios(profile('list'), listEvidence(['甲列', '乙列', '丙列']), CTX);
    for (const row of out) {
      expect(row.operation.endsWith('。')).toBe(false);
      expect(row.expected.endsWith('。')).toBe(false);
    }
  });
});

describe('查询族变体 expected 绑定真实字段名', () => {
  it('查询变体的 expected 不得停留在通用「查询成功，列表显示匹配的数据」', () => {
    const ev = evidence({
      actionKind: 'query',
      fields: [
        { name: '流程名称', options: ['A', 'B'] },
        { name: '项目名称' },
      ] as unknown as FeatureEvidence['fields'],
      coverageKeys: ['query.field.流程名称', 'query.field.项目名称'],
      tables: [{ columns: ['序号'], hasPagination: false, rowCount: 3 }] as unknown as FeatureEvidence['tables'],
    });
    const out = generateActionScenarios(profile('query'), ev, CTX);
    const variants = out.filter((r) => String(r.coverageKey).startsWith('query.fields.')
      || r.coverageKey === 'boundary.empty_result');
    expect(variants.length).toBeGreaterThan(0);
    for (const row of variants) {
      expect(row.expected).not.toBe('查询成功，列表显示匹配的数据');
      expect(row.expected).toMatch(/流程名称|项目名称/);
      expect(row.expected.endsWith('。')).toBe(false);
    }
  });

  it('无可指名字段时诚实降级，不写出空括号占位', () => {
    const ev = evidence({
      actionKind: 'query',
      fields: [{ name: '' }] as unknown as FeatureEvidence['fields'],
      coverageKeys: ['query.entry'],
    });
    const out = generateActionScenarios(profile('query'), ev, CTX);
    for (const row of out) {
      expect(row.expected).not.toContain('【】');
    }
  });
});
