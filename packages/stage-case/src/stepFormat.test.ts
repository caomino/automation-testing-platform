/**
 * @file stepFormat.test.ts
 * @description T1-01 回归：Step 编号文本必须是「`Step` + 数字」的**无空格**形态。
 *
 * 判据来源：公司金标准《区域影像测试用例.xls》实解析 —— 887 条 Step 全部形如
 * `Step1`…`Step10`（**无空格**）。旧实现产出 `Step 1`（带空格），与金标准不一致。
 *
 * ⚠ 判据只依赖**文本形态**（正则），不含任何系统名/页面名/控件名（HARD RULE #0）。
 */
import { describe, it, expect } from 'vitest';
import type { FeatureEvidence, FeatureProfile } from '@test-platform/contracts';
import { generateActionScenarios } from './actionScenarioEngine';

/** 金标准口径：Step 文本 = `Step` + 纯数字，无空格。 */
const STEP_TEXT_PATTERN = /^Step\d+$/;

const ctx = { subModule: '用户管理', featureName: '用户管理', testPoint: '列表展示', precondition: '已登录' };

function profile(actionKind: FeatureProfile['actionKind'] = 'list'): FeatureProfile {
  return {
    featureId: 'SYS_XGL_YHGL_01',
    testPoint: '列表展示',
    actionKind,
    pageUrl: 'https://x.com/system/user',
    source: 'web',
  };
}

function listEvidence(): FeatureEvidence {
  return {
    featureId: 'SYS_XGL_YHGL_01',
    systemId: 'SYS',
    featureRevision: 'rev1',
    pageEntry: 'https://x.com/system/user',
    fields: [],
    tables: [{
      ref: 't1', selector: 'table',
      columns: ['审核名称', '权限子菜单'],
      rowCount: 3, hasPagination: true, hasSorting: false, hasFilter: false,
      sortableColumns: [], filterFields: [],
    }],
    actionEntries: [],
    containers: [],
    states: ['base'],
    coverageKeys: [],
    uncovered: [],
    evidenceLevel: 'observed',
    needsReview: false,
  } as unknown as FeatureEvidence;
}

describe('T1-01：Step 编号文本为无空格形态', () => {
  it('生成的 Step 文本严格匹配 /^Step\\d+$/（不含空格）', () => {
    const candidates = generateActionScenarios(profile('list'), listEvidence(), ctx);
    expect(candidates.length).toBeGreaterThan(1);
    for (const candidate of candidates) {
      expect(candidate.step).toMatch(STEP_TEXT_PATTERN);
      expect(candidate.step).not.toMatch(/\s/);
      // 旧形态（带空格）必须已被淘汰
      expect(candidate.step).not.toBe(`Step ${candidate.step.replace('Step', '')}`);
    }
  });

  it('Step 编号从 1 起连续递增（Step1 / Step2 / …）', () => {
    const candidates = generateActionScenarios(profile('list'), listEvidence(), ctx);
    expect(candidates.map((candidate) => candidate.step)).toEqual(
      candidates.map((_, index) => `Step${index + 1}`),
    );
  });
});
