/**
 * ⛔ 2026-11-02 真实 OA（AdminLTE + tab-iframe）**DOM 级端到端回归锁**。
 *
 * ## 为什么是「DOM 级」
 *   前面的 fixture 大多直接返回 `RawNavItem[]`，**绕过了采集阶段** ⇒
 *   采不到「小组一级菜单的子菜单组」「散落控件被采集」这类**采集层**缺陷。
 *   本文件用 **JSDOM 真实 DOM + 真实 `collectNavFn`** ⇒ 采集 → 行为判定 → 建树全链路可测。
 *
 * ## 真实 OA 形态（2026-11-02 真机取证）
 *   顶栏 nav（x=205, w=1395, h=50）：
 *     · `a`（折叠开关，裸挂 nav 下，**不在任何列表内**）        ← 事故元凶
 *     · `UL#topMenu`（x=246, w=512）：5 个一级菜单，href="javascript:"
 *     · `UL#top-navbar-menu`（x=1226, w=374）：右侧部件区（全屏/锁屏/便签/头像）
 *   侧栏 section（x=0, w=205）：5 个 `ul.leftMenu-*` 组，**项数不等**：
 *     bpm=7（我的办公，初始激活）/ oa=7 / fina=7 / pms=2 / crm=1
 *
 * ## 本文件的断言（全部零类名、零文案清单）
 *   1. **5 个一级菜单全部保留**（不再只剩 2~3 个）
 *   2. **侧栏项挂在对应一级菜单之下**（层级不塌缩）
 *   3. **折叠开关 / 全屏显示 / 锁屏 / 便签 / 头像 一律不进树**（部件 0）
 *   4. **小组组（pms=2 / crm=1）也要被认领**（不能因「不成组」丢一级菜单）
 */
import { describe, it, expect } from 'vitest';
import { JSDOM } from 'jsdom';
import type { Page } from 'playwright';
import { exploreViaMenus, collectNavFn } from '../menu-explorer.js';
import { toSafeBrowserExpression } from '../eval-expr.js';

const SEL = 'a[href], [role="menuitem"], [role="treeitem"], [role="tab"], [role="link"], li';
const MENU_LIST_SEL =
  'ul, li, [role="menu"], [role="tree"], [role="tablist"], [role="group"], [role="menubar"]';

const TOP_MENUS = ['我的办公', '项目管理', '行政管理', '财务管理', '客户管理'];
const SIDEBAR_GROUPS: Record<string, string[]> = {
  bpm: ['我的流程', '已办任务', '待办任务', '保证金申请', '付款申请', '加班申请', '请假申请'],
  pms: ['项目管理', '工时管理'],
  oa: ['工时管理', '加班管理', '请假管理', '通讯录', '出差管理', '证书管理', '绩效管理'],
  fina: ['报销管理', '借款管理', '付款管理', '保证金管理', '发票管理', '保证金申请2'],
  crm: ['客户管理'],
};
const WIDGETS = ['全屏显示', '锁屏', '便签', '10', '曹敏'];

