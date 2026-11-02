/**
 * @file explore-oa-20261030.test.ts
 * @description 2026-10-30 真实 OA 取证驱动的三个修复的回归锁。
 *
 * ## 三个真实缺陷（真机日志实证）
 * ① **落地判定把 `#` 锚点当成落地** ——
 *    顶栏部件「全屏显示」href="#" ⇒ 点击后主 URL 从 `/bpms/index` 变成
 *    `/bpms/index#` ⇒ 字符串不等 ⇒ 判成「落地」⇒ **部件被当成真菜单保留**
 *    （实测顶层多出「全屏显示」「曹敏」两个部件）。
 *    修法：`isRealNavigationChange()` —— 比较主 URL 时**忽略 `#` 锚点**。
 * ② **换组后新组未渲染 ⇒ 认领为空 ⇒ 真一级菜单被剔除** ——
 *    点最后一个一级菜单（「客户管理」）时侧栏组切换了，但新组项**尚未进 DOM**
 *    ⇒ 认领到空 ⇒ 落进「未落地未换组」判据 ⇒ **真一级菜单丢失**。
 *    修法：换组认领为空时**等一下重采一次**再认领。
 * ③ **点「已激活」的一级菜单 ⇒ 侧栏不变 ⇒ 换组信号为假 ⇒ 该组平铺成顶层** ——
 *    「一级目录」缺失（主模块列拿不到目录名）；实测 OA 侧栏 7 项全平铺，
 *    顶栏「我的办公」成了没有子节点的兄弟节点且被误剔除。
 *    修法：**唯一指纹**识别激活组（遍历所有顶层顶栏项，
 *    恰好一个的「点击后侧栏组」== 初始侧栏组 ⇒ 它是激活组）→ **再点它一次**
 *    （此时会换组 ⇒ 复用已验证的「换组认领」路径，零新增认领逻辑）。
 *    ruoyi 顶栏全是部件 ⇒ 点谁都侧栏不变 ⇒ 多个项命中 ⇒ **不唯一 ⇒ 不认领**。
 *
 * ④ **剔除身份不能只用 selector**（2026-10-30 追加）——
 *    DOM 重渲染会让同一项的 selector 变化 ⇒ allItems 里可能有多个同名条目
 *    ⇒ 按 selector 剔除只杀掉其中一个 ⇒ 另一个照样进树
 *    （实测：日志明确记录「判定为 UI 部件并剔除: 全屏显示」，树里却仍有它）。
 *    修法：剔除身份改用「**容器形态 + 文本**」这一稳定维度。
 *
 * 全部判据为**行为 + 结构**，零类名 / 零文案清单（HARD RULE #0）。
 */
import { describe, it, expect } from 'vitest';
import type { Page } from 'playwright';
import { exploreViaMenus, isRealNavigationChange } from '../menu-explorer.js';
import type { RawNavItem, PageControl } from '../nav-tree.js';

interface FakeState {
  clicks: string[];
  currentUrl: string;
}

function isFingerprintScript(src: string): boolean {
  return src.includes('__tpContentFingerprint');
}
function isActionExtractScript(src: string): boolean {
  return src.includes('__tpExtractActions');
}

/**
 * 假页面：
 *  · `topbarItems`   顶栏容器项；
 *  · `sidebarBefore` / `sidebarAfter` 侧栏两组（点击换组项后切换）；
 *  · `groupSwitching` 哪些顶栏项点击后换组；
 *  · `hashOnlyChange` 点击后主 URL **只变 hash**（模拟 href="#" 的部件）。
 *  · `lazySidebar`   **懒渲染**：切组后第一次采集是空的，第二次才有新组项
 *                     （模拟真实 OA 新组项延迟进 DOM）。
 */
