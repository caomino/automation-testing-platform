/**
 * @file formSnapshotInterlock.test.ts
 * @description R39 / A 路线红测试：解开「动作状态预记账」与「全按钮遍历去重」的互锁。
 *
 * ## 背景（真机实证）
 * `exploreFeatureEvidence` 为了让下游证据门 `requiredActionState` 通过，在动作入口
 * **仅可见、未点开表单**时就把 `create/update` 记进 `states`（:2229）。
 * 而全按钮遍历用 `states.includes(discoveredKind)` 判重（:2352）
 * ⇒ 该动作的表单入口**永远不会被再次尝试点击** ⇒ 字段只来自 base 页筛选控件
 * ⇒ 二次探索采不到写表单字段约束 ⇒ 用例只能反复写「查不存在值」。
 *
 * ## 本测试锁定的不变量
 * 1. 预记账状态**不得**阻止真实表单快照采集（红 → 绿）。
 * 2. 已经采过快照的动作**不得**重复点击（防回归）。
 * 3. AC-12 红线不变：写操作按钮绝不被点击（防「修过头」）。
 *
 * ⛔ 判据只用结构 / 通用动作语义，零系统名、零页面名、零 DOM 类名清单。
 *    测试里的「新增 / 删除」是**既有覆盖协议动作词**，不是本次新增的识别词表。
 */
import { describe, it, expect, vi } from 'vitest';
import type { McpEngine, ExploredElement } from '@test-platform/contracts';
import { exploreFeatureEvidence } from '../featureEvidenceExplorer.js';

const LIST_URL = 'https://unit.invalid/items';

/** base 页：一个「可见但不可点开」的动作入口 + 一个可安全打开的入口 + 表格。 */
function baseElements(): ExploredElement[] {
  return [
    {
      ref: 'r1', tag: 'button', selector: '.row-action.open-form', text: '新增',
      interactive: true, isFormControl: false, suggestedAction: 'click',
    },
    {
      ref: 'r2', tag: 'button', selector: '#create-entry', text: '新增',
      interactive: true, isFormControl: false, suggestedAction: 'click',
    },
    {
      ref: 'r3', tag: 'table', selector: 'table', text: '列表',
      interactive: false, isFormControl: false, suggestedAction: 'navigate',
      tableInfo: {
        columns: ['名称', '状态'], rowCount: 2, hasPagination: false,
        hasSorting: false, sortableColumns: [], hasFilter: false, isVirtualList: false,
      },
    },
  ];
}

/** 表单态：比 base 多出带约束的具名字段（required / maxLength）。 */
function formElements(): ExploredElement[] {
  return [
    ...baseElements(),
    {
      ref: 'f1', tag: 'input', selector: "input[name='title']", text: '名称',
      label: '名称', interactive: true, isFormControl: true, inputType: 'text',
      required: true, maxLength: 20, suggestedAction: 'fill',
    },
  ];
}

interface Harness {
  engine: McpEngine;
  clicked: string[];
}

/**
 * 构造可切态的假引擎：`runReadOnlyClick` 命中目标入口后把页面切成表单态，
 * 其余调用一律保持 base。避免依赖 `extractPageElements` 的调用次数（易脆）。
 */
function makeHarness(openSelector = '#create-entry'): Harness {
  const clicked: string[] = [];
  let current = baseElements();
  const engine = {
    navigate: vi.fn().mockResolvedValue(undefined),
    runStep: vi.fn().mockResolvedValue(undefined),
    runReadOnlyClick: vi.fn(async (selector: string) => {
      clicked.push(selector);
      if (selector === openSelector) current = formElements();
      return { status: 'performed', beforeUrl: LIST_URL, afterUrl: LIST_URL };
    }),
    waitForTimeout: vi.fn().mockResolvedValue(undefined),
    extractPageElements: vi.fn(async () => current),
    getCurrentUrl: vi.fn().mockResolvedValue(LIST_URL),
    evaluate: vi.fn().mockResolvedValue(true),
  } as unknown as McpEngine;
  return { engine, clicked };
}

describe('动作状态预记账 vs 表单快照（R39 互锁）', () => {
  it('入口可见但专项路径不可点开时，遍历仍应安全打开表单并采到字段约束', async () => {
    const { engine, clicked } = makeHarness();
    const res = await exploreFeatureEvidence(engine, {
      featureId: 'TP_CREATE_01',
      actionKind: 'create',
      url: LIST_URL,
      // 命中 UNSAFE_CLICK ⇒ triggerable=false，但 observed=true ⇒ states 预记账 create
      actionSelector: '.row-action.open-form',
      actionText: '新增',
    });

    // ① 遍历确实尝试打开了可安全打开的入口（修复前被 states.includes('create') 短路）
    expect(clicked).toContain('#create-entry');
    // ② 表单快照里的具名字段及约束进入证据
    const title = res.evidence.fields.find((field) => field.name === '名称');
    expect(title?.required).toBe(true);
    expect(title?.maxLength).toBe(20);
    // ③ 采集侧派生出字段级约束键，供生成侧折叠为 exception.required / boundary.length
    expect(res.evidence.coverageKeys).toContain('create.required.名称');
    expect(res.evidence.coverageKeys).toContain('create.length.名称');
    // ④ 状态语义不变（下游证据门仍依赖它）
    expect(res.evidence.states).toContain('create');
    expect(res.evidence.actionKind).toBe('create');
  });

  it('AC-12 红线不变：写操作按钮不得被点击', async () => {
    const { engine, clicked } = makeHarness();
    const withDanger = baseElements().concat([{
      ref: 'd1', tag: 'button', selector: '#danger', text: '删除',
      interactive: true, isFormControl: false, suggestedAction: 'click',
    } as ExploredElement]);
    // 让 base 快照包含危险按钮；点击其他入口仍可切到表单态
    let current = withDanger;
    (engine.extractPageElements as ReturnType<typeof vi.fn>).mockImplementation(async () => current);
    (engine.runReadOnlyClick as ReturnType<typeof vi.fn>).mockImplementation(async (selector: string) => {
      clicked.push(selector);
      if (selector === '#create-entry') current = formElements();
      return { status: 'performed', beforeUrl: LIST_URL, afterUrl: LIST_URL };
    });

    await exploreFeatureEvidence(engine, {
      featureId: 'TP_CREATE_02',
      actionKind: 'create',
      url: LIST_URL,
      actionSelector: '.row-action.open-form',
      actionText: '新增',
    });

    expect(clicked).not.toContain('#danger');
  });

  it('专项路径已采到该动作的表单快照时，遍历不得重复点击同一动作入口', async () => {
    const { engine, clicked } = makeHarness('#create-entry');
    const res = await exploreFeatureEvidence(engine, {
      featureId: 'TP_CREATE_03',
      actionKind: 'create',
      url: LIST_URL,
      actionSelector: '#create-entry',
      actionText: '新增',
    });

    expect(res.evidence.fields.some((field) => field.name === '名称')).toBe(true);
    expect(clicked.filter((selector) => selector === '#create-entry')).toHaveLength(1);
  });
});
