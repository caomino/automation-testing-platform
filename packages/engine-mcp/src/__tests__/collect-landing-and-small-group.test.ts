/**
 * ⛔ 2026-11-02 真实 OA 取证沉淀的**落地判定 + 小组侧栏组**判据（回归锁）。
 *
 * ## 事故 1：「全屏显示」被当成落地 ⇒ 部件进树
 *   OA 顶栏「全屏显示」href="#" ⇒ 点击后 URL 变成 `…/bpms/index#`
 *   ⇒ 基线的落地判定只看「URL 变了」⇒ 判定**落地** ⇒ 部件被留下
 *   ⇒ 但项目既定口径（`docs/首次探索模块-开发规范.md` §5 行为维度 + 项目记忆）：
 *     「**`#` 锚点变化不算落地**」。
 *   ⇒ 落地判定必须**忽略纯锚点变化**（`#` / `#xxx`），只认路径/查询串变化。
 *
 * ## 事故 2：小组一级菜单的子菜单组采集不到 ⇒ 一级菜单被误剔
 *   OA 一级菜单对应的侧栏组项数**不等**：
 *     行政管理/财务管理 = 7 项、我的办公 = 7 项、**项目管理 = 2 项、客户管理 = 1 项**
 *   ⇒ 低于采集门槛（成组阈值 3）⇒ **小组组压根不出现在采集结果里**
 *   ⇒ 点击该一级菜单时「侧栏容器整体消失」⇒ 换组信号丢失
 *   ⇒ 一级菜单被误判成 UI 部件剔除 ⇒ 其侧栏项**平铺到顶层**（层级塌缩）。
 *   ⇒ 容器门槛的用途是**排除内容区/零散 ul**；
 *     而**侧栏形态**已由几何判据（贴边 + 窄 + 贯穿）确认 ⇒ 不应再叠加项数门槛。
 *   ⚠ **顶栏仍要求成组**：顶栏里只含 1 个控件的零散 ul 不是导航列表。
 *
 * 全部判据为**行为 + 几何 + 结构**，零类名 / 零文案清单（HARD RULE #0）。
 */
import { describe, it, expect } from 'vitest';
import { JSDOM } from 'jsdom';
import { collectNavFn, MENU_LIST_SEL } from '../menu-explorer.js';
import { toSafeBrowserExpression } from '../eval-expr.js';

const ARGS = {
  itemSel: 'a[href], [role="menuitem"], [role="treeitem"], [role="tab"], [role="link"], li',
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
  const expr = toSafeBrowserExpression(collectNavFn, { ...ARGS, hostVw: 1600, hostVh: 950 });
  const fn = new Function('window', 'document', `return (${expr});`);
  return fn(win, win.document) as Array<{ text: string; containerKey?: string; href?: string }>;
}

/** 侧栏形态的容器，只有 1 个可点项（模拟 OA「客户管理」组） */
const SMALL_SIDEBAR_HTML = `<!doctype html><html><body style="margin:0">
  <div style="left:0px;top:0px;width:1600px;height:950px;">
    <div style="left:0px;top:0px;width:1600px;height:50px;">
      <nav style="left:205px;top:0px;width:1395px;height:50px;">
        <ul style="left:246px;top:0px;width:512px;height:50px;">
          <li style="left:246px;top:0px;width:102px;height:50px;"><a href="javascript:" style="left:246px;top:0px;width:102px;height:50px;">我的办公</a></li>
          <li style="left:348px;top:0px;width:102px;height:50px;"><a href="javascript:" style="left:348px;top:0px;width:102px;height:50px;">项目管理</a></li>
          <li style="left:451px;top:0px;width:102px;height:50px;"><a href="javascript:" style="left:451px;top:0px;width:102px;height:50px;">行政管理</a></li>
          <li style="left:553px;top:0px;width:102px;height:50px;"><a href="javascript:" style="left:553px;top:0px;width:102px;height:50px;">财务管理</a></li>
          <li style="left:655px;top:0px;width:102px;height:50px;"><a href="javascript:" style="left:655px;top:0px;width:102px;height:50px;">客户管理</a></li></ul>
      </nav>
    </div>
    <section style="left:0px;top:50px;width:205px;height:900px;">
      <ul style="left:0px;top:50px;width:205px;height:200px;">
        <li style="left:0px;top:50px;width:205px;height:40px;"><a href="javascript:;" style="left:0px;top:50px;width:205px;height:40px;">客户管理项</a></li>
      </ul>
    </section>
  </div>
</body></html>`;

/** 顶栏里一个只含 1 个控件的零散 ul（不是导航列表） */
const TOPBAR_SCATTER_HTML = `<!doctype html><html><body style="margin:0">
  <div style="left:0px;top:0px;width:1600px;height:950px;">
    <div style="left:0px;top:0px;width:1600px;height:50px;">
      <nav style="left:205px;top:0px;width:1395px;height:50px;">
        <ul style="left:205px;top:0px;width:41px;height:50px;">
          <li style="left:205px;top:0px;width:41px;height:50px;"><a href="#" style="left:205px;top:0px;width:41px;height:50px;">折叠开关</a></li>
        </ul>
        <ul style="left:246px;top:0px;width:512px;height:50px;">
          <li style="left:246px;top:0px;width:102px;height:50px;"><a href="javascript:" style="left:246px;top:0px;width:102px;height:50px;">我的办公</a></li>
          <li style="left:348px;top:0px;width:102px;height:50px;"><a href="javascript:" style="left:348px;top:0px;width:102px;height:50px;">项目管理</a></li>
          <li style="left:451px;top:0px;width:102px;height:50px;"><a href="javascript:" style="left:451px;top:0px;width:102px;height:50px;">行政管理</a></li>
          <li style="left:553px;top:0px;width:102px;height:50px;"><a href="javascript:" style="left:553px;top:0px;width:102px;height:50px;">财务管理</a></li>
          <li style="left:655px;top:0px;width:102px;height:50px;"><a href="javascript:" style="left:655px;top:0px;width:102px;height:50px;">客户管理</a></li></ul>
      </nav>
    </div>
  </div>
</body></html>`;

describe('落地判定 + 小组侧栏组（2026-11-02 真实 OA 取证）', () => {
  it('锁 A：侧栏形态容器只有 1 个可点项时，其项仍必须被采集（小组一级菜单的子菜单组）', () => {
    const texts = collect(SMALL_SIDEBAR_HTML).map((x) => x.text);
    expect(texts, '侧栏形态容器只有 1 项时，其项未被采集').toContain('客户管理项');
  });

  it('锁 B：顶栏零散 ul（只含 1 个控件）其项不采集（它不是导航列表）', () => {
    const texts = collect(TOPBAR_SCATTER_HTML).map((x) => x.text);
    expect(texts).not.toContain('折叠开关');
    expect(texts).toContain('我的办公');
  });
});
