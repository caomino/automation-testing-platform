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
      // ⚠ R12（FR-10 r4）：「清空条件」反向场景必须有**已观测的重置控件**证据。
      //   本夹具模拟金标准 Sheet1 查询页（带【重置】按钮）；无证据时的降级见
      //   resetEvidenceGate.test.ts。显式给出覆盖键，避免空 coverageKeys 触发
      //   「缺省补键」把 reset.entry 也补进来（那会改变本用例的键集合断言）。
      coverageKeys: ['query.field.名称'],
      actionEntries: [{
        actionKind: 'reset', ref: 'reset', selector: '#reset', text: '重置',
        triggerable: false, observed: true,
      }],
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

/**
 * R80（2026-11-24 用户真机截图「无反向用例，测试场景不全」）生成侧端到端红绿锁。
 *
 * 复刻真库 batch_e995e223… `OA_WDBG_FKSQ_03` 的证据形态：
 *   states=['base']、coverageKeys=[]、actionEntries[0].observed=false、
 *   fields 只有隐藏弹窗的脏 DOM 名（required=true 但名字是纯「必填」标记）。
 * 修复前：编辑点只有正向 / 准备 / 入口三步，`update.cancel` 连候选都没有。
 * 修复后：产出一条独立、非 needs_review 的「修改取消」反向 Step（derived，非实测）。
 */
describe('R80 编辑点动作入口已观察 ⇒ 产出独立反向「修改取消」Step', () => {
  const ctx = { subModule: '我的待办', featureName: '反馈申请', testPoint: '编辑' };

  const iframeBlockedEditEvidence = (): FeatureEvidence => evidence({
    actionKind: 'update',
    states: ['base'],
    coverageKeys: [],
    actionEntries: [
      {
        actionKind: 'update',
        ref: 'table#list>tbody>tr:nth-of-type(1)>td:nth-of-type(10)>a',
        selector: 'table#list>tbody>tr:nth-of-type(1)>td:nth-of-type(10)>a',
        text: '编辑',
        triggerable: false,
        observed: false,
      },
    ],
    fields: [{ name: '必填', selector: '#comment', ref: '#comment', required: true }],
    tables: [],
    containers: [{ kind: 'iframe', ref: '#content-frame', selector: '#content-frame' }],
    uncovered: [
      { kind: 'no_safe_sample', reason: '修改入口未找到可安全前置的样例行' },
      { kind: 'write_required_state', reason: '只读点击要求 selector 精确匹配一个当前 DOM 节点' },
    ],
  } as unknown as Partial<FeatureEvidence>);

  it('反向场景独立成条，且不是 needs_review / 不伪装成实测', () => {
    const candidates = generateActionScenarios(
      profile({ actionKind: 'update' }),
      iframeBlockedEditEvidence(),
      ctx,
    );
    const cancel = candidates.find((c) => c.scenarioName === '修改取消');
    expect(cancel).toBeDefined();
    expect(cancel!.needsReview).toBe(false);
    expect(cancel!.evidenceLevel).toBe('derived');
    expect(cancel!.operation).toContain('放弃');
    expect(cancel!.expected).toContain('数据未修改');
    expect(cancel!.step).toMatch(/^Step\d+$/);
  });

  it('误杀防线：无动作入口的普通点不得凭空多出取消场景（R50 防线）', () => {
    const noEntry = evidence({ actionKind: 'update', states: ['base'], coverageKeys: [] });
    const candidates = generateActionScenarios(profile({ actionKind: 'update' }), noEntry, ctx);
    expect(candidates.some((c) => c.scenarioName === '修改取消')).toBe(false);
  });

  it('误杀防线：脏字段名不得被写进反向用例（不产生跨功能点字段泄漏）', () => {
    const candidates = generateActionScenarios(
      profile({ actionKind: 'update' }),
      iframeBlockedEditEvidence(),
      ctx,
    );
    const cancel = candidates.find((c) => c.scenarioName === '修改取消');
    expect(cancel!.operation).not.toContain('必填');
    expect(cancel!.expected).not.toContain('必填');
  });
});

