/**
 * @file exploreInPlaceButtons.test.ts
 * @description 第一次探索「点击菜单 → 就地采按钮」的行为契约测试。
 *
 * 覆盖三条核心保证：
 *   ① **菜单可达页**：按钮由 engine 层在**点击落地的当下**就地采集，
 *      stage-explore **不得再对该页做 URL 直达重开**（用户反馈的「一直跳转打开具体页面」）；
 *   ② **路由独有页**（菜单里没有入口，如 /user/add）：仍需 URL 直达采集 —— 物理上无法「点菜单进入」；
 *   ③ **DOM 基线**（路由探测失败时）：DOM 树自带就地采到的按钮，同样不再 URL 直达。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { runInThisContext } from 'node:vm';
import type { ModuleNode } from '@test-platform/contracts';
import type { McpEngine } from '@test-platform/engine-mcp';
import { exploreNonAi } from '../nonAiExplore.js';

const ORIGIN = 'https://sys.test';

interface ShimRoute {
  path: string;
  name?: string;
  meta?: { title?: string };
}

interface RawButton {
  text: string;
  selector: string;
  tag: string;
  href: string;
}

/** 路由表：/sys/user 是菜单可达页；/sys/user/add 只在路由里存在（菜单无入口 → 路由独有页） */
const REAL_ROUTES: ShimRoute[] = [
  { path: '/sys', name: 'sys', meta: { title: '系统管理' } },
  { path: '/sys/user', name: 'user', meta: { title: '用户管理' } },
  { path: '/sys/user/add', name: 'user-add', meta: { title: '新增用户' } },
];
function setShim(routes: ShimRoute[]): void {
  const appEl = {
    __vue_app__: {
      config: {
        globalProperties: {
          $router: {
            getRoutes: () => routes,
          },
        },
      },
    },
  };
  const doc = {
    querySelector: (sel: string) => (sel === '#app' || sel === '#root' ? appEl : null),
    querySelectorAll: () => [] as Array<{ forEach: () => void }>,
  };
  (globalThis as Record<string, unknown>).window = {};
  (globalThis as Record<string, unknown>).document = doc;
}

function clearShim(): void {
  delete (globalThis as Record<string, unknown>).window;
  delete (globalThis as Record<string, unknown>).document;
}

interface EngineStubOptions {
  startUrl: string;
  domTree?: ModuleNode[];
  actionButtons?: RawButton[];
}

/**
 * 引擎桩：
 *   · `exploreModules` 返回 DOM 菜单树（模拟 engine 层点菜单后就地采到的结果）；
 *   · `evaluate` 区分「按钮抽取脚本」与其它脚本；
 *   · `navigate` 记录调用；
 *   · `extractedFor` 记录**发生按钮抽取时的目标 URL** ——
 *     这是判定「某页是否被 URL 直达重开」的精确信号
 *     （直接数 navigate 会把「恢复起点」的导航算进去，无法区分）。
 */
function makeEngine(opts: EngineStubOptions): {
  engine: McpEngine;
  navigated: string[];
  extractedFor: string[];
} {
  const navigated: string[] = [];
  const extractedFor: string[] = [];
  let lastNavigated = opts.startUrl;

  const engine = {
    launch: async () => {},
    navigate: async (u: string) => {
      navigated.push(u);
      lastNavigated = u;
    },
    extractSemanticDom: async () => [],
    exploreModules: async (): Promise<ModuleNode[]> => opts.domTree ?? [],
    extractPageElements: async () => [],
    runStep: async () => ({ ok: true, details: {} }),
    runCase: async () => [],
    screenshot: async () => ({ path: '', width: 0, height: 0 }),
    getStorageState: async () => ({ cookies: [], origins: [] }),
    getCurrentUrl: async () => opts.startUrl,
    getSessionCookies: async () => [],
    getSessionHeaders: async () => ({}),
    getSessionTokens: async () => [],
    applySession: async () => {},
    getAllStorageTokens: async () => [],
    addInitScript: async () => {},
    waitForTimeout: async () => {},
    evaluate: async <T = unknown>(
      fn: string | ((...args: unknown[]) => T),
      ...args: unknown[]
    ): Promise<T> => {
      if (typeof fn === 'string') {
        // 按钮抽取脚本（page-probe.getActionExtractScript 的稳定特征串）。
        // ⚠ 用**入口函数名**而非 `uniqueSel`：按钮脚本现内联了共享的 NAV_REGION_JS，
        //   而 `__tpNavRegions` 在指纹脚本与按钮脚本里**都会出现** → 不能用它做判据。
        if (fn.includes('__tpExtractActions')) {
          extractedFor.push(lastNavigated);
          return (opts.actionButtons ?? []) as unknown as T;
        }
        const result = runInThisContext('(' + fn + ')');
        return typeof result === 'function'
          ? (result as (...a: unknown[]) => T)(...args)
          : (result as T);
      }
      return fn(...args);
    },
    close: async () => {},
    getCurrentTitle: async () => 'SPA',
    getNavigationPath: async () => [],
  };
  return { engine: engine as unknown as McpEngine, navigated, extractedFor };
}

