/**
 * @file resetEvidenceGate.test.ts
 * @description R12 / PRD FR-10 r4 + FR-09「边界与例外」回归测试。
 *
 * ## 背景（真机实测，2026-11-14 OA 当前批次）
 * `queryFamilyVariants` 原先只要查询族 `labels.length > 0`（= 采集到若干具名字段）
 * 就**无条件**追加 `boundary.reset_conditions`（「清空…条件后查询」）反向场景。
 * 结果：85 个功能点里 37 个产出该场景，其中 16 个落在「申请 / 更多 / 撤回」等
 * **非查询功能点**上，且文案把多个占位文本拼成一个控件名
 * （`清空【全部日期 项目日期 合同归档日期】等查询条件`）。
 *
 * 真实证据审计：两系统 `featureEvidence` 中 **0 个** `actionKind==='reset'` 的观测入口、
 * **0 个** reset/boundary 族覆盖键 ⇒ 这些反向场景**没有任何可观察证据**，
 * 违反 FR-10 r4「反向场景必须来自真实可观察证据」与 FR-09「无真实字段证据时不得虚构
 * 边界/异常/取消场景」。同时使 AC-29 反向占比达 40.3%（超出 [15%,30%]）。
 *
 * ## 判据（HARD RULE #0：行为 > 结构 > 几何，零系统名 / 零中文文案清单）
 * 只认**结构化证据身份**：
 *   ① `actionEntries` 中 `actionKind === 'reset'` 且 `observed === true`（采集侧唯一真源
 *      `page-probe.classifyActionType` 已把重置/清空/reset/clear 归一为该身份）；
 *   ② 证据显式登记了重置族覆盖键（`familyOfKey(...).familyId === 'boundary.reset_conditions'`，
 *      含 `query.fields.reset` / `list.query.reset` 等 exactMembers），或 `reset.*` 入口键。
 * 显式登记的族键本身会由 `normalizeCoverageKeyFamilies` 产出草稿 ⇒ 不误杀真有重置控件的系统。
 */
import { describe, expect, it } from 'vitest';
import type { ActionKind, FeatureEvidence, FeatureProfile } from '@test-platform/contracts';
import { buildCoverageManifest, generateActionScenarios } from './actionScenarioEngine';

const ctx = { featureName: '检查室', subModule: '检查室', testPoint: '查询' };

const profile = {
  featureId: 'TP_QUERY',
  testPoint: '查询',
  actionKind: 'query' as ActionKind,
} as FeatureProfile;

function resetEntry(): FeatureEvidence['actionEntries'][number] {
  return {
    actionKind: 'reset' as ActionKind,
    ref: 'reset',
    selector: '#reset',
    text: '重置',
    triggerable: false,
    observed: true,
  } as FeatureEvidence['actionEntries'][number];
}

/** 查询页证据：具名字段 + 有数据的列表；重置控件证据按开关注入。 */
function evidenceOf(options: {
  withResetControl?: boolean;
  withResetCoverageKey?: boolean;
  withUnobservedResetControl?: boolean;
} = {}): FeatureEvidence {
  return {
    featureId: 'TP_QUERY',
    actionKind: 'query',
    systemId: 'SYS',
    featureRevision: 'rev_1',
    pageEntry: 'https://example.invalid/room',
    states: ['base'],
    fields: [
      { ref: 'area', selector: '#area', name: '院区', inputType: 'text', options: ['甲区', '乙区'] },
      { ref: 'name', selector: '#name', name: '名称', inputType: 'text' },
    ],
    tables: [{
      ref: 't1', selector: 'table', columns: ['编号', '名称'], rowCount: 3,
      hasPagination: false, hasSorting: false, hasFilter: false, sortableColumns: [], filterFields: [],
    }],
    actionEntries: options.withResetControl
      ? [resetEntry()]
      : options.withUnobservedResetControl
        ? [{ ...resetEntry(), observed: false }]
        : [],
    containers: [],
    coverageKeys: [
      'query.field.院区',
      'query.field.名称',
      ...(options.withResetCoverageKey ? ['list.query.reset'] : []),
    ],
    uncovered: [],
    evidenceLevel: 'observed',
    needsReview: false,
  } as unknown as FeatureEvidence;
}

describe('FR-10 r4：「清空条件」反向场景必须有可观察的重置控件证据', () => {
  it('无重置控件证据 ⇒ 不得只凭具名字段虚构「清空条件」场景', () => {
    const keys = generateActionScenarios(profile, evidenceOf(), ctx).map((c) => c.coverageKey);

    expect(keys).not.toContain('boundary.reset_conditions');
    // 有真实输入控件证据的反向场景（查无匹配）不得被一并误杀
    expect(keys).toContain('boundary.empty_result');
    // 正向变体不受影响
    expect(keys).toContain('query.fields.random');
    expect(keys).toContain('query.fields.existing');
  });

  it('无重置控件证据 ⇒ 覆盖清单不把它列进 required / needsReview / missing', () => {
    const manifest = buildCoverageManifest(profile, evidenceOf(), ctx);
    expect(manifest.requiredKeys).not.toContain('boundary.reset_conditions');
    expect(manifest.needsReviewKeys).not.toContain('boundary.reset_conditions');
    expect(manifest.missingKeys).not.toContain('boundary.reset_conditions');
  });

  it('只有「未观测」的重置入口 ⇒ 仍不得生成（observed 是硬要求）', () => {
    const keys = generateActionScenarios(profile, evidenceOf({ withUnobservedResetControl: true }), ctx)
      .map((c) => c.coverageKey);
    expect(keys).not.toContain('boundary.reset_conditions');
  });

  it('观测到重置入口 ⇒ 保留「清空条件」场景（真控件不误杀）', () => {
    const keys = generateActionScenarios(profile, evidenceOf({ withResetControl: true }), ctx)
      .map((c) => c.coverageKey);
    expect(keys).toContain('boundary.reset_conditions');
    expect(keys).toContain('boundary.empty_result');
  });

  it('上游显式登记重置族覆盖键 ⇒ 保留（结构化设计源 / 已有采集证据路径）', () => {
    const keys = generateActionScenarios(profile, evidenceOf({ withResetCoverageKey: true }), ctx)
      .map((c) => c.coverageKey);
    expect(keys).toContain('boundary.reset_conditions');
  });
});
