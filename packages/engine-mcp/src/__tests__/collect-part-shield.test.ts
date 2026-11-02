/**
 * ⛔ 2026-11-02 真实 OA 取证沉淀的**部件屏蔽链**判据（回归锁）。
 *
 * ## 事故背景
 *   2026-11-02 真实 OA（AdminLTE）首次探索实测：
 *   - 顶栏折叠开关（文案「导航切换」，href="#"，**不在任何列表结构内**）被采集并**点击**
 *     ⇒ 侧栏被折叠（宽 205 → 50px，项还在 DOM 但点不到）
 *     ⇒ 后续所有侧栏菜单点不到 ⇒ **一级菜单只拿到 3 个**（要求 5 个）
 *     ⇒ 侧栏 7 项被错挂到「导航切换」名下 ⇒ **层级塌缩**
 *   - 根因（读执行路径定位，非推测）：
 *     采集分两阶段 —— ① `allItems`（带 `inMenuStructure` 结构过滤）**只用于统计容器**；
 *       ② 真正采集走 `container.querySelectorAll(itemSel)`（**无任何结构过滤**）
 *     ⇒ 「导航切换」虽不在任何列表里，照样被采进来。
 *     基线代码注释里「折叠开关不在任何列表内 ⇒ 剔除 ✓」的判据**在采集路径上是死代码**。
 *
 * ## 本文件的四条锁
 *   1. **顶栏散落控件（不在任何列表结构内）⇒ 不采集** ⇒ 永不点击（防不可逆副作用）
 *   2. **顶栏一级菜单（在列表结构内）⇒ 必须采集**（防误杀）
 *   3. **侧栏真菜单即使 href="#" ⇒ 必须采集**（ruoyi「系统管理」—— 防误杀）
 *   4. **ruoyi 顶栏窄条里的部件保持采集**（由 Node 侧行为判定收口，不在采集阶段杀）
 *
 * ## 为什么用「不在任何列表结构内」而不是「href 是锚点」
 *   href="#" 在 ruoyi 的**真菜单**「系统管理」上同样存在 ⇒ 按 href 排除会**误杀真菜单**
 *   （HARD RULE #0，已踩 4 次）。而「是否落在列表结构内」是**纯结构判据**，
 *   两侧真实 DOM 都成立：OA 折叠开关在 `nav` 外壳里（不在任何 ul/li 内）、
 *   OA 一级菜单在 `UL#topMenu` 内、ruoyi 侧栏菜单在 `ul` 内。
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

/**
 * 真实 OA 形态（2026-11-02 实测几何，视口 1600×950）：
 *   · 侧栏 section.sidebar [0,0,205,914] → sidebar
 *   · 顶栏 nav.navbar [205,0,1395,50] → topbar
 *     ├─ UL#topMenu [246,0,512,50]：5 个一级菜单（我的办公…客户管理），href="javascript:"
 *     └─ UL#top-navbar-menu [1226,0,374,50]：右侧部件区（全屏显示/锁屏/便签/头像）
 *   · **折叠开关 `a` 直接挂在 nav 下（不在任何 ul/li 内）** ← 事故元凶
 */
