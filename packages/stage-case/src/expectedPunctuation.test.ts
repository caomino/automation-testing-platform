/**
 * @file expectedPunctuation.test.ts
 * @description T1-03 回归：预期结果**句末不带句号**（金标准口径）。
 *
 * 判据来源：公司金标准《区域影像测试用例.xls》实解析 —— 887 条预期结果**句末无句号**
 * （0 条带句号）。旧实现直接把生成模板里的 `。` 留在句末，与金标准不一致。
 *
 * ⚠ 只约束**句末**；句中的逗号/顿号/括号内容原样保留（不误伤）。
 * ⚠ 判据只依赖文本形态，对任意系统成立（HARD RULE #0）。
 */
import { describe, it, expect } from 'vitest';
import type { FeatureEvidence, FeatureProfile } from '@test-platform/contracts';
import { generateActionScenarios } from './actionScenarioEngine';
import { assertCompanyStyle } from './companyStyle';

const ctx = { subModule: '用户管理', featureName: '用户管理', testPoint: '列表展示', precondition: '已登录' };

function profile(featureId: string, testPoint: string, actionKind: FeatureProfile['actionKind']): FeatureProfile {
  return { featureId, testPoint, actionKind, pageUrl: 'https://x.com/system/user', source: 'web' };
}

function listEvidence(): FeatureEvidence {
  return {
    featureId: 'F_LIST',
    actionKind: 'list',
    states: ['base'],
    fields: [],
    tables: [{
      ref: 'table', selector: '#users',
      columns: ['用户名', '角色'],
      rowCount: 2, hasPagination: true, hasSorting: true, sortableColumns: ['用户名'],
      hasFilter: true, filterFields: ['用户名'], hasEmptyState: true,
    }],
    actionEntries: [],
    containers: [],
    evidenceLevel: 'observed',
    coverageKeys: [],
    needsReview: false,
    uncovered: [],
  } as unknown as FeatureEvidence;
}

function queryEvidence(): FeatureEvidence {
  return {
    featureId: 'F_QUERY',
    actionKind: 'query',
    states: ['base'],
    fields: [
      { ref: 'name', selector: '#qname', name: '姓名', inputType: 'text' },
      { ref: 'date', selector: '#qdate', name: '日期', inputType: 'date' },
    ],
    tables: [{
      ref: 't', selector: '#t', columns: ['姓名'], rowCount: 0,
      hasPagination: false, hasSorting: false, hasFilter: false, hasEmptyState: true,
    }],
    actionEntries: [
      { actionKind: 'query', ref: 'search', selector: '#search', text: '查询', triggerable: false, observed: true },
    ],
    containers: [],
    evidenceLevel: 'observed',
    coverageKeys: ['query.clear', 'query.empty', 'query.combination'],
    needsReview: false,
    uncovered: [],
  } as unknown as FeatureEvidence;
}

function createEvidence(): FeatureEvidence {
  return {
    featureId: 'F_CREATE',
    actionKind: 'create',
    states: ['base', 'create'],
    fields: [
      { ref: 'name', selector: '#name', name: '姓名', required: true },
      { ref: 'phone', selector: '#phone', name: '手机号', pattern: '^1\\d{10}$' },
    ],
    tables: [],
    actionEntries: [
      { actionKind: 'create', ref: 'add', selector: '#add', text: '新增', triggerable: true, observed: true },
    ],
    containers: [],
    evidenceLevel: 'observed',
    coverageKeys: [],
    needsReview: false,
    uncovered: [],
  } as unknown as FeatureEvidence;
}

const SUITES = [
  { name: 'list', profile: profile('F_LIST', '列表展示', 'list'), evidence: listEvidence() },
  { name: 'query', profile: profile('F_QUERY', '查询', 'query'), evidence: queryEvidence() },
  { name: 'create', profile: profile('F_CREATE', '新增', 'create'), evidence: createEvidence() },
];

describe('T1-03：预期结果句末不带句号', () => {
  for (const suite of SUITES) {
    it(`${suite.name} 类场景产出的 expected 均不以句号结尾`, () => {
      const candidates = generateActionScenarios(suite.profile, suite.evidence, ctx);
      expect(candidates.length).toBeGreaterThan(0);
      for (const candidate of candidates) {
        expect(candidate.expected.length).toBeGreaterThan(0);
        expect(candidate.expected).not.toMatch(/[。.]\s*$/);
      }
    });
  }

  it('句末句号被去掉，但句中的内容原样保留', () => {
    const candidates = generateActionScenarios(profile('F_LIST', '列表展示', 'list'), listEvidence(), ctx);
    const pagination = candidates.find((candidate) => candidate.coverageKey === 'list.pagination');
    expect(pagination).toBeDefined();
    // 模板原文为「分页按钮可用，列表按页展示数据。」⇒ 只去句末句号，句中逗号保留
    expect(pagination!.expected).toBe('分页按钮可用，列表按页展示数据');
  });

  it('列表默认展示：句末句号去掉，句中顿号与逗号不受影响', () => {
    const candidates = generateActionScenarios(profile('F_LIST', '列表展示', 'list'), listEvidence(), ctx);
    const display = candidates.find((candidate) => candidate.coverageKey === 'list.display');
    expect(display).toBeDefined();
    expect(display!.expected).not.toMatch(/[。.]\s*$/);
    expect(display!.expected).toContain('用户名、角色');
  });

  it('去掉句末句号不会触发公司风格的「空泛预期」判定', () => {
    for (const suite of SUITES) {
      const candidates = generateActionScenarios(suite.profile, suite.evidence, ctx);
      for (const candidate of candidates) {
        const issues = assertCompanyStyle(candidate.operation, candidate.expected);
        expect(issues.filter((issue) => issue.field === 'expected')).toEqual([]);
      }
    }
  });
});
