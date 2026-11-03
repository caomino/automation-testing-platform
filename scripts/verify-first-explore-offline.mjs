/**
 * @file verify-first-explore-offline.mjs
 * @description 首次探索的**离线**回归验证（**不需要 OA 登录态**）。
 *
 * ## 为什么需要它（2026-11-03 真实 OA 生产事故复盘）
 *   真机复验的最大障碍：OA **服务端 session 约 30 分钟过期**，且登录态是**会话 cookie**
 *   （关窗口即失效、无 storage_state 备份）⇒ 每次复验都要重新登录，极易滑向
 *   「复现的是会话失效，而不是代码对错」。
 *   ⇒ 本脚本用**新 dist** 的 `exploreViaMenus`（= 生产链路 `stage-explore → menuFusion →
 *   engine.exploreModules → exploreViaMenus` 的**同一层**）跑一个
 *   「**初始激活组 = 我的办公**」的 DOM fixture（与真实 OA 打开时的状态一致），
 *   直接判定四件事：
 *     ① 「我的办公」**有子菜单**（用户核心诉求：第一个菜单下子菜单要被点击）
 *     ② 子菜单**真被点击并采到按钮**（不只是层级存在）
 *     ③ 顶栏部件（切换导航 / 锁屏 / 便签 / 头像）**不进树**
 *     ④ 总节点 / 按钮数（防「越改越离谱」）
 *
 * ## 用法
 *   node scripts/verify-first-explore-offline.mjs
 *   ⇒ 退出码 0 = 通过；1 = 未通过（任一判定失败）
 *
 * ## A/B 对照（2026-11-03 实测）
 *   修复前 83aab00：① 0 ❌  ② 0 ❌  ③ 0 ✅  ④ 47 节点 / 28 按钮
 *   修复后 52ac30a：① 7 ✅  ② 14 ✅ ③ 0 ✅  ④ 68 节点 / 42 按钮
 */
import { JSDOM } from 'jsdom';
import { pathToFileURL } from 'url';
import path from 'path';

const SEL = 'a[href], [role="menuitem"], [role="treeitem"], [role="tab"], [role="link"], li';
const MENU_LIST_SEL =
  'ul, li, [role="menu"], [role="tree"], [role="tablist"], [role="group"], [role="menubar"]';

const TOP_MENUS = ['我的办公', '项目管理', '行政管理', '财务管理', '客户管理'];
const SIDEBAR_GROUPS = {
  bpm: ['我的流程', '已办任务', '待办任务', '保证金申请', '付款申请', '加班申请', '请假申请'],
  pms: ['项目管理', '工时管理'],
  oa: ['工时管理', '加班管理', '请假管理', '通讯录', '出差管理', '证书管理', '绩效管理'],
  fina: ['报销管理', '借款管理', '付款管理', '保证金管理', '发票管理', '保证金申请2'],
  crm: ['客户管理'],
};
const WIDGETS = ['全屏显示', '锁屏', '便签', '10', '曹敏'];