const OA_HTML = `<!doctype html><html><body style="margin:0">
  <div style="left:0px;top:0px;width:1600px;height:950px;">
    <div style="left:0px;top:0px;width:1600px;height:50px;">
      <nav style="left:205px;top:0px;width:1395px;height:50px;">
        <a href="#" style="left:205px;top:0px;width:41px;height:50px;">导航切换</a>
        <ul style="left:246px;top:0px;width:512px;height:50px;">
          <li style="left:246px;top:0px;width:102px;height:50px;"><a href="javascript:" style="left:246px;top:0px;width:102px;height:50px;">我的办公</a></li>
          <li style="left:348px;top:0px;width:102px;height:50px;"><a href="javascript:" style="left:348px;top:0px;width:102px;height:50px;">项目管理</a></li>
          <li style="left:451px;top:0px;width:102px;height:50px;"><a href="javascript:" style="left:451px;top:0px;width:102px;height:50px;">行政管理</a></li>
          <li style="left:553px;top:0px;width:102px;height:50px;"><a href="javascript:" style="left:553px;top:0px;width:102px;height:50px;">财务管理</a></li>
          <li style="left:655px;top:0px;width:102px;height:50px;"><a href="javascript:" style="left:655px;top:0px;width:102px;height:50px;">客户管理</a></li></ul>
        <ul style="left:1226px;top:0px;width:374px;height:50px;">
          <li style="left:1226px;top:0px;width:99px;height:50px;"><a href="#" style="left:1226px;top:0px;width:99px;height:50px;">全屏显示</a></li>
          <li style="left:1324px;top:0px;width:68px;height:50px;"><a href="#" style="left:1324px;top:0px;width:68px;height:50px;">锁屏</a></li>
          <li style="left:1392px;top:0px;width:74px;height:50px;"><a href="#" style="left:1392px;top:0px;width:74px;height:50px;">便签</a></li>
          <li style="left:1466px;top:0px;width:43px;height:50px;"><a href="#" style="left:1466px;top:0px;width:43px;height:50px;">10</a></li>
          <li style="left:1509px;top:0px;width:91px;height:50px;"><a href="#" style="left:1509px;top:0px;width:91px;height:50px;">曹敏</a></li>
        </ul>
      </nav>
    </div>
    <section style="left:0px;top:50px;width:205px;height:900px;">
      <ul style="left:0px;top:50px;width:205px;height:880px;">
        <li style="left:0px;top:50px;width:205px;height:40px;"><a href="javascript:;" style="left:0px;top:50px;width:205px;height:40px;">我的流程</a></li>
        <li style="left:0px;top:90px;width:205px;height:40px;"><a href="javascript:;" style="left:0px;top:90px;width:205px;height:40px;">已办任务</a></li>
        <li style="left:0px;top:130px;width:205px;height:40px;"><a href="javascript:;" style="left:0px;top:130px;width:205px;height:40px;">待办任务</a></li>
      </ul>
    </section>
  </div>
</body></html>`;

/** ruoyi 形态：侧栏真菜单（含 href="#" 的「系统管理」）+ 顶栏窄条部件 */
const RUOYI_HTML = `<!doctype html><html><body style="margin:0">
  <div style="left:0px;top:0px;width:1600px;height:950px;">
    <div style="left:0px;top:0px;width:1600px;height:50px;">
      <nav style="left:200px;top:0px;width:1400px;height:50px;">
        <a href="javascript:;" style="left:200px;top:0px;width:40px;height:50px;">收起菜单</a>
        <ul style="left:1300px;top:0px;width:300px;height:50px;">
          <li style="left:1300px;top:0px;width:80px;height:50px;"><a href="javascript:void(0)" style="left:1300px;top:0px;width:80px;height:50px;">消息</a></li>
          <li style="left:1380px;top:0px;width:80px;height:50px;"><a href="javascript:;" style="left:1380px;top:0px;width:80px;height:50px;">全屏</a></li>
          <li style="left:1460px;top:0px;width:80px;height:50px;"><a href="javascript:;" style="left:1460px;top:0px;width:80px;height:50px;">锁屏</a></li>
        </ul>
      </nav>
    </div>
    <nav style="left:0px;top:50px;width:200px;height:900px;">
      <ul style="left:0px;top:50px;width:200px;height:880px;">
        <li style="left:0px;top:50px;width:200px;height:47px;"><a href="/system/main" style="left:0px;top:50px;width:200px;height:47px;">首页</a></li>
        <li style="left:0px;top:97px;width:200px;height:47px;"><a href="#" style="left:0px;top:97px;width:200px;height:47px;">系统管理</a></li>
        <li style="left:0px;top:144px;width:200px;height:47px;"><a href="#" style="left:0px;top:144px;width:200px;height:47px;">系统监控</a></li>
      </ul>
    </nav>
  </div>
</body></html>`;

