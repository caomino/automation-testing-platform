/**
 * @file controlWording.test.ts
 * @description T1-04 回归：生成文案里的「控件类型指称」统一写「按钮」，不写「控件」。
 *
 * 判据来源：公司金标准《区域影像测试用例.xls》实解析 —— 括号内含「按钮」二字 = 0/1568
 * （金标准一律写「点击【X】按钮」，从不写「控件」）。旧实现把「操作控件」「保存控件」
 * 「确认控件」等原样写进产物，与金标准不一致。
 *
 * ⚠ 判据只依赖**文案用词**，对任意系统成立，不含任何系统名/页面名/控件名（HARD RULE #0）。
 */
import { describe, it, expect } from 'vitest';
import type { FeatureEvidence, FeatureProfile } from '@test-platform/contracts';
import { generateActionScenarios } from './actionScenarioEngine';

const ctx = { subModule: '用户管理', featureName: '用户管理', testPoint: '列表展示', precondition: '已登录' };

function profile(featureId: string, testPoint: string, actionKind: FeatureProfile['actionKind']): FeatureProfile {
  return { featureId, testPoint, actionKind, pageUrl: 'https://x.com/system/user', source: 'web' };
}

function baseEvidence(featureId: string, actionKind: FeatureProfile['actionKind']): FeatureEvidence {
  return {
    featureId,
    actionKind,
    states: ['base'],
    fields: [],
    tables: [],
    actionEntries: [],
    containers: [],
    evidenceLevel: 'observed',
    coverageKeys: [],
    needsReview: false,
    uncovered: [],
  } as unknown as FeatureEvidence;
}

function listEvidence(): FeatureEvidence {
  return {
    ...baseEvidence('F_LIST', 'list'),
    tables: [{
      ref: 'table', selector: '#users',
      columns: ['用户名', '角色'],
      rowCount: 2, hasPagination: true, hasSorting: true, sortableColumns: ['用户名'],
      hasFilter: true, filterFields: ['用户名'], hasEmptyState: true,
    }],
  } as unknown as FeatureEvidence;
}

function queryEvidence(): FeatureEvidence {
  return {
    ...baseEvidence('F_QUERY', 'query'),
    fields: [
      { ref: 'name', selector: '#qname', name: '姓名', inputType: 'text' },
      { ref: 'date', selector: '#qdate', name: '日期', inputType: 'date' },
    ],
    tables: [{
      ref: 't', selector: '#t', columns: ['姓名'], rowCount: 0,
      hasPagination: false, hasSorting: false, hasFilter: false, hasEmptyState: true,
    }],
    actionEntries: [
      { actionKind: 'query', ref: 'search', selector: '#search', text: '查询', triggerable: true, observed: true },
    ],
    coverageKeys: ['query.clear', 'query.empty', 'query.combination'],
  } as unknown as FeatureEvidence;
}

function createEvidence(): FeatureEvidence {
  return {
    ...baseEvidence('F_CREATE', 'create'),
    states: ['base', 'create'],
    fields: [
      { ref: 'name', selector: '#name', name: '姓名', required: true },
      { ref: 'phone', selector: '#phone', name: '手机号', pattern: '^1\\d{10}$' },
    ],
    actionEntries: [
      { actionKind: 'create', ref: 'add', selector: '#add', text: '保存', triggerable: true, observed: true },
    ],
  } as unknown as FeatureEvidence;
}

function updateEvidence(): FeatureEvidence {
  return {
    ...baseEvidence('F_UPDATE', 'update'),
    states: ['base', 'update'],
    fields: [
      { ref: 'name', selector: '#name', name: '姓名', required: true, readonly: false },
      { ref: 'code', selector: '#code', name: '编码', readonly: true },
    ],
    actionEntries: [
      { actionKind: 'update', ref: 'edit', selector: '#edit', text: '保存', triggerable: true, observed: true },
    ],
  } as unknown as FeatureEvidence;
}