function flatten(nodes: ModuleNode[]): ModuleNode[] {
  const out: ModuleNode[] = [];
  for (const n of nodes) {
    out.push(n);
    if (n.children.length) out.push(...flatten(n.children));
  }
  return out;
}

/** DOM 菜单树：模拟 engine 层点菜单后采到的结果（「用户管理」页带两个按钮） */
function domTreeWithButtons(): ModuleNode[] {
  return [
    {
      id: 'dom_sys',
      label: '系统管理',
      parentId: null,
      subsystemId: 'sys1',
      type: 'module',
      status: 'covered',
      depth: 0,
      children: [
        {
          id: 'dom_user',
          label: '用户管理',
          parentId: 'dom_sys',
          subsystemId: 'sys1',
          type: 'page',
          status: 'covered',
          url: `${ORIGIN}/sys/user`,
          depth: 1,
          children: [
            {
              id: 'dom_user_add',
              label: '新增',
              parentId: 'dom_user',
              subsystemId: 'sys1',
              type: 'action',
              status: 'covered',
              actionKind: 'create',
              actionSelector: '#add',
              actionText: '新增',
              url: `${ORIGIN}/sys/user`,
              children: [],
              depth: 2,
            },
            {
              id: 'dom_user_del',
              label: '删除',
              parentId: 'dom_user',
              subsystemId: 'sys1',
              type: 'action',
              status: 'covered',
              actionKind: 'delete',
              actionSelector: '#del',
              actionText: '删除',
              url: `${ORIGIN}/sys/user`,
              children: [],
              depth: 2,
            },
          ],
        },
      ],
    },
  ];
}

describe('第一次探索：就地采按钮（2026-10-26）', () => {
  beforeEach(() => setShim(REAL_ROUTES));
  afterEach(() => {
    clearShim();
    vi.restoreAllMocks();
  });

  it('菜单可达页：按钮被搬运到路由树基线上，且**不再对该页 URL 直达重开**', async () => {
    const { engine, extractedFor } = makeEngine({
      startUrl: ORIGIN + '/sys/user',
      domTree: domTreeWithButtons(),
      actionButtons: [{ text: '保存', selector: '#save', tag: 'button', href: '' }],
    });

    const tree = await exploreNonAi(engine, { subsystemId: 'sys1', startUrl: ORIGIN + '/sys/user' });
    const flat = flatten(tree);

    // 按钮出现在「用户管理」页下（来自 DOM 侧就地采集 → 搬运到路由基线）
    // 注：路由树里带子页的节点会被 fixTypes 提升为 module → 按 label 定位即可
    const userPage = flat.find((n) => n.label === '用户管理');
    expect(userPage).toBeDefined();
    const labels = userPage!.children.filter((c) => c.type === 'action').map((c) => c.label);
    expect(labels).toEqual(expect.arrayContaining(['新增', '删除']));
    // 动作语义与选择器透传（用例阶段靠它二次定位，不重新猜）
    const add = userPage!.children.find((c) => c.label === '新增');
    expect(add?.actionKind).toBe('create');
    expect(add?.actionSelector).toBe('#add');
    expect(add?.parentId).toBe(userPage!.id);

    // ⚠ 关键断言：菜单可达页**没有**被 URL 直达重开（用户反馈的「一直跳转」的根因）
    expect(extractedFor.filter((u) => u === `${ORIGIN}/sys/user`)).toEqual([]);
  });

  it('路由独有页（菜单无入口）：仍按 URL 直达采集 —— 物理上无法「点菜单进入」', async () => {
    const { engine, extractedFor } = makeEngine({
      startUrl: ORIGIN + '/sys/user',
      domTree: domTreeWithButtons(),
      actionButtons: [{ text: '保存', selector: '#save', tag: 'button', href: '' }],
    });

    const tree = await exploreNonAi(engine, { subsystemId: 'sys1', startUrl: ORIGIN + '/sys/user' });
    const flat = flatten(tree);

    // 「新增用户」只存在于路由树（菜单里没有入口）→ 必须 URL 直达采集
    const addPage = flat.find((n) => n.label === '新增用户');
    expect(addPage).toBeDefined();
    expect(addPage!.children.some((c) => c.type === 'action')).toBe(true);
    // 该页确实被 URL 直达打开并抽取过
    expect(extractedFor.some((u) => u.includes('/sys/user/add'))).toBe(true);
  });

  it('DOM 基线（路由探测失败）：DOM 树自带就地采到的按钮，同样不再 URL 直达', async () => {
    setShim([]); // 无 SPA 运行时 → P1a→P1b→P2 DOM 基线
    const { engine, extractedFor } = makeEngine({
      startUrl: ORIGIN + '/sys/user',
      domTree: domTreeWithButtons(),
      actionButtons: [{ text: '新增', selector: '#add', tag: 'button', href: '' }],
    });

    const tree = await exploreNonAi(engine, { subsystemId: 'sys1', startUrl: ORIGIN + '/sys/user' });
    const flat = flatten(tree);

    const userPage = flat.find((n) => n.label === '用户管理');
    expect(userPage).toBeDefined();
    expect(userPage!.children.filter((c) => c.type === 'action').map((c) => c.label)).toEqual(
      expect.arrayContaining(['新增', '删除']),
    );
    // DOM 基线下所有页都是菜单可达页 → 不应有任何 URL 直达采集
    expect(extractedFor).toEqual([]);
  });
});

