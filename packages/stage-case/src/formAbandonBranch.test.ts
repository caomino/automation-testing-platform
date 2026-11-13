/**
 * @file formAbandonBranch.test.ts
 * @description 批6 · T6-01/T6-02：**表单放弃（取消 / 关闭）**反向分支的**结构推导**测试。
 *
 * ## 背景（缺口）
 * `create.cancel` / `update.cancel` 在键规则表里早已登记（`coverageApplicability` 的
 * `^(create|update)\.cancel$` ⇒ exception 维度 / outcome 性质 / reverse 极性 / `form_state` 支撑），
 * 渲染分支也早已存在（`actionScenarioEngine` 的 `create.cancel` / `update.cancel` 文案），
 * 但此前**没有任何派生源** ⇒ 键永远进不了候选池 ⇒ 「取消/放弃」维度覆盖率恒为 0。
 *
 * ## 钉死的性质
 * ① 有结构事实（**该动作类别自己的表单态被到达过**）⇒ 产出 `create.cancel` / `update.cancel`，
 *    且 `evidenceLevel === 'derived'`（**不是** observed）；
 * ② 无该结构事实 ⇒ **不产出**（诚实降级），且**不产出假的 observed**；
 * ③ 判据**不依赖任何控件文字**（结论对证据里的控件文案完全不变）；
 * ④ 与 `delete.cancel`（弹窗容器推导）**互不触发、互不覆盖**，可并存；
 * ⑤ 清单口径与用例产出同源（`required ⇔ 产出`）。
 *
 * ⛔ 本文件不含任何系统名 / 类名 / 控件文案清单；测试数据里的文案一律取自证据本身，
 *    且刻意**不含**「取消 / 关闭」字样，以证明判据与按钮名无关。
 */
import { describe, expect, it } from 'vitest';
import type { ActionEntry, FeatureEvidence, FeatureProfile } from '@test-platform/contracts';
import { buildCoverageManifest, generateActionScenarios } from './actionScenarioEngine';
import { planCoverage } from './coveragePlanner';
import { run } from './index';

const ctx = { featureName: '登记簿', subModule: '登记簿', testPoint: '新增登记' };

/**
 * 构造一份**结构化**的表单类证据。
 *
 * ⚠ 默认的 `actionEntries[].text` 刻意取**不含任何按钮语义词**的串（'登记' / 'x-17' 等），
 *   用于证明推导判据与控件文案无关。
 */
