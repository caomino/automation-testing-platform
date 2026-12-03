import { describe, expect, it } from 'vitest';
import { normalizeDisplayEntityName } from './companyStyle';
import { generateActionScenarios } from './actionScenarioEngine';
import type { FeatureEvidence, FeatureProfile } from '@test-platform/contracts';

/**
 * R63 真机导出复核：7 行用例把控件 placeholder 当成字段名写进 operation / expected
 * （「在【请选择时间,格式：yyyy-MM-dd HH:mm:ss】查询条件中录入…」）。
 * 真实字段名不会携带 ASCII 日期/时间格式模式串 ⇒ 用纯结构判据整条丢弃，
 * 零系统名 / 零中文控件词表（HARD RULE #0）。
 */
describe('控件 placeholder 不得冒充实体名', () => {
  it('日期格式示例 ⇒ 丢弃', () => {
    expect(normalizeDisplayEntityName('请选择日期,格式：yyyy-MM-dd')).toBe('');
  });

  it('日期时间格式示例 ⇒ 丢弃', () => {
    expect(normalizeDisplayEntityName('请选择时间,格式：yyyy-MM-dd HH:mm:ss')).toBe('');
  });

  it('其他常见格式示例同样丢弃（通用性）', () => {
    expect(normalizeDisplayEntityName('dd/MM/yyyy')).toBe('');
    expect(normalizeDisplayEntityName('HH:mm')).toBe('');
  });

  it('防误杀：真实字段名保留', () => {
    expect(normalizeDisplayEntityName('借款日期')).toBe('借款日期');
    expect(normalizeDisplayEntityName('*撤回原因： 必填')).toBe('撤回原因');
    expect(normalizeDisplayEntityName('Mr-Ms Title')).toBe('Mr-Ms Title');
  });

  it('既有防回归：DOM 属性路径仍丢弃、纯必填标记仍为空', () => {
    expect(normalizeDisplayEntityName('cust.custNature')).toBe('');
    expect(normalizeDisplayEntityName('必填')).toBe('');
  });

  it('生成侧：带格式串的字段名不得进入用例文案', () => {
    const evidence: FeatureEvidence = {
      featureId: 'F_PH',
      actionKind: 'query',
      states: ['base'],
      fields: [
        { ref: 'a', selector: '#a', name: '请选择时间,格式：yyyy-MM-dd HH:mm:ss', inputType: 'text' },
        { ref: 'b', selector: '#b', name: '申请人', inputType: 'text' },
      ],
      tables: [{ ref: 't', selector: '#t', columns: ['序号', '申请人', '时间'], rowCount: 3, hasFilter: true, hasEmptyState: false, hasPagination: false, hasSorting: false, filterFields: ['申请人'] }],
      actionEntries: [],
      containers: [],
      evidenceLevel: 'observed',
      coverageKeys: ['query.field.请选择时间,格式：yyyy-MM-dd HH:mm:ss', 'query.field.申请人'],
      needsReview: false,
      uncovered: [],
    };
    const profile: FeatureProfile = { featureId: 'F_PH', testPoint: '查询', actionKind: 'query' };
    const rows = generateActionScenarios(profile, evidence, { featureName: '', subModule: '', testPoint: '查询' });
    const text = rows.map((r) => `${r.operation} ${r.expected}`).join(' ');
    expect(rows.length).toBeGreaterThan(0);
    expect(text).not.toContain('yyyy-MM-dd');
    expect(text).not.toContain('格式：');
    expect(text).not.toContain('请选择时间');
  });
});
