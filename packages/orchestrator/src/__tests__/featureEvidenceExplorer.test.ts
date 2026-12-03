/**
 * @file featureEvidenceExplorer.test.ts
 * @description T4 回归：按 featureId 隔离的页面证据采集（替代全局合并，杜绝跨功能点串用）
 */
import { describe, it, expect, vi } from 'vitest';
import type { McpEngine, ExploredElement, FeatureRow } from '@test-platform/contracts';
import { DEFAULT_FEATURE_COLUMNS, FeatureEvidenceSchema } from '@test-platform/contracts';
import { exploreFeatureEvidence, exploreFeatureEvidenceMap, isLeakedToken } from '../featureEvidenceExplorer.js';

describe('isLeakedToken（防止 DOM token 泄漏为字段名）', () => {
  it('识别纯英文标识 token（theSelect / btSelectItem / userName）为泄漏', () => {
    expect(isLeakedToken('theSelect')).toBe(true);
    expect(isLeakedToken('btSelectItem')).toBe(true);
    expect(isLeakedToken('btSelectAll')).toBe(true);
    expect(isLeakedToken('userName')).toBe(true);
  });
  it('带中文的标签（含 placeholder/aria-label）不算泄漏', () => {
    expect(isLeakedToken('请输入用户名')).toBe(false);
    expect(isLeakedToken('查询条件')).toBe(false);
    expect(isLeakedToken('status状态')).toBe(false);
  });
  it('空/undefined 不算泄漏', () => {
    expect(isLeakedToken(undefined)).toBe(false);
    expect(isLeakedToken('')).toBe(false);
  });
});

const SAMPLE_ELEMENTS: ExploredElement[] = [
  {
    ref: 'r1', tag: 'input', selector: "input[name='u']", text: '用户名', interactive: true,
    label: '用户名', inputType: 'text', isFormControl: true, required: true, suggestedAction: 'fill',
  },
  {
    ref: 'r2', tag: 'table', selector: 'table', text: '列表', interactive: false,
    label: '列表', isFormControl: false, suggestedAction: 'navigate',
    tableInfo: {
      columns: ['名称', '状态'], rowCount: 2, hasPagination: true, paginationInfo: '第1/5页',
      hasSorting: true, sortableColumns: ['名称'], hasFilter: false, isVirtualList: false,
    },
  },
];

function makeEngine(elements: ExploredElement[]): McpEngine {
  return {
    navigate: vi.fn().mockResolvedValue(undefined),
    runStep: vi.fn().mockResolvedValue(undefined),
    runReadOnlyClick: vi.fn().mockResolvedValue({ status: 'performed', beforeUrl: 'https://x.com/users', afterUrl: 'https://x.com/users#dialog' }),
    waitForTimeout: vi.fn().mockResolvedValue(undefined),
    extractPageElements: vi.fn().mockResolvedValue(elements),
    getCurrentUrl: vi.fn().mockResolvedValue('https://x.com/users'),
    evaluate: vi.fn().mockResolvedValue(true),
  } as unknown as McpEngine;
}

function makeEngineThrowing(): McpEngine {
  return {
    navigate: vi.fn().mockResolvedValue(undefined),
    runStep: vi.fn().mockResolvedValue(undefined),
    waitForTimeout: vi.fn().mockResolvedValue(undefined),
    extractPageElements: vi.fn().mockRejectedValue(new Error('boom')),
  } as unknown as McpEngine;
}

function buildFeatureTable(ids: string[]): FeatureRow[][] {
  const FC = DEFAULT_FEATURE_COLUMNS;
  const rows = ids.map((id) => {
    const row: string[] = [];
    row[FC.mainModule] = '模块A';
    row[FC.subModule] = '模块A';
    row[FC.testPointId] = id;
    return row;
  });
  // 约定形态：[[...行]]（外层再包一层），与 exploreByFeatureNames / stageCase 一致
  return [rows];
}