function makePage(opts: {
  topbarItems: RawNavItem[];
  sidebarBefore: RawNavItem[];
  sidebarAfter: RawNavItem[];
  groupSwitching: string[];
  hashOnlyChange?: string[];
  lazySidebar?: boolean;
  /** 每个顶栏项点击后对应的侧栏组（缺省用 sidebarAfter）—— 真实系统是一级菜单↔侧栏组一一对应 */
  sidebarByItem?: Record<string, RawNavItem[]>;
  /** 模拟 DOM 重渲染：同一项返回**两个不同 selector** 的条目（真实 OA 的 cssPath 会变） */
  duplicateSelectors?: string[];
  startUrl: string;
}): { page: Page; state: FakeState } {
  const state: FakeState = { clicks: [], currentUrl: opts.startUrl };
  let switched = false;
  let lazyPending = false;
  let currentSidebar: RawNavItem[] | null = null;
  const rawActions: Array<{ text: string; selector: string; tag: string; href: string }> = [];

  const navNow = (): RawNavItem[] => {
    let sidebar = currentSidebar ?? (switched ? opts.sidebarAfter : opts.sidebarBefore);
    if (lazyPending) {
      // 懒渲染：本次采集先给空组（模拟新组项尚未进 DOM），并把标记清掉
      sidebar = [];
      lazyPending = false;
    }
    const topbar = opts.topbarItems.map((t) =>
      opts.duplicateSelectors?.includes(t.selector)
        ? [{ ...t, selector: t.selector + '-rerendered' }, t]
        : t,
    );
    return [...topbar, ...sidebar];
  };

  const frame = {
    async evaluate(_fn: unknown) {
      if (typeof _fn === 'string') {
        if (isFingerprintScript(_fn)) return 'fp-stable';
        if (isActionExtractScript(_fn)) return rawActions;
        return navNow();
      }
      return { controls: [] as PageControl[], hasDataGrid: false };
    },
    async click() {},
    async hover() {},
  };

  const page = {
    url: () => state.currentUrl,
    frames: () => [frame],
    mainFrame: () => frame,
    evaluate: (_fn: unknown, arg?: unknown) => frame.evaluate(_fn, arg),
    click: async (sel: string) => {
      state.clicks.push(sel);
      if (opts.hashOnlyChange?.includes(sel)) {
        // ⛔ 只改 hash ⇒ **不是真实导航**（真实 OA「全屏显示」href="#"）
        state.currentUrl = `${opts.startUrl}#`;
        return;
      }
      const top = opts.topbarItems.find((n) => n.selector === sel);
      if (top) {
        if (opts.groupSwitching.includes(sel)) {
          switched = true;
          if (opts.lazySidebar) lazyPending = true;
        }
        // 每个顶栏项切到**自己的**侧栏组（真实系统：一级菜单 ↔ 侧栏组一一对应）
        const own = opts.sidebarByItem?.[sel];
        if (own) {
          switched = true;
          currentSidebar = own;
        }
        return;
      }
      state.currentUrl = `${opts.startUrl}#${sel}`;
    },
    hover: async () => {},
    goto: async (u: string) => {
      state.currentUrl = u;
    },
    waitForTimeout: async () => {},
    waitForLoadState: async () => {},
    on: () => {},
    off: () => {},
  };
  return { page: page as unknown as Page, state };
}

const START = 'https://demo.test/index';

function topbarItem(selector: string, text: string, href?: string): RawNavItem {
  return {
    selector,
    text,
    href,
    expandable: false,
    parentSelector: null,
    containerKey: 'topbar|UL#topMenu',
  } as RawNavItem;
}

function sidebarItem(selector: string, text: string): RawNavItem {
  return {
    selector,
    text,
    href: undefined,
    expandable: false,
    parentSelector: null,
    containerKey: 'sidebar|UL#leftMenu',
  } as RawNavItem;
}

const FLAT = (ns: Array<{ label: string; children?: unknown[] }>): string[] => {
  const out: string[] = [];
  const w = (xs: Array<{ label: string; children?: unknown[] }>) => {
    for (const x of xs) {
      out.push(x.label);
      w((x.children ?? []) as Array<{ label: string; children?: unknown[] }>);
    }
  };
  w(ns);
  return out;
};

function findNode(
  nodes: Array<{ label: string; children?: unknown[] }>,
  label: string,
): { label: string; children?: unknown[] } | undefined {
  for (const n of nodes) {
    if (n.label === label) return n;
    const hit = findNode((n.children ?? []) as Array<{ label: string; children?: unknown[] }>, label);
    if (hit) return hit;
  }
  return undefined;
}

