/**
 * @file formConstraintConsumption.test.ts
 * @description R39 / A 路线消费侧回归锁：采集侧一旦真正打开表单并采到字段约束，
 *   生成侧必须能把这些键折叠成 **已有的** 反向 / 边界族并产出可执行用例。
 *
 * ## 为什么这是「回归锁」而不是「红测试」
 * R39 只读诊断已证明：族映射（`coverageKeyFamily.ts`）、`fieldKeys`、
 * `coverageApplicability.supportsDerivedOutcome` 与 `renderScenarioText` 四层能力**早就齐了**，
 * 缺的只是采集侧证据。本文件把这条链路钉成可机检的不变量，
 * 防止后续改采集侧时把消费链弄断；**预期在本次修复前即为绿**。
 *
 * ## 同时锁住 FR-10 r6（严禁伪造）
 * 没有字段约束证据时，反向 / 边界族键不得凭空出现。
 *
 * ⛔ 零系统名 / 零页面名 / 零控件文案清单：本文件中文串只作测试断言，
 *    不进入任何产品判据。
 */
import { describe, expect, it } from 'vitest';
import { generateActionScenarios, type ActionScenarioContext } from './actionScenarioEngine';
import type { FeatureEvidence, FeatureProfile } from '@test-platform/contracts';

const CTX: ActionScenarioContext = {
  featureName: '',
  subModule: '',
  testPoint: '新增',
  pageName: '页面甲',
};

const PROFILE: FeatureProfile = {
  featureId: 'FP_FORM',
  testPoint: '新增',
  actionKind: 'create',
  pageUrl: 'https://example.test/page',
} as unknown as FeatureProfile;

function formEvidence(patch: Partial<FeatureEvidence> = {}): FeatureEvidence {
  return {
    featureId: 'FP_FORM',
    actionKind: 'create',
    states: ['base', 'create'],
    fields: [
      { name: '名称', required: true },
      { name: '编号', maxLength: 20 },
      { name: '金额', minimum: 1, maximum: 100 },
      { name: '邮箱', pattern: '^[^@]+@[^@]+$' },
    ],
    tables: [],
    actionEntries: [{ actionKind: 'create', text: '新增', observed: true, triggerable: true }],
    containers: [],
    evidenceLevel: 'observed',
    coverageKeys: [
      'create.ready',
      'create.required.名称',
      'create.length.编号',
      'create.range.金额',
      'create.pattern.邮箱',
    ],
    needsReview: false,
    ...patch,
  } as unknown as FeatureEvidence;
}

describe('采集侧表单约束 → 生成侧反向 / 边界族', () => {
  it('四类字段约束分别产出独立反向族键（不寄生在正向 Step 内）', () => {
    const rows = generateActionScenarios(PROFILE, formEvidence(), CTX);
    const keys = rows.map((row) => row.coverageKey);
    expect(keys).toContain('exception.required');
    expect(keys).toContain('boundary.length');
    expect(keys).toContain('boundary.range');
    expect(keys).toContain('boundary.format');
    // AC-31：反向场景是独立 coverageKey，不与正向键混成一个族
    for (const key of keys) {
      expect(key.startsWith('create.') && key !== 'create.ready' && key !== 'create.entry').toBe(false);
    }
  });

  it('有真实字段约束作为结构证据 ⇒ 反向行不得被标成 needs_review', () => {
    const rows = generateActionScenarios(PROFILE, formEvidence(), CTX);
    const reverse = rows.filter((row) =>
      row.coverageKey.startsWith('exception.') || row.coverageKey.startsWith('boundary.'));
    expect(reverse.length).toBeGreaterThanOrEqual(4);
    for (const row of reverse) {
      expect(row.needsReview).toBe(false);
      expect(row.evidenceLevel).not.toBe('needs_review');
    }
  });

  it('operation / expected 必须绑定证据里的真实字段名，不写空占位括号', () => {
    const rows = generateActionScenarios(PROFILE, formEvidence(), CTX);
    for (const row of rows) {
      // ⛔ 空控件名 = 不可执行的用例（HARD RULE #0 的诚实降级要求）
      expect(row.operation).not.toContain('【】');
      expect(row.expected).not.toContain('【】');
    }
    const all = rows.map((row) => `${row.operation} ${row.expected}`).join('\n');
    for (const name of ['名称', '编号', '金额', '邮箱']) {
      expect(all).toContain(name);
    }
  });

  it('FR-10 r6：无字段约束证据时不得凭空补反向场景', () => {
    const rows = generateActionScenarios(PROFILE, formEvidence({
      fields: [],
      coverageKeys: ['create.ready'],
      states: ['base', 'create'],
    }), CTX);
    const keys = rows.map((row) => row.coverageKey);
    expect(keys).not.toContain('exception.required');
    expect(keys).not.toContain('boundary.length');
    expect(keys).not.toContain('boundary.range');
    expect(keys).not.toContain('boundary.format');
  });

  it('PRD AC-12 红线边界：用例是交付给人执行的，不得写成只读观察记录', () => {
    const rows = generateActionScenarios(PROFILE, formEvidence(), CTX);
    for (const row of rows) {
      expect(row.operation).not.toMatch(/不提交数据|不执行保存|不执行删除|不执行写入操作/);
    }
  });
});