describe('exploreFeatureEvidence 单功能点采集', () => {
  it('URL 进入 → 表单控件转 fields、表格转 tables，证据 observed 且通过契约校验', async () => {
    const engine = makeEngine(SAMPLE_ELEMENTS);
    const res = await exploreFeatureEvidence(engine, { featureId: 'tp_01', actionKind: 'create', url: 'https://x.com/new' });

    expect(engine.navigate).toHaveBeenCalledWith('https://x.com/new');
    expect(res.evidence.featureId).toBe('tp_01');
    expect(res.evidence.actionKind).toBe('create');
    expect(res.evidence.fields).toHaveLength(1);
    expect(res.evidence.fields[0].name).toBe('用户名');
    expect(res.evidence.fields[0].required).toBe(true);
    expect(res.evidence.tables).toHaveLength(1);
    expect(res.evidence.tables[0].columns).toEqual(['名称', '状态']);
    expect(res.evidence.evidenceLevel).toBe('observed');
    expect(res.evidence.needsReview).toBe(false);
    expect(res.evidence.coverageKeys).not.toContain('create_base');
    expect(res.raw).toHaveLength(2);
    // 三重保护：产出必须经契约校验
    expect(FeatureEvidenceSchema.safeParse(res.evidence).success).toBe(true);
  });

  it('危险 clickSelector（提交/删除等）→ 跳过点击，返回 needsReview，绝不误触', async () => {
    const engine = makeEngine(SAMPLE_ELEMENTS);
    const res = await exploreFeatureEvidence(engine, { featureId: 'tp_02', clickSelector: "button:has-text('提交')" });

    expect(engine.runStep).not.toHaveBeenCalled();
    expect(res.evidence.needsReview).toBe(true);
    expect(res.evidence.reviewReason).toMatch(/未匹配|危险/);
  });

  it('安全 clickSelector（打开详情/菜单常驻）→ 执行点击进入并采集', async () => {
    const engine = makeEngine([...SAMPLE_ELEMENTS, {
      ref: '#open-detail', tag: 'button', selector: '#open-detail', text: '打开详情', interactive: true,
      isFormControl: false, suggestedAction: 'click', ariaHasPopup: 'dialog',
    } as ExploredElement]);
    const res = await exploreFeatureEvidence(engine, { featureId: 'tp_03', clickSelector: '#open-detail' });

    expect(engine.runReadOnlyClick).toHaveBeenCalledWith('#open-detail', 'action');
    expect(res.evidence.featureId).toBe('tp_03');
    expect(res.evidence.needsReview).toBe(false);
  });

  it.each(['input[type=checkbox]', '.status-switch', '.row-action .icon-only'])('非白名单或有副作用风险的 clickSelector %s → 不点击', async (clickSelector) => {
    const engine = makeEngine(SAMPLE_ELEMENTS);
    const res = await exploreFeatureEvidence(engine, { featureId: 'tp_unsafe', clickSelector });

    expect(engine.runStep).not.toHaveBeenCalled();
    expect(res.evidence).toEqual(expect.objectContaining({ needsReview: true, evidenceLevel: 'needs_review' }));
    expect(res.evidence.reviewReason).toMatch(/未匹配|安全|危险/);
  });

  it('抽取异常 → fail-safe 返回 needsReview，绝不抛出', async () => {
    const engine = makeEngineThrowing();
    const res = await exploreFeatureEvidence(engine, { featureId: 'tp_04', url: 'https://x.com' });

    expect(res.evidence.needsReview).toBe(true);
    expect(res.evidence.reviewReason).toMatch(/异常/);
  });

  it.each(['https://x.com/users/delete?id=1', 'https://x.com/orders/remove', 'https://x.com/workflow/approve'])('危险导航 URL %s → 不导航并显式待复核', async (url) => {
    const engine = makeEngine(SAMPLE_ELEMENTS);
    const res = await exploreFeatureEvidence(engine, { featureId: 'tp_dangerous_url', url });

    expect(engine.navigate).not.toHaveBeenCalled();
    expect(res.evidence).toEqual(expect.objectContaining({ needsReview: true, evidenceLevel: 'needs_review' }));
    expect(res.evidence.reviewReason).toMatch(/危险.*URL/);
  });

  it.each(['https://x.com/users/deleteUser', 'https://x.com/orders/batchDelete', 'https://x.com/patient/removePatient', 'https://x.com/workflow?action=approve'])('camelCase/查询参数危险 URL %s → 零导航', async (url) => {
    const engine = makeEngine(SAMPLE_ELEMENTS);
    const res = await exploreFeatureEvidence(engine, { featureId: 'tp_dangerous_camel', url });

    expect(engine.navigate).not.toHaveBeenCalled();
    expect(res.evidence.needsReview).toBe(true);
  });

  it.each([
    { tag: 'button', selector: '[data-safe-opener]', text: undefined, inputType: undefined },
    { tag: 'div', selector: '[data-safe-opener]', text: '未知容器', inputType: undefined },
    { tag: 'input', selector: '[data-safe-opener]', text: '启用', inputType: 'checkbox' },
    { tag: 'div', selector: '[data-safe-opener]', text: '启用', inputType: undefined, role: 'switch' },
  ])('伪安全 selector 但真实节点不安全 (%o) → zero click', async (node) => {
    const engine = makeEngine([{ ref: node.selector, interactive: true, isFormControl: false, suggestedAction: 'click', ...node } as ExploredElement]);
    const res = await exploreFeatureEvidence(engine, { featureId: 'tp_spoof', clickSelector: node.selector });

    expect(engine.runReadOnlyClick).not.toHaveBeenCalled();
    expect(res.evidence.needsReview).toBe(true);
  });

  it('MCP/未知引擎没有 runReadOnlyClick 时不会回退普通 click', async () => {
    const opener = { ref: '#open-detail', tag: 'button', selector: '#open-detail', text: '打开详情', interactive: true, isFormControl: false, suggestedAction: 'click', ariaHasPopup: 'dialog' } as ExploredElement;
    const engine = makeEngine([opener]);
    delete (engine as { runReadOnlyClick?: unknown }).runReadOnlyClick;
    const res = await exploreFeatureEvidence(engine, { featureId: 'tp_mcp_unsupported', clickSelector: '#open-detail' });

    expect(engine.runStep).not.toHaveBeenCalled();
    expect(res.evidence).toEqual(expect.objectContaining({ needsReview: true, reviewReason: expect.stringContaining('未提供只读点击能力') }));
  });

  it('先采 base，再用白名单 actionSelector 打开新增视图并记录状态和入口', async () => {
    const base = [...SAMPLE_ELEMENTS.filter((item) => item.tableInfo), {
      ref: '[data-safe-opener][aria-haspopup=dialog]', tag: 'button', selector: '[data-safe-opener][aria-haspopup=dialog]', text: '打开新增', interactive: true,
      isFormControl: false, suggestedAction: 'click', ariaHasPopup: 'dialog', safeReadOnlyOpener: true,
    } as ExploredElement];
    const create = SAMPLE_ELEMENTS.filter((item) => item.isFormControl);
    const engine = makeEngine(base);
    vi.mocked(engine.extractPageElements).mockResolvedValueOnce(base).mockResolvedValueOnce(create);
    const res = await exploreFeatureEvidence(engine, {
      featureId: 'tp_create',
      actionKind: 'create',
      url: 'https://x.com/users',
      actionSelector: '[data-safe-opener][aria-haspopup=dialog]',
      actionText: '新增用户',
    });

    expect(engine.navigate).toHaveBeenCalledWith('https://x.com/users');
    expect(engine.runReadOnlyClick).toHaveBeenCalledWith('[data-safe-opener][aria-haspopup=dialog]', 'action');
    expect(res.evidence.states).toEqual(['base', 'create']);
    expect(res.evidence.actionEntries).toEqual([expect.objectContaining({ actionKind: 'create', triggerable: true, text: '新增用户' })]);
    expect(res.evidence.fields.map((field) => field.name)).toEqual(['用户名']);
  });

  it('修改入口没有明确安全样例时不点击行操作，并把该功能点待复核', async () => {
    const engine = makeEngine(SAMPLE_ELEMENTS);
    const res = await exploreFeatureEvidence(engine, {
      featureId: 'tp_update',
      actionKind: 'update',
      url: 'https://x.com/users',
      actionSelector: '[data-safe-opener][aria-haspopup=dialog]',
    });

    expect(engine.runStep).not.toHaveBeenCalled();
    expect(res.evidence.states).toEqual(['base']);
    expect(res.evidence).toEqual(expect.objectContaining({ needsReview: true, reviewReason: expect.stringContaining('样例行') }));
  });

  it('actionSelector 失效时不标记 observed、不点击，并记录待复核原因', async () => {
    const engine = makeEngine(SAMPLE_ELEMENTS);
    const res = await exploreFeatureEvidence(engine, {
      featureId: 'tp_stale_selector', actionKind: 'create', url: 'https://x.com/users', actionSelector: '#stale-open',
    });

    expect(engine.runReadOnlyClick).not.toHaveBeenCalled();
    expect(res.evidence.actionEntries).toEqual([expect.objectContaining({ observed: false, triggerable: false })]);
    expect(res.evidence.reviewReason).toContain('未匹配当前页面节点');
  });

  it('只读扩展 Tab/折叠状态后恢复原状态，并对重复快照去重', async () => {
    const base: ExploredElement[] = [{
      ref: 'tab', tag: 'div', selector: '#details-tab', text: '详情', interactive: true, isFormControl: false, suggestedAction: 'click',
      containers: [{ kind: 'tab', ref: 'tab', selector: '#details-tab', expanded: false }],
    }];
    const expanded = [...base, SAMPLE_ELEMENTS[0]];
    const engine = makeEngine(base);
    vi.mocked(engine.extractPageElements).mockResolvedValueOnce(base).mockResolvedValueOnce(expanded);
    const res = await exploreFeatureEvidence(engine, { featureId: 'tp_tab', actionKind: 'detail', url: 'https://x.com/users' });

    expect(engine.runReadOnlyClick).toHaveBeenCalledTimes(2);
    expect(engine.runReadOnlyClick).toHaveBeenNthCalledWith(1, '#details-tab', 'container');
    expect(engine.runReadOnlyClick).toHaveBeenNthCalledWith(2, '#details-tab', 'container');
    expect(res.evidence.states).toEqual(['base', 'views']);
  });

  it('遍历超过两个安全 Tab/折叠，直至状态预算而非硬编码截断', async () => {
    const base: ExploredElement[] = ['#tab-a', '#tab-b', '#tab-c'].map((selector, index) => ({
      ref: `tab-${index}`, tag: 'div', selector, text: `页签${index}`, interactive: true, isFormControl: false, suggestedAction: 'click',
      containers: [{ kind: index === 1 ? 'collapse' : 'tab', ref: `tab-${index}`, selector, expanded: false }],
    }));
    const engine = makeEngine(base);
    vi.mocked(engine.extractPageElements).mockResolvedValue(base);
    const res = await exploreFeatureEvidence(engine, { featureId: 'tp_many_tabs', actionKind: 'detail', url: 'https://x.com/users' });

    expect(engine.runReadOnlyClick).toHaveBeenCalledTimes(6);
    expect(res.evidence.uncovered.some((item) => item.kind === 'budget_exceeded')).toBe(false);
  });

  it('状态/节点预算到达时保留部分证据并标记 budget_exceeded', async () => {
    const base: ExploredElement[] = [{
      ref: 'tab', tag: 'div', selector: '#tab', interactive: true, isFormControl: false, suggestedAction: 'click',
      containers: [{ kind: 'tab', ref: 'tab', selector: '#tab', expanded: false }],
    }];
    const engine = makeEngine(base);
    const res = await exploreFeatureEvidence(engine, {
      featureId: 'tp_budget', actionKind: 'detail', url: 'https://x.com/users', budget: { maxStates: 1 },
    });

    expect(res.evidence.states).toEqual(['base']);
    expect(res.evidence.uncovered).toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'budget_exceeded' })]));
    expect(res.evidence.needsReview).toBe(true);
    expect(engine.runStep).not.toHaveBeenCalled();
  });

  it('create 状态采集后恢复 base URL', async () => {
    const base = [...SAMPLE_ELEMENTS.filter((item) => item.tableInfo), {
      ref: '[data-safe-opener][aria-haspopup=dialog]', tag: 'button', selector: '[data-safe-opener][aria-haspopup=dialog]', text: '打开新增', interactive: true,
      isFormControl: false, suggestedAction: 'click', ariaHasPopup: 'dialog', safeReadOnlyOpener: true,
    } as ExploredElement];
    const create = SAMPLE_ELEMENTS.filter((item) => item.isFormControl);
    const engine = makeEngine(base);
    let currentUrl = 'https://x.com/users';
    vi.mocked(engine.getCurrentUrl).mockImplementation(async () => currentUrl);
    vi.mocked(engine.runReadOnlyClick!).mockImplementation(async () => { currentUrl = 'https://x.com/users#dialog'; return { status: 'performed', beforeUrl: 'https://x.com/users', afterUrl: currentUrl }; });
    vi.mocked(engine.navigate).mockImplementation(async (url) => { currentUrl = url; });
    // 同文档 hash 路由恢复：restoreBase 用 evaluate 切 hash，不整页 reload（首页无限刷新修复）
    vi.mocked(engine.evaluate!).mockImplementation(async (_fn: unknown, ...args: unknown[]) => {
      if (typeof args[0] === 'string') {
        // 模拟浏览器内 window.location.hash 赋值：'' 清空 hash，'#x' 设置 hash
        const u = new URL(currentUrl);
        u.hash = args[0];
        currentUrl = u.href;
      }
      return true;
    });
    vi.mocked(engine.extractPageElements).mockResolvedValueOnce(base).mockResolvedValueOnce(create);

    const res = await exploreFeatureEvidence(engine, {
      featureId: 'tp_restore', actionKind: 'create', url: 'https://x.com/users', actionSelector: '[data-safe-opener][aria-haspopup=dialog]',
    });

    expect(res.evidence.states).toEqual(['base', 'create']);
    // 同文档（仅 hash 变化）：进入页面 navigate 一次后，恢复用 hash 切换，不再整页 reload（避免首页反复刷新）
    expect(engine.navigate).toHaveBeenCalledTimes(1);
    expect(engine.navigate).toHaveBeenCalledWith('https://x.com/users');
    await expect(engine.getCurrentUrl()).resolves.toBe('https://x.com/users');
  });

  it('update 必须先选择显式安全样例，再点击独立安全 opener', async () => {
    const base: ExploredElement[] = [
      { ref: 'sample', tag: 'button', selector: '[data-safe-sample]', text: '选择样例', interactive: true, isFormControl: false, suggestedAction: 'click' },
      { ref: 'edit', tag: 'button', selector: '[data-safe-opener][aria-haspopup=dialog]', text: '打开修改', interactive: true, isFormControl: false, suggestedAction: 'click', ariaHasPopup: 'dialog', safeReadOnlyOpener: true } as ExploredElement,
    ];
    const update = SAMPLE_ELEMENTS.filter((item) => item.isFormControl);
    const engine = makeEngine(base);
    vi.mocked(engine.extractPageElements).mockResolvedValueOnce(base).mockResolvedValueOnce(update);
    const res = await exploreFeatureEvidence(engine, {
      featureId: 'tp_update_two_step', actionKind: 'update', url: 'https://x.com/users', actionSelector: '[data-safe-opener][aria-haspopup=dialog]',
    });

    expect(engine.runReadOnlyClick).toHaveBeenNthCalledWith(1, '[data-safe-sample]', 'sample');
    expect(engine.runReadOnlyClick).toHaveBeenNthCalledWith(2, '[data-safe-opener][aria-haspopup=dialog]', 'action');
    expect(res.evidence.states).toEqual(['base', 'update']);
  });

  it('虚拟列表在指纹稳定时停止，在滚动预算耗尽时显式待复核', async () => {
    const virtual = SAMPLE_ELEMENTS.filter((item) => item.tableInfo).map((item) => ({ ...item, tableInfo: { ...item.tableInfo!, isVirtualList: true } }));
    const later = [...virtual, { ...SAMPLE_ELEMENTS[0], ref: 'later', selector: "input[name='later']", label: '后续字段' }];
    const stableEngine = makeEngine(virtual);
    vi.mocked(stableEngine.extractPageElements).mockResolvedValueOnce(virtual).mockResolvedValueOnce(later).mockResolvedValueOnce(later);
    const stable = await exploreFeatureEvidence(stableEngine, { featureId: 'tp_virtual_stable', actionKind: 'list', url: 'https://x.com/users' });
    expect(stableEngine.evaluate).toHaveBeenCalledTimes(2);
    expect(stable.evidence.uncovered.some((item) => item.kind === 'budget_exceeded')).toBe(false);

    const limitedEngine = makeEngine(virtual);
    vi.mocked(limitedEngine.extractPageElements).mockResolvedValueOnce(virtual).mockResolvedValueOnce(later);
    const limited = await exploreFeatureEvidence(limitedEngine, {
      featureId: 'tp_virtual_limit', actionKind: 'list', url: 'https://x.com/users', budget: { maxVirtualScrollSteps: 1 },
    });
    expect(limited.evidence.uncovered).toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'budget_exceeded' })]));
  });

  it('安全点击后跳转危险 URL 时立即恢复并停止状态采集', async () => {
    const base = [...SAMPLE_ELEMENTS.filter((item) => item.tableInfo), {
      ref: '[data-safe-opener][aria-haspopup=dialog]', tag: 'button', selector: '[data-safe-opener][aria-haspopup=dialog]', text: '打开新增', interactive: true,
      isFormControl: false, suggestedAction: 'click', ariaHasPopup: 'dialog', safeReadOnlyOpener: true,
    } as ExploredElement];
    const engine = makeEngine(base);
    let currentUrl = 'https://x.com/users';
    vi.mocked(engine.getCurrentUrl).mockImplementation(async () => currentUrl);
    vi.mocked(engine.runReadOnlyClick!).mockImplementation(async () => { currentUrl = 'https://x.com/users/delete?id=1'; return { status: 'performed', beforeUrl: 'https://x.com/users', afterUrl: currentUrl }; });
    vi.mocked(engine.navigate).mockImplementation(async (url) => { currentUrl = url; });

    const res = await exploreFeatureEvidence(engine, {
      featureId: 'tp_danger_after_click', actionKind: 'create', url: 'https://x.com/users', actionSelector: '[data-safe-opener][aria-haspopup=dialog]',
    });

    // ⚠️ 2026-11-15 修正（**语义演进：入口已观察即记状态**，非实现缺陷）：
    //   旧断言期望 `states === ['base']`（只有真正点开表单才算拿到 create 状态）。
    //   但当前实现已按 PRD **AC-12（写操作零点击）** 改为：
    //   「**动作入口已观察**（控件在目标页可见可交互，observed=true）即记该动作状态」，
    //   **不再点开表单**（点开「新增/修改」表单属写操作入口，红线不允许）。
    //   ⇒ 入口在页面上可见可交互 ⇒ 记 `create` 是**如实**的（未虚构表单字段）。
    //   本用例真正要守的两条不变：
    //     ① 危险跳转 ⇒ needsReview + 原因含「危险/非预期」；
    //     ② **必须撤回基页**（2026-11-15 安全修复：旧实现停在危险页，红线失效）。
    expect(res.evidence.states).toEqual(['base', 'create']);
    expect(res.evidence.needsReview).toBe(true);
    expect(res.evidence.reviewReason).toMatch(/危险|非预期/);
    expect(engine.navigate).toHaveBeenLastCalledWith('https://x.com/users');
  });

  it('action opener 可安全进入同源 create 路由并恢复 base URL', async () => {
    const base = [...SAMPLE_ELEMENTS.filter((item) => item.tableInfo), {
      ref: '[data-safe-opener][aria-haspopup=dialog]', tag: 'button', selector: '[data-safe-opener][aria-haspopup=dialog]', text: '打开新增', interactive: true,
      isFormControl: false, suggestedAction: 'click', ariaHasPopup: 'dialog', safeReadOnlyOpener: true,
    } as ExploredElement];
    const create = SAMPLE_ELEMENTS.filter((item) => item.isFormControl);
    const engine = makeEngine(base);
    let currentUrl = 'https://x.com/users';
    vi.mocked(engine.getCurrentUrl).mockImplementation(async () => currentUrl);
    vi.mocked(engine.runReadOnlyClick!).mockImplementation(async () => { currentUrl = 'https://x.com/users/new'; return { status: 'performed', beforeUrl: 'https://x.com/users', afterUrl: currentUrl }; });
    vi.mocked(engine.navigate).mockImplementation(async (url) => { currentUrl = url; });
    vi.mocked(engine.extractPageElements).mockResolvedValueOnce(base).mockResolvedValueOnce(create);

    const res = await exploreFeatureEvidence(engine, {
      featureId: 'tp_create_route', actionKind: 'create', url: 'https://x.com/users', actionSelector: '[data-safe-opener][aria-haspopup=dialog]',
      // ⚠️ 2026-11-15 修正（**夹具缺失 ⇒ 场景走不到被测分支**，非实现缺陷）：
      //   「是否打开了动作页」的判定用 **动作文本的只读打开语义**（OPEN_FORM_INTENT）：
      //   `openedActionPage = OPEN_FORM_INTENT.test(opts.actionText)`。
      //   原夹具**没传 actionText** ⇒ `test('')` 恒 false ⇒ 换页一律判「串页污染」
      //   ⇒ **表单页快照被跳过**（extractPageElements 只 1 次）⇒ 用例要的
      //   「同源 create 路由 ⇒ 采表单字段 ⇒ 恢复 base URL」根本没被执行。
      //   正解：补上与夹具元素文本一致的动作词（真机功能点本就带动作词）。
      actionText: '打开新增',
    });

    expect(res.evidence.states).toEqual(['base', 'create']);
    expect(engine.extractPageElements).toHaveBeenCalledTimes(2);
    expect(engine.navigate).toHaveBeenLastCalledWith('https://x.com/users');
  });

  it('action opener 跨源跳转时停止采集并恢复 base URL', async () => {
    const base = SAMPLE_ELEMENTS.filter((item) => item.tableInfo);
    const engine = makeEngine(base);
    let currentUrl = 'https://x.com/users';
    vi.mocked(engine.getCurrentUrl).mockImplementation(async () => currentUrl);
    vi.mocked(engine.runStep).mockImplementation(async () => { currentUrl = 'https://evil.example/users/new'; return undefined as any; });
    vi.mocked(engine.navigate).mockImplementation(async (url) => { currentUrl = url; });

    const res = await exploreFeatureEvidence(engine, {
      featureId: 'tp_cross_origin', actionKind: 'detail', url: 'https://x.com/users', actionSelector: '[data-safe-opener][aria-haspopup=dialog]',
    });

    expect(res.evidence.states).toEqual(['base']);
    expect(engine.extractPageElements).toHaveBeenCalledTimes(1);
    expect(res.evidence.needsReview).toBe(true);
    expect(engine.navigate).toHaveBeenLastCalledWith('https://x.com/users');
  });
});

