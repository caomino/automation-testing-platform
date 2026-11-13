/**
 * @file reverseBranchWording.test.ts
 * @description 批5 · T5-05：反向 Step **文案不虚构控件名**的单元测试。
 *
 * ## 钉死的性质
 * ① derived 行的文案里出现的每一个【…】控件名，**必须能在证据里找到出处**
 *    （字段名 / 动作入口文本 / 表格列名 / 容器标签）；
 * ② 证据里没有对应动作入口 ⇒ **不得**出现「点击【保存】按钮」这类虚构控件名
 *    （改用动作类别措辞，如「执行提交」）；
 * ③ expected 必须**可判定**（含可观察判断，不是「功能正常」类空泛）。
 */
import { describe, expect, it } from 'vitest';
import type { FeatureEvidence, FeatureProfile } from '@test-platform/contracts';
import { generateActionScenarios } from './actionScenarioEngine';

const ctx = { featureName: '检查室', subModule: '检查室', testPoint: '新增检查室' };

function createEvidence(overrides: Partial<FeatureEvidence> = {}): FeatureEvidence {
  return {
    featureId: 'WORD_CREATE',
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
  featureId: 'WORD_CREATE',
  testPoint: '新增检查室',
  actionKind: 'create',
};

/** 抽取文案里【…】包裹的控件名。 */
function controlNames(text: string): string[] {
  return [...text.matchAll(/【([^】]+)】/g)].map((match) => match[1]);
}

/** 证据里**真实存在**的全部名称（控件名的合法出处）。 */
function knownNames(evidence: FeatureEvidence): Set<string> {
  return new Set([
    // 页面称谓来自功能点上下文（子模块 + 测试点），不是页面上的控件名，单独列出。
    `${ctx.subModule}的${ctx.testPoint}`,
    ...evidence.fields.map((field) => field.name).filter(Boolean),
    ...evidence.actionEntries.map((entry) => entry.text ?? '').filter(Boolean),
    ...evidence.tables.flatMap((table) => table.columns),
    ...evidence.containers.map((container) => container.label ?? '').filter(Boolean),
  ]);
}

describe('T5-05：derived 行文案不含证据外的控件名', () => {
  it('每个【…】控件名都能在证据里找到出处', () => {
    const evidence = createEvidence();
    const candidates = generateActionScenarios(createProfile, evidence, ctx);
    const known = knownNames(evidence);
    for (const candidate of candidates.filter((c) => c.evidenceLevel === 'derived')) {
      for (const name of [...controlNames(candidate.operation), ...controlNames(candidate.expected)]) {
        expect(known.has(name)).toBe(true);
      }
    }
  });

  it('证据里没有动作入口 ⇒ 不出现「点击【保存】按钮」这类虚构控件名', () => {
    const evidence = createEvidence({ actionEntries: [] });
    const candidates = generateActionScenarios(createProfile, evidence, ctx);
    const required = candidates.find((c) => c.coverageKey === 'exception.required');
    expect(required).toBeDefined();
    expect(required!.operation).not.toContain('【保存】');
    expect(required!.operation).not.toContain('按钮');
    // 改用**动作类别**措辞（不指名任何控件）
    expect(required!.operation).toContain('执行提交');
  });

  it('证据里有动作入口 ⇒ 用证据里的真实入口名（不虚构、不替换）', () => {
    const evidence = createEvidence();
    const candidates = generateActionScenarios(createProfile, evidence, ctx);
    const required = candidates.find((c) => c.coverageKey === 'exception.required');
    expect(required!.operation).toContain('【新增申请】');
    // ⛔ 不得凭空出现证据里没有的控件名
    expect(required!.operation).not.toContain('【保存】');
  });

  it('expected 可判定（含可观察判断，不是空泛表达）', () => {
    const evidence = createEvidence();
    const candidates = generateActionScenarios(createProfile, evidence, ctx);
    const derived = candidates.filter((c) => c.evidenceLevel === 'derived');
    expect(derived.length).toBeGreaterThan(0);
    for (const candidate of derived) {
      expect(candidate.expected).not.toMatch(/功能正常|结果正确|系统正常|操作成功即可/);
    }
    // 必填校验的预期必须点明「校验提示」与「提交未生效」两个可观察事实
    // （⚠ 断言**只针对必填校验分支**：批6 起 derived 行还有「放弃」分支，预期形态不同）
    for (const candidate of derived.filter((c) => c.coverageKey.includes('exception.required'))) {
      expect(candidate.expected).toContain('校验提示');
    }
    // 放弃分支的预期同样必须可判定：点明「数据未新增」这一可观察结果
    for (const candidate of derived.filter((c) => c.coverageKey === 'exception.abandon')) {
      expect(candidate.expected).toContain('数据未新增');
    }
  });

  it('删除类反向分支：证据里有删除入口时用真实入口名，没有时用动作类别', () => {
    const withEntry: FeatureEvidence = {
      featureId: 'WORD_DEL',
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
    const withEntryCandidates = generateActionScenarios(
      { featureId: 'WORD_DEL', testPoint: '删除检查室', actionKind: 'delete' },
      withEntry,
      ctx,
    );
    const confirm = withEntryCandidates.find((c) => c.coverageKey === 'exception.confirm');
    expect(confirm?.operation).toContain('【删除】');

    const withoutEntry = { ...withEntry, actionEntries: [] } as unknown as FeatureEvidence;
    const withoutEntryCandidates = generateActionScenarios(
      { featureId: 'WORD_DEL', testPoint: '删除检查室', actionKind: 'delete' },
      withoutEntry,
      ctx,
    );
    const confirm2 = withoutEntryCandidates.find((c) => c.coverageKey === 'exception.confirm');
    expect(confirm2?.operation).not.toContain('【删除】');
    expect(confirm2?.operation).toContain('触发删除操作');
    // 预期结果仍须可判定
    expect(confirm2?.expected).toContain('确认');
  });
});