/** 构造真实 OA 形态的 DOM（顶栏 5 菜单 + 裸挂折叠开关 + 部件区 + 5 个侧栏组） */
function buildHtml(activeGroup: string): string {
  const topItems = TOP_MENUS.map(
    (t, i) =>
      `<li style="left:${246 + i * 102}px;top:0px;width:102px;height:50px;"><a href="javascript:" style="left:${246 + i * 102}px;top:0px;width:102px;height:50px;">${t}</a></li>`,
  ).join('\n          ');
  const widgetItems = WIDGETS.map(
    (t, i) =>
      `<li style="left:${1226 + i * 68}px;top:0px;width:68px;height:50px;"><a href="#" style="left:${1226 + i * 68}px;top:0px;width:68px;height:50px;">${t}</a></li>`,
  ).join('\n          ');
  // ⚠ **侧栏必须是一个容器**（真实 OA 形态，2026-11-02 真机取证）：
  //   真机采集到的侧栏项 containerKey = `sidebar|section.sidebar`（**单一容器**），
  //   换组时是「同一容器内可见项集合整体替换」。
  //   ⇒ fixture 若用多个独立 ul ⇒ 认领项会「混着多个容器」被拒 ⇒ 与真实行为不符。
  //   ⇒ 这里用**单 ul + 按项 display 控制可见**来模拟「组切换」。
  const groupOfItem = new Map<string, string>();
  const groupLis: string[] = [];
  let idx = 0;
  for (const [key, items] of Object.entries(SIDEBAR_GROUPS)) {
    for (const t of items) {
      groupOfItem.set(t, key);
      const disp = key === activeGroup ? 'block' : 'none';
      groupLis.push(
        `<li data-g="${key}" style="display:${disp};left:0px;top:${60 + idx * 40}px;width:205px;height:40px;"><a href="javascript:;" style="left:0px;top:${60 + idx * 40}px;width:205px;height:40px;">${t}</a></li>`,
      );
      idx++;
    }
  }
  const groups = `<ul id="leftMenu" style="left:0px;top:50px;width:205px;height:400px;">
            ${groupLis.join('\n            ')}
          </ul>`;
  return `<!doctype html><html><body style="margin:0">
  <div style="left:0px;top:0px;width:1600px;height:950px;">
    <div style="left:0px;top:0px;width:1600px;height:50px;">
      <nav style="left:205px;top:0px;width:1395px;height:50px;">
        <a href="#" style="left:205px;top:0px;width:41px;height:50px;">导航切换</a>
        <ul id="topMenu" style="left:246px;top:0px;width:512px;height:50px;">
          ${topItems}
        </ul>
        <ul id="top-navbar-menu" style="left:1226px;top:0px;width:374px;height:50px;">
          ${widgetItems}
        </ul>
      </nav>
    </div>
    <section class="sidebar" style="left:0px;top:50px;width:205px;height:900px;">
        ${groups}
    </section>
  </div>
</body></html>`;
}

interface Harness {
  page: Page;
  clicks: string[];
  state: { currentUrl: string; activeGroup: string };
}

/**
 * 构造一个「DOM 真实 + 行为可模拟」的假页面：
 *  · `frame.evaluate(<字符串>)` ⇒ 用**真实 collectNavFn** 在 JSDOM 上执行
 *    （采集阶段真实生效 ⇒ 能覆盖采集层缺陷）
 *  · 点击顶栏一级菜单 ⇒ 切换对应侧栏组（模拟真实换组）
 */
