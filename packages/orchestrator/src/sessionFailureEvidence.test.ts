import { describe, expect, it } from 'vitest';
import type { FeatureEvidence } from '@test-platform/contracts';
import { isHollowFailureMarker, shouldRetainOnSessionFailure } from './sessionFailureEvidence';

/** R62 真机 OA_GSGL_GSTB_06 形态：写动作未触发，但表格列 / 数据行 / 入口都是实测。 */
function realButUntriggered(): FeatureEvidence {
  return {
    featureId: 'F_01',
    actionKind: 'delete',
    states: ['base'],
    fields: [{ ref: 'f', selector: '#f', name: '项目名称' }],
    tables: [{ ref: 't', selector: '#t', columns: ['序号', '项目名称', '填报人员'], rowCount: 50, hasFilter: false, hasEmptyState: false, hasPagination: false, hasSorting: false }],
    actionEntries: [{ actionKind: 'delete', ref: '#d', selector: '#d', text: '删除', triggerable: false, observed: false }],
    containers: [],
    evidenceLevel: 'observed',
    coverageKeys: [],
    needsReview: false,
    uncovered: [],
  };
}

/** 会话失效旧实现写入的空壳标注。 */
function hollowMarker(): FeatureEvidence {
  return {
    featureId: 'F_01',
    actionKind: 'delete',
    states: [],
    fields: [],
    tables: [],
    actionEntries: [],
    containers: [],
    evidenceLevel: 'needs_review',
    coverageKeys: [],
    needsReview: true,
    uncovered: [{ kind: 'no_safe_sample', reason: '登录会话失效' }],
  };
}

describe('会话失效不得覆盖已有证据（R62 真机 4 点 evidence_missing 根因）', () => {
  it('真机形态：入口未触发但有真实表格/字段/入口 ⇒ 必须保留', () => {
    const ev = realButUntriggered();
    expect(isHollowFailureMarker(ev)).toBe(false);
    expect(shouldRetainOnSessionFailure(ev)).toBe(true);
  });

  it('质量瑕疵证据（缺动作状态、字段为空）也绝不覆盖', () => {
    const ev: FeatureEvidence = {
      ...realButUntriggered(),
      fields: [],
      tables: [{ ref: 't', selector: '#t', columns: [], rowCount: 8, hasFilter: false, hasEmptyState: false, hasPagination: false, hasSorting: false }],
      evidenceLevel: 'needs_review',
      needsReview: true,
    };
    expect(shouldRetainOnSessionFailure(ev)).toBe(true);
  });

  it('只有带 needsReview 且四槽全空的空壳标注才允许重写', () => {
    expect(isHollowFailureMarker(hollowMarker())).toBe(true);
    expect(shouldRetainOnSessionFailure(hollowMarker())).toBe(false);
  });

  it('无证据 ⇒ 允许写失败标注', () => {
    expect(shouldRetainOnSessionFailure(undefined)).toBe(false);
  });

  it('只要任一槽位有实质内容就不是空壳（防误杀）', () => {
    const cases: Array<Partial<FeatureEvidence>> = [
      { states: ['base'] },
      { fields: [{ ref: 'f', selector: '#f', name: '字段' }] },
      { tables: [{ ref: 't', selector: '#t', columns: ['列'], rowCount: 1, hasFilter: false, hasEmptyState: false, hasPagination: false, hasSorting: false }] },
      { actionEntries: [{ actionKind: 'create', ref: '#c', selector: '#c', text: '新建', triggerable: false, observed: false }] },
      { coverageKeys: ['create.ready'] },
      { structuredDesign: {} as FeatureEvidence['structuredDesign'] },
    ];
    for (const patch of cases) {
      expect(isHollowFailureMarker({ ...hollowMarker(), ...patch })).toBe(false);
    }
  });
});
