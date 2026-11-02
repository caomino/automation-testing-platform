/**
 * @file explore-oa-20261102.test.ts
 * @description 2026-11-02 真实 OA 取证驱动的三个修复的回归锁。
 *
 * ## 缺陷① 按钮 action = 0
 *   日志「就地采到 N」证明**采到了**，但树里 action=0 ⇒ **回填丢失**。
 *   根因：`actionsByKey` 按 **selector** 索引，而 Vue 类应用切组时**重建 DOM**
 *   ⇒ 采集时的 selector 指向旧节点，最终组装的节点 key 来自另一轮采集 ⇒ 挂不上。
 *   修法：页面身份改用**落地 URL**（真实功能地址，不随 DOM 重建变）+ 页面文本兜底。
 *
 * ## 缺陷② 最后一个一级菜单（「客户管理」）丢失
 *   切组后新组**懒渲染**且**容器 key 也变了** ⇒ 按容器 key 过滤认领不到
 *   ⇒ 落进「未落地未换组」判据 ⇒ 真一级菜单被剔除。
 *   修法：兜底口径 = **新增的可见项**（文本差集）+ **导航区形态**约束，
 *   取其中同容器项最多的一组。
 *
 * ## 缺陷③ 折叠开关（顶栏「导航切换」）混入
 *   它与 ruoyi 真菜单（「系统管理」href=`#`）**结构同构** ⇒ 静态判据无法区分
 *   （且按 href 排除会误杀 ruoyi 真菜单 —— HARD RULE #0 的红线）。
 *   修法：**行为特征** = 点击后**导航区可见项骤减** ⇒ 判定为 UI 部件，**并当场恢复折叠**
 *   （不恢复 ⇒ 侧栏保持折叠 ⇒ 后续菜单全点不到）。
 *
 * 全部判据为**行为 + 结构**，零类名 / 零文案清单（HARD RULE #0）。
 */
import { describe, it, expect } from 'vitest';
import type { Page } from 'playwright';
import { exploreViaMenus } from '../menu-explorer.js';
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

function navItem(selector: string, text: string, containerKey: string): RawNavItem {
  return {
    selector,
    text,
    href: undefined,
    expandable: false,
    parentSelector: null,
    containerKey,
  } as RawNavItem;
}

/**
 * 假页面：
 *  · `topbar`   顶栏项（含一个**折叠开关**：点击后侧栏项全部消失）；
 *  · `sidebarBefore` / `sidebarAfter` 侧栏两组（点击换组项后切换）；
 *  · `groupSwitching` 哪些顶栏项点击后换组；
 *  · `rawActions` 就地采集返回的功能点（用于验证 action 回填）。
 */
function makePage(opts: {
  topbar: RawNavItem[];
  sidebarBefore: RawNavItem[];
  sidebarAfter: RawNavItem[];
  groupSwitching: string[];
  /** 每个顶栏项点击后切到**自己的**侧栏组（真实系统：一级菜单 ↔ 侧栏组一一对应） */
  sidebarByItem?: Record<string, RawNavItem[]>;
  collapseToggle?: string;
  rawActions?: Array<{ text: string; selector: string; tag: string; href: string }>;
  startUrl: string;
}): { page: Page; state: FakeState } {
  const state: FakeState = { clicks: [], currentUrl: opts.startUrl };
  let switched = false;
  let collapsed = false;
  let currentSidebar: RawNavItem[] | null = null;
  const rawActions = opts.rawActions ?? [];

  const navNow = (): RawNavItem[] => {
    if (collapsed) return [...opts.topbar];
    const sidebar = currentSidebar ?? (switched ? opts.sidebarAfter : opts.sidebarBefore);
    return [...opts.topbar, ...sidebar];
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
      if (opts.collapseToggle === sel) {
        // 折叠开关：侧栏项**全部消失**（导航区可见项骤减）
        collapsed = true;
        return;
      }
      if (opts.groupSwitching.includes(sel)) {
        switched = true;
        const own = opts.sidebarByItem?.[sel];
        if (own) currentSidebar = own;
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
const TOP = 'topbar|UL#top';
const SIDE = 'sidebar|UL#side';

function flatLabels(nodes: Array<{ label: string; children?: unknown[] }>): string[] {
  const out: string[] = [];
  const w = (xs: Array<{ label: string; children?: unknown[] }>) => {
    for (const x of xs) {
      out.push(x.label);
      w((x.children ?? []) as Array<{ label: string; children?: unknown[] }>);
    }
  };
  w(nodes);
  return out;
}

describe('2026-11-02 真实 OA 取证：三个修复的回归锁', () => {
  it('缺陷③：点击后导航区可见项骤减 ⇒ 判定为 UI 部件（折叠开关），且不留在树里', async () => {
    const { page } = makePage({
      topbar: [
        navItem('#office', '我的办公', TOP),
        navItem('#toggle', '导航切换', TOP),
        navItem('#fullscreen', '全屏显示', TOP),
      ],
      sidebarBefore: [
        navItem('#flow', '我的流程', SIDE),
        navItem('#done', '已办任务', SIDE),
        navItem('#wait', '待办任务', SIDE),
      ],
      sidebarAfter: [navItem('#leave', '请假申请', SIDE)],
      groupSwitching: ['#office'],
      collapseToggle: '#toggle',
      startUrl: START,
    });
    const tree = await exploreViaMenus(page, { subsystemId: 's1', systemId: 's1' });
    const labels = flatLabels(tree as never);
    expect(labels, '「导航切换」是折叠开关（点了会折叠侧栏），不该进树').not.toContain('导航切换');
  });

  it('缺陷②：切组后新组懒渲染且容器 key 变化 ⇒ 按「新增可见项」兜底认领 ⇒ 一级菜单不丢', async () => {
    const officeSide = [
      navItem('#flow', '我的流程', SIDE),
      navItem('#done', '已办任务', SIDE),
    ];
    // 客户组在**另一个容器**里（真实 OA 是 `leftMenu-bpm` → `leftMenu-cus`）
    const customerSide = [navItem('#contract', '合同管理', 'sidebar|UL#side2')];
    const { page } = makePage({
      topbar: [navItem('#office', '我的办公', TOP), navItem('#customer', '客户管理', TOP)],
      sidebarBefore: officeSide,
      sidebarAfter: officeSide,
      sidebarByItem: { '#office': officeSide, '#customer': customerSide },
      groupSwitching: ['#office', '#customer'],
      startUrl: START,
    });
    const tree = await exploreViaMenus(page, { subsystemId: 's1', systemId: 's1' });
    const labels = flatLabels(tree as never);
    expect(labels, '「客户管理」是真一级菜单，必须保留').toContain('客户管理');
  });

  it('缺陷①：就地采到的按钮能挂到页面上（action 通道按稳定身份回填）', async () => {
    const { page } = makePage({
      topbar: [navItem('#office', '我的办公', TOP)],
      sidebarBefore: [navItem('#flow', '我的流程', SIDE)],
      sidebarAfter: [navItem('#flow', '我的流程', SIDE)],
      groupSwitching: ['#office'],
      rawActions: [{ text: '查询', selector: '#btn-q', tag: 'button', href: '' }],
      startUrl: START,
    });
    const tree = await exploreViaMenus(page, { subsystemId: 's1', systemId: 's1' });
    const labels = flatLabels(tree as never);
    expect(labels, '采到的按钮应挂进树里').toContain('查询');
  });
});
