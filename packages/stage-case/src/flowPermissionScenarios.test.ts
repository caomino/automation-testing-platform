import { describe, expect, it } from 'vitest';
import type { FeatureEvidence, FeatureProfile } from '@test-platform/contracts';
import { collectFlowPermissionClues } from './flowPermissionEvidence';
import { generateActionScenarios, buildCoverageManifest } from './actionScenarioEngine';
import { judgeCoverageApplicability } from './coverageApplicability';
import { planCoverage } from './coveragePlanner';

const profile: FeatureProfile = {
  featureId: 'GENERIC_FLOW_01',
  testPoint: 'View',
  actionKind: 'list',
  source: 'web',
};

const evidenceWithClues = (): (FeatureEvidence & { __clueFixture?: true }) => ({
  featureId: 'GENERIC_FLOW_01',
  actionKind: 'list',
  states: ['base'],
  fields: [],
  actionEntries: [],
  containers: [
    { kind: 'collapse', ref: 'c1', selector: '#c1', label: 'Alpha: first second third' },
  ],
  tables: [
    { ref: 't1', selector: '#t1', columns: ['Alpha', 'AlphaState'], rowCount: 1, hasPagination: false, hasSorting: false, hasFilter: false, hasEmptyState: false },
    { ref: 't2', selector: '#t2', columns: ['HandlerRole'], rowCount: 1, hasPagination: false, hasSorting: false, hasFilter: false, hasEmptyState: false },
    { ref: 't3', selector: '#t3', columns: ['RoleName', 'Note'], rowCount: 1, hasPagination: false, hasSorting: false, hasFilter: false, hasEmptyState: false },
  ],
  evidenceLevel: 'observed',
  coverageKeys: [],
  needsReview: false,
  uncovered: [],
});

const ctx = {
  featureName: 'Generic flow',
  subModule: 'Generic',
  testPoint: 'View',
  pageName: 'Generic flow page',
};

describe('流程 / 权限场景：只消费已有证据', () => {
  it('从选项组 + 表头列 + 兄弟列识别流程线索，零系统 / 零中文词表', () => {
    const clues = collectFlowPermissionClues(evidenceWithClues());
    expect(clues.optionGroups).toEqual([{
      fieldName: 'Alpha',
      options: ['first', 'second', 'third'],
      relatedColumns: ['AlphaState'],
    }]);
  });

  it('从跨表格共享词根识别角色线索，同表内的通用后缀不算', () => {
    const clues = collectFlowPermissionClues(evidenceWithClues());
    expect(clues.roleAxes).toEqual([{ token: 'Role', columns: ['HandlerRole', 'RoleName'] }]);
  });

  it('无线索时流程 / 权限维度仍诚实 not_applicable', () => {
    const evidence: FeatureEvidence = {
      ...evidenceWithClues(),
      containers: [],
      tables: [evidenceWithClues().tables[0]],
    };
    const applicability = judgeCoverageApplicability(evidence);
    expect(applicability.process.applicable).toBe(false);
    expect(applicability.permission.applicable).toBe(false);
    const plan = planCoverage('list', evidence, buildCoverageManifest(profile, evidence, ctx));
    expect(plan.decisions.process).toBe('not_applicable');
    expect(plan.decisions.permission).toBe('not_applicable');
  });

  it('有结构线索时产出 process / permission 用例，且只引用证据里的实体名', () => {
    const evidence = evidenceWithClues();
    const candidates = generateActionScenarios(profile, evidence, ctx);
    const optionFilter = candidates.find((c) => c.coverageKey === 'workflow.option_filter.Alpha');
    const roleAxis = candidates.find((c) => c.coverageKey === 'permission.role_axis.Role');
    expect(optionFilter).toBeDefined();
    expect(roleAxis).toBeDefined();
    expect(optionFilter!.evidenceLevel).toBe('observed');
    expect(roleAxis!.evidenceLevel).toBe('derived');
    for (const text of [optionFilter!.operation, optionFilter!.expected, roleAxis!.operation, roleAxis!.expected]) {
      expect(text).not.toContain('未采集');
      expect(text).not.toContain('[]');
      expect(text).not.toContain('【】');
    }
    expect(optionFilter!.operation).toContain('first');
    expect(optionFilter!.operation).toContain('AlphaState');
    expect(roleAxis!.operation).toContain('HandlerRole');
    expect(roleAxis!.operation).toContain('RoleName');
  });

  it('覆盖清单与覆盖决策同源：process / permission 从 not_applicable 变为 covered', () => {
    const evidence = evidenceWithClues();
    const applicability = judgeCoverageApplicability(evidence);
    expect(applicability.process.applicable).toBe(true);
    expect(applicability.permission.applicable).toBe(true);
    const manifest = buildCoverageManifest(profile, evidence, ctx);
    expect(manifest.requiredKeys).toContain('workflow.option_filter.Alpha');
    expect(manifest.requiredKeys).toContain('permission.role_axis.Role');
    const plan = planCoverage('list', evidence, manifest);
    expect(plan.decisions.process).toBe('covered');
    expect(plan.decisions.permission).toBe('covered');
  });

  it('结构化设计来源不混入 web 派生的流程 / 权限键', () => {
    const evidence: FeatureEvidence = {
      ...evidenceWithClues(),
      structuredDesign: { source: 'workflow', workflow: { roles: [], transitions: [] } },
    };
    const candidates = generateActionScenarios(
      { ...profile, source: 'workflow' },
      evidence,
      ctx,
    );
    expect(candidates.some((c) => c.coverageKey.startsWith('workflow.option_filter.'))).toBe(false);
    expect(candidates.some((c) => c.coverageKey.startsWith('permission.role_axis.'))).toBe(false);
  });
});
