/**
 * @file collect-nav-dom.test.ts
 * @description 「菜单列表结构 vs 导航外壳容器」判据的**可执行**单测（jsdom 真实 DOM）。
 *
 * 背景（2026-10-29 真实系统取证）：
 *   第一次探索把「导航切换」「消息」「锁屏」等**非菜单部件**当成了菜单项采集并点击。
 *   两套真实系统的 DOM 取证：
 *     · OA 顶栏折叠开关  a[href="#"]，文案「导航切换」   → 位于 nav 外壳内、**不在任何列表结构内**
 *     · ruoyi 顶栏折叠开关 a[href="javascript:;"]，title「收起菜单」→ 同上
 *     · OA 一级菜单在 ul#topMenu 内、ruoyi 侧栏菜单在 ul 内 → 都在**列表结构**内
 *
 * ⚠ 判据必须是**结构**（ul/li/role=menu|tree|…），**裸 nav 不算**（nav 是导航外壳容器）。
 *   历史上把裸 nav 当菜单结构 ⇒ 外壳里的散落部件控件被当成菜单项。
 */
import { describe, it, expect } from 'vitest';
import { JSDOM } from 'jsdom';
import { MENU_LIST_SEL } from '../menu-explorer.js';

/** 在 jsdom 里判定某元素是否落在「菜单列表结构」内 */
function inMenuList(html: string, selector: string): boolean {
  const dom = new JSDOM(html);
  const doc = dom.window.document;
  const el = doc.querySelector(selector);
  if (!el) throw new Error(`测试 DOM 里找不到 ${selector}`);
  return !!el.closest(MENU_LIST_SEL);
}

describe('菜单列表结构判据（零类名，2026-10-29 真实系统取证）', () => {
  it('nav 外壳内的折叠开关/铃铛 → 不在菜单列表结构内（不是菜单项）', () => {
    const html = `
      <!doctype html><html><body>
        <header><nav>
          <a id="toggle" href="#">导航切换</a>
          <a id="lock" href="#">锁屏</a>
          <a id="bell" href="javascript:;">消息</a>
        </nav></header>
        <ul id="menu">
          <li><a id="m1" href="javascript:;">我的办公</a></li>
          <li><a id="m2" href="javascript:;">项目管理</a></li>
        </ul>
      </body></html>`;
    // ⛔ 外壳内的部件控件：不在菜单列表结构内
    expect(inMenuList(html, '#toggle')).toBe(false);
    expect(inMenuList(html, '#lock')).toBe(false);
    expect(inMenuList(html, '#bell')).toBe(false);
    // ✅ 真菜单项（在 ul 内）：在菜单列表结构内
    expect(inMenuList(html, '#m1')).toBe(true);
    expect(inMenuList(html, '#m2')).toBe(true);
  });

  it('ARIA 语义地标同样算菜单列表结构（role=menu/tree/tablist/group/menubar）', () => {
    const html = `
      <!doctype html><html><body>
        <div role="menubar"><a id="a1" href="javascript:;">A</a></div>
        <div role="tree"><a id="a2" href="javascript:;">B</a></div>
        <div role="tablist"><a id="a3" href="javascript:;">C</a></div>
        <div role="group"><a id="a4" href="javascript:;">D</a></div>
        <div role="menu"><a id="a5" href="javascript:;">E</a></div>
      </body></html>`;
    for (const id of ['#a1', '#a2', '#a3', '#a4', '#a5']) {
      expect(inMenuList(html, id)).toBe(true);
    }
  });

  it('顶栏外壳（nav）本身不是菜单列表结构 —— 判据里不含裸 nav', () => {
    // 直接断言选择器口径：不含裸 nav（否则外壳内的部件会被误收）
    expect(MENU_LIST_SEL).not.toMatch(/(^|[\s,])nav([\s,]|$)/);
    // 但 role=menubar 是允许的（ARIA 标准菜单语义）
    expect(MENU_LIST_SEL).toContain('role="menubar"');
  });
});