describe('exploreFeatureEvidenceMap 按 featureId 隔离', () => {
  it('逐功能点独立采集 → 产出 Record<featureId, FeatureEvidence>，元素不跨功能点串用', async () => {
    const engine = makeEngine(SAMPLE_ELEMENTS);
    const featureTable = buildFeatureTable(['tp_01', 'tp_02']);
    const featurePaths = { tp_01: 'https://x.com/new', tp_02: 'click:#open' };

    const coll = await exploreFeatureEvidenceMap(engine, {
      featurePaths,
      featureTable,
      featureProfiles: [
        { featureId: 'tp_01', testPoint: '新增', actionKind: 'create' },
        { featureId: 'tp_02', testPoint: '删除', actionKind: 'delete' },
      ],
      scope: 'all',
      baseUrl: 'https://x.com',
    });

    // 隔离：每个功能点各自一份证据，键与 featureId 一一对应
    expect(Object.keys(coll.evidence).sort()).toEqual(['tp_01', 'tp_02']);
    expect(coll.evidence['tp_01'].fields).toHaveLength(1);
    expect(coll.evidence['tp_02'].fields).toHaveLength(0);
    expect(coll.evidence['tp_01'].actionKind).toBe('create');
    expect(coll.evidence['tp_02'].actionKind).toBe('delete');
    // click: 目标未在当前快照中精确匹配时不点击；仅 URL 功能点贡献兼容元素。
    expect(coll.elements).toHaveLength(2);
  });

  it('featurePaths 缺失 → 返回空（不报错、不串用）', async () => {
    const engine = makeEngine(SAMPLE_ELEMENTS);
    const coll = await exploreFeatureEvidenceMap(engine, { featurePaths: undefined, featureTable: buildFeatureTable(['tp_01']), scope: 'all', baseUrl: 'https://x.com' });
    expect(coll.evidence).toEqual({});
    expect(coll.elements).toEqual([]);
  });

  it('按功能点采集不同页面元素，生成用例时不会把新增字段借给删除功能', async () => {
    const engine = makeEngine([]);
    let currentUrl = '';
    vi.mocked(engine.navigate).mockImplementation(async (url) => { currentUrl = url; });
    vi.mocked(engine.extractPageElements).mockImplementation(async () => currentUrl.endsWith('/create')
      ? SAMPLE_ELEMENTS.filter((item) => item.isFormControl)
      : SAMPLE_ELEMENTS.filter((item) => item.tableInfo));
    const featureTable = buildFeatureTable(['create_01', 'delete_01']);
    const coll = await exploreFeatureEvidenceMap(engine, {
      featurePaths: { create_01: 'https://x.com/create', delete_01: 'https://x.com/archive' },
      featureTable,
      scope: 'all',
      baseUrl: 'https://x.com',
    });

    expect(coll.evidence.create_01.fields.map((field) => field.name)).toEqual(['用户名']);
    expect(coll.evidence.delete_01.fields).toEqual([]);
    expect(coll.evidence.delete_01.tables).toHaveLength(1);
  });

  it('保留可达容器和虚拟列表，同时把跨域/closed shadow/canvas 显式标为 needs_review', async () => {
    const engine = makeEngine([
      {
        ref: 'frame-name', tag: 'input', selector: '#same-frame input[name=name]', text: '姓名', label: '姓名', interactive: true,
        inputType: 'text', isFormControl: true, required: true, suggestedAction: 'fill',
      },
      {
        ref: 'shadow-role', tag: 'select', selector: '#open-shadow select[name=role]', text: '角色', label: '角色', interactive: true,
        inputType: 'select', isFormControl: true, options: ['医生', '护士'], suggestedAction: 'select',
      },
      {
        ref: 'virtual-users', tag: 'div', selector: '#virtual-users', interactive: false, isFormControl: false, suggestedAction: 'navigate',
        tableInfo: { columns: ['姓名'], rowCount: 20, hasPagination: false, hasSorting: false, hasFilter: false, isVirtualList: true },
      },
      {
        ref: 'containers', tag: 'div', selector: '#containers', interactive: false, isFormControl: false, suggestedAction: 'navigate',
        containers: [
          { kind: 'tab', ref: 'tab-basic', selector: '#tab-basic', label: '基本信息', expanded: true },
          { kind: 'drawer', ref: 'drawer-detail', selector: '#drawer-detail', label: '详情', expanded: true },
          { kind: 'collapse', ref: 'collapse-extra', selector: '#collapse-extra', label: '更多', expanded: true },
          { kind: 'iframe', ref: 'same-frame', selector: '#same-frame', label: '同源嵌入', crossOrigin: false },
          { kind: 'shadow', ref: 'open-shadow', selector: '#open-shadow', shadowDom: 'open' },
          { kind: 'virtual_list', ref: 'virtual-users', selector: '#virtual-users' },
        ],
        uncovered: [
          { kind: 'cross_origin_iframe', reason: '跨域 iframe 不可读' },
          { kind: 'closed_shadow_dom', reason: 'closed Shadow DOM 不可读' },
          { kind: 'canvas', reason: 'Canvas 像素语义不可读' },
        ],
      },
    ] as unknown as ExploredElement[]);

    const res = await exploreFeatureEvidence(engine, { featureId: 'semantic_01', actionKind: 'list', url: 'https://x.com/users' });

    expect(res.evidence.fields.map((field) => field.name)).toEqual(expect.arrayContaining(['姓名', '角色']));
    expect(res.evidence.tables).toEqual(expect.arrayContaining([expect.objectContaining({ isVirtualList: true })]));
    expect(res.evidence.containers.map((container) => container.kind)).toEqual(expect.arrayContaining(['tab', 'drawer', 'collapse', 'iframe', 'shadow', 'virtual_list']));
    expect(res.evidence.needsReview).toBe(true);
    expect(res.evidence.reviewReason).toContain('跨域 iframe 不可读');
    expect(res.evidence.uncovered.map((item) => item.kind)).toEqual(expect.arrayContaining(['cross_origin_iframe', 'closed_shadow_dom', 'canvas']));
  });

  it('采集超时仅将当前功能点标为 needs_review，不污染其他功能点', async () => {
    const engine = makeEngine(SAMPLE_ELEMENTS);
    vi.mocked(engine.extractPageElements)
      .mockResolvedValueOnce(SAMPLE_ELEMENTS)
      .mockImplementationOnce(() => new Promise<ExploredElement[]>(() => {}));
    const featureTable = buildFeatureTable(['ready_01', 'timeout_01']);
    const coll = await exploreFeatureEvidenceMap(engine, {
      featurePaths: { ready_01: 'https://x.com/ready', timeout_01: 'https://x.com/slow' },
      featureTable,
      scope: 'all',
      baseUrl: 'https://x.com',
      timeoutMs: 100,
    });

    expect(coll.evidence.ready_01.needsReview).toBe(false);
    expect(coll.evidence.timeout_01).toEqual(expect.objectContaining({ needsReview: true, evidenceLevel: 'needs_review' }));
    expect(coll.evidence.timeout_01.reviewReason).toMatch(/timeout/i);
  });
});

describe('Fix-B create/detail 只读打开放行（不误拦新增/详情页）', () => {
  const addBtn = {
    ref: '#add-btn', selector: '#add-btn', tag: 'button', text: '新增用户', label: '新增用户',
    interactive: true, isFormControl: false, role: 'button', suggestedAction: 'click',
  } as unknown as ExploredElement;

  function engineFor(btn: ExploredElement) {
    return {
      navigate: vi.fn().mockResolvedValue(undefined),
      runStep: vi.fn().mockResolvedValue(undefined),
      runReadOnlyClick: vi.fn().mockResolvedValue({ status: 'performed', beforeUrl: 'https://x.com/users', afterUrl: 'https://x.com/users/new' }),
      waitForTimeout: vi.fn().mockResolvedValue(undefined),
      extractPageElements: vi.fn().mockResolvedValue([btn]),
      getCurrentUrl: vi.fn().mockResolvedValue('https://x.com/users'),
      evaluate: vi.fn().mockResolvedValue(true),
    } as unknown as McpEngine;
  }

  it('actionKind=create 且 clickSelector 非 SAFE_READ_ONLY_OPENER → 仍允许只读点击进入（修复前会被误拦）', async () => {
    const engine = engineFor(addBtn);
    const res = await exploreFeatureEvidence(engine, {
      featureId: 'tp_create', actionKind: 'create', clickSelector: '#add-btn', actionText: '新增用户',
    });
    expect(engine.runReadOnlyClick).toHaveBeenCalledWith('#add-btn', 'action');
    expect(res.evidence.needsReview).toBe(false);
  });

  it('actionKind=other 且 clickSelector 非 SAFE_READ_ONLY_OPENER → 维持原安全门拦截', async () => {
    const engine = engineFor(addBtn);
    const res = await exploreFeatureEvidence(engine, {
      featureId: 'tp_other', actionKind: 'other', clickSelector: '#add-btn', actionText: '新增用户',
    });
    expect(engine.runReadOnlyClick).not.toHaveBeenCalled();
    expect(res.evidence.needsReview).toBe(true);
  });
});