describe('部件屏蔽链 · 采集阶段结构判据（2026-11-02 真实 OA 取证）', () => {
  it('锁 1：顶栏散落控件（不在任何列表结构内）不采集 ⇒ 永不点击（防不可逆副作用）', () => {
    const texts = collect(OA_HTML).map((x) => x.text);
    expect(texts).not.toContain('导航切换');
  });

  it('锁 2：顶栏一级菜单（在列表结构内）必须采集（防误杀）', () => {
    const texts = collect(OA_HTML).map((x) => x.text);
    for (const t of ['我的办公', '项目管理', '行政管理', '财务管理', '客户管理']) {
      expect(texts).toContain(t);
    }
  });

  it('锁 2b：OA 侧栏菜单必须采集', () => {
    const texts = collect(OA_HTML).map((x) => x.text);
    for (const t of ['我的流程', '已办任务', '待办任务']) {
      expect(texts).toContain(t);
    }
  });

  it('锁 3：ruoyi 侧栏真菜单（href="#"）必须采集（防误杀）', () => {
    const texts = collect(RUOYI_HTML).map((x) => x.text);
    for (const t of ['首页', '系统管理', '系统监控']) {
      expect(texts).toContain(t);
    }
  });

  it('锁 4：ruoyi 顶栏散落的折叠开关不采集；顶栏窄条里的部件保持采集（交行为判定收口）', () => {
    const texts = collect(RUOYI_HTML).map((x) => x.text);
    expect(texts).not.toContain('收起菜单');
    expect(texts).toContain('消息');
  });

  /**
   * 锁 5（2026-11-02 真机取证）：**侧栏形态的容器，即使只有 1~2 个可点项也必须被采集**。
   *
   * ## 事故（真机日志实证）
   *   OA 的一级菜单「项目管理」组只有 **2 项**、「客户管理」组只有 **1 项**
   *   ⇒ 低于采集门槛（成组阈值 3）⇒ **新组压根不出现在采集结果里**
   *   ⇒ 点击该一级菜单时「侧栏容器整体消失」（新组没出现、旧组也没了）
   *   ⇒ 换组信号丢失 ⇒ 一级菜单被误判成 UI 部件剔除
   *   ⇒ 其侧栏项**平铺到顶层**（层级塌缩）。
   *
   * ## 判据口径
   *   容器门槛（成组阈值）的目的是**排除内容区/零散 ul**，
   *   而**侧栏形态**已由几何判据（贴边 + 窄 + 贯穿）确认 ⇒ 不应再叠加项数门槛。
   *   ⚠ **顶栏仍要求成组**：顶栏的零散 ul（如只含 1 个折叠开关的 ul）不是导航列表。
   */
  it('锁 5：侧栏形态容器只有 1~2 个可点项时，其项仍必须被采集（小组一级菜单的子菜单组）', () => {
    // 侧栏组只有 1 项（模拟 OA「客户管理」组）
    const oneItem = `<!doctype html><html><body style="margin:0">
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
    const texts = collect(oneItem).map((x) => x.text);
    expect(texts, '侧栏形态容器只有 1 项时，其项未被采集').toContain('客户管理项');
  });

  it('锁 6：顶栏零散 ul（只含 1 个控件）不应成为容器 —— 其项不采集', () => {
    // 顶栏里一个只有 1 项的 ul（模拟只含折叠开关的外壳 ul）⇒ 不该被当成导航列表
    const topbarScatter = `<!doctype html><html><body style="margin:0">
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
    const texts = collect(topbarScatter).map((x) => x.text);
    expect(texts).not.toContain('折叠开关');
    expect(texts).toContain('我的办公');
  });
});