/** ⭐ 关键：** 初始激活组 = bpm（我的办公）—— 与真实 OA 一致（打开就停在该组） */
function buildHtml() {
  const topItems = TOP_MENUS.map(
    (t, i) =>
      `<li style="left:${246 + i * 102}px;top:0px;width:102px;height:50px;"><a href="javascript:" style="left:${246 + i * 102}px;top:0px;width:102px;height:50px;">${t}</a></li>`,
  ).join('\n');
  const widgetItems = WIDGETS.map(
    (t, i) =>
      `<li style="left:${1226 + i * 68}px;top:0px;width:68px;height:50px;"><a href="#" style="left:${1226 + i * 68}px;top:0px;width:68px;height:50px;">${t}</a></li>`,
  ).join('\n');
  const groupLis = [];
  let idx = 0;
  for (const [key, items] of Object.entries(SIDEBAR_GROUPS)) {
    for (const t of items) {
      const disp = key === 'bpm' ? 'block' : 'none'; // ⭐ 初始激活组可见
      groupLis.push(
        `<li data-g="${key}" style="display:${disp};left:0px;top:${60 + idx * 40}px;width:205px;height:40px;"><a href="javascript:;" style="left:0px;top:${60 + idx * 40}px;width:205px;height:40px;">${t}</a></li>`,
      );
      idx++;
    }
  }
  return `<!doctype html><html><body style="margin:0">
  <div style="left:0px;top:0px;width:1600px;height:950px;">
    <div style="left:0px;top:0px;width:1600px;height:50px;">
      <nav style="left:205px;top:0px;width:1395px;height:50px;">
        <a href="#" style="left:205px;top:0px;width:41px;height:50px;">导航切换</a>
        <ul id="topMenu" style="left:246px;top:0px;width:512px;height:50px;">${topItems}</ul>
        <ul id="top-navbar-menu" style="left:1226px;top:0px;width:374px;height:50px;">${widgetItems}</ul>
      </nav>
    </div>
    <section class="sidebar" style="left:0px;top:50px;width:205px;height:900px;">
      <ul id="leftMenu" style="left:0px;top:50px;width:205px;height:400px;">${groupLis.join('\n')}</ul>
    </section>
  </div>
</body></html>`;
}

const state = { currentUrl: 'http://oa.test/bpms/index', landed: false, activeGroup: 'bpm' };
const clicks = [];
const dom = new JSDOM(buildHtml(), { pretendToBeVisual: true });
const win = dom.window;
const doc = win.document;

const parse = (el, prop, fb) => {
  const m = (el.getAttribute('style') || '').match(new RegExp(`${prop}\\s*:\\s*(-?\\d+(?:\\.\\d+)?)px`));
  return m ? Number(m[1]) : fb;
};
const isHiddenByAncestor = (el) => {
  let q = el.parentElement;
  for (let d = 0; q && d < 12; d++) {
    if (q.style?.display === 'none') return true;
    q = q.parentElement;
  }
  return false;
};
win.Element.prototype.getBoundingClientRect = function () {
  if (isHiddenByAncestor(this)) {
    return { x: 0, y: 0, left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0, toJSON: () => ({}) };
  }
  const width = parse(this, 'width', 80);
  const height = parse(this, 'height', 24);
  const left = parse(this, 'left', 300);
  const top = parse(this, 'top', 100);
  return { x: left, y: top, left, top, right: left + width, bottom: top + height, width, height, toJSON: () => ({}) };
};

const GROUP_OF = { 我的办公: 'bpm', 项目管理: 'pms', 行政管理: 'oa', 财务管理: 'fina', 客户管理: 'crm' };

const applyClick = (el) => {
  if (!el) return;
  const target = el.tagName === 'A' ? el : el.querySelector('a') ?? el;
  // ⭐ 真实浏览器：不可见元素**点得动但无落地**
  if (isHiddenByAncestor(target)) return;
  const text = (target.textContent || '').replace(/\s+/g, ' ').trim();
  const group = GROUP_OF[text];
  if (group) {
    state.landed = false;
    state.activeGroup = group;
    for (const li of doc.querySelectorAll('#leftMenu li')) {
      const g = li.getAttribute('data-g');
      li.setAttribute('style', (li.getAttribute('style') || '').replace(/display:\w+/, `display:${g === group ? 'block' : 'none'}`));
    }
    return;
  }
  if (target.closest('#top-navbar-menu')) return; // 顶栏部件：什么都不发生
  state.currentUrl = `http://oa.test/bpms/bpm/leaf/${text}`;
  state.landed = true;
};

const mod = await import(pathToFileURL(path.resolve('packages/engine-mcp/dist/menu-explorer.js')).href);
const { exploreViaMenus, collectNavFn } = mod;
const { toSafeBrowserExpression } = await import(pathToFileURL(path.resolve('packages/engine-mcp/dist/eval-expr.js')).href);