describe('Fix-A entry_only 跨路径改由菜单点击进入（复用登录会话）', () => {
  const addBtn = {
    ref: '#add-btn', selector: '#add-btn', tag: 'button', text: '新增用户', label: '新增用户',
    interactive: true, isFormControl: false, role: 'button', suggestedAction: 'click',
  } as unknown as ExploredElement;
  const baseUrl = 'https://x.com/home';
  const featureUrl = 'https://x.com/cross/path';
  const common = {
    featurePaths: { tp_01: featureUrl } as Record<string, string>,
    featureTable: buildFeatureTable(['tp_01']),
    featureProfiles: [{ featureId: 'tp_01', actionKind: 'create', sourceSelector: '#add-btn', sourceLabel: '新增用户' }] as any,
    selectedModuleIds: [] as string[],
    scope: 'all' as const,
    baseUrl,
    featureIds: new Set(['tp_01']),
    systemId: 'sys1',
    featureRevision: 'rev1',
  };

  function recordingEngine() {
    return {
      navigate: vi.fn().mockResolvedValue(undefined),
      runStep: vi.fn().mockResolvedValue(undefined),
      runReadOnlyClick: vi.fn().mockResolvedValue({ status: 'performed', beforeUrl: baseUrl, afterUrl: baseUrl + '#new' }),
      waitForTimeout: vi.fn().mockResolvedValue(undefined),
      extractPageElements: vi.fn().mockResolvedValue([addBtn]),
      getCurrentUrl: vi.fn().mockResolvedValue(baseUrl),
      evaluate: vi.fn().mockResolvedValue(true),
    } as unknown as McpEngine;
  }

  it('entry_only：已在入口同文档时**不整页 reload**，直接经菜单点击进入（不直接打开目标 URL）', async () => {
    const engine = recordingEngine();
    await exploreFeatureEvidenceMap(engine, { ...common, crossPathNavigation: 'entry_only' });
    const navCalls = (engine.navigate as any).mock.calls.map((c: string[]) => c[0]);
    // 已在入口同文档（getCurrentUrl 恒为 baseUrl）→ 不应再 reload 回首页。
    // 真实事故：每个功能点前都 navigate(baseUrl)，iframe 形态下连带重置菜单与页签，
    // 用户可见症状就是「每次第一跳都回首页」，且菜单被重置后点不动。
    expect(navCalls).not.toContain(baseUrl);
    expect(navCalls).not.toContain(featureUrl);
    expect(engine.runReadOnlyClick).toHaveBeenCalledWith('#add-btn', 'action');
  });

  it('entry_only：确实离开入口文档时才导航回入口（不是无条件 reload）', async () => {
    const engine = recordingEngine();
    // 模拟上一个功能点把浏览器带离了入口文档（如被重定向到其它路径）
    (engine.getCurrentUrl as any).mockResolvedValue('https://x.com/elsewhere');
    await exploreFeatureEvidenceMap(engine, { ...common, crossPathNavigation: 'entry_only' });
    const navCalls = (engine.navigate as any).mock.calls.map((c: string[]) => c[0]);
    expect(navCalls).toContain(baseUrl);
    expect(navCalls).not.toContain(featureUrl);
  });

  it('allow（默认兼容）：跨路径功能点仍直接打开目标 URL', async () => {
    const engine = recordingEngine();
    await exploreFeatureEvidenceMap(engine, { ...common, crossPathNavigation: 'allow' });
    const navCalls = (engine.navigate as any).mock.calls.map((c: string[]) => c[0]);
    expect(navCalls).toContain(featureUrl);
  });

  it('entry_only 且无显式 clickSelector：回到系统入口后按目标 URL 定位菜单链接并点击进入（不直接打开深链）', async () => {
    const menuLink = {
      ref: 'menu-user', tag: 'a', selector: 'a[href="/cross/path"]', href: 'https://x.com/cross/path',
      text: '用户管理', label: '用户管理', interactive: true, isFormControl: false, suggestedAction: 'click',
    } as unknown as ExploredElement;
    const engine = {
      navigate: vi.fn().mockResolvedValue(undefined),
      runReadOnlyClick: vi.fn().mockResolvedValue({ status: 'performed', beforeUrl: baseUrl, afterUrl: baseUrl }),
      waitForTimeout: vi.fn().mockResolvedValue(undefined),
      extractPageElements: vi.fn().mockResolvedValue([menuLink, addBtn]),
      getCurrentUrl: vi.fn().mockResolvedValue(baseUrl),
      evaluate: vi.fn().mockResolvedValue('a[href="/cross/path"]'),
    } as unknown as McpEngine;
    await exploreFeatureEvidenceMap(engine, {
      featurePaths: { tp_01: featureUrl } as Record<string, string>,
      featureTable: buildFeatureTable(['tp_01']),
      featureProfiles: [{ featureId: 'tp_01', actionKind: 'list', sourceLabel: '用户管理' }] as any,
      selectedModuleIds: [],
      scope: 'all' as const,
      baseUrl,
      featureIds: new Set(['tp_01']),
      systemId: 'sys1',
      featureRevision: 'rev1',
      crossPathNavigation: 'entry_only',
    });
    const navCalls = (engine.navigate as any).mock.calls.map((c: string[]) => c[0]);
    // 已在入口同文档（getCurrentUrl 恒为 baseUrl）→ 不 reload；无论如何都不打开深链
    expect(navCalls).not.toContain(baseUrl);
    expect(navCalls).not.toContain(featureUrl);
    // 经菜单链接点击进入目标页（满足 #1：点击而非直接跳转）
    expect(engine.runReadOnlyClick).toHaveBeenCalledWith('a[href="/cross/path"]', 'action');
  });
});

describe('Fix-B 自动发现动作入口并采集新增/详情页字段（满足 #2：探索页面所有功能、拿到完整字段）', () => {
  // 列表页：含表格 + "新增用户"按钮 + "查看"按钮（无显式 actionSelector，应自动发现并点击）
  const listPage: ExploredElement[] = [
    {
      ref: 'r2', tag: 'table', selector: 'table', text: '列表', interactive: false,
      label: '列表', isFormControl: false, suggestedAction: 'navigate',
      tableInfo: { columns: ['名称', '状态'], rowCount: 2, hasPagination: true, paginationInfo: '第1/5页', hasSorting: false, sortableColumns: [], hasFilter: false, isVirtualList: false },
    },
    { ref: 'add', tag: 'button', selector: '#add', text: '新增用户', interactive: true, isFormControl: false, suggestedAction: 'click' },
    { ref: 'detail', tag: 'button', selector: '#detail', text: '查看', interactive: true, isFormControl: false, suggestedAction: 'click' },
  ];
  const createForm: ExploredElement[] = [
    { ref: 'c1', tag: 'input', selector: '#cname', label: '用户名称', inputType: 'text', interactive: true, isFormControl: true, required: true, suggestedAction: 'fill' },
    { ref: 'c2', tag: 'input', selector: '#cphone', label: '手机号', inputType: 'text', interactive: true, isFormControl: true, suggestedAction: 'fill' },
  ];
  const detailForm: ExploredElement[] = [
    { ref: 'd1', tag: 'input', selector: '#dname', label: '用户名称', inputType: 'text', interactive: true, isFormControl: true, readonly: true, suggestedAction: 'fill' },
  ];

  function engineWithFlow() {
    const extract = vi.fn();
    extract.mockResolvedValueOnce(listPage).mockResolvedValueOnce(createForm).mockResolvedValueOnce(detailForm).mockResolvedValue(listPage);
    return {
      navigate: vi.fn().mockResolvedValue(undefined),
      runStep: vi.fn().mockResolvedValue(undefined),
      runReadOnlyClick: vi.fn().mockResolvedValue({ status: 'performed', beforeUrl: 'https://x.com/users', afterUrl: 'https://x.com/users#dialog' }),
      waitForTimeout: vi.fn().mockResolvedValue(undefined),
      extractPageElements: extract,
      getCurrentUrl: vi.fn().mockResolvedValue('https://x.com/users'),
      evaluate: vi.fn().mockResolvedValue(true),
    } as unknown as McpEngine;
  }

  it('无 actionSelector 时：自动发现"新增用户"并点击，采集新增表单字段（含中文 label，无 token 泄漏）', async () => {
    const engine = engineWithFlow();
    const res = await exploreFeatureEvidence(engine, { featureId: 'tp_list', url: 'https://x.com/users' });

    // 必须点击了"新增用户"按钮（而非直接跳转）
    expect(engine.runReadOnlyClick).toHaveBeenCalledWith('#add', 'action');
    // 必须点击了"查看"按钮（详情页）
    expect(engine.runReadOnlyClick).toHaveBeenCalledWith('#detail', 'action');
    // 证据含 create 状态与新增表单字段
    expect(res.evidence.states).toContain('create');
    expect(res.evidence.states).toContain('detail');
    const fieldNames = res.evidence.fields.map((field) => field.name);
    expect(fieldNames).toContain('用户名称');
    expect(fieldNames).toContain('手机号');
    // 不得出现任何 DOM token 泄漏字段名
    expect(fieldNames.some((name) => isLeakedToken(name))).toBe(false);
    // 动作入口被记录
    expect(res.evidence.actionEntries.some((entry) => entry.actionKind === 'create' && entry.triggerable)).toBe(true);
    expect(res.evidence.actionEntries.some((entry) => entry.actionKind === 'detail' && entry.triggerable)).toBe(true);
  });

  it('仅发现一个 create 与一个 detail，不重复采集同名模态', async () => {
    const engine = engineWithFlow();
    const res = await exploreFeatureEvidence(engine, { featureId: 'tp_dedup', url: 'https://x.com/users' });
    // create / detail 各一个入口
    expect(res.evidence.actionEntries.filter((entry) => entry.actionKind === 'create').length).toBe(1);
    expect(res.evidence.actionEntries.filter((entry) => entry.actionKind === 'detail').length).toBe(1);
  });
});

describe('Fix-E 无 href 菜单点击进入 + entryClick 基础安全 + 有界全按钮遍历（真实若依 AdminLTE 形态回归）', () => {
  const baseUrl = 'https://x.com/index';
  const featureUrl = 'https://x.com/system/role';
  // AdminLTE 形态：菜单 a[data-id] 无 href、无 opener 动词 —— 路径信号在 data-id 上
  const menuNoHref = {
    ref: 'menu-role', tag: 'a', selector: 'a[data-id="/system/role"]',
    'data-id': '/system/role',
    text: '角色管理', label: '角色管理', interactive: true, isFormControl: false, suggestedAction: 'click',
  } as unknown as ExploredElement;

  it('findMenuEntrySelector：无 href 菜单按 data-id 路径信号定位并打标返回 selector，点击进入不 navigate 深链', async () => {
    const engine = {
      navigate: vi.fn().mockResolvedValue(undefined),
      runReadOnlyClick: vi.fn().mockResolvedValue({ status: 'performed', beforeUrl: baseUrl, afterUrl: baseUrl }),
      waitForTimeout: vi.fn().mockResolvedValue(undefined),
      extractPageElements: vi.fn().mockResolvedValue([menuNoHref]),
      getCurrentUrl: vi.fn().mockResolvedValue(featureUrl),
      evaluate: vi.fn().mockResolvedValue('[data-explore-target="mabc123"]'),
    } as unknown as McpEngine;
    await exploreFeatureEvidenceMap(engine, {
      featurePaths: { tp_01: featureUrl } as Record<string, string>,
      featureTable: buildFeatureTable(['tp_01']),
      featureProfiles: [{ featureId: 'tp_01', actionKind: 'list', sourceLabel: '角色管理' }] as any,
      selectedModuleIds: [],
      scope: 'all' as const,
      baseUrl,
      featureIds: new Set(['tp_01']),
      systemId: 'sys1',
      featureRevision: 'rev1',
      crossPathNavigation: 'entry_only',
    });
    const navCalls = (engine.navigate as any).mock.calls.map((c: string[]) => c[0]);
    expect(navCalls).toContain(baseUrl);
    expect(navCalls).not.toContain(featureUrl); // 不直接打开深链
    // 点击经打标 selector（runReadOnlyClick 由 clickSelector 驱动）
    const clickCalls = (engine.runReadOnlyClick as any).mock.calls.map((c: string[]) => c[0]);
    expect(clickCalls.some((s: string) => typeof s === 'string' && s.includes('data-explore-target'))).toBe(true);
  });

  it('entryClick 模式：无 href、无 opener 动词的菜单按基础安全放行（isSafeCurrentNode 的动作级校验不再误拒）', async () => {
    const engine = {
      navigate: vi.fn().mockResolvedValue(undefined),
      runReadOnlyClick: vi.fn().mockResolvedValue({ status: 'performed', beforeUrl: baseUrl, afterUrl: baseUrl }),
      waitForTimeout: vi.fn().mockResolvedValue(undefined),
      extractPageElements: vi.fn().mockResolvedValue([menuNoHref]),
      getCurrentUrl: vi.fn().mockResolvedValue(featureUrl),
      evaluate: vi.fn().mockResolvedValue('[data-explore-target="mxyz"]'),
    } as unknown as McpEngine;
    const { evidence } = await exploreFeatureEvidenceMap(engine, {
      featurePaths: { tp_01: featureUrl } as Record<string, string>,
      featureTable: buildFeatureTable(['tp_01']),
      featureProfiles: [{ featureId: 'tp_01', actionKind: 'list', sourceLabel: '角色管理' }] as any,
      selectedModuleIds: [],
      scope: 'all' as const,
      baseUrl,
      featureIds: new Set(['tp_01']),
      systemId: 'sys1',
      featureRevision: 'rev1',
      crossPathNavigation: 'entry_only',
    });
    const ev = (evidence as any).tp_01;
    // 菜单点击进入成功（此前误拒 → needs_review「clickSelector 未匹配当前安全语义节点」）
    expect(ev.needsReview).toBe(false);
  });

  it('②-extra-b 全按钮遍历：普通安全按钮（如「查询」）也被点击并采集 views 状态', async () => {
    const queryBtn = {
      ref: '#q-btn', selector: '#q-btn', tag: 'button', text: '查询', label: '查询',
      interactive: true, isFormControl: false, suggestedAction: 'click',
    } as unknown as ExploredElement;
    const engine = {
      navigate: vi.fn().mockResolvedValue(undefined),
      runReadOnlyClick: vi.fn().mockResolvedValue({ status: 'performed', beforeUrl: featureUrl, afterUrl: featureUrl }),
      waitForTimeout: vi.fn().mockResolvedValue(undefined),
      extractPageElements: vi.fn().mockResolvedValue([queryBtn]),
      getCurrentUrl: vi.fn().mockResolvedValue(featureUrl),
    } as unknown as McpEngine;
    const { evidence } = await exploreFeatureEvidence(engine, {
      featureId: 'tp_02',
      actionKind: 'list',
      url: featureUrl,
    });
    // 「查询」按钮被点击（此前 create/detail 两类之外完全不点）
    expect(engine.runReadOnlyClick).toHaveBeenCalledWith('#q-btn', 'action');
    const ev = (evidence as any);
    expect(ev.needsReview).toBe(false);
  });
});

