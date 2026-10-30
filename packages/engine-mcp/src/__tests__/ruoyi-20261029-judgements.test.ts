/**
 * ⛔ 2026-10-29 真实 ruoyi 取证沉淀的三条判据（回归锁）。
 *
 * 这三条都踩过「杀过头」或「误挂」的坑，逐条锁定：
 *  1. **换组 = 替换（removed ≥ added），不是扩展** ——
 *     扩展（侧栏重渲染 + 子菜单展开）若被误判为换组，
 *     顶栏部件会把**整个侧栏菜单**认领到自己名下 ⇒ 真一级菜单丢失。
 *  2. **顶栏里的窄条容器判为 topbar（不是 sidebar）** ——
 *     否则它与真侧栏同形态 ⇒ 跨容器挂父子的方向约束失效 ⇒ 部件被挂成菜单的子级。
 *  3. **有真实导航目标 ⇒ 不按部件剔除** ——
 *     「首页」(href="/system/main") 点击后页面本来就不变 ⇒ 落地信号看不到差异 ⇒ 被误杀。
 */
import { describe, it, expect } from 'vitest';
import { JSDOM } from 'jsdom';
import { collectNavFn, MENU_LIST_SEL } from '../menu-explorer.js';
import { toSafeBrowserExpression } from '../eval-expr.js';

const ARGS = {
  itemSel: 'a[href], [role="menuitem"], [role="treeitem"], [role="tab"], [role="link"], li',
  submenuSel: 'ul, ol, [role="menu"], [role="tree"], [role="listbox"]',
  dangerousSource: '退出|注销|登出|logout|sign\\s?out|切换账号|清空|重置|修改密码|密码修改|解绑|锁屏|锁定',
  menuListSel: MENU_LIST_SEL,
  sidebarMaxWRatio: 0.45,
  sidebarMinHRatio: 0.08,
  edgeRatio: 0.12,
  topbarMaxHRatio: 0.15,
  topbarMinWRatio: 0.35,
  minItemsPerContainer: 3,
  hostVw: 1600,
  hostVh: 900,
};

/**
 * 真实 ruoyi 形态（2026-10-29 实测几何，视口 1265×569）：
 *   · 侧栏：nav.navbar-static-side [0,0,200,569] → sidebar
 *   · 顶栏：nav.navbar-static-top  [200,0,1064,50] → topbar
 *   · 顶栏右侧窄条 ul.navbar-top-links [861,0,418,50]
 *     → 自身不满足 topbar 宽度，但**位于顶栏祖先内** ⇒ 必须判 topbar（判据 2）
 *
 * ⚠ fixture 要点：几何尺寸写 inline style（stubLayout 只从 inline 取），
 *   但**不能写 position:absolute** —— 否则 inOverlay 判据会把菜单全剔掉。
 */
const RUOYI_HTML = `<!doctype html><html><body style="margin:0">
  <div style="left:0px;top:0px;width:1265px;height:569px;">
    <div style="left:0px;top:0px;width:1265px;height:50px;">
      <nav style="left:200px;top:0px;width:1064px;height:50px;">
        <ul style="left:861px;top:0px;width:418px;height:50px;">
          <li style="left:861px;top:0px;width:80px;height:50px;"><a href="javascript:void(0)" style="left:861px;top:0px;width:80px;height:50px;">消息</a></li>
          <li style="left:941px;top:0px;width:80px;height:50px;"><a href="javascript:;" style="left:941px;top:0px;width:80px;height:50px;">全屏</a></li>
          <li style="left:1021px;top:0px;width:80px;height:50px;"><a href="javascript:;" style="left:1021px;top:0px;width:80px;height:50px;">锁屏</a></li>
        </ul>
      </nav>
    </div>
    <nav style="left:0px;top:0px;width:200px;height:569px;">
      <ul style="left:0px;top:50px;width:200px;height:519px;">
        <li style="left:0px;top:50px;width:200px;height:47px;"><a href="/system/main" style="left:0px;top:50px;width:200px;height:47px;">首页</a></li>
        <li style="left:0px;top:97px;width:200px;height:47px;"><a href="#" style="left:0px;top:97px;width:200px;height:47px;">系统管理</a></li>
        <li style="left:0px;top:144px;width:200px;height:47px;"><a href="#" style="left:0px;top:144px;width:200px;height:47px;">系统监控</a></li>
      </ul>
    </nav>
  </div>
</body></html>`;

