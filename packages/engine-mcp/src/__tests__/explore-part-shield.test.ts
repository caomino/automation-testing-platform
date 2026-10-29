/**
 * @file explore-part-shield.test.ts
 * @description 第一次探索「非菜单部件屏蔽」的单测（2026-10-29 真实系统取证驱动）。
 *
 * ## 背景（真实事故）
 *  ① **非菜单部件被采集并点击**：OA 顶栏折叠开关（a[href="#"]，文案「导航切换」）、
 *     ruoyi 顶栏折叠开关（a[href="javascript:;"]，title「收起菜单」）被当成**顶层菜单项**采集
 *     ⇒ 树上多出噪声节点；且被真的点了一下（侧栏折叠 → 后续菜单采集受影响）。
 *     根因：`inMenuStructure` 把裸 `nav`（**导航外壳容器**）当成了菜单列表结构。
 *  ② **真一级菜单被误杀**：OA「我的办公」「项目管理」「客户管理」被「顶栏部件」行为判据
 *     误判剔除（真机日志实证）⇒ 真实一级菜单全丢。
 *     根因：判生死看「跨容器认领数 < 2」，而认领依赖「点击前 text 快照」判定新增，
 *     OA 换组后新旧侧栏项 text 重叠 ⇒ 认领数可能只有 0~1 ⇒ 误杀。
 *
 * ## 本文件的断言
 *  - 判据①：菜单候选必须落在**菜单列表结构**（ul/li/role=menu|tree|…）内或有真实导航目标；
 *    裸 nav 外壳里的散落控件（折叠开关/铃铛/锁屏）不是菜单项。
 *  - 判据②：顶栏项点击后**其它导航容器的内容是否换组**决定生死（集合比对），
 *    而不是「认领到几个新项」。
 *
 * 全部判据为**结构 + 行为**，零类名 / 零文案清单（HARD RULE #0）。
 */
import { describe, it, expect } from 'vitest';
import type { Page } from 'playwright';
import { exploreViaMenus } from '../menu-explorer.js';
import type { RawNavItem, PageControl } from '../nav-tree.js';

interface FakeState {
  clicks: string[];
  currentUrl: string;
}

/** 桩的脚本分流（特征串必须互斥，见同目录 menu-explorer.test.ts 的说明） */
function isFingerprintScript(src: string): boolean {
  return src.includes('__tpContentFingerprint');
}
function isActionExtractScript(src: string): boolean {
  return src.includes('__tpExtractActions');
}

/**
 * 顶栏/侧栏形态的假页面：
 *  · `topbarItems`  顶栏容器（containerKey='topbar|…'）里的项；
 *  · `sidebarItems` 侧栏容器（containerKey='sidebar|…'）里的项；
 *  · 点击顶栏项 `switchGroup` 时，侧栏项集合整体换成另一组（模拟一级菜单换组）；
 *  · 点击顶栏项 `widget` 时，**所有容器内容不变**（模拟纯部件：只弹面板/切显示态）。
 */
