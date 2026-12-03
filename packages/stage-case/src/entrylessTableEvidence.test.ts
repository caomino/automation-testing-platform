import { describe, expect, it } from 'vitest';
import type { FeatureEvidence, FeatureProfile } from '@test-platform/contracts';
import { hasDeliverableCandidates } from './evidenceDeliverability.js';
import { generateActionScenarios } from './actionScenarioEngine.js';
import { partitionCandidates } from './deliveryPolicy.js';

/**
 * R63 真机（batch_deb5a416，OA 4 个 evidence_missing）根因锁：
 * 页面确实落在了功能页（真实表格列 + 数据行），但只读探索没触发写动作入口
 * ⇒ `coverageKeys=[]`、`states=['base']`、`actionEntries[0].observed=false`。
 * 生成侧因此对「非 list」动作点只派生 `${actionKind}.entry`，且因未观测判 needs_review
 * ⇒ 一条可交付用例都没有 ⇒ 功能点报错。
 *
 * 列表/表格展示是**已实测的结构事实**（列头与行数来自页面 DOM），
 * 不因「写动作未触发」而消失。判据必须同时能挡住 ruoyi 串页脏证据。
 */
function evidenceWithTable(
  actionKind: FeatureProfile['actionKind'],
  columns: string[],
  rowCount: number,
): FeatureEvidence {
  return {
    featureId: 'FEATURE_R63',
    actionKind,
    states: ['base'],
    fields: [],
    tables: [{ ref: 't', selector: '#t', columns, rowCount, hasFilter: false, hasEmptyState: false, hasPagination: false, hasSorting: false }],
    actionEntries: [{
      actionKind,
      ref: '#act',
      selector: '#act',
      text: '动作',
      triggerable: false,
      observed: false,
    }],
    containers: [],
    evidenceLevel: 'observed',
    coverageKeys: [],
    needsReview: false,
    uncovered: [],
  };
}

const profile = (actionKind: FeatureProfile['actionKind']): FeatureProfile => ({
  featureId: 'FEATURE_R63',
  testPoint: '动作',
  actionKind,
});

const ctx = { featureName: '某功能', subModule: '某模块', testPoint: '某测试点', pageName: '某页面' };

describe('R63 入口未触发但页面有真实表格：不得让功能点零用例', () => {
  it('多列真实表头 + 数据行的删除点 ⇒ 可交付，且产出列表展示场景', () => {
    const ev = evidenceWithTable('delete', ['序号', '项目名称', '填报人员', '工作工时', '填报日期'], 50);
    expect(hasDeliverableCandidates(profile('delete'), ev)).toBe(true);
    const delivered = partitionCandidates(generateActionScenarios(profile('delete'), ev, ctx)).deliverable;
    expect(delivered.map((c) => c.coverageKey)).toContain('list.display');
  });

  it('新增/修改点同样可用真实表格列派生列表展示场景', () => {
    for (const kind of ['create', 'update'] as const) {
      const ev = evidenceWithTable(kind, ['序号', '借款单据号', '借款金额', '借款日期'], 8);
      expect(hasDeliverableCandidates(profile(kind), ev)).toBe(true);
      const delivered = partitionCandidates(generateActionScenarios(profile(kind), ev, ctx)).deliverable;
      expect(delivered.map((c) => c.coverageKey)).toContain('list.display');
    }
  });

  it('防误杀回归：单列噪声表格（ruoyi 串页脏证据）⇒ 仍判需重采', () => {
    expect(hasDeliverableCandidates(profile('delete'), evidenceWithTable('delete', ['列甲'], 0))).toBe(false);
    expect(hasDeliverableCandidates(profile('export'), evidenceWithTable('export', ['列甲'], 0))).toBe(false);
  });

  it('无表格、无字段、入口未观测 ⇒ 仍判需重采（绝不伪造）', () => {
    const ev: FeatureEvidence = { ...evidenceWithTable('create', [], 0), tables: [] };
    expect(hasDeliverableCandidates(profile('create'), ev)).toBe(false);
  });

  it('数据行冒充表头时不得派生列键，也不得把真实记录值写进文案', () => {
    const ev = evidenceWithTable('delete', ['1', '工资确认', '童琳', '2026-11-16 10:13:24', '4小时21分29秒'], 1);
    const delivered = partitionCandidates(generateActionScenarios(profile('delete'), ev, ctx)).deliverable;
    const text = delivered.map((c) => `${c.operation}${c.expected}`).join('');
    expect(text).not.toContain('童琳');
    expect(text).not.toContain('2026-11-16');
    expect(text).not.toContain('4小时21分29秒');
  });
});