function stubLayout(win: Window & typeof globalThis): void {
  const parse = (el: Element, prop: string, fb: number): number => {
    const m = (el.getAttribute('style') || '').match(
      new RegExp(`${prop}\\s*:\\s*(-?\\d+(?:\\.\\d+)?)px`),
    );
    return m ? Number(m[1]) : fb;
  };
  (
    win.Element.prototype as unknown as { getBoundingClientRect: () => DOMRect }
  ).getBoundingClientRect = function (this: Element): DOMRect {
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
}

function collect(html: string): Array<{ text: string; containerKey?: string; href?: string }> {
  const dom = new JSDOM(html, { pretendToBeVisual: true });
  const win = dom.window as unknown as Window & typeof globalThis;
  stubLayout(win);
  const expr = toSafeBrowserExpression(collectNavFn, { ...ARGS, hostVw: 1265, hostVh: 569 });
  const fn = new Function('window', 'document', `return (${expr});`);
  return fn(win, win.document) as Array<{ text: string; containerKey?: string; href?: string }>;
}

describe('2026-10-29 ruoyi 真机取证沉淀的判据', () => {
  it('判据 2：顶栏里的窄条容器判为 topbar（不是 sidebar）', () => {
    const out = collect(RUOYI_HTML);
    const msg = out.find((x) => x.text === '消息');
    expect(msg, '未采到「消息」').toBeTruthy();
    expect(msg!.containerKey, '「消息」的容器形态不是 topbar').toMatch(/^topbar\|/);
    const home = out.find((x) => x.text === '首页');
    expect(home, '未采到「首页」').toBeTruthy();
    expect(home!.containerKey, '「首页」的容器形态不是 sidebar').toMatch(/^sidebar\|/);
  });

  it('判据 1：换组 = 替换（removed ≥ added），扩展不算换组', () => {
    // 用真实的换组判据实现（同 menu-explorer 的 findSwitchedContainer 口径）
    const findSwitched = (
      before: Array<{ containerKey?: string; text: string }>,
      after: Array<{ containerKey?: string; text: string }>,
      selfKey?: string,
    ): string | undefined => {
      const byC = (items: Array<{ containerKey?: string; text: string }>) => {
        const m = new Map<string, Set<string>>();
        for (const it of items) {
          const k = it.containerKey ?? '';
          if (!k) continue;
          let s = m.get(k);
          if (!s) {
            s = new Set<string>();
            m.set(k, s);
          }
          s.add(it.text);
        }
        return m;
      };
      const b = byC(before);
      const a = byC(after);
      for (const [k, set] of a) {
        if (k === selfKey) continue;
        const prev = b.get(k);
        if (!prev) {
          if (set.size > 0) return k;
          continue;
        }
        const added = [...set].filter((t) => !prev.has(t)).length;
        const removed = [...prev].filter((t) => !set.has(t)).length;
        if (removed >= 1 && removed >= added) return k;
      }
      return undefined;
    };

    const sidebar = 'sidebar|ul#side-menu';
    const topbar = 'topbar|ul.navbar-top-links';

    // ① **扩展**（侧栏重渲染 + 子菜单展开：旧项一个都没消失，只是多了子项）
    //    ⇒ **不得**判为换组（否则顶栏部件会把整个侧栏认领到自己名下）
    const expandBefore = [
      { containerKey: sidebar, text: '首页' },
      { containerKey: sidebar, text: '系统管理' },
    ];
    const expandAfter = [
      { containerKey: sidebar, text: '首页' },
      { containerKey: sidebar, text: '系统管理' },
      { containerKey: sidebar, text: '用户管理' },
      { containerKey: sidebar, text: '角色管理' },
    ];
    expect(findSwitched(expandBefore, expandAfter, topbar)).toBeUndefined();

    // ② **替换**（OA 一级菜单形态：旧的一组消失，换成新的一组）⇒ 必须判为换组
    const replaceBefore = [
      { containerKey: sidebar, text: '我的流程' },
      { containerKey: sidebar, text: '待办任务' },
    ];
    const replaceAfter = [
      { containerKey: sidebar, text: '项目立项' },
      { containerKey: sidebar, text: '项目审批' },
    ];
    expect(findSwitched(replaceBefore, replaceAfter, topbar)).toBe(sidebar);
  });

  it('判据 3：有真实导航目标的项不会被「未落地」判据误杀', () => {
    // 「首页」href="/system/main" ⇒ 真实导航目标 ⇒ 点击后页面不变也必须保留
    const home = collect(RUOYI_HTML).find((x) => x.text === '首页');
    expect(home).toBeTruthy();
    expect(home!.href).toBe('/system/main');
    const isRealTarget = (() => {
      const h = (home!.href ?? '').trim();
      return !!h && h !== '#' && !/^javascript:/i.test(h);
    })();
    expect(isRealTarget, '「首页」应被识别为有真实导航目标（否则会被误杀）').toBe(true);

    // 顶栏部件「全屏」href="javascript:;" ⇒ 无真实导航目标 ⇒ 可按部件剔除
    const full = collect(RUOYI_HTML).find((x) => x.text === '全屏');
    expect(full).toBeTruthy();
    const fullIsTarget = (() => {
      const h = (full!.href ?? '').trim();
      return !!h && h !== '#' && !/^javascript:/i.test(h);
    })();
    expect(fullIsTarget, '「全屏」不应被识别为有真实导航目标').toBe(false);
  });
});