function makeTopbarPage(opts: {
  topbarItems: RawNavItem[];
  sidebarBefore: RawNavItem[];
  sidebarAfter: RawNavItem[];
  /** 哪些顶栏项点击后会换组（其余视为纯部件，点了什么都不变） */
  groupSwitching: string[];
  /** 点击后顶栏是否发生「同容器重渲染」（兄弟项 selector 变、text 不变） */
  rerenderTopbar?: boolean;
  startUrl: string;
}): { page: Page; state: FakeState } {
  const state: FakeState = { clicks: [], currentUrl: opts.startUrl };
  let switched = false;
  const rawActions: Array<{ text: string; selector: string; tag: string; href: string }> = [];

  const navNow = (): RawNavItem[] => {
    const sidebar = switched ? opts.sidebarAfter : opts.sidebarBefore;
    // 「顶栏重渲染」场景：点击后**同容器**的兄弟项 selector 变了但 text 相同
    // （真实 ruoyi：点顶栏「全屏」→ 顶栏 DOM 重渲染 → 认领到零星同容器项）
    const topbar = opts.topbarItems.map((t) =>
      opts.rerenderTopbar && t.selector.startsWith('#sibling')
        ? { ...t, selector: `${t.selector}-rerendered` }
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
      const top = opts.topbarItems.find((n) => n.selector === sel);
      if (top) {
        // 纯部件点击：URL 不变、任何容器内容都不变 ⇒ 必须被判为 UI 部件剔除
        if (opts.groupSwitching.includes(sel)) switched = true;
        return;
      }
      // 侧栏叶子：正常落地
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

/** 顶栏：一级菜单（真菜单）+ 部件（纯 UI 控件） */
const TOPBAR: RawNavItem[] = [
  {
    selector: '#office',
    text: '我的办公',
    href: undefined,
    expandable: false,
    parentSelector: null,
    containerKey: 'topbar|UL#topMenu',
  } as RawNavItem,
  {
    selector: '#lock',
    text: '锁屏',
    href: undefined,
    expandable: false,
    parentSelector: null,
    containerKey: 'topbar|UL#topMenu',
  } as RawNavItem,
  {
    selector: '#msg',
    text: '消息',
    href: undefined,
    expandable: false,
    parentSelector: null,
    containerKey: 'topbar|UL#topMenu',
  } as RawNavItem,
];

const SIDEBAR_BEFORE: RawNavItem[] = [
  {
    selector: '#flow',
    text: '我的流程',
    href: undefined,
    expandable: false,
    parentSelector: null,
    containerKey: 'sidebar|UL#leftMenu',
  } as RawNavItem,
  {
    selector: '#done',
    text: '已办任务',
    href: undefined,
    expandable: false,
    parentSelector: null,
    containerKey: 'sidebar|UL#leftMenu',
  } as RawNavItem,
];

const SIDEBAR_AFTER: RawNavItem[] = [
  {
    selector: '#leave',
    text: '请假申请',
    href: undefined,
    expandable: false,
    parentSelector: null,
    containerKey: 'sidebar|UL#leftMenu',
  } as RawNavItem,
  {
    selector: '#pay',
    text: '付款申请',
    href: undefined,
    expandable: false,
    parentSelector: null,
    containerKey: 'sidebar|UL#leftMenu',
  } as RawNavItem,
];

describe('第一次探索：非菜单部件（导航切换/消息/锁屏）屏蔽', () => {
  it('顶栏纯部件（点击后各容器内容不变）→ 被剔除，不进树、不算已验证', async () => {
    const { page, state } = makeTopbarPage({
      topbarItems: TOPBAR,
      sidebarBefore: SIDEBAR_BEFORE,
      sidebarAfter: SIDEBAR_AFTER,
      groupSwitching: ['#office'],
      startUrl: START,
    });

    const tree = await exploreViaMenus(page, {
      subsystemId: 'sys1',
      startUrl: START,
    });

    const labels = tree.map((n) => n.label);
    // 部件不得进树
    expect(labels).not.toContain('锁屏');
    expect(labels).not.toContain('消息');
    // 真一级菜单与侧栏功能页必须在树里
    expect(labels).toContain('我的办公');
    expect(labels).toContain('我的流程');
    // 部件确实被点过（行为判定必须发生在点击之后 —— 静态无法区分，靠点击行为收口）
    // ⚠ 「锁屏」属危险词（DANGEROUS_SOURCE 含 锁屏|锁定）⇒ **采集阶段就剔除**，
    //   连点击都不会发生（期望行为：绝不点会话终止类控件）。
    expect(state.clicks).not.toContain('#lock');
    // 「消息」不在危险词表 ⇒ 会被点 → 但必须靠**行为判定**在点后剔除（不进树）
    expect(state.clicks).toContain('#msg');
  });

  it('顶栏一级菜单（点击后侧栏换组）→ 保留，不被误判为 UI 部件', async () => {
    const { page } = makeTopbarPage({
      topbarItems: TOPBAR,
      sidebarBefore: SIDEBAR_BEFORE,
      // ⚠ 关键：换组后的侧栏项与换组前**文本有重叠**（真机 OA 即如此），
      //   旧的「认领数 < 2」阈值会因此认领不到任何新项 → 误杀真一级菜单。
      //   换组信号必须靠「容器集合变化」识别，而非「新增项数量」。
      sidebarAfter: [
        {
          selector: '#flow2',
          text: '我的流程',
          href: undefined,
          expandable: false,
          parentSelector: null,
          containerKey: 'sidebar|UL#leftMenu',
        } as RawNavItem,
        {
          selector: '#leave',
          text: '请假申请',
          href: undefined,
          expandable: false,
          parentSelector: null,
          containerKey: 'sidebar|UL#leftMenu',
        } as RawNavItem,
      ],
      groupSwitching: ['#office'],
      startUrl: START,
    });

    const tree = await exploreViaMenus(page, {
      subsystemId: 'sys1',
      startUrl: START,
    });

    // 收集**全树**标签（换组后的侧栏项在第二层，不能只看顶层）
    const allLabels: string[] = [];
    const walk = (ns: any[]): void => { for (const n of ns) { allLabels.push(n.label); walk(n.children || []); } };
    walk(tree);

    // ⭐ 真一级菜单**不得**被误杀（2026-10-29 真机事故：「我的办公」被误判为 UI 部件）
    expect(allLabels).toContain('我的办公');
    // 换组后的侧栏项应作为其子级被采到（文本与换组前重叠也必须采到）
    expect(allLabels).toContain('请假申请');
    // 且必须挂在「我的办公」之下（父子关系正确）
    const office = tree.find((n) => n.label === '我的办公');
    expect((office?.children || []).map((c: any) => c.label)).toContain('请假申请');
  });

  it('顶栏部件点后仅触发**同容器重渲染**（零星认领）且未落地 → 仍必须剔除', async () => {
    // 真实 ruoyi 取证（2026-10-29）：顶栏「全屏」（#fullScreen）点击后页面不变，
    //   但顶栏 DOM 重渲染导致**认领到零星同容器项** ⇒ 旧逻辑走「causal.length > 0」
    //   分支把它当成「有子菜单的菜单」保留 ⇒ 顶层多出一个「全屏」节点。
    // 正解：未落地 + 没有换组 ⇒ 只是重渲染噪声 ⇒ 剔除。
    const TOPBAR2: RawNavItem[] = [
      {
        selector: '#fullScreen',
        text: '全屏',
        href: undefined,
        expandable: false,
        parentSelector: null,
        containerKey: 'topbar|UL#navbar',
      } as RawNavItem,
      {
        selector: '#sibling',
        text: '兄弟项',
        href: undefined,
        expandable: false,
        parentSelector: null,
        containerKey: 'topbar|UL#navbar',
      } as RawNavItem,
    ];
    const { page } = makeTopbarPage({
      topbarItems: TOPBAR2,
      sidebarBefore: SIDEBAR_BEFORE,
      sidebarAfter: SIDEBAR_BEFORE,
      groupSwitching: [],
      rerenderTopbar: true,
      startUrl: START,
    });

    const tree = await exploreViaMenus(page, {
      subsystemId: 'sys1',
      startUrl: START,
    });
    const allLabels: string[] = [];
    const walk = (ns: any[]): void => { for (const n of ns) { allLabels.push(n.label); walk(n.children || []); } };
    walk(tree);
    expect(allLabels).not.toContain('全屏');
  });
});
