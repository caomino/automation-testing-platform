/**
 * @file reverseBranchDerivation.test.ts
 * @description 批5 · T5-03：反向分支（必填校验 / 确认弹窗 / 取消…）的**结构推导放行**测试。
 *
 * ## 钉死的性质
 * ① 有结构证据支撑 ⇒ 反向 Step 以 `evidenceLevel='derived'` 放行（**不是** observed）；
 * ② 无结构证据 ⇒ **不产生**该反向 Step（诚实降级），且**不产生假的 observed**；
 * ③ derived 行落库后 `needsReview=false`（可见）但 `evidenceLevel='derived'`（不伪装实测）；
 * ④ 上游显式声明待复核的键**不被放行**（尊重上游判断）。
 */
import { describe, expect, it } from 'vitest';
import type { FeatureEvidence, FeatureProfile } from '@test-platform/contracts';
import { buildCoverageManifest, generateActionScenarios } from './actionScenarioEngine';
import { run } from './index';

const ctx = { featureName: '检查室', subModule: '检查室', testPoint: '新增检查室' };

function createEvidence(overrides: Partial<FeatureEvidence> = {}): FeatureEvidence {
  return {
    featureId: 'REV_CREATE',
    actionKind: 'create',
    states: ['base', 'create'],
    fields: [{ ref: 'name', selector: '#name', name: '名称', required: true }],
    tables: [],
    actionEntries: [
      { actionKind: 'create', ref: 'add', selector: '#add', text: '新增申请', triggerable: false, observed: true },
    ],
    containers: [],
    evidenceLevel: 'observed',
    coverageKeys: ['create.ready', 'create.required.名称'],
    needsReview: false,
    uncovered: [],
    ...overrides,
  } as unknown as FeatureEvidence;
}

const createProfile: FeatureProfile = {
  featureId: 'REV_CREATE',
  testPoint: '新增检查室',
  actionKind: 'create',
};

describe('T5-03：反向分支由结构推导放行（derived）', () => {
  it('有必填字段证据 ⇒ 产生「清空必填 → 校验提示」反向 Step，级别为 derived', () => {
    const candidates = generateActionScenarios(createProfile, createEvidence(), ctx);
    const required = candidates.find((c) => c.coverageKey === 'exception.required');

    expect(required).toBeDefined();
    expect(required?.evidenceLevel).toBe('derived');
    expect(required?.needsReview).toBe(false);
    // 文案必须体现「校验提示」这一可判定结果
    expect(required?.expected).toContain('必填');
  });

  it('⛔ 不产生假的 observed：结构推导出来的反向分支一律不是 observed', () => {
    const candidates = generateActionScenarios(createProfile, createEvidence(), ctx);
    const reverseKeys = candidates
      .filter((c) => c.coverageKey.includes('required'))
      .map((c) => c.evidenceLevel);
    expect(reverseKeys.length).toBeGreaterThan(0);
    expect(reverseKeys.every((level) => level === 'derived')).toBe(true);
  });

  it('无字段证据 ⇒ 不产生该反向 Step（诚实降级，不臆造）', () => {
    const evidence = createEvidence({
      fields: [],
      coverageKeys: ['create.ready'],
    });
    const candidates = generateActionScenarios(createProfile, evidence, ctx);
    expect(candidates.find((c) => c.coverageKey === 'exception.required')).toBeUndefined();
    // 且不产生任何假的 observed 反向行
    expect(candidates.filter((c) => c.coverageKey.includes('required'))).toHaveLength(0);
  });

  it('弹窗容器 ⇒ 确认 / 取消反向分支以 derived 放行', () => {
    const evidence: FeatureEvidence = {
      featureId: 'REV_DELETE',
      actionKind: 'delete',
      states: ['base'],
      fields: [],
      tables: [],
      actionEntries: [
        { actionKind: 'delete', ref: 'del', selector: '#del', text: '删除', triggerable: false, observed: true },
      ],
      containers: [{ kind: 'dialog', ref: 'dlg', selector: '#dlg' }],
      evidenceLevel: 'observed',
      coverageKeys: ['delete.entry'],
      needsReview: false,
      uncovered: [],
    } as unknown as FeatureEvidence;
    const candidates = generateActionScenarios(
      { featureId: 'REV_DELETE', testPoint: '删除检查室', actionKind: 'delete' },
      evidence,
      ctx,
    );
    expect(candidates.find((c) => c.coverageKey === 'exception.confirm')?.evidenceLevel).toBe('derived');
    expect(candidates.find((c) => c.coverageKey === 'exception.decline')?.evidenceLevel).toBe('derived');
  });

  it('上游显式声明待复核的键不被放行（尊重上游判断）', () => {
    const evidence = createEvidence({
      coverageManifest: {
        actionKind: 'create',
        requiredKeys: ['create.ready', 'create.required.名称'],
        observedKeys: ['create.ready'],
        needsReviewKeys: ['create.required.名称'],
        missingKeys: ['create.required.名称'],
      },
    });
    const candidates = generateActionScenarios(createProfile, evidence, ctx);
    const required = candidates.find((c) => c.coverageKey === 'exception.required');
    expect(required?.evidenceLevel).toBe('needs_review');
    expect(required?.needsReview).toBe(true);
  });

  it('清单里 derived 键落在 missing（required 中尚未被 observed 覆盖），不进 observed', () => {
    const manifest = buildCoverageManifest(createProfile, createEvidence(), ctx);
    expect(manifest.observedKeys).not.toContain('exception.required');
    expect(manifest.needsReviewKeys).not.toContain('exception.required');
    expect(manifest.missingKeys).toContain('exception.required');
    expect(manifest.requiredKeys).toContain('exception.required');
  });
});

describe('T5-03：derived 行的可见性（落库后）', () => {
  it('derived 行落库后 needsReview=false 且 evidenceLevel=derived', async () => {
    const output = await run({
      featureTable: [[
        ['1', '功能性测试', '1.0.0', 'SYS', '配置', '检查室', '检查室-新增检查室', '新增检查室', 'REV_CREATE'],
      ]],
      scope: 'all',
      metaConfig: {
        systemName: 'SYS',
        testPointId: '',
        testPoint: '',
        testers: '',
        clientStaff: '',
        developerStaff: '',
        firstTestDate: '2026-08-21',
        regressionDate: '',
        conclusionRule: '默认',
        precondition: '已登录',
      },
      featureProfiles: [createProfile],
      featureEvidence: { REV_CREATE: createEvidence() },
    });

    const rows = output.caseRows.flat().filter((row) => row.featureId === 'REV_CREATE');
    expect(rows.length).toBeGreaterThan(0);
    const derivedRows = rows.filter((row) => row.evidenceLevel === 'derived');
    expect(derivedRows.length).toBeGreaterThan(0);
    // derived 行**不得**被标成 needsReview（否则会被可见性过滤掉）
    expect(derivedRows.every((row) => row.needsReview === false)).toBe(true);
    // derived 行不得带 reviewReason（它不是待复核项）
    expect(derivedRows.every((row) => row.reviewReason === undefined)).toBe(true);
    // derived 行的置信度低于实测行（可区分）
    expect(derivedRows.every((row) => (row.confidence ?? 1) < 1)).toBe(true);
  });
});