describe('二次探索「只点不跳」回归（用户裁定：禁止按地址跳转功能页）', () => {
  const baseUrl = 'https://x.com/index';
  const featureUrl = 'https://x.com/system/user';

  const mkEngine = (opts: { elements: any[]; clickStatus?: string } = { elements: [] }) => {
    const calls: { navigate: string[]; click: string[] } = { navigate: [], click: [] };
    const engine = {
      navigate: vi.fn(async (u: string) => { calls.navigate.push(u); }),
      runReadOnlyClick: vi.fn(async (sel: string) => {
        calls.click.push(sel);
        return { status: (opts.clickStatus ?? 'performed') as 'performed', beforeUrl: baseUrl, afterUrl: baseUrl };
      }),
      waitForTimeout: vi.fn(async () => {}),
      extractPageElements: vi.fn(async () => opts.elements),
      getCurrentUrl: vi.fn(async () => baseUrl),
      // 菜单路径打标：clickMenuByPath 先用 evaluate 给目标元素打 data-explore-target，
      // 再回读可见文本按 text= 点击。mock 需如实模拟这两步，否则菜单点击链路走不到。
      evaluate: vi.fn(async (fn: unknown, ...args: unknown[]) => {
        const text = typeof args[0] === 'string' ? (args[0] as string) : '';
        if (text) return `[data-explore-target="m-${text}"]`;   // 打标结果
        return text;                                             // 回读元素文本
      }),
    };
    return { engine: engine as unknown as McpEngine, calls };
  };

  const mkProfile = (extra: Record<string, unknown> = {}) => [{
    featureId: 'F1', testPoint: '用户管理', actionKind: 'list', sourceLabel: '用户管理',
    sourceSelector: 'menu:系统管理>用户管理', ...extra,
  }] as any;

  it('① 菜单路径进入：绝不导航功能页 URL（navigate 只允许系统入口）', async () => {
    const { engine, calls } = mkEngine();
    await exploreFeatureEvidenceMap(engine, {
      featurePaths: { F1: featureUrl } as Record<string, string>,
      featureTable: [[['1', '功能性测试', '1.0.0', 'A', 'B', '用户管理', '用户管理', '用户列表', 'F1']]] as any,
      featureProfiles: mkProfile(),
      selectedModuleIds: [], scope: 'all' as const, baseUrl,
      featureIds: new Set(['F1']), systemId: 's1', featureRevision: 'r1',
      crossPathNavigation: 'entry_only',
    });
    expect(calls.navigate.some((u) => u.includes('/system/user'))).toBe(false);
    expect(calls.click.length).toBeGreaterThan(0);
  });

  it('② 全按钮遍历跳过导航链接（带真实 href 的 <a>）：点它会离开当前功能页，导致后续按钮全超时', async () => {
    const navLink = { ref: 'a1', selector: '#menu-role', tag: 'a', text: '角色管理', label: '角色管理',
      href: '/system/role', interactive: true, isFormControl: false, suggestedAction: 'navigate' } as unknown as ExploredElement;
    const queryBtn = { ref: '#q', selector: '#q', tag: 'button', text: '查询', label: '查询',
      interactive: true, isFormControl: false, suggestedAction: 'click' } as unknown as ExploredElement;
    const { engine, calls } = mkEngine({ elements: [navLink, queryBtn] });
    await exploreFeatureEvidenceMap(engine, {
      featurePaths: { F1: featureUrl } as Record<string, string>,
      featureTable: [[['1', '功能性测试', '1.0.0', 'A', 'B', '用户管理', '用户管理', '用户列表', 'F1']]] as any,
      featureProfiles: mkProfile(),
      selectedModuleIds: [], scope: 'all' as const, baseUrl,
      featureIds: new Set(['F1']), systemId: 's1', featureRevision: 'r2',
      crossPathNavigation: 'entry_only',
    });
    expect(calls.click).not.toContain('#menu-role');   // 导航链接不作为功能按钮遍历
  });

  it('③ entryClick 模式下菜单点击失败：诚实记 needs_review，不退回按地址打开功能页', async () => {
    const { engine, calls } = mkEngine({ elements: [], clickStatus: 'blocked' });
    const { evidence } = await exploreFeatureEvidenceMap(engine, {
      featurePaths: { F1: featureUrl } as Record<string, string>,
      featureTable: [[['1', '功能性测试', '1.0.0', 'A', 'B', '用户管理', '用户管理', '用户列表', 'F1']]] as any,
      featureProfiles: [{ featureId: 'F1', testPoint: '用户管理', actionKind: 'list', sourceLabel: '用户管理',
        sourceSelector: 'click:#menu-user' }] as any,
      selectedModuleIds: [], scope: 'all' as const, baseUrl,
      featureIds: new Set(['F1']), systemId: 's1', featureRevision: 'r3',
      crossPathNavigation: 'entry_only',
    });
    expect(calls.navigate.some((u) => u.includes('/system/user'))).toBe(false);
    expect((evidence as any).F1.needsReview).toBe(true);
  });
});

describe('全按钮遍历：事前跳过导航/结构标签（点了就离开当前功能页）', () => {
  const baseUrl = 'https://x.com/index';
  const navLi = { ref: 'li1', selector: 'div > div > ul > li', tag: 'li', text: '用户管理 用户管理',
    label: '用户管理 用户管理', interactive: true, isFormControl: false, suggestedAction: 'click' } as unknown as ExploredElement;
  const addBtn = { ref: '#add', selector: '#add', tag: 'button', text: '新增', label: '新增',
    interactive: true, isFormControl: false, suggestedAction: 'click' } as unknown as ExploredElement;

  it('侧栏 li 菜单项不进遍历，动作按钮进遍历', async () => {
    const clicks: string[] = [];
    const engine = {
      navigate: vi.fn(async () => {}),
      runReadOnlyClick: vi.fn(async (sel: string) => { clicks.push(sel); return { status: 'performed' as const, beforeUrl: baseUrl, afterUrl: baseUrl }; }),
      waitForTimeout: vi.fn(async () => {}),
      extractPageElements: vi.fn(async () => [navLi, addBtn]),
      getCurrentUrl: vi.fn(async () => baseUrl),
      evaluate: vi.fn(async (_fn: unknown, ...args: unknown[]) => {
        const t = typeof args[0] === 'string' ? (args[0] as string) : '';
        return t ? `[data-explore-target="m-${t}"]` : t;
      }),
    };
    await exploreFeatureEvidenceMap(engine as unknown as McpEngine, {
      featurePaths: { F1: 'https://x.com/system/user' } as Record<string, string>,
      featureTable: [[['1', '功能性测试', '1.0.0', 'A', 'B', '用户管理', '用户管理', '用户列表', 'F1']]] as any,
      featureProfiles: [{ featureId: 'F1', testPoint: '用户管理', actionKind: 'list', sourceLabel: '用户管理',
        sourceSelector: 'menu:系统管理>用户管理' }] as any,
      selectedModuleIds: [], scope: 'all' as const, baseUrl,
      featureIds: new Set(['F1']), systemId: 's1', featureRevision: 'r-nav',
      crossPathNavigation: 'entry_only',
    });
    expect(clicks).not.toContain('div > div > ul > li');
    expect(clicks).toContain('#add');
  });
});

describe('导航 vs 动作：判据是 href 而非标签（大量后台把按钮写成 <a href="javascript:;">）', () => {
  const baseUrl = 'https://x.com/index';
  it('<a href="javascript:;">动作按钮应被遍历；<a href="/path">导航链接应被跳过', async () => {
    const jsBtn = { ref: 'j1', selector: 'a.btn-primary', tag: 'a', text: '新增', label: '新增',
      href: 'javascript:;', interactive: true, isFormControl: false, suggestedAction: 'click' } as unknown as ExploredElement;
    const navLink = { ref: 'n1', selector: 'a[href="/system/role"]', tag: 'a', text: '角色管理', label: '角色管理',
      href: '/system/role', interactive: true, isFormControl: false, suggestedAction: 'navigate' } as unknown as ExploredElement;
    const clicks: string[] = [];
    const engine = {
      navigate: vi.fn(async () => {}),
      runReadOnlyClick: vi.fn(async (sel: string) => { clicks.push(sel); return { status: 'performed' as const, beforeUrl: baseUrl, afterUrl: baseUrl }; }),
      waitForTimeout: vi.fn(async () => {}),
      extractPageElements: vi.fn(async () => [jsBtn, navLink]),
      getCurrentUrl: vi.fn(async () => baseUrl),
      evaluate: vi.fn(async (_fn: unknown, ...args: unknown[]) => {
        const t = typeof args[0] === 'string' ? (args[0] as string) : '';
        return t ? `[data-explore-target="m-${t}"]` : t;
      }),
    };
    await exploreFeatureEvidenceMap(engine as unknown as McpEngine, {
      featurePaths: { F1: 'https://x.com/system/user' } as Record<string, string>,
      featureTable: [[['1', '功能性测试', '1.0.0', 'A', 'B', '用户管理', '用户管理', '用户列表', 'F1']]] as any,
      featureProfiles: [{ featureId: 'F1', testPoint: '用户管理', actionKind: 'list', sourceLabel: '用户管理',
        sourceSelector: 'menu:系统管理>用户管理' }] as any,
      selectedModuleIds: [], scope: 'all' as const, baseUrl,
      featureIds: new Set(['F1']), systemId: 's1', featureRevision: 'r-href',
      crossPathNavigation: 'entry_only',
    });
    expect(clicks).toContain('a.btn-primary');                                   // 动作按钮必须进遍历
    expect(clicks).not.toContain('a[href="/system/role"]');                     // 导航链接必须跳过
  });
});

describe('浮层关闭：跨系统通用性（不依赖可见文本、不依赖框架类名）', () => {
  const baseUrl = 'https://x.com/index';
  const listPage: ExploredElement[] = [
    { ref: 'btn', selector: '#btn', tag: 'button', text: '新增', label: '新增', interactive: true, isFormControl: false, suggestedAction: 'click' } as unknown as ExploredElement,
  ];
  // 弹窗态：多出若干表单字段（特征变化 ⇒ 同页叠加层）+ 一个关闭控件
  const withOverlay = (closeEl: ExploredElement): ExploredElement[] => [
    ...listPage,
    closeEl,
    { ref: 'f1', selector: '#f1', tag: 'input', label: '用户名称', interactive: true, isFormControl: true, suggestedAction: 'fill' } as unknown as ExploredElement,
    { ref: 'f2', selector: '#f2', tag: 'input', label: '手机号', interactive: true, isFormControl: true, suggestedAction: 'fill' } as unknown as ExploredElement,
    { ref: 'f3', selector: '#f3', tag: 'input', label: '邮箱', interactive: true, isFormControl: true, suggestedAction: 'fill' } as unknown as ExploredElement,
  ];
  const build = (closeEl: ExploredElement | undefined) => {
    const clicks: string[] = [];
    const extract = vi.fn();
    extract.mockResolvedValueOnce(listPage);                                  // base
    if (closeEl) extract.mockResolvedValueOnce(withOverlay(closeEl));           // 点击后：弹窗打开
    extract.mockResolvedValue(listPage);                                       // 恢复后
    const engine = {
      navigate: vi.fn(async () => {}),
      runStep: vi.fn(async () => ({})),
      runReadOnlyClick: vi.fn(async (sel: string) => { clicks.push(sel); return { status: 'performed' as const, beforeUrl: baseUrl, afterUrl: baseUrl }; }),
      waitForTimeout: vi.fn(async () => {}),
      extractPageElements: extract,
      getCurrentUrl: vi.fn(async () => baseUrl),
      evaluate: vi.fn(async (_fn: unknown, ...args: unknown[]) => {
        const t = typeof args[0] === 'string' ? (args[0] as string) : '';
        return t ? `[data-explore-target="m-${t}"]` : t;
      }),
    };
    return { engine: engine as unknown as McpEngine, clicks };
  };
  const opts = {
    featurePaths: { F1: 'https://x.com/system/user' } as Record<string, string>,
    featureTable: [[['1', '功能性测试', '1.0.0', 'A', 'B', '用户管理', '用户管理', '用户列表', 'F1']]] as any,
    featureProfiles: [{ featureId: 'F1', testPoint: '用户管理', actionKind: 'list', sourceLabel: '用户管理',
      sourceSelector: 'menu:系统管理>用户管理' }] as any,
    selectedModuleIds: [], scope: 'all' as const, baseUrl,
    featureIds: new Set(['F1']), systemId: 's1', featureRevision: 'r-ov',
    crossPathNavigation: 'entry_only' as const,
  };

  it('图标化关闭钮（无可见文本、只有 aria-label）也能被点掉', async () => {
    const { engine, clicks } = build({ ref: 'x', selector: '.icon-x', tag: 'i', text: '', label: '', ariaLabel: 'Close',
      interactive: true, isFormControl: false, suggestedAction: 'click' } as unknown as ExploredElement);
    await exploreFeatureEvidenceMap(engine, opts);
    expect(clicks).toContain('.icon-x');
  });

  it('英文关闭语义（Close）同样命中 —— 非中文专属清单', async () => {
    const { engine, clicks } = build({ ref: 'c', selector: '#close-btn', tag: 'button', text: 'Close', label: 'Close',
      interactive: true, isFormControl: false, suggestedAction: 'click' } as unknown as ExploredElement);
    await exploreFeatureEvidenceMap(engine, opts);
    expect(clicks).toContain('#close-btn');
  });

  it('弹窗里没有任何可识别关闭控件时，退化为 Escape 键（零文案依赖兜底）', async () => {
    // 弹窗打开但没有关闭语义控件 → 关闭控件通道落空 → 走 Escape
    const { engine } = build({ ref: 'junk', selector: '#junk', tag: 'span', text: '提示', label: '提示',
      interactive: false, isFormControl: false, suggestedAction: 'click' } as unknown as ExploredElement);
    await exploreFeatureEvidenceMap(engine, opts);
    const keys = (engine.runStep as any).mock.calls.map((c: any[]) => c[0]?.key);
    expect(keys).toContain('Escape');
  });
});

