/**
 * ⛔ 端到端注入测试：`collectNavFn` 经 `toSafeBrowserExpression` 注入浏览器后
 * **必须能跑通并采到菜单项**。
 *
 * 背景（2026-10-29 真实事故）：
 *   `collectNavFn` 体内引用了模块级常量 ⇒ 浏览器端 `ReferenceError`
 *   ⇒ 被内层 `catch { return false; }` 静默吞掉 ⇒ **菜单采集整块失效、零报错**。
 *   而当时的单测只测「逻辑函数在 jsdom 里正确」⇒ **假绿**。
 *
 * 本测试走**生产同款路径**（`toSafeBrowserExpression` → 执行），
 * 并断言结果**非空**、且含预期菜单项。
 *
 * ⚠ **fixture 要点**（踩过的坑）：
 *   · 几何尺寸必须写在 inline style（stubLayout 只从 inline style 取），
 *     但**不能写 `position:absolute`** —— 否则 `inOverlay` 判据
 *     （祖先 position=absolute ⇒ 浮层）会把全部菜单项剔掉（⇒ 采集为空）。
 *   · 容器（nav/ul）必须满足几何判据：顶栏 = 贴顶横条；侧栏 = 贴左竖向窄条。
 */
import { describe, it, expect } from 'vitest';
import { JSDOM } from 'jsdom';
import { collectNavFn } from '../menu-explorer.js';
import { toSafeBrowserExpression } from '../eval-expr.js';

const ARGS = {
  itemSel: 'a[href], [role="menuitem"], [role="treeitem"], [role="tab"], [role="link"], li',
  submenuSel: 'ul, ol, [role="menu"], [role="tree"], [role="listbox"]',
  dangerousSource: '退出|注销|登出|logout|sign\\s?out|切换账号|清空|重置|修改密码|密码修改|解绑|锁屏|锁定',
  menuListSel: 'ul, li, [role="menu"], [role="tree"], [role="tablist"], [role="group"], [role="menubar"]',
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
 * 顶栏（贴顶横条 1600×50，含 ul/li 菜单）+ 侧栏（贴左窄条 210×850，含 ul/li 菜单）。
 * ⚠ 所有元素都**不写 position**（避免被 inOverlay 判据误剔），几何靠 inline 尺寸。
 */
const HTML = `<!doctype html><html><body style="margin:0">
  <nav style="left:0px;top:0px;width:1600px;height:50px;">
    <ul style="left:0px;top:0px;width:1600px;height:50px;">
      <li style="left:0px;top:0px;width:100px;height:50px;"><a href="javascript:" style="left:0px;top:0px;width:100px;height:50px;">顶栏项一</a></li>
      <li style="left:100px;top:0px;width:100px;height:50px;"><a href="javascript:" style="left:100px;top:0px;width:100px;height:50px;">顶栏项二</a></li>
      <li style="left:200px;top:0px;width:100px;height:50px;"><a href="javascript:" style="left:200px;top:0px;width:100px;height:50px;">顶栏项三</a></li>
    </ul>
  </nav>
  <div style="left:0px;top:50px;width:210px;height:850px;">
    <ul style="left:0px;top:50px;width:210px;height:850px;">
      <li style="left:0px;top:50px;width:210px;height:40px;"><a href="/a" style="left:0px;top:50px;width:210px;height:40px;">侧栏甲</a></li>
      <li style="left:0px;top:90px;width:210px;height:40px;"><a href="/b" style="left:0px;top:90px;width:210px;height:40px;">侧栏乙</a></li>
      <li style="left:0px;top:130px;width:210px;height:40px;"><a href="/c" style="left:0px;top:130px;width:210px;height:40px;">侧栏丙</a></li>
      <li style="left:0px;top:170px;width:210px;height:40px;"><a href="/d" style="left:0px;top:170px;width:210px;height:40px;">侧栏丁</a></li>
    </ul>
  </div>
</body></html>`;

/** 给 jsdom 打上几何补丁（尺寸取自 inline style） */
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

/** 走生产同款路径：toSafeBrowserExpression → 执行 */
function collectViaProductionPath(): Array<{ text: string; selector: string; containerKey?: string }> {
  const dom = new JSDOM(HTML, { pretendToBeVisual: true });
  const win = dom.window as unknown as Window & typeof globalThis;
  stubLayout(win);
  const expr = toSafeBrowserExpression(collectNavFn, ARGS);
  const fn = new Function('window', 'document', `return (${expr});`);
  return fn(win, win.document) as Array<{ text: string; selector: string; containerKey?: string }>;
}

describe('collectNavFn 注入浏览器端到端', () => {
  it('注入后能执行且采到菜单项（不得静默返回空）', () => {
    const out = collectViaProductionPath();
    expect(Array.isArray(out)).toBe(true);
    // ⛔ 关键断言：不能是空数组（空 = 采集整块失效）
    expect(
      out.length,
      '注入后采集结果为空 ⇒ 浏览器端执行失败（极可能是 ReferenceError 被内层 catch 吞掉）',
    ).toBeGreaterThan(0);
    const texts = out.map((r) => r.text);
    // 侧栏项（有真实 href，靠 hasRealNavTarget 保留）
    expect(
      texts.some((t) => t.includes('侧栏')),
      `未采到侧栏菜单，实际采到：${JSON.stringify(texts)}`,
    ).toBe(true);
    // ⛔ 顶栏项（href="javascript:" ⇒ **只能靠 inMenuStructure 保留**；
    //   真实 OA 顶栏一级菜单正是 href="javascript:"）
    //   这条断言是本次事故（2026-10-29）的关键回归锁：
    //   若 inMenuStructure 因模块级常量未定义而恒 false ⇒ 顶栏项全灭 ⇒ 此断言失败。
    expect(
      texts.some((t) => t.includes('顶栏')),
      `未采到顶栏项（依赖 inMenuStructure 判据），实际采到：${JSON.stringify(texts)}`,
    ).toBe(true);
  });

  it('注入产物不得引用任何未定义的模块级常量', () => {
    const expr = toSafeBrowserExpression(collectNavFn, ARGS);
    for (const name of ['MENU_LIST_SEL', 'NAV_ITEM_SEL', 'SUBMENU_SEL', 'DANGEROUS_SOURCE']) {
      const defined = new RegExp(`(?:var|const|let)\\s+${name}\\b`).test(expr);
      const referenced = new RegExp(`(?<![\\w.'"\`])${name}(?![\\w])`).test(expr);
      expect(
        referenced && !defined,
        `注入产物引用了未定义标识符 ${name}（浏览器端会 ReferenceError）`,
      ).toBe(false);
    }
  });
});