function formEvidence(overrides: Partial<FeatureEvidence> = {}): FeatureEvidence {
  return {
    featureId: 'ABANDON_01',
    actionKind: 'create',
    states: ['base', 'create'],
    fields: [{ ref: 'name', selector: '#name', name: '名称', required: true }],
    tables: [],
    actionEntries: [
      { actionKind: 'create', ref: 'add', selector: '#add', text: '登记', triggerable: false, observed: true },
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
  featureId: 'ABANDON_01',
  testPoint: '新增登记',
  actionKind: 'create',
};

const updateProfile: FeatureProfile = {
  featureId: 'ABANDON_02',
  testPoint: '修改登记',
  actionKind: 'update',
};

describe('T6-01：表单态可达 ⇒ 产出「取消 / 放弃」反向分支（derived）', () => {
  it('create：表单态被到达过 ⇒ 产出 create.cancel，级别为 derived（非 observed）', () => {
    const candidates = generateActionScenarios(createProfile, formEvidence(), ctx);
    const abandon = candidates.find((c) => c.coverageKey === 'exception.abandon');

    expect(abandon).toBeDefined();
    expect(abandon?.evidenceLevel).toBe('derived');
    expect(abandon?.needsReview).toBe(false);
    // 文案必须可判定：点明「放弃录入」与「数据未新增」两个可观察事实
    expect(abandon?.operation).toContain('放弃');
    expect(abandon?.expected).toContain('数据未新增');
  });

  it('update：表单态被到达过 ⇒ 产出 update.cancel，级别为 derived', () => {
    const evidence = formEvidence({
      featureId: 'ABANDON_02',
      actionKind: 'update',
      states: ['base', 'update'],
      coverageKeys: ['update.ready'],
    });
    const candidates = generateActionScenarios(updateProfile, evidence, ctx);
    const abandon = candidates.find((c) => c.coverageKey === 'exception.abandon');

    expect(abandon).toBeDefined();
    expect(abandon?.evidenceLevel).toBe('derived');
    expect(abandon?.needsReview).toBe(false);
    // 修改表单放弃后断言的是「数据未修改」（与断言对象一致）
    expect(abandon?.expected).toContain('数据未修改');
  });

  it('⛔ 不产生假的 observed：结构推导出的放弃分支一律不是 observed', () => {
    const candidates = generateActionScenarios(createProfile, formEvidence(), ctx);
    const abandon = candidates.filter((c) => c.coverageKey === 'exception.abandon');
    expect(abandon).toHaveLength(1);
    expect(abandon.every((c) => c.evidenceLevel === 'derived')).toBe(true);
  });

  it('判据按**动作类别**绑定：update 功能点未到达 update 态 ⇒ 不产出放弃分支', () => {
    // 证据里只到达了 create 态（与该功能点的动作类别不符）⇒ 不得借用别的表单态
    const evidence = formEvidence({
      featureId: 'ABANDON_02',
      actionKind: 'update',
      states: ['base', 'create'],
      coverageKeys: ['update.ready'],
    });
    const candidates = generateActionScenarios(updateProfile, evidence, ctx);
    expect(candidates.find((c) => c.coverageKey === 'exception.abandon')).toBeUndefined();
  });
});

describe('T6-02：无结构事实 ⇒ 诚实降级（不产出、不伪装）', () => {
  it('表单态未被到达 ⇒ 不产出放弃分支', () => {
    const evidence = formEvidence({ states: ['base'] });
    const candidates = generateActionScenarios(createProfile, evidence, ctx);

    expect(candidates.find((c) => c.coverageKey === 'exception.abandon')).toBeUndefined();
  });

  it('表单态未被到达 ⇒ 不产出假的 observed 放弃行', () => {
    const evidence = formEvidence({ states: ['base'] });
    const candidates = generateActionScenarios(createProfile, evidence, ctx);
    // 既不产出，也不得出现任何冒充「取消分支实测」的 observed 行
    const abandonRows = candidates.filter((c) => c.coverageKey === 'exception.abandon');
    expect(abandonRows).toHaveLength(0);
    expect(candidates.every((c) => c.evidenceLevel !== 'observed' || !c.coverageKey.includes('abandon'))).toBe(true);
  });

  it('无结构事实 ⇒ 覆盖清单里也不出现该键（清单 ⇔ 产出同源）', () => {
    const manifest = buildCoverageManifest(createProfile, formEvidence({ states: ['base'] }), ctx);
    expect(manifest.requiredKeys).not.toContain('exception.abandon');
    expect(manifest.observedKeys).not.toContain('exception.abandon');
    expect(manifest.missingKeys).not.toContain('exception.abandon');
    expect(manifest.needsReviewKeys).not.toContain('exception.abandon');
  });

  it('有结构事实 ⇒ 清单里进 required + missing（derived 非 observed），不进 observed / needsReview', () => {
    const manifest = buildCoverageManifest(createProfile, formEvidence(), ctx);
    expect(manifest.requiredKeys).toContain('exception.abandon');
    // derived 键 = required 中尚未被 observed 覆盖 ⇒ 落 missing
    expect(manifest.missingKeys).toContain('exception.abandon');
    expect(manifest.observedKeys).not.toContain('exception.abandon');
    expect(manifest.needsReviewKeys).not.toContain('exception.abandon');
  });
});

describe('T6-02：判据不依赖任何控件文字', () => {
  it('换掉证据里全部控件文案 ⇒ 结论（覆盖键集合 + 级别）完全不变', () => {
    const texts = ['登记', 'x-17', '新增申请', '??', '打开面板'];
    const results = texts.map((text) => {
      const evidence = formEvidence({
        actionEntries: [
          { actionKind: 'create', ref: 'add', selector: '#add', text, triggerable: false, observed: true },
        ],
      });
      const candidates = generateActionScenarios(createProfile, evidence, ctx);
      return candidates
        .map((c) => `${c.coverageKey}::${c.evidenceLevel}`)
        .sort()
        .join('|');
    });

    // 所有文案组合下结论一致 ⇒ 判据与控件文案无关
    expect(new Set(results).size).toBe(1);
    // 且该结论里确实含放弃分支（derived）
    expect(results[0]).toContain('exception.abandon::derived');
  });

  it('证据里完全不含「取消 / 关闭」字样 ⇒ 结论不变（仍产出 derived 的放弃分支）', () => {
    const evidence = formEvidence({
      actionEntries: [
        { actionKind: 'create', ref: 'add', selector: '#add', text: '登记', triggerable: false, observed: true },
      ],
    });
    const serialized = JSON.stringify(evidence);
    expect(serialized).not.toMatch(/取消|关闭/);

    const candidates = generateActionScenarios(createProfile, evidence, ctx);
    const abandon = candidates.find((c) => c.coverageKey === 'exception.abandon');
    expect(abandon?.evidenceLevel).toBe('derived');
  });

  it('⛔ 放弃分支文案不得指名任何控件（动作类别措辞）', () => {
    const candidates = generateActionScenarios(createProfile, formEvidence(), ctx);
    const abandon = candidates.find((c) => c.coverageKey === 'exception.abandon');
    // 【…】里只允许出现**页面称谓**（来自功能点上下文），不得出现任何控件名
    const bracketed = [...(abandon?.operation ?? '').matchAll(/【([^】]+)】/g)].map((match) => match[1]);
    expect(bracketed.every((name) => name === `${ctx.subModule}的${ctx.testPoint}`)).toBe(true);
    expect(abandon?.operation).not.toContain('按钮');
  });
});

describe('T6-02：与 delete.cancel（弹窗容器推导）互不触发、互不覆盖', () => {
  const deleteEvidence: FeatureEvidence = {
    featureId: 'ABANDON_03',
    actionKind: 'delete',
    states: ['base'],
    fields: [],
    tables: [],
    actionEntries: [
      { actionKind: 'delete', ref: 'del', selector: '#del', text: '移除', triggerable: false, observed: true },
    ],
    containers: [{ kind: 'dialog', ref: 'dlg', selector: '#dlg' }],
    evidenceLevel: 'observed',
    coverageKeys: ['delete.entry'],
    needsReview: false,
    uncovered: [],
  } as unknown as FeatureEvidence;

  it('delete：弹窗容器 ⇒ 产出弹窗取消分支，且**不**产出表单放弃分支', () => {
    const candidates = generateActionScenarios(
      { featureId: 'ABANDON_03', testPoint: '移除登记', actionKind: 'delete' },
      deleteEvidence,
      ctx,
    );
    expect(candidates.find((c) => c.coverageKey === 'exception.decline')?.evidenceLevel).toBe('derived');
    expect(candidates.find((c) => c.coverageKey === 'exception.abandon')).toBeUndefined();
    expect(candidates.find((c) => c.coverageKey === 'exception.abandon')).toBeUndefined();
  });

  it('create：即使证据里也有弹窗容器 ⇒ 仍产出表单放弃分支（弹窗判据不吞掉表单判据）', () => {
    const evidence = formEvidence({ containers: [{ kind: 'dialog', ref: 'dlg', selector: '#dlg' }] });
    const candidates = generateActionScenarios(createProfile, evidence, ctx);

    expect(candidates.find((c) => c.coverageKey === 'exception.abandon')?.evidenceLevel).toBe('derived');
    // 表单类动作**没有**「确认弹窗」分支（确认弹窗是删除类的结构前提）
    expect(candidates.find((c) => c.coverageKey === 'create.confirm')).toBeUndefined();
    expect(candidates.find((c) => c.coverageKey === 'exception.decline')).toBeUndefined();
  });

  it('两个键在同一批产物里可并存（各自条件独立）', async () => {
    const output = await run({
      featureTable: [[
        ['1', '功能性测试', '1.0.0', 'SYS', '配置', '登记簿', '登记簿-新增登记', '新增登记', 'ABANDON_01'],
        ['2', '功能性测试', '1.0.0', 'SYS', '配置', '登记簿', '登记簿-移除登记', '移除登记', 'ABANDON_03'],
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
      featureProfiles: [createProfile, { featureId: 'ABANDON_03', testPoint: '移除登记', actionKind: 'delete' }],
      featureEvidence: { ABANDON_01: formEvidence(), ABANDON_03: deleteEvidence },
    });

    const rows = output.caseRows.flat();
    const createAbandon = rows.find((row) => row.featureId === 'ABANDON_01' && row.coverageKeys?.includes('exception.abandon'));
    const deleteAbandon = rows.find((row) => row.featureId === 'ABANDON_03' && row.coverageKeys?.includes('exception.decline'));

    expect(createAbandon?.evidenceLevel).toBe('derived');
    expect(deleteAbandon?.evidenceLevel).toBe('derived');
    // derived 行必须可见（needsReview=false），否则会被可见性过滤掉
    expect(createAbandon?.needsReview).toBe(false);
    expect(deleteAbandon?.needsReview).toBe(false);
  });
});

describe('T6-02：与 .entry 推导**不同源**（判据有区分度）', () => {
  const unobservedEntry: ActionEntry[] = [
    { actionKind: 'create', ref: 'add', selector: '#add', text: '登记', triggerable: false, observed: false },
  ];

  it('入口未观测 + 表单态已到达 ⇒ .entry 与放弃分支同时产出（两个来源不同的事实）', () => {
    const evidence = formEvidence({ actionEntries: unobservedEntry });
    const candidates = generateActionScenarios(createProfile, evidence, ctx);

    expect(candidates.find((c) => c.coverageKey === 'create.entry')).toBeDefined();
    expect(candidates.find((c) => c.coverageKey === 'exception.abandon')).toBeDefined();
  });

  it('入口未观测 + 表单态**未**到达 ⇒ 仍有 .entry，但没有放弃分支（差别只来自表单态事实）', () => {
    const evidence = formEvidence({ states: ['base'], actionEntries: unobservedEntry });
    const candidates = generateActionScenarios(createProfile, evidence, ctx);

    expect(candidates.find((c) => c.coverageKey === 'create.entry')).toBeDefined();
    expect(candidates.find((c) => c.coverageKey === 'exception.abandon')).toBeUndefined();
  });

  it('入口已观测 + 表单态已到达 ⇒ 仍产出放弃分支（不依赖「未观测入口」这一信号）', () => {
    const evidence = formEvidence({
      actionEntries: [
        { actionKind: 'create', ref: 'add', selector: '#add', text: '登记', triggerable: false, observed: true },
      ],
    });
    const candidates = generateActionScenarios(createProfile, evidence, ctx);

    expect(candidates.find((c) => c.coverageKey === 'exception.abandon')?.evidenceLevel).toBe('derived');
  });
});

describe('T6-01：缺口闭合验证 —— 「取消/放弃」维度不再恒为 0', () => {
  it('覆盖清单含放弃分支 ⇒ exception 维度被判为 covered，且标注「由结构推导，非实测」', () => {
    const evidence = formEvidence();
    const manifest = buildCoverageManifest(createProfile, evidence, ctx);
    const plan = planCoverage('create', evidence, manifest);

    // 该键必须真的进入 exception 维度（键规则表：^(create|update)\.cancel$ ⇒ exception）
    expect(manifest.requiredKeys).toContain('exception.abandon');
    expect(plan.decisions.exception).toBe('covered');
    // 且如实标注它是结构推导、非实测
    expect(plan.reasons.join('\n')).toContain('exception.abandon');
    expect(plan.reasons.join('\n')).toContain('由结构推导');
  });

  it('无表单态 ⇒ 该维度不因放弃分支而多出一项（不硬凑覆盖）', () => {
    const evidence = formEvidence({ states: ['base'] });
    const manifest = buildCoverageManifest(createProfile, evidence, ctx);
    const plan = planCoverage('create', evidence, manifest);

    expect(manifest.requiredKeys).not.toContain('exception.abandon');
    expect(plan.reasons.join('\n')).not.toContain('exception.abandon');
  });
});