/**
 * R83（2026-11-24）：删除类「判定与派生不同源」根治。
 *
 * 真库 3 个 delete 点（OA_WDBG_FKSQ_04 / OA_GSGL_GSTB_06 / OA_JKGL_GHJK_04）：
 *   - 有真实 `delete.entry`（表格行级入口，observed=true）
 *   - `uncovered` 明确落账 `write_required_state`（只读红线未点开确认弹窗）
 *   - 因此**没有 dialog 容器** ⇒ 旧实现不派生 `delete.confirm/cancel`
 *   ⇒ coveragePlanner 判 exception「业务适用（依据=writable_action）」却零覆盖点 ⇒ needs_review。
 * ✅ 正解：删除确认/取消分支与适用性判据同源（hasActionEntryPath），以 derived 放行。
 */
describe('R83 删除点：入口已观察 + 采集缺口 ⇒ 独立产出确认/取消反向 Step', () => {
  const ctx = { subModule: '我的待办', featureName: '反馈申请', testPoint: '删除' };

  const blockedDeleteEvidence = (overrides: Partial<FeatureEvidence> = {}): FeatureEvidence => evidence({
    actionKind: 'delete',
    states: ['base'],
    coverageKeys: ['delete.entry'],
    actionEntries: [
      {
        actionKind: 'delete',
        ref: 'table#bootstrap-table>tbody>tr:nth-of-type(1)>td>a',
        selector: 'table#bootstrap-table>tbody>tr:nth-of-type(1)>td>a',
        text: '删除',
        triggerable: false,
        observed: true,
      },
    ],
    fields: [],
    tables: [],
    containers: [{ kind: 'iframe', ref: '#content-frame', selector: '#content-frame' }], // ⛔ 无 dialog
    uncovered: [
      { kind: 'write_required_state', reason: '只读点击被阻止或不支持: 只读点击要求 selector 精确匹配一个当前 DOM 节点' },
    ],
    ...overrides,
  } as unknown as Partial<FeatureEvidence>);

  it('⭐ 无 dialog 容器但有真实入口 + 缺口 ⇒ 产出「删除取消」独立反向 Step', () => {
    const candidates = generateActionScenarios(
      profile({ actionKind: 'delete' }),
      blockedDeleteEvidence(),
      ctx,
    );
    const decline = candidates.find((c) => c.scenarioName === '删除取消');
    expect(decline).toBeDefined();
    expect(decline!.needsReview).toBe(false);
    expect(decline!.evidenceLevel).toBe('derived');
    expect(decline!.operation).toContain('取消');
    expect(decline!.expected).toContain('数据未发生变化');
    expect(decline!.step).toMatch(/^Step\d+$/);
  });

  it('同时产出「删除确认提示」反向 Step（不是只补一条凑数）', () => {
    const candidates = generateActionScenarios(
      profile({ actionKind: 'delete' }),
      blockedDeleteEvidence(),
      ctx,
    );
    const confirm = candidates.find((c) => c.scenarioName === '删除确认提示');
    expect(confirm).toBeDefined();
    expect(confirm!.needsReview).toBe(false);
  });

  it('⛔ 误杀防线：无采集缺口不得凭空派生删除取消（不臆造场景）', () => {
    const noGap = blockedDeleteEvidence({ uncovered: [] });
    const candidates = generateActionScenarios(profile({ actionKind: 'delete' }), noGap, ctx);
    expect(candidates.some((c) => c.scenarioName === '删除取消')).toBe(false);
  });

  it('⛔ 误杀防线：无删除入口不得派生删除取消', () => {
    const noEntry = blockedDeleteEvidence({ actionEntries: [] });
    const candidates = generateActionScenarios(profile({ actionKind: 'delete' }), noEntry, ctx);
    expect(candidates.some((c) => c.scenarioName === '删除取消')).toBe(false);
  });

  it('语义边界：delete 不得混用表单放弃场景（不产出「新增取消/修改取消」）', () => {
    const candidates = generateActionScenarios(
      profile({ actionKind: 'delete' }),
      blockedDeleteEvidence(),
      ctx,
    );
    expect(candidates.some((c) => c.scenarioName === '修改取消' || c.scenarioName === '新增取消')).toBe(false);
  });
});