function deleteEvidence(actionKind: 'delete' | 'batch_delete'): FeatureEvidence {
  return {
    ...baseEvidence('F_DELETE', actionKind),
    actionEntries: [
      { actionKind, ref: 'del', selector: '#del', text: '删除', triggerable: true, observed: true },
    ],
    containers: [{ kind: 'dialog', ref: 'd1', selector: '.dlg', label: '删除确认', expanded: false }],
  } as unknown as FeatureEvidence;
}

const SUITES = [
  { name: 'list', profile: profile('F_LIST', '列表展示', 'list'), evidence: listEvidence() },
  { name: 'query', profile: profile('F_QUERY', '查询', 'query'), evidence: queryEvidence() },
  { name: 'create', profile: profile('F_CREATE', '新增', 'create'), evidence: createEvidence() },
  { name: 'update', profile: profile('F_UPDATE', '修改', 'update'), evidence: updateEvidence() },
  { name: 'delete', profile: profile('F_DELETE', '删除', 'delete'), evidence: deleteEvidence('delete') },
  { name: 'batch_delete', profile: profile('F_BATCH', '批量删除', 'batch_delete'), evidence: deleteEvidence('batch_delete') },
];

describe('T1-04：文案统一写「按钮」，不写「控件」', () => {
  for (const suite of SUITES) {
    it(`${suite.name} 类场景产出的 operation/expected 均不含「控件」字样`, () => {
      const candidates = generateActionScenarios(suite.profile, suite.evidence, ctx);
      expect(candidates.length).toBeGreaterThan(0);
      for (const candidate of candidates) {
        expect(candidate.operation).not.toContain('控件');
        expect(candidate.expected).not.toContain('控件');
        expect(candidate.reviewReason ?? '').not.toContain('控件');
      }
    });
  }

  it('「操作控件」→「操作按钮」、「保存控件」→「保存按钮」', () => {
    const candidates = generateActionScenarios(profile('F_CREATE', '新增', 'create'), createEvidence(), ctx);
    const entry = candidates.find((candidate) => candidate.coverageKey === 'create.entry');
    expect(entry).toBeDefined();
    expect(entry!.operation).toContain('操作按钮');
    expect(entry!.operation).toContain('保存按钮');
    expect(entry!.operation).not.toContain('控件');
  });

  it('动作入口写成金标准形态「点击【X】按钮」（方括号在按钮名外侧）', () => {
    const candidates = generateActionScenarios(profile('F_QUERY', '查询', 'query'), queryEvidence(), ctx);
    const clear = candidates.find((candidate) => candidate.coverageKey === 'query.clear');
    expect(clear).toBeDefined();
    expect(clear!.operation).toContain('点击【查询】按钮');
    // 金标准形态：按钮二字在方括号**外侧**，不存在「【查询按钮】」这种写法
    expect(clear!.operation).not.toContain('【查询按钮】');
  });

  it('无具名字段时 query.entry 也写「按钮」（查看查询条件区与【查询】按钮）', () => {
    const noFieldEvidence = {
      ...baseEvidence('F_QUERY2', 'query'),
      actionEntries: [
        { actionKind: 'query', ref: 'search', selector: '#search', text: '查询', triggerable: true, observed: true },
      ],
    } as unknown as FeatureEvidence;
    const candidates = generateActionScenarios(profile('F_QUERY2', '查询', 'query'), noFieldEvidence, ctx);
    const entry = candidates.find((candidate) => candidate.coverageKey === 'query.entry');
    expect(entry).toBeDefined();
    expect(entry!.operation).toContain('【查询】按钮');
    expect(entry!.operation).not.toContain('控件');
  });

  it('删除确认/取消写「确认按钮」「取消按钮」', () => {
    const candidates = generateActionScenarios(profile('F_DELETE', '删除', 'delete'), deleteEvidence('delete'), ctx);
    for (const candidate of candidates) {
      expect(candidate.operation).not.toContain('控件');
      expect(candidate.expected).not.toContain('控件');
    }
    const texts = candidates.map((candidate) => `${candidate.operation}|${candidate.expected}`).join('\n');
    expect(texts).toContain('按钮');
  });
});
