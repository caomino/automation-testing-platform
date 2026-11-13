import { describe, expect, it } from 'vitest';
import { generateActionScenarios } from './actionScenarioEngine';
import type { FeatureEvidence, FeatureProfile } from '@test-platform/contracts';

/**
 * 回归测试：覆盖键不得出现空后缀、观测态不得渲染成「证据缺失」（2026-10-26）。
 *
 * 两个真实缺陷：
 *  1. 证据里存在 `name` 为空的控件（无 label 的 textarea）→ 拼出 `query.field.` /
 *     `create.required.` 这类空后缀键 → 用例文案渲染成「在 [] 输入…」畸形内容；
 *  2. `isObserved` 判定为 true 的键，渲染侧若无对应分支 → 掉进末尾「证据缺失」兜底，
 *     产出与 `evidenceLevel='observed'` 自相矛盾的「标记为待人工复核」文案。
 */

function profile(overrides: Partial<FeatureProfile> = {}): FeatureProfile {
  return {
    featureId: 'SYS_XGL_YHGL_01',
    testPoint: '新增用户',
    actionKind: 'create',
    pageUrl: 'https://demo.example.com/system/user',
    sourceLabel: '新增',
    source: 'web',
    ...overrides,
  };
}

function evidence(overrides: Partial<FeatureEvidence> = {}): FeatureEvidence {
  return {
    featureId: 'SYS_XGL_YHGL_01',
    systemId: 'SYS',
    featureRevision: 'rev_1',
    pageEntry: 'https://demo.example.com/system/user',
    fields: [],
    tables: [],
    actionEntries: [],
    containers: [],
    states: ['base'],
    coverageKeys: [],
    uncovered: [],
    evidenceLevel: 'observed',
    needsReview: false,
    ...overrides,
  } as FeatureEvidence;
}

describe('覆盖键不得出现空后缀（无名字段不参与键生成）', () => {
  it('query 类：无名字段不产生 query.field. 空后缀键', () => {
    const ev = evidence({
      actionKind: 'query',
      fields: [
        { name: '', selector: 'div > textarea', ref: 'div > textarea' },
        { name: '', selector: 'div > textarea', ref: 'div > textarea' },
      ],
    });
    const candidates = generateActionScenarios(profile({ actionKind: 'query' }), ev, {
      subModule: '用户管理', featureName: '用户管理', testPoint: '查询用户',
    });
    const keys = candidates.map((c) => c.coverageKey);
    expect(keys.some((k) => k.endsWith('query.field.'))).toBe(false);
    expect(keys.every((k) => !k.endsWith('.'))).toBe(true);
  });

  it('create 类：无名字段不产生 create.required. 空后缀键', () => {
    const ev = evidence({
      actionKind: 'create',
      fields: [{ name: '', selector: 'input', ref: 'input', required: true }],
    });
    const candidates = generateActionScenarios(profile(), ev, {
      subModule: '用户管理', featureName: '用户管理', testPoint: '新增用户',
    });
    const keys = candidates.map((c) => c.coverageKey);
    expect(keys.some((k) => k.endsWith('create.required.'))).toBe(false);
    expect(keys.every((k) => !k.endsWith('.'))).toBe(true);
  });

  it('有名字段仍正常产出覆盖键（不误伤）', () => {
    const ev = evidence({
      actionKind: 'query',
      fields: [{ name: '名称', selector: 'input[name=nm]', ref: 'input[name=nm]' }],
    });
    const candidates = generateActionScenarios(profile({ actionKind: 'query' }), ev, {
      subModule: '用户管理', featureName: '用户管理', testPoint: '查询用户',
    });
    // ⚠ 2026-11-11 批3（T3-02/T3-03）：逐字段键 `query.field.<名称>` **折叠为查询族键**
    //   `query.fields`，并按证据展开成**业务动作变体**（`<族键>.<变体>`）。
    //   本例证据只有一个无选项的文本字段、无列表数据 ⇒ 只展开出
    //   「查不存在的数据」「清空条件」两个变体（诚实降级，不臆造随机取值/已有数据变体）。
    const keys = candidates.map((c) => c.coverageKey);
    // ⚠ 2026-11-13（反向场景独立成条）：正向变体留在**查询族**，
    //   反向变体（查无匹配 / 清空条件）归入**边界族** ⇒ 反向覆盖可被独立统计。
    expect(keys).toContain('boundary.empty_result');
    expect(keys).toContain('boundary.reset_conditions');
    expect(keys.every((key) => key.startsWith('query.fields.') || key.startsWith('boundary.'))).toBe(true);
    // 空后缀键仍然不得出现
    expect(keys.every((k) => !k.endsWith('.'))).toBe(true);
  });
});

describe('观测态不得渲染成「证据缺失」占位', () => {
  const observedKeys = [
    'create.entry', 'update.entry', 'detail.entry', 'query.entry',
    'delete.entry', 'batch_delete.entry',
    'create.ready', 'update.ready', 'detail.view',
  ];

  it.each(observedKeys)('%s 观测态渲染为可执行文案（不含「证据缺失」）', (coverageKey) => {
    const kind = coverageKey.split('.')[0] as FeatureProfile['actionKind'];
    const ev = evidence({
      actionKind: kind,
      fields: [{ name: '名称', selector: 'input', ref: 'input' }],
      actionEntries: [{ actionKind: kind, observed: true, text: '操作入口', selector: 'button', ref: 'button', triggerable: true }],
    });
    const candidates = generateActionScenarios(profile({ actionKind: kind }), ev, {
      subModule: '用户管理', featureName: '用户管理', testPoint: '测试点',
    });
    const target = candidates.find((c) => c.coverageKey === coverageKey);
    expect(target, `未生成覆盖键 ${coverageKey}`).toBeDefined();
    expect(target!.operation).not.toContain('证据缺失');
    expect(target!.expected).not.toContain('证据缺失');
    expect(target!.evidenceLevel).toBe('observed');
  });

  it('query.entry 在只有无名字段时也渲染为可执行文案', () => {
    const ev = evidence({
      actionKind: 'query',
      fields: [{ name: '', selector: 'div > textarea', ref: 'div > textarea' }],
    });
    const candidates = generateActionScenarios(profile({ actionKind: 'query' }), ev, {
      subModule: '用户管理', featureName: '用户管理', testPoint: '查询用户',
    });
    const target = candidates.find((c) => c.coverageKey === 'query.entry');
    expect(target).toBeDefined();
    expect(target!.operation).not.toContain('证据缺失');
    expect(target!.operation).not.toContain('[]');
  });

  it('import.entry 观测态渲染为可执行文案（不落到证据缺失兜底）', () => {
    const ev = evidence({
      actionKind: 'import',
      fields: [{ name: '导入文件', selector: 'input[type=file]', ref: 'input[type=file]', inputType: 'file' }],
      actionEntries: [],
    });
    const candidates = generateActionScenarios(profile({ actionKind: 'import' }), ev, {
      subModule: '用户管理', featureName: '用户管理', testPoint: '导入用户',
    });
    const target = candidates.find((c) => c.coverageKey === 'import.entry');
    expect(target).toBeDefined();
    expect(target!.operation).not.toContain('证据缺失');
  });
});