/**
 * hash 路由形态（2026-10-26 真机实测缺陷）：
 *   DOM 菜单树真实 URL = `https://host/#/system/user`（带 hash）
 *   路由树 URL        = `https://host/system/user`（来自 router.getRoutes()，不带 hash）
 * 若不 hash 感知：两者 path 匹配不上 → ① 按钮搬不过去 ② URL 直达导航到**丢了 hash** 的地址
 *   → 服务器返 404 页 → 采到 404 页里的链接（真机实测到的垃圾数据）。
 */
describe('第一次探索：hash 路由系统的 URL 处理（真机实测缺陷修复）', () => {
  beforeEach(() => setShim(REAL_ROUTES));
  afterEach(() => {
    clearShim();
    vi.restoreAllMocks();
  });

  /** hash 路由形态的 DOM 菜单树：真实 URL 带 hash */
  function hashDomTree(): ModuleNode[] {
    return [
      {
        id: 'dom_sys',
        label: '系统管理',
        parentId: null,
        subsystemId: 'sys1',
        type: 'module',
        status: 'covered',
        depth: 0,
        children: [
          {
            id: 'dom_user',
            label: '用户管理',
            parentId: 'dom_sys',
            subsystemId: 'sys1',
            type: 'page',
            status: 'covered',
            url: `${ORIGIN}/#/sys/user`,
            depth: 1,
            children: [
              {
                id: 'dom_user_add',
                label: '新增',
                parentId: 'dom_user',
                subsystemId: 'sys1',
                type: 'action',
                status: 'covered',
                actionKind: 'create',
                actionSelector: '#add',
                actionText: '新增',
                url: `${ORIGIN}/#/sys/user`,
                children: [],
                depth: 2,
              },
            ],
          },
        ],
      },
    ];
  }

  it('DOM 侧带 hash 的 URL 能与路由侧（无 hash）按 path 匹配 → 按钮搬运成功、且不 URL 直达', async () => {
    const { engine, extractedFor } = makeEngine({
      startUrl: `${ORIGIN}/#/sys/user`,
      domTree: hashDomTree(),
      actionButtons: [{ text: '新增', selector: '#add', tag: 'button', href: '' }],
    });

    const tree = await exploreNonAi(engine, { subsystemId: 'sys1', startUrl: `${ORIGIN}/#/sys/user` });
    const flat = flatten(tree);

    const userPage = flat.find((n) => n.label === '用户管理');
    expect(userPage).toBeDefined();
    // 按钮从 DOM 侧搬到了路由基线上
    expect(userPage!.children.filter((c) => c.type === 'action').map((c) => c.label)).toContain('新增');
    // 菜单可达页 → 不该被 URL 直达重开
    expect(extractedFor.filter((u) => u.includes('/sys/user') && !u.includes('/add'))).toEqual([]);
  });

  it('hash 路由系统的路由树 URL 被修正为真实可导航地址（否则会落到 404 页）', async () => {
    const { engine } = makeEngine({
      startUrl: `${ORIGIN}/#/sys/user`,
      domTree: hashDomTree(),
      actionButtons: [{ text: '新增', selector: '#add', tag: 'button', href: '' }],
    });

    const tree = await exploreNonAi(engine, { subsystemId: 'sys1', startUrl: `${ORIGIN}/#/sys/user` });
    const flat = flatten(tree);
    const userPage = flat.find((n) => n.label === '用户管理');
    expect(userPage).toBeDefined();
    // URL 必须带 hash —— 否则服务器返 404，采到的是 404 页里的垃圾链接
    expect(userPage!.url).toContain('#/sys/user');
  });
});