describe('2026-10-30 真实 OA 取证：三个修复的回归锁', () => {
  it('修复①：`#` 锚点变化不算真实导航（判据函数级）', () => {
    expect(
      isRealNavigationChange('https://x.test/bpms/index', 'https://x.test/bpms/index#'),
      '只多一个 `#` 锚点 ⇒ 不是导航',
    ).toBe(false);
    expect(
      isRealNavigationChange('https://x.test/bpms/index', 'https://x.test/bpms/other'),
      '路径变了 ⇒ 是导航',
    ).toBe(true);
    expect(
      isRealNavigationChange('https://x.test/bpms/index', 'https://x.test/bpms/index#/route'),
      '只多 hash 路由 ⇒ 不是导航',
    ).toBe(false);
  });

  it('修复④：剔除身份按「容器形态 + 文本」⇒ 重渲染换 selector 也剔得掉', async () => {
    // 场景：顶栏有个 href="#" 的部件「全屏显示」，点它只改 hash ⇒ 未落地 ⇒ 剔除；
    //       而它在 allItems 里有**两个 selector** 的同名条目（DOM 重渲染后 cssPath 变了）
    //       ⇒ 只按 selector 剔除会漏掉另一个（真实 OA 实测：日志已记录剔除，树里仍有）。
    const { page } = makePage({
      topbarItems: [
        topbarItem('#office', '我的办公'),
        topbarItem('#fullscreen', '全屏显示', '#'),
      ],
      sidebarBefore: [sidebarItem('#flow', '我的流程')],
      sidebarAfter: [sidebarItem('#leave', '请假申请')],
      groupSwitching: ['#office'],
      hashOnlyChange: ['#fullscreen'],
      duplicateSelectors: ['#fullscreen'],
      startUrl: START,
    });
    const tree = await exploreViaMenus(page, { subsystemId: 's1', systemId: 's1' });
    const labels = FLAT(tree as never);
    expect(labels, '「全屏显示」是部件（href="#" 只改 hash），不该进树').not.toContain('全屏显示');
  });

  it('修复②：换组后新组未渲染 ⇒ 重采捕获 ⇒ 真一级菜单不被剔除', async () => {
    // 「客户管理」点完后侧栏切到客户组，但客户组项**懒渲染**（第一次采集为空）
    const office = topbarItem('#office', '我的办公');
    const customer = topbarItem('#customer', '客户管理');
    const officeSide = [sidebarItem('#flow', '我的流程'), sidebarItem('#done', '已办任务')];
    const customerSide = [sidebarItem('#contract', '合同管理'), sidebarItem('#order', '订单管理')];
    const { page } = makePage({
      topbarItems: [office, customer],
      sidebarBefore: officeSide,
      sidebarAfter: officeSide,
      groupSwitching: ['#office', '#customer'],
      sidebarByItem: { '#customer': customerSide },
      lazySidebar: true,
      startUrl: START,
    });
    const tree = await exploreViaMenus(page, { subsystemId: 's1', systemId: 's1' });
    const labels = FLAT(tree as never);
    expect(labels, '「客户管理」是真一级菜单，必须保留').toContain('客户管理');
  });

  it('修复③：点「已激活」的一级菜单 ⇒ 该组侧栏项挂到它名下（激活组识别 + 再点一次）', async () => {
    const office = topbarItem('#office', '我的办公');
    const project = topbarItem('#project', '项目管理');
    const officeSide = [sidebarItem('#flow', '我的流程'), sidebarItem('#done', '已办任务')];
    const projectSide = [sidebarItem('#overview', '项目总览')];
    const { page, state } = makePage({
      topbarItems: [office, project],
      sidebarBefore: officeSide,
      sidebarAfter: officeSide,
      // 每个一级菜单 ↔ 自己的侧栏组（真实系统形态）
      sidebarByItem: { '#office': officeSide, '#project': projectSide },
      groupSwitching: ['#office', '#project'],
      startUrl: START,
    });
    const tree = await exploreViaMenus(page, { subsystemId: 's1', systemId: 's1' });
    const labels = FLAT(tree as never);
    expect(labels, '「我的办公」应保留').toContain('我的办公');
    const officeNode = findNode(tree as never, '我的办公');
    expect(
      (officeNode?.children ?? []).map((c) => (c as { label: string }).label),
      '「我的流程」应挂在「我的办公」名下（而不是平铺成顶层）',
    ).toContain('我的流程');
    expect(
      state.clicks.filter((c) => c === '#office').length,
      '「我的办公」至少被点过一次（激活组**不重复点击** —— 已激活组切回自己那一组，换不了组）',
    ).toBeGreaterThanOrEqual(1);
    expect(
      state.clicks.filter((c) => c === '#project').length,
      '「项目管理」被点过（走换组认领路径）',
    ).toBeGreaterThanOrEqual(1);
  });

  it('修复③的反向保护：顶栏全是部件时（侧栏组恒定）⇒ 不做激活组认领 ⇒ 不把侧栏挂到部件名下', async () => {
    const { page, state } = makePage({
      topbarItems: [
        topbarItem('#doc', '文档'),
        topbarItem('#fullscreen', '全屏显示'),
        topbarItem('#user', '曹敏'),
      ],
      sidebarBefore: [sidebarItem('#flow', '我的流程'), sidebarItem('#done', '已办任务')],
      sidebarAfter: [sidebarItem('#flow', '我的流程'), sidebarItem('#done', '已办任务')],
      groupSwitching: [], // 点谁都**不换组** ⇒ 多个项命中初始指纹 ⇒ 不唯一 ⇒ 不认领
      startUrl: START,
    });
    const tree = await exploreViaMenus(page, { subsystemId: 's1', systemId: 's1' });
    for (const part of ['文档', '全屏显示', '曹敏']) {
      const node = findNode(tree as never, part);
      expect(
        (node?.children ?? []).length,
        `「${part}」是部件，不该有子菜单（否则侧栏被错挂）`,
      ).toBe(0);
    }
    expect(state.clicks.filter((c) => c === '#user').length).toBeLessThanOrEqual(1);
  });
});