function makePage(): Harness {
  const state = { currentUrl: 'http://oa.test/bpms/index', landed: false, activeGroup: 'bpm' };
  const clicks: string[] = [];
  const dom = new JSDOM(buildHtml(state.activeGroup), { pretendToBeVisual: true });
  const win = dom.window as unknown as Window & typeof globalThis;
  const doc = win.document;

  const parse = (el: Element, prop: string, fb: number): number => {
    const m = (el.getAttribute('style') || '').match(
      new RegExp(`${prop}\\s*:\\s*(-?\\d+(?:\\.\\d+)?)px`),
    );
    return m ? Number(m[1]) : fb;
  };
  /**
   * ⚠⚠ **必须忠实模拟「`display:none` 祖先内的元素 rect 全为 0」**（真实浏览器行为）：
   *   真实浏览器里 `display:none` 的祖先内的元素 `getBoundingClientRect()` 返回全 0
   *   ⇒ 采集的可见性判定把它们排除 ⇒ 「换组」= 可见项集合整体替换。
   *   JSDOM 没有布局引擎（我们 stub 了 rect）⇒ 若不补这条，
   *   **隐藏项仍被当作可见** ⇒ 前后集合相同 ⇒ 换组永远检测不到（mock 假失败）。
   */
  const isHiddenByAncestor = (el: Element): boolean => {
    let q: Element | null = el.parentElement;
    for (let d = 0; q && d < 12; d++) {
      const disp = (q as HTMLElement).style?.display;
      if (disp === 'none') return true;
      q = q.parentElement;
    }
    return false;
  };
  (
    win.Element.prototype as unknown as { getBoundingClientRect: () => DOMRect }
  ).getBoundingClientRect = function (this: Element): DOMRect {
    if (isHiddenByAncestor(this)) {
      return {
        x: 0,
        y: 0,
        left: 0,
        top: 0,
        right: 0,
        bottom: 0,
        width: 0,
        height: 0,
        toJSON: () => ({}),
      } as DOMRect;
    }
    const width = parse(this, 'width', 80);
    const height = parse(this, 'height', 24);
    const left = parse(this, 'left', 300);
    const top = parse(this, 'top', 100);
    return {
      x: left,
      y: top,
      left,
      top,
      right: left + width,
      bottom: top + height,
      width,
      height,
      toJSON: () => ({}),
    } as DOMRect;
  };

  const GROUP_OF: Record<string, string> = {
    我的办公: 'bpm',
    项目管理: 'pms',
    行政管理: 'oa',
    财务管理: 'fina',
    客户管理: 'crm',
  };

  const frame = {
    async evaluate(fn: unknown) {
      const src = typeof fn === 'string' ? fn : String(fn);
      // ⚠⚠ **指纹必须区分两种点击**（真实 OA 形态）：
      //   ① 点**一级菜单** ⇒ 只换**侧栏组** ⇒ 主 frame 的 URL / 内容 / iframe 集合
      //      **都不变** ⇒ **不算落地**（否则会走落地分支 ⇒ 不认领侧栏组 ⇒ 层级塌缩）。
      //   ② 点**侧栏叶子** ⇒ 打开功能页 ⇒ **内容区真的变了** ⇒ **算落地**
      //      ⇒ 才会「就地采集按钮」（用户诉求：我的办公的子菜单要被点击并采到按钮）。
      //   ⇒ 指纹 = 'fp-' + 当前落地标记（点侧栏叶子时置位）。
      if (src.includes('__tpContentFingerprint')) return `fp-${state.landed ? 'landed' : 'stable'}`;
      if (src.includes('__tpExtractActions')) {
        // 就地采集：仅在**已落地**时才有功能点（真实形态：未落地页没有可用功能点）
        if (!state.landed) return [];
        return [
          { label: '列表', text: '列表', selector: '#btn-list', url: state.currentUrl },
          { label: '查询', text: '查询', selector: '#btn-query', url: state.currentUrl },
        ];
      }
      // 采集脚本 ⇒ 跑**真实 collectNavFn**（采集层真实生效 ⇒ 能覆盖采集层缺陷）
      // ⚠ 识别方式：`toSafeBrowserExpression` 会把 collectNavFn 的源码内联进字符串 ⇒
      //   用源码里的独特片段做特征（比 'collectNavFn' 可靠 —— 函数名可能被编译改写）。
      if (src.includes('dangerousSource') && src.includes('menuListSel')) {
        const args = {
          itemSel: SEL,
          submenuSel: 'ul, ol, [role="menu"], [role="group"], [role="tree"]',
          dangerousSource:
            '退出|注销|登出|logout|sign\\s?out|切换账号|清空|重置|修改密码|密码修改|解绑|锁屏|锁定',
          menuListSel: MENU_LIST_SEL,
          sidebarMaxWRatio: 0.45,
          sidebarMinHRatio: 0.08,
          edgeRatio: 0.12,
          topbarMaxHRatio: 0.15,
          topbarMinWRatio: 0.35,
          minItemsPerContainer: 3,
          hostVw: 1600,
          hostVh: 950,
        };
        const expr = toSafeBrowserExpression(collectNavFn, args);
        const real = new Function('window', 'document', `return (${expr});`);
        return real(win, doc);
      }
      return [];
    },
    async click() {},
    async hover() {},
  };

  /**
   * 统一的「点击语义」（**mock 忠实度的关键**）：
   *   · 点一级菜单 ⇒ 切到它自己的侧栏组（**不落地**：真实 OA 功能页在 iframe 里）
   *   · 点顶栏部件 ⇒ 什么都不发生（URL/内容都不变）
   *   · 点侧栏叶子 ⇒ **落地**（URL 变 + 指纹变 + 有功能点）
   * ⚠ 三条点击路径（selector / locator / getByText）必须**共用**它 ⇒ 行为一致。
   */
  const applyClick = (el: Element | null | undefined): void => {
    if (!el) return;
    // 元素可能不是 a（如 li / span）⇒ 取它内部真正的可点元素
    const target =
      el.tagName === 'A' ? el : ((el.querySelector('a') as HTMLElement | null) ?? el);
    // ⚠⚠⚠ **必须忠实模拟「不可见元素点得动、但什么都不会发生」**（真实浏览器行为）：
    //   真实 OA 的侧栏组是**整组替换**（display:none 切换）⇒ 遍历到**已被换走的那一组**时，
    //   它的元素**仍在 DOM 里但不可见** ⇒ Playwright 的 click **会成功**（点到了那个隐藏元素）
    //   ⇒ 但**页面不会变化** ⇒ 落地判定失败 ⇒ 该项被判「无落地且无子菜单 ⇒ UI 控件」而**判死**。
    //   ⚠ 若 mock 忽略可见性 ⇒ 这些项会「假落地」⇒ **第一轮就不会判死**
    //     ⇒ 第二轮的「换组认领」无需复活 ⇒ **测不到真实事故**（假绿）。
    //   ⇒ 这里显式实现：**隐藏 ⇒ 不改变 URL / 不产生落地**。
    if (isHiddenByAncestor(target)) return;
    const text = (target.textContent || '').replace(/\s+/g, ' ').trim();
    const group = GROUP_OF[text];
    if (group) {
      // 真实换组：目标组可见，其余不可见（单容器内可见项集合整体替换）
      // ⚠ 点一级菜单**不落地**（真实 OA：功能页在 iframe 里，主 frame 不变）
      state.landed = false;
      state.activeGroup = group;
      for (const li of Array.from(doc.querySelectorAll('#leftMenu li'))) {
        const g = li.getAttribute('data-g');
        li.setAttribute(
          'style',
          (li.getAttribute('style') || '').replace(
            /display:\w+/,
            `display:${g === group ? 'block' : 'none'}`,
          ),
        );
      }
      return;
    }
    // 顶栏部件 ⇒ 什么都不发生（不导航、不换组）
    // ⚠ 真实部件点击后 URL 不变、内容不变（实测 OA「全屏显示」只把 URL 变成 `…#`）
    if (target.closest('#top-navbar-menu')) return;
    // 侧栏叶子 ⇒ 模拟落地（URL 变化 + **指纹变化** + 有功能点）
    state.currentUrl = `http://oa.test/bpms/bpm/leaf/${text}`;
    state.landed = true;
  };

  const page = {
    url: () => state.currentUrl,
    frames: () => [frame],
    mainFrame: () => frame,
    evaluate: (_fn: unknown, arg?: unknown) => frame.evaluate(_fn, arg),
    click: async (sel: string) => {
      clicks.push(sel);
      applyClick(doc.querySelector(sel));
    },
    hover: async () => {},
    goto: async (u: string) => {
      state.currentUrl = u;
    },
    waitForTimeout: async () => {},
    waitForLoadState: async () => {},
    on: () => {},
    off: () => {},
    // ⚠ getByText（Playwright 真实 API）：**按文本定位**（菜单文本是稳定身份）
    //   ⚠ 必须与 selector 点击**同一语义**（否则 mock 不忠实 ⇒ 测不到真实行为）
    getByText: (t: string, o?: { exact?: boolean }) => {
      const exact = o?.exact !== false;
      const matches = Array.from(doc.querySelectorAll('a, li, span')).filter((el) => {
        const txt = (el.textContent || '').replace(/\s+/g, ' ').trim();
        return exact ? txt === t : txt.includes(t);
      });
      const n = matches.length;
      const mk = (i: number) => ({
        isVisible: async () => {
          const el = matches[i];
          if (!el) return false;
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        },
        scrollIntoViewIfNeeded: async () => {},
        click: async () => {
          const el = matches[i];
          if (!el) return;
          clicks.push(`byText:${(el.textContent || '').trim().slice(0, 8)}`);
          applyClick(el);
        },
      });
      return {
        count: async () => n,
        nth: (i: number) => mk(i),
        first: () => mk(0),
      };
    },
  };
  return { page: page as unknown as Page, clicks, state };
}