const frame = {
  async evaluate(fn) {
    const src = typeof fn === 'string' ? fn : String(fn);
    if (src.includes('__tpContentFingerprint')) return `fp-${state.landed ? 'landed' : 'stable'}`;
    if (src.includes('__tpExtractActions')) {
      if (!state.landed) return [];
      return [
        { label: '列表', text: '列表', selector: '#btn-list', url: state.currentUrl },
        { label: '查询', text: '查询', selector: '#btn-query', url: state.currentUrl },
      ];
    }
    if (src.includes('dangerousSource') && src.includes('menuListSel')) {
      const args = {
        itemSel: SEL,
        submenuSel: 'ul, ol, [role="menu"], [role="group"], [role="tree"]',
        dangerousSource: '退出|注销|登出|logout|sign\\s?out|切换账号|清空|重置|修改密码|密码修改|解绑|锁屏|锁定',
        menuListSel: MENU_LIST_SEL,
        sidebarMaxWRatio: 0.45,
        sidebarMinHRatio: 0.08,
        edgeRatio: 0.12,
        topbarMaxHRatio: 0.15,
        topbarMinWRRatio: 0.35,
        topbarMinWRatio: 0.35,
        minItemsPerContainer: 3,
        hostVw: 1600,
        hostVh: 950,
      };
      const expr = toSafeBrowserExpression(collectNavFn, args);
      return new Function('window', 'document', `return (${expr});`)(win, doc);
    }
    return [];
  },
  async click() {},
  async hover() {},
};

const page = {
  url: () => state.currentUrl,
  frames: () => [frame],
  mainFrame: () => frame,
  evaluate: (fn) => frame.evaluate(fn),
  click: async (sel) => { clicks.push(sel); applyClick(doc.querySelector(sel)); },
  hover: async () => {},
  goto: async (u) => { state.currentUrl = u; },
  waitForTimeout: async () => {},
  waitForLoadState: async () => {},
  on: () => {},
  off: () => {},
  getByText: () => ({ click: async () => {} }),
};

console.log('=== 用【新 dist】跑生产同层 exploreViaMenus（初始激活组 = 我的办公）===');
const tree = await exploreViaMenus(page, { subsystemId: 'oa', systemId: 'oa' });

console.log('\n=== 最终树 ===');
const walk = (nodes, d) => {
  for (const n of nodes) {
    console.log(`${'  '.repeat(d + 1)}[${n.type}] ${n.label}${n.url ? ' url=' + String(n.url).slice(0, 50) : ''} 子=${(n.children || []).length}`);
    walk(n.children || [], d + 1);
  }
};
walk(tree, 0);

const flat = [];
(function w(ns) { for (const n of ns) { flat.push(n); w(n.children || []); } })(tree);
const office = flat.find((n) => n.label === '我的办公');
const officeKids = office?.children ?? [];
const kidActions = officeKids.reduce((a, k) => a + (k.children ?? []).filter((c) => c.type === 'action').length, 0);

console.log('\n=== 判定 ===');
console.log(`① 「我的办公」子菜单数 = ${officeKids.length}  ${officeKids.length > 0 ? '✅' : '❌ 用户核心诉求未达成'}`);
console.log(`② 子菜单下采到的按钮数 = ${kidActions}  ${kidActions > 0 ? '✅（子菜单真的被点击了）' : '❌'}`);
const parts = flat.filter((n) => ['导航切换', ...WIDGETS].includes(n.label));
console.log(`③ 顶栏部件进树数 = ${parts.length}  ${parts.length === 0 ? '✅' : '❌ ' + parts.map((p) => p.label).join(',')}`);
console.log(`④ 总节点 = ${flat.length} | 按钮 = ${flat.filter((n) => n.type === 'action').length}`);
process.exit(officeKids.length > 0 && kidActions > 0 && parts.length === 0 ? 0 : 1);