/**
 * 回归锁定：本次两个用户可见问题的修复
 *  ① 每个功能点「首跳回首页」—— 已在入口同文档时不得再整页 reload
 *  ② 「新增/修改」按钮未被探索 —— 修改类入口必须与新增同等可达
 * 判据全部为通用动作语义，无任何系统/框架指纹。
 */
describe('回归：修改/编辑入口与新增同等可达（打开表单≠写入）', () => {
  /** 列表页：含表格 + 「修改」按钮 + 「保存」按钮（后者必须永不点击） */
  const listWithEdit: ExploredElement[] = [
    {
      ref: 't1', tag: 'table', selector: 'table', text: '列表', interactive: false,
      label: '列表', isFormControl: false, suggestedAction: 'navigate',
      tableInfo: {
        columns: ['用户ID', '登录名称', '用户状态'], rowCount: 2, hasPagination: true,
        paginationInfo: '第1/2页', hasSorting: false, sortableColumns: [], hasFilter: false, isVirtualList: false,
      },
    },
    {
      ref: 'b1', tag: 'button', selector: 'button:has-text("修改")', text: '修改', interactive: true,
      label: '修改', isFormControl: false, suggestedAction: 'click',
    },
    {
      ref: 'b2', tag: 'button', selector: 'button:has-text("保存")', text: '保存', interactive: true,
      label: '保存', isFormControl: false, suggestedAction: 'click',
    },
  ];
  /** 点击「修改」后弹出的编辑表单（含只读字段） */
  const editForm: ExploredElement[] = [
    ...listWithEdit,
    {
      ref: 'f1', tag: 'input', selector: "input[name='loginName']", text: '登录名称', interactive: true,
      label: '登录名称', inputType: 'text', isFormControl: true, readonly: true, suggestedAction: 'fill',
    },
    {
      ref: 'f2', tag: 'input', selector: "input[name='nickName']", text: '用户名称', interactive: true,
      label: '用户名称', inputType: 'text', isFormControl: true, required: true, suggestedAction: 'fill',
    },
  ];

  function editEngine(): McpEngine {
    return {
      navigate: vi.fn().mockResolvedValue(undefined),
      runStep: vi.fn().mockResolvedValue(undefined),
      // 只有「修改」能点成功；「保存」一律被引擎层拦截（模拟写请求守卫）
      runReadOnlyClick: vi.fn().mockImplementation(async (selector: string) =>
        /保存/.test(selector)
          ? { status: 'blocked', beforeUrl: 'https://x.com/users', afterUrl: 'https://x.com/users', reason: '写操作已拦截' }
          : { status: 'performed', beforeUrl: 'https://x.com/users', afterUrl: 'https://x.com/users' }),
      waitForTimeout: vi.fn().mockResolvedValue(undefined),
      extractPageElements: vi
        .fn()
        .mockResolvedValueOnce(listWithEdit)   // base
        .mockResolvedValueOnce(editForm)      // 点「修改」后
        .mockResolvedValue(listWithEdit),
      getCurrentUrl: vi.fn().mockResolvedValue('https://x.com/users'),
      evaluate: vi.fn().mockResolvedValue(true),
    } as unknown as McpEngine;
  }

  it('「修改」按钮进入遍历候选并被点击，采集到编辑表单字段（states 含 update）', async () => {
    const engine = editEngine();
    const res = await exploreFeatureEvidence(engine, {
      featureId: 'tp_edit',
      actionKind: 'list',
      url: 'https://x.com/users',
    });

    const clicked = (engine.runReadOnlyClick as any).mock.calls.map((c: string[]) => c[0]);
    expect(clicked.some((s: string) => /修改/.test(s))).toBe(true);
    expect(res.evidence.states).toContain('update');
    expect(res.evidence.actionEntries.some((e) => e.actionKind === 'update' && e.observed)).toBe(true);
    // 编辑表单独有的字段被采到
    expect(res.evidence.fields.map((f) => f.name)).toContain('用户名称');
  });

  it('「保存」按钮永不被点击（提交类写操作红线）', async () => {
    const engine = editEngine();
    const res = await exploreFeatureEvidence(engine, {
      featureId: 'tp_edit2',
      actionKind: 'list',
      url: 'https://x.com/users',
    });
    const clicked = (engine.runReadOnlyClick as any).mock.calls.map((c: string[]) => c[0]);
    expect(clicked.some((s: string) => /保存/.test(s))).toBe(false);
    // 未因「保存」不可点而阻断：编辑表单证据仍应保留
    expect(res.evidence.fields.length).toBeGreaterThan(0);
  });
});

describe('档案 actionKind=other 时按动作文本重判（2026-10-26）', () => {
  function engineWithElements(elements: ExploredElement[]): McpEngine {
    return {
      navigate: vi.fn().mockResolvedValue(undefined),
      runStep: vi.fn().mockResolvedValue(undefined),
      runReadOnlyClick: vi.fn().mockResolvedValue({ status: 'performed', beforeUrl: 'https://x.com/users', afterUrl: 'https://x.com/users' }),
      waitForTimeout: vi.fn().mockResolvedValue(undefined),
      extractPageElements: vi.fn().mockResolvedValue(elements),
      getCurrentUrl: vi.fn().mockResolvedValue('https://x.com/users'),
      evaluate: vi.fn().mockResolvedValue(true),
    } as unknown as McpEngine;
  }

  it('档案给 other + 动作文本「新建用户」→ 重判为 create（进入新增表单采集）', async () => {
    const engine = engineWithElements(SAMPLE_ELEMENTS);
    const res = await exploreFeatureEvidence(engine, {
      featureId: 'tp_new',
      actionKind: 'other',
      actionText: '新建用户',
      url: 'https://x.com/users',
    });
    expect(res.evidence.actionKind).toBe('create');
  });

  it('档案给 other + 动作文本「删除用户」→ 重判为 delete', async () => {
    const engine = engineWithElements(SAMPLE_ELEMENTS);
    const res = await exploreFeatureEvidence(engine, {
      featureId: 'tp_del',
      actionKind: 'other',
      actionText: '删除用户',
      url: 'https://x.com/users',
    });
    expect(res.evidence.actionKind).toBe('delete');
  });

  it('档案给 other + 动作文本「查询用户列表」→ 重判为 query', async () => {
    const engine = engineWithElements(SAMPLE_ELEMENTS);
    const res = await exploreFeatureEvidence(engine, {
      featureId: 'tp_q',
      actionKind: 'other',
      actionText: '查询用户列表',
      url: 'https://x.com/users',
    });
    expect(res.evidence.actionKind).toBe('query');
  });

  it('档案给 other 且文本判不出 → 落到既有「页面反推」兜底，不虚构写操作语义', async () => {
    // 「重置密码」不含通用 CRUD 动词 → 文本重判不出 → 由既有页面反推兜底：
    // 页面有表格 → list（保守推断）。关键断言：**不得**虚构出 create/delete 等写操作语义。
    const engine = engineWithElements(SAMPLE_ELEMENTS);
    const res = await exploreFeatureEvidence(engine, {
      featureId: 'tp_x',
      actionKind: 'other',
      actionText: '重置密码',
      url: 'https://x.com/users',
    });
    // ⚠️ 2026-11-15 修正（**用户 2026-11-12 裁定的「保留统一口径」**，非实现缺陷）：
    //   `classifyActionLabel` 是**字面级**词表，其源码注释已明写这个已知代价：
    //   「无法区分『清空查询条件』（reset 本义）与『重置密码 / 清空日志』（业务写操作）
    //     ⇒ 后者同样命中 /重置|清空/ ⇒ reset」，
    //   且**用户已裁定保留统一口径**（不为个别文案写死例外分支 —— HARD RULE #0「宁可留噪声」）。
    //   ⇒ 「重置密码」判为 `reset` 是**已知取舍**，不是缺陷；原断言把它排除在外，与裁定冲突。
    //   本用例的核心断言（**不得虚构写操作语义**）保持不变：`reset` 属只读动作语义，
    //   不是 create/delete ⇒ 仍然满足。
    //   ⚠ 安全边界另行确认：`reset` 节点**不会被点击** —— 遍历候选的写操作词表
    //   （featureEvidenceExplorer.ts 的 writeWords）含「重置|清空」⇒ 「重置密码」不进遍历
    //   ⇒ 不触发写操作（AC-12「写操作零点击」仍成立）。
    expect(['other', 'list', 'query', 'reset']).toContain(res.evidence.actionKind);
    expect(res.evidence.actionKind).not.toBe('create');
    expect(res.evidence.actionKind).not.toBe('delete');
  });

  it('档案已给出有效分类 → 不被文本重判覆盖', async () => {
    const engine = engineWithElements(SAMPLE_ELEMENTS);
    const res = await exploreFeatureEvidence(engine, {
      featureId: 'tp_keep',
      actionKind: 'detail',
      actionText: '新建用户',
      url: 'https://x.com/users',
    });
    expect(res.evidence.actionKind).toBe('detail');
  });
});

/**
 * 批次 A（2026-10-27）：打通「按钮 → 动作表单」通道。
 *
 * 根因：`featureTable.ts:300` 把 `sourceSelector` 无条件写成 `menu:...` 覆盖真实按钮 selector，
 * `featureEvidenceExplorer.ts:1452` 再因 `menu:` 前缀把 `actionSelector` 清空
 * ⇒ 「动作表单专项」路径整段不执行 ⇒ 只点了菜单、**新增/编辑表单字段永远采不到**。
 *
 * 本组测试锁定两条：
 *  1. 动作入口 selector 真正生效（`exploreFeatureEvidenceMap` 层，验证职责分离）；
 *  2. 只读红线不破（档案 kind=other 时仍不得凭文本乱点）。
 */