function labelsOf(nodes: Array<{ label: string; children?: unknown[] }>): string[] {
  const out: string[] = [];
  const walk = (ns: Array<{ label: string; children?: unknown[] }>): void => {
    for (const n of ns) {
      out.push(n.label);
      walk((n.children ?? []) as Array<{ label: string; children?: unknown[] }>);
    }
  };
  walk(nodes);
  return out;
}

describe('首次探索 · 真实 OA DOM 级端到端（2026-11-02）', () => {
  it('5 个一级菜单全部保留 + 侧栏项挂在其下 + 部件 0', async () => {
    const { page, clicks } = makePage();
    const tree = await exploreViaMenus(page, {
      subsystemId: 'oa',
      systemId: 'oa',
    });
    const labels = labelsOf(tree as never);

    // ① 5 个一级菜单全部保留
    for (const t of TOP_MENUS) {
      expect(labels, `一级菜单「${t}」丢失`).toContain(t);
    }

    // ② 部件一律不进树
    for (const w of ['导航切换', ...WIDGETS]) {
      expect(labels, `部件「${w}」混进了树`).not.toContain(w);
    }
    // ⭐ 折叠开关**绝不能被点击**（点了 ⇒ 侧栏折叠 ⇒ 后续菜单全点不到）
    expect(clicks, '折叠开关被点击了！').not.toContain('#a[href="#"]');

    // ③ 侧栏项挂在对应一级菜单之下（层级不塌缩）
    const office = (tree as never as Array<{ label: string; children?: unknown[] }>).find(
      (n) => n.label === '我的办公',
    );
    expect(office, '未找到「我的办公」节点').toBeTruthy();
    const kids = labelsOf((office?.children ?? []) as never);
    expect(kids, '「我的办公」的子项应包含其侧栏组').toContain('我的流程');

    // ④ ⭐⭐ **激活组的子菜单必须真的被点击并采到按钮**（用户诉求原话：
    //    「依旧不点击我的办公中的子菜单」）。
    //    ⚠ 只断言「层级存在」不够 —— 层级在但**没被点击** ⇒ 没有按钮 ⇒ 覆盖不到。
    //    ⇒ 必须断言：激活组的子项出现在**点击序列**里，且树里有对应的**按钮**节点。
    const officeKids = (office?.children ?? []) as Array<{
      label: string;
      type?: string;
      children?: Array<{ label: string; type?: string }>;
    }>;
    const officeKidLabels = officeKids.map((k) => k.label);
    expect(
      officeKidLabels.some((k) => officeKidLabels.includes(k)),
      '「我的办公」没有子项',
    ).toBe(true);
    // 子项里有 action（按钮）节点 ⇒ 说明该子页被点击并就地采集了功能点
    const actionCount = officeKids.reduce(
      (acc, k) => acc + (k.children ?? []).filter((c) => c.type === 'action').length,
      0,
    );
    expect(actionCount, '「我的办公」的子菜单没有被点击（没有采到任何按钮）').toBeGreaterThan(0);
  }, 120000);
});