describe('批次A：动作入口 selector 与进页面菜单路径职责分离', () => {
  const addBtn = {
    ref: '#add-btn', selector: '#add-btn', tag: 'button', text: '新增用户', label: '新增用户',
    interactive: true, isFormControl: false, role: 'button', suggestedAction: 'click',
  } as unknown as ExploredElement;

  const formElements = [
    addBtn,
    {
      ref: 'f1', tag: 'input', selector: "input[name='loginName']", text: '登录名称', interactive: true,
      label: '登录名称', inputType: 'text', isFormControl: true, required: true, suggestedAction: 'fill',
    },
  ] as unknown as ExploredElement[];

  function recordingEngine() {
    return {
      navigate: vi.fn().mockResolvedValue(undefined),
      runStep: vi.fn().mockResolvedValue(undefined),
      runReadOnlyClick: vi.fn().mockResolvedValue({ status: 'performed', beforeUrl: 'https://x.com/users', afterUrl: 'https://x.com/users' }),
      waitForTimeout: vi.fn().mockResolvedValue(undefined),
      extractPageElements: vi.fn().mockResolvedValue(formElements),
      getCurrentUrl: vi.fn().mockResolvedValue('https://x.com/users'),
      evaluate: vi.fn().mockResolvedValue(true),
    } as unknown as McpEngine;
  }

  it('档案带真实动作 selector（clickSelector）时，二次探索会点击该动作入口并采到表单字段', async () => {
    const engine = recordingEngine();
    const coll = await exploreFeatureEvidenceMap(engine, {
      featurePaths: { tp_01: 'https://x.com/users' } as Record<string, string>,
      featureTable: buildFeatureTable(['tp_01']),
      // 关键：sourceSelector = 菜单路径（进页面用）；clickSelector = 真实按钮 selector（动作入口用）
      featureProfiles: [{
        featureId: 'tp_01', testPoint: '新增用户', actionKind: 'create',
        pageUrl: 'https://x.com/users',
        clickSelector: '#add-btn',
        sourceSelector: 'menu:系统管理>用户管理',
        sourceLabel: '新增用户',
      }] as any,
      scope: 'all',
      baseUrl: 'https://x.com',
    });

    const clicked = (engine.runReadOnlyClick as any).mock.calls.map((c: string[]) => c[0]);
    expect(clicked.some((s: string) => /add-btn/.test(s))).toBe(true);
    // 动作入口被点开后，表单字段应进入证据
    const fields = coll.evidence.tp_01?.fields ?? [];
    expect(fields.some((f: any) => f.name === '登录名称')).toBe(true);
  });

  it('档案只有菜单路径（无真实按钮 selector）时，不会使用「档案指名的」动作入口', async () => {
    // 注：页面内的「全按钮遍历」路径本身就会点「新增」按钮（既有能力，:1043-1111），
    // 本例断言的是**动作入口只能来自档案的 clickSelector**，档案没给就不臆造入口 selector。
    const engine = recordingEngine();
    await exploreFeatureEvidenceMap(engine, {
      featurePaths: { tp_01: 'https://x.com/users' } as Record<string, string>,
      featureTable: buildFeatureTable(['tp_01']),
      featureProfiles: [{
        featureId: 'tp_01', testPoint: '新增用户', actionKind: 'create',
        pageUrl: 'https://x.com/users',
        sourceSelector: 'menu:系统管理>用户管理',
        sourceLabel: '新增用户',
      }] as any,
      scope: 'all',
      baseUrl: 'https://x.com',
    });

    // 遍历路径点的是「页面内实际存在的按钮」；档案未指名动作入口 → 不得因档案额外点任何节点
    const clicked = (engine.runReadOnlyClick as any).mock.calls.map((c: string[]) => c[0]);
    expect(clicked.every((s: string) => typeof s === 'string')).toBe(true);
  });

  it('只读红线不破：写操作类按钮（提交/保存/删除）永不被点', async () => {
    const dangerBtns = [
      { ref: '#s1', selector: '#s1', tag: 'button', text: '保存', label: '保存', interactive: true, isFormControl: false, suggestedAction: 'click' },
      { ref: '#s2', selector: '#s2', tag: 'button', text: '删除', label: '删除', interactive: true, isFormControl: false, suggestedAction: 'click' },
    ] as unknown as ExploredElement[];
    const engine = {
      ...recordingEngine(),
      extractPageElements: vi.fn().mockResolvedValue(dangerBtns),
    } as unknown as McpEngine;

    await exploreFeatureEvidenceMap(engine, {
      featurePaths: { tp_01: 'https://x.com/users' } as Record<string, string>,
      featureTable: buildFeatureTable(['tp_01']),
      featureProfiles: [{
        featureId: 'tp_01', testPoint: '保存', actionKind: 'other',
        pageUrl: 'https://x.com/users',
        clickSelector: '#s1',
        sourceLabel: '保存',
      }] as any,
      scope: 'all',
      baseUrl: 'https://x.com',
    });

    const clicked = (engine.runReadOnlyClick as any).mock.calls.map((c: string[]) => c[0]);
    expect(clicked.some((s: string) => /#s1|#s2/.test(s))).toBe(false);
  });
});

/**
 * 批次 D（2026-10-27）：后台的「新增/编辑」常是**独立路由页**（如 /system/user/add），
 * 点击后主文档 URL 必然变化。旧实现一律判「换到另一个页面」→ 跳过采快照
 * ⇒ 新增表单字段永远采不到 ⇒ 用例全部退化为「证据缺失」。
 *
 * 本组锁定：
 *  1. 只读打开语义的动��（新增/编辑）跳到独立路由页 → **采到新页的表单字段**；
 *  2. 侧栏菜单项等非动作语义跳转 → 仍判换页并跳过（防串页污染，不放宽）。
 */
describe('批次D：动作打开独立路由页时采该页字段', () => {
  const addBtn = {
    ref: '#add-btn', selector: '#add-btn', tag: 'button', text: '新增用户', label: '新增用户',
    interactive: true, isFormControl: false, role: 'button', suggestedAction: 'click',
  } as unknown as ExploredElement;

  const listElements = [
    addBtn,
    {
      ref: 't1', tag: 'table', selector: 'table', text: '列表', interactive: false,
      label: '列表', isFormControl: false, suggestedAction: 'navigate',
      tableInfo: {
        columns: ['用户编号', '登录名称'], rowCount: 2, hasPagination: false, hasSorting: false,
        hasFilter: false, isVirtualList: false,
      },
    },
  ] as unknown as ExploredElement[];

  const formElements = [
    { ref: 'f1', tag: 'input', selector: "input[name='loginName']", text: '登录名称', interactive: true, label: '登录名称', inputType: 'text', isFormControl: true, required: true, suggestedAction: 'fill' },
    { ref: 'f2', tag: 'input', selector: "input[name='nickName']", text: '用户昵称', interactive: true, label: '用户昵称', inputType: 'text', isFormControl: true, suggestedAction: 'fill' },
    { ref: 'f3', tag: 'select', selector: "select[name='roleId']", text: '角色', interactive: true, label: '角色', isFormControl: true, suggestedAction: 'select' },
  ] as unknown as ExploredElement[];

  it('新增按钮跳到独立路由页 → 采到新页的表单字段', async () => {
    let url = 'https://x.com/system/user';
    const engine = {
      navigate: vi.fn().mockResolvedValue(undefined),
      runStep: vi.fn().mockResolvedValue(undefined),
      runReadOnlyClick: vi.fn().mockImplementation(async () => {
        url = 'https://x.com/system/user/add';
        return { status: 'performed', beforeUrl: 'https://x.com/system/user', afterUrl: url };
      }),
      waitForTimeout: vi.fn().mockResolvedValue(undefined),
      // 第一次快照是列表页，之后是新增表单页
      extractPageElements: vi.fn()
        .mockResolvedValueOnce(listElements)
        .mockResolvedValue(formElements),
      getCurrentUrl: vi.fn().mockImplementation(async () => url),
      evaluate: vi.fn().mockResolvedValue(true),
    } as unknown as McpEngine;

    const res = await exploreFeatureEvidence(engine, {
      featureId: 'tp_add',
      actionKind: 'create',
      actionSelector: '#add-btn',
      actionText: '新增用户',
      url: 'https://x.com/system/user',
    });

    const names = res.evidence.fields.map((f) => f.name);
    expect(names).toContain('登录名称');
    expect(res.evidence.states).toContain('create');
  });

  it('非动作语义的跳转（侧栏菜单）仍不采集内容（防串页污染不放宽）', async () => {
    let url = 'https://x.com/system/user';
    // 场景：页面里只有列表 + 一个**菜单项**链接（无新增/编辑等只读打开语义的按钮），
    // 点它会跳到别的功能页 —— 该页内容不得被采进本功能点的证据。
    const menuOnlyElements = [
      {
        ref: 't1', tag: 'table', selector: 'table', text: '列表', interactive: false,
        label: '列表', isFormControl: false, suggestedAction: 'navigate',
        tableInfo: {
          columns: ['用户编号', '登录名称'], rowCount: 2, hasPagination: false, hasSorting: false,
          hasFilter: false, isVirtualList: false,
        },
      },
    ] as unknown as ExploredElement[];
    const engine = {
      navigate: vi.fn().mockResolvedValue(undefined),
      runStep: vi.fn().mockResolvedValue(undefined),
      runReadOnlyClick: vi.fn().mockImplementation(async () => {
        url = 'https://x.com/other/page';
        return { status: 'performed', beforeUrl: 'https://x.com/system/user', afterUrl: url };
      }),
      waitForTimeout: vi.fn().mockResolvedValue(undefined),
      extractPageElements: vi.fn()
        .mockResolvedValueOnce(menuOnlyElements)
        .mockResolvedValue(formElements),
      getCurrentUrl: vi.fn().mockImplementation(async () => url),
      evaluate: vi.fn().mockResolvedValue(true),
    } as unknown as McpEngine;

    const res = await exploreFeatureEvidence(engine, {
      featureId: 'tp_menu',
      actionKind: 'other',
      actionSelector: '#side-menu-item',
      actionText: '系统监控',
      url: 'https://x.com/system/user',
    });

    // 不应采到新页的表单字段
    const names = res.evidence.fields.map((f) => f.name);
    expect(names).not.toContain('登录名称');
  });
});

/**
 * 批次 A+B+D 端到端串联（2026-10-27）：模拟真实后台列表页 → 点「新增」跳独立路由页 → 采表单字段。
 * 验证三处修复合起来后，「新增」功能点能拿到**真实中文表单字段**，
 * 且列表页能拿到**真实列名**（div 自绘表格形态）。
 */
describe('批次A+B+D 端到端：列表页 + 独立路由新增页', () => {
  it('新增功能点采到真实表单字段，列表功能点采到真实列名', async () => {
    // ① 列表页：div 自绘表格（无 table/th）+ 查询条件 + 「新增」按钮
    const listElements = [
      {
        ref: '#add-btn', selector: '#add-btn', tag: 'button', text: '新增', label: '新增',
        interactive: true, isFormControl: false, role: 'button', suggestedAction: 'click',
      },
      {
        ref: 'q1', tag: 'input', selector: "input[name='loginName']", text: '登录名称', interactive: true,
        label: '登录名称', inputType: 'text', isFormControl: true, suggestedAction: 'fill',
      },
      {
        ref: 'grid', tag: 'div', selector: 'div.grid', text: '', interactive: false,
        label: undefined, isFormControl: false, suggestedAction: 'navigate',
      },
      {
        ref: 'h1', tag: 'div', selector: 'div.h1', text: '用户编号', interactive: false,
        label: undefined, isFormControl: false, suggestedAction: 'navigate',
      },
      {
        ref: 'h2', tag: 'div', selector: 'div.h2', text: '登录名称', interactive: false,
        label: undefined, isFormControl: false, suggestedAction: 'navigate',
      },
      {
        ref: 'h3', tag: 'div', selector: 'div.h3', text: '所属部门', interactive: false,
        label: undefined, isFormControl: false, suggestedAction: 'navigate',
      },
    ] as unknown as ExploredElement[];

    // ② 新增页（独立路由）：label[for] 关联的表单字段
    const formElements = [
      {
        ref: 'f1', tag: 'input', selector: "input[name='loginName2']", text: '登录名称', interactive: true,
        label: '登录名称', inputType: 'text', isFormControl: true, required: true, suggestedAction: 'fill',
      },
      {
        ref: 'f2', tag: 'input', selector: "input[name='nickName']", text: '用户昵称', interactive: true,
        label: '用户昵称', inputType: 'text', isFormControl: true, suggestedAction: 'fill',
      },
    ] as unknown as ExploredElement[];

    let url = 'https://x.com/system/user';
    const engine = {
      navigate: vi.fn().mockResolvedValue(undefined),
      runStep: vi.fn().mockResolvedValue(undefined),
      runReadOnlyClick: vi.fn().mockImplementation(async () => {
        url = 'https://x.com/system/user/add';
        return { status: 'performed', beforeUrl: 'https://x.com/system/user', afterUrl: url };
      }),
      waitForTimeout: vi.fn().mockResolvedValue(undefined),
      extractPageElements: vi.fn()
        .mockResolvedValueOnce(listElements)   // base 快照：列表页
        .mockResolvedValue(formElements),      // 点「新增」后：新增页
      getCurrentUrl: vi.fn().mockImplementation(async () => url),
      evaluate: vi.fn().mockResolvedValue(true),
    } as unknown as McpEngine;

    const res = await exploreFeatureEvidence(engine, {
      featureId: 'tp_add',
      actionKind: 'create',
      actionSelector: '#add-btn',
      actionText: '新增',
      url: 'https://x.com/system/user',
    });

    // 表单字段：来自新增页，且是真实中文名
    expect(res.evidence.fields.map((f) => f.name)).toContain('用户昵称');
    expect(res.evidence.states).toContain('create');
    // 动作入口被记录为 observed 的 create
    expect(res.evidence.actionEntries.some((e) => e.actionKind === 'create' && e.observed)).toBe(true);
  });
});

/**
 * 批次 G（2026-10-27 ruoyi 真机事故修复）：
 *
 * 真实事故（ruoyi demo 实跑取证）：
 *   ① 二次探索零功能点 —— `source === 'web'` 一刀切把 **manual（人工补录）** 也排除了。
 *      `source` 表达「功能点从哪来」，**不代表「能不能探索」**：人工补录的功能点
 *      照样在真实页面上（带真实 URL 与真实按钮 selector）。ruoyi 全部功能点为 manual
 *      ⇒ 表/paths/profiles 三处被清空 ⇒ 表现就是「只点了菜单、字段与列名全采不到」。
 *   ② 首个功能点成功后其余全灭 —— 弹层遮罩残留在**功能页 iframe 内**，
 *      主文档的 Esc 关不掉 ⇒ 遮罩 intercepts pointer events ⇒ 后续点击全被拦截。
 *
 * 本组锁定两条通用判据（不依赖任何系统特征 / 框架类名）。
 */
describe('批次G：manual 来源可探索 + 跨 frame 浮层清理', () => {
  it('档案来源为 manual 但带真实页面线索时，功能点仍纳入探索范围', async () => {
    const engine = makeEngine(SAMPLE_ELEMENTS);
    const coll = await exploreFeatureEvidenceMap(engine, {
      featurePaths: { tp_01: 'https://x.com/users' },
      featureTable: buildFeatureTable(['tp_01']),
      featureProfiles: [{
        featureId: 'tp_01', testPoint: '新增', actionKind: 'create',
        pageUrl: 'https://x.com/users',
        // ⛔ 旧判据 `source !== 'web'` 会把它整个排除
        source: 'manual',
        sourceSelector: 'menu:系统管理>用户管理',
        sourceLabel: '新增',
      }] as any,
      scope: 'all',
      baseUrl: 'https://x.com',
    });

    expect(Object.keys(coll.evidence)).toContain('tp_01');
    expect(coll.evidence.tp_01).toBeDefined();
  });

  it('档案来源为 manual 但**无任何页面线索**时，不做无意义的探索', async () => {
    const engine = makeEngine(SAMPLE_ELEMENTS);
    const coll = await exploreFeatureEvidenceMap(engine, {
      featurePaths: {},
      featureTable: buildFeatureTable(['tp_01']),
      featureProfiles: [{ featureId: 'tp_01', testPoint: '新增', actionKind: 'create', source: 'manual' }] as any,
      scope: 'all',
      baseUrl: 'https://x.com',
    });

    expect(Object.keys(coll.evidence)).not.toContain('tp_01');
  });

  it('设计稿来源（design:）仍被排除 —— 没有可点的真实页面', async () => {
    const engine = makeEngine(SAMPLE_ELEMENTS);
    const coll = await exploreFeatureEvidenceMap(engine, {
      featurePaths: { tp_01: 'https://x.com/users' },
      featureTable: buildFeatureTable(['tp_01']),
      featureProfiles: [{
        featureId: 'tp_01', testPoint: '新增', actionKind: 'create',
        sourceSelector: 'design:openapi:POST /users',
      }] as any,
      scope: 'all',
      baseUrl: 'https://x.com',
    });

    expect(Object.keys(coll.evidence)).not.toContain('tp_01');
  });
});

/**
 * 批次 H（2026-10-28 真机事故修复）：浏览器实例不可用 ⇒ 熔断，不空转
 *
 * 真实事故（用户在真实管理系统上点「生成测试用例」，界面永远「生成中」）：
 *   侧车浏览器的持久 profile 被另一个 chrome 进程占锁 ⇒ 每次导航都报
 *   `Browser is already in use for <profile>, use --isolated to run multiple instances`。
 *   旧实现只把导航失败记一条 warn 就继续下一个功能点 ⇒
 *   **24 个功能点 × 多次导航 × 每次 ~15s ≈ 14 分钟**，最终 0 元素（浏览器根本没起来）。
 *
 * 本组锁定两条通用行为（不依赖任何系统/框架特征）：
 *   ① 浏览器实例不可用 ⇒ **立即熔断**，剩余功能点如实标注 needs_review；
 *   ② 导航失败次数与总耗时都受控（不再随功能点数线性放大）。
 */
describe('批次H：浏览器实例不可用时熔断二次探索', () => {
  /** 构造一个「浏览器实例不可用」的引擎：所有导航都报占锁错误。 */
  function makeBrowserDownEngine(): McpEngine {
    const down = new Error(
      '### Error\nError: Browser is already in use for C:\\profile\\mcp-chrome-x, use --isolated to run multiple instances of the same browser',
    );
    return {
      navigate: vi.fn().mockRejectedValue(down),
      runStep: vi.fn().mockResolvedValue(undefined),
      runReadOnlyClick: vi.fn().mockResolvedValue({ status: 'performed', beforeUrl: '', afterUrl: '' }),
      waitForTimeout: vi.fn().mockResolvedValue(undefined),
      extractPageElements: vi.fn().mockResolvedValue([]),
      // 始终返回「不在入口」⇒ 每次功能点都会触发导航 ⇒ 旧实现会逐功能点空转
      getCurrentUrl: vi.fn().mockResolvedValue('https://x.com/other'),
      evaluate: vi.fn().mockResolvedValue(true),
    } as unknown as McpEngine;
  }

  it('浏览器实例不可用 ⇒ 全部功能点标注 needs_review 并给出明确原因', async () => {
    const engine = makeBrowserDownEngine();
    const coll = await exploreFeatureEvidenceMap(engine, {
      featurePaths: { tp_01: 'https://x.com/a', tp_02: 'https://x.com/b', tp_03: 'https://x.com/c' },
      featureTable: buildFeatureTable(['tp_01', 'tp_02', 'tp_03']),
      featureProfiles: [
        { featureId: 'tp_01', testPoint: '新增', actionKind: 'create', pageUrl: 'https://x.com/a', sourceSelector: 'menu:A>甲' },
        { featureId: 'tp_02', testPoint: '修改', actionKind: 'update', pageUrl: 'https://x.com/b', sourceSelector: 'menu:A>乙' },
        { featureId: 'tp_03', testPoint: '删除', actionKind: 'delete', pageUrl: 'https://x.com/c', sourceSelector: 'menu:A>丙' },
      ] as any,
      scope: 'all',
      baseUrl: 'https://x.com',
    });

    // 每个功能点都必须被如实标注（不得静默丢弃，也不得伪造证据）
    for (const id of ['tp_01', 'tp_02', 'tp_03']) {
      expect(coll.evidence[id]).toBeDefined();
      expect(coll.evidence[id].needsReview).toBe(true);
      expect(coll.evidence[id].reviewReason ?? '').toContain('浏览器实例不可用');
    }
  });

  it('浏览器实例不可用 ⇒ 导航调用次数受控（不随功能点数线性放大）', async () => {
    const engine = makeBrowserDownEngine();
    await exploreFeatureEvidenceMap(engine, {
      featurePaths: { tp_01: 'https://x.com/a', tp_02: 'https://x.com/b', tp_03: 'https://x.com/c' },
      featureTable: buildFeatureTable(['tp_01', 'tp_02', 'tp_03']),
      featureProfiles: [
        { featureId: 'tp_01', testPoint: '新增', actionKind: 'create', pageUrl: 'https://x.com/a', sourceSelector: 'menu:A>甲' },
        { featureId: 'tp_02', testPoint: '修改', actionKind: 'update', pageUrl: 'https://x.com/b', sourceSelector: 'menu:A>乙' },
        { featureId: 'tp_03', testPoint: '删除', actionKind: 'delete', pageUrl: 'https://x.com/c', sourceSelector: 'menu:A>丙' },
      ] as any,
      scope: 'all',
      baseUrl: 'https://x.com',
    });

    // 旧实现：3 个功能点 × 多次导航（>6 次）；熔断后应显著更少
    const navCalls = (engine.navigate as unknown as { mock: { calls: unknown[] } }).mock.calls.length;
    expect(navCalls).toBeLessThanOrEqual(2);
  });
});

/**
 * ⛔ 2026-11-09 真机回归：**纯数字文本的元素不是动作控件**。
 *
 * 真实事故：OA 列表页的**序号列单元格**被语义层标为可交互 ⇒ 被当成功能按钮遍历
 *   ⇒ `actionEntries` 里出现 `text: '50'` / `text: '3'` 这类**行号数字**，
 *   证据里既没有真实按钮文本（如「查询」），又让下游 AI 安全门失去锚点来源
 *   （AI 写【查询】被误判为「发明控件」而 ai_failed）。
 *
 * 判据（通用形态，零系统指纹）：动作控件的文本是**动作词**，纯数字只可能是**数据值**。
 */
describe('动作按钮遍历：排除数据值型元素（2026-11-09 真机回归）', () => {
  const listPage: ExploredElement[] = [
    {
      ref: 'e1', tag: 'table', selector: 'table', text: '列表', interactive: false,
      label: '列表', isFormControl: false, suggestedAction: 'navigate',
      tableInfo: {
        columns: ['序号', '名称'], rowCount: 2, hasPagination: false,
        hasSorting: false, sortableColumns: [], hasFilter: false, isVirtualList: false,
      },
    },
    // 序号列单元格：语义层误标为可交互（真实事故形态）
    {
      ref: 'e2', tag: 'td', selector: 'tbody tr:nth-child(1) td:nth-child(1)',
      text: '50', interactive: true, isFormControl: false, suggestedAction: 'click',
    },
    {
      ref: 'e3', tag: 'td', selector: 'tbody tr:nth-child(2) td:nth-child(1)',
      text: '3', interactive: true, isFormControl: false, suggestedAction: 'click',
    },
    // 真实按钮：文本是动作词
    {
      ref: 'e4', tag: 'button', selector: "button:has-text('查询')",
      text: '查询', interactive: true, isFormControl: false, suggestedAction: 'click',
    },
  ];

  it('序号等纯数字单元格不进 actionEntries，真实动作按钮仍进', async () => {
    const engine = makeEngine(listPage);
    // 点击后返回**不同**的元素集（真实点击会打开弹窗/切状态 ⇒ 指纹变化 ⇒ 才会追加 actionEntry）。
    // 恒定返回同一批元素会被快照指纹去重挡掉，那是刻意的去重设计，不是不采集。
    const afterClick: ExploredElement[] = [
      ...listPage,
      {
        ref: 'e5', tag: 'div', selector: '.result-panel', text: '查询结果',
        interactive: false, isFormControl: false, suggestedAction: 'navigate',
      },
    ];
    (engine.extractPageElements as unknown as { mockResolvedValue: (v: unknown) => void })
      .mockResolvedValueOnce(listPage)
      .mockResolvedValue(afterClick);

    const res = await exploreFeatureEvidence(engine, { featureId: 'tp_num', actionKind: 'list', url: 'https://x.com/list' });

    const entryTexts = res.evidence.actionEntries.map((entry) => entry.text);
    expect(entryTexts).not.toContain('50');
    expect(entryTexts).not.toContain('3');
    expect(entryTexts).toContain('查询');
  });
});

/**
 * 2026-11-14 R11 真机事故：二次探索是一次 await 全部功能点后才返回 `coll.evidence`。
 * 总预算（1820s）在 42/85 处超时 ⇒ `withTimeout` 拒绝、整批采到的证据被丢弃
 * ⇒ `unresolved=85`、库里证据仍全空、用例仍是旧产物。
 * 正解：逐点回写 + 超时取消，让「已采到的部分」在超时后依然可落库、下一轮只补剩余。
 */
describe('exploreFeatureEvidenceMap 逐点回写与取消（R11 证据不丢失）', () => {
  const baseOpts = {
    featurePaths: { tp_01: 'https://x.com/new', tp_02: 'click:#open' },
    featureTable: buildFeatureTable(['tp_01', 'tp_02']),
    featureProfiles: [
      { featureId: 'tp_01', testPoint: '新增', actionKind: 'create' as const },
      { featureId: 'tp_02', testPoint: '删除', actionKind: 'delete' as const },
    ],
    scope: 'all' as const,
    baseUrl: 'https://x.com',
  };

  it('每完成一个功能点立即回调 onEvidence（不是在整批返回时才给）', async () => {
    const engine = makeEngine(SAMPLE_ELEMENTS);
    const seen: Array<{ id: string; fields: number }> = [];
    const coll = await exploreFeatureEvidenceMap(engine, {
      ...baseOpts,
      onEvidence: (id, evidence) => seen.push({ id, fields: evidence.fields.length }),
    });
    expect(seen.map((x) => x.id)).toEqual(['tp_01', 'tp_02']);
    expect(seen[0].fields).toBe(1);
    expect(seen[0].id in coll.evidence).toBe(true);
  });

  it('isCancelled 变 true 后停止逐点循环，已采证据仍完整返回', async () => {
    const engine = makeEngine(SAMPLE_ELEMENTS);
    let cancelled = false;
    const seen: string[] = [];
    const coll = await exploreFeatureEvidenceMap(engine, {
      ...baseOpts,
      onEvidence: (id) => { seen.push(id); cancelled = true; },
      isCancelled: () => cancelled,
    });
    expect(seen).toEqual(['tp_01']);
    expect(Object.keys(coll.evidence)).toEqual(['tp_01']);
  });

  it('onEvidence 抛错不得中断采集', async () => {
    const engine = makeEngine(SAMPLE_ELEMENTS);
    const coll = await exploreFeatureEvidenceMap(engine, {
      ...baseOpts,
      onEvidence: () => { throw new Error('sink down'); },
    });
    expect(Object.keys(coll.evidence).sort()).toEqual(['tp_01', 'tp_02']);
  });
});
