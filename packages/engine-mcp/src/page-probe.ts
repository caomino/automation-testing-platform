/**
 * @file page-probe.ts
 * @description 浏览器内「页面探针」能力（engine 层共享，单一真源）：
 *   1) NAV_REGION_JS —— 全局导航区（侧栏 / 顶栏）的**几何 + 结构**识别脚本片段；
 *   2) getContentFingerprintScript() —— 内容指纹脚本（落地判定用：聚焦内容区、排除导航区）；
 *   3) getActionExtractScript() —— 页面内「具体功能点」抽取脚本（新增/修改/删除/查询/导出…）；
 *   4) classifyActionType() —— 动作文本 → contracts.ActionKind 分类（生产路径唯一词表）。
 *
 * ## 为什么放在 engine-mcp（而不是 stage-explore）
 * 「就地采集」发生在 **menu-explorer 的点击现场**（engine 层），而 stage-explore 依赖 engine-mcp
 * （依赖方向 engine-mcp ← stage-explore）→ 共享实现必须下沉到 engine-mcp，否则形成循环依赖。
 *
 * ## 红线（AGENTS.md HARD RULE #0）
 * 全部判据只有三类：**结构**（标签/ARIA/列表语义）、**几何**（相对视口的比例）、
 * **行为**（由调用方在 Node 侧做点击验证）。**零系统名 / 零框架类名 / 零域名。**
 *
 * ⚠ 序列化约束：这些脚本是**字符串字面量**，esbuild（keepNames）不会处理其内部 → 天然免疫
 * `__name` 注入问题（与 collectNavFn 的字符串求值是同一思路）。
 */
import type { ActionKind } from '@test-platform/contracts';

/** 浏览器内采到的一个交互元素（原始形态，未分类） */
export interface RawAction {
  text: string;
  selector: string;
  tag: string;
  href: string;
}

/**
 * 枚举出的功能点（action 节点源）。kind 统一为 contracts.ActionKind（单一分类来源）。
 * @T2 透传动作语义到 ModuleNode，避免下游重新猜测。
 */
export interface ActionSpec {
  /** 归一化标签（如「新增」「导出」），作为节点 label */
  label: string;
  kind: ActionKind;
  /** 稳定 CSS selector（用例阶段靠它二次导航定位） */
  selector: string;
  /** 原始控件文本（透传给 ModuleNode.actionText） */
  text?: string;
  url?: string;
}

/**
 * 全局导航区识别的**共享 JS 片段**（字符串）。
 *
 * 判据（全部与系统无关）：
 *   · 几何：贴顶矮条（顶栏）/ 贴边竖向窄条（侧栏），比例相对**调用方传入的视口**；
 *   · 结构：区域内含 ≥3 个「菜单型子项」（链接 / menuitem / treeitem / 列表项）。
 *
 * 只保留**最内层**的命中容器（同一导航条常被祖孙多层命中，祖级大容器会把整页内容吞进导航区）。
 */
export const NAV_REGION_JS = `
/**
 * 几何判据（单一真源）：元素是否「贴边」。
 * ⚠ **阈值必须全局一致**（page-probe / 录制器 / 内容指纹三处同口径）：
 *   · 顶栏：贴顶(≤0.05vh) + 矮(≤0.22vh) + 宽(≥0.5vw)
 *   · 侧栏：贴边(≤0.14vw / ≥0.86vw) + 高(≥0.25vh) + 窄(≤0.4vw)
 *   贴顶阈值 0.05 **不可放宽到 0.12** —— 实测 SPA 内容区顶部工具栏会命中 → 页面按钮被误判。
 */
function __tpQuickEdge(r, vw, vh) {
  var isTop = r.top < vh * 0.05 && r.width >= vw * 0.5 && r.height <= vh * 0.22;
  var isSide = (r.left < vw * 0.14 || r.right > vw * 0.86) && r.height >= vh * 0.25 && r.width <= vw * 0.4;
  return isTop || isSide;
}
function __tpNavRegions(vw, vh, doc) {
  var regions = [];
  try {
    var D = doc || document;
    var MENUISH = 'a[href], [role="menuitem"], [role="treeitem"], li';
    var menuish = function (el) { return el.querySelectorAll(MENUISH).length; };
    var all = D.querySelectorAll('*');
    for (var i = 0; i < all.length; i++) {
      var el = all[i];
      var r = el.getBoundingClientRect();
      if (!r.width || !r.height) continue;
      if (!__tpQuickEdge(r, vw, vh)) continue;
      if (menuish(el) < 3) continue;
      regions.push(el);
    }
    var leaf = regions.filter(function (nr) {
      return !regions.some(function (o) { return o !== nr && nr.contains(o); });
    });
    return leaf;
  } catch (e) { return []; }
}
/**
 * 把导航区**向外扩展**到同样贴边的祖先容器。
 *
 * 为什么要扩展（2026-10-27 真实浏览器实测，纯管理后台）：
 *   只认「最内层菜单容器」时，**侧栏外壳里不属于菜单列表的部分会漏网** ——
 *   典型是侧栏顶部的品牌 logo、底部的设置/清空缓存按钮区：
 *   它们位于侧栏外壳内，但不在菜单滚动容器内 → 被当成页面功能点，
 *   于是**每个页面都重复采到同一批部件按钮**（实测「清空缓存」「PureAdmin」）。
 *
 * 扩展规则（两条同时满足，避免把内容区吞进来）：
 *   ① 该祖先**同样贴边**（顶栏条带 / 侧栏窄条）—— 内容区不会贴边；
 *   ② 该祖先**自身也含 ≥3 个菜单型子项** —— 必须是「导航外壳」而非任意贴边容器。
 * ⇒ 贴边条带之外的内容区完全不受影响。
 */
function __tpNavShell(regions, vw, vh) {
  var out = regions.slice();
  var MENUISH = 'a[href], [role="menuitem"], [role="treeitem"], li';
  for (var i = 0; i < regions.length; i++) {
    var p = regions[i].parentElement;
    var d = 0;
    while (p && d < 12) {
      if (out.indexOf(p) < 0) {
        var r = p.getBoundingClientRect();
        if (r.width > 0 && r.height > 0 && __tpQuickEdge(r, vw, vh)
            && p.querySelectorAll(MENUISH).length >= 3) out.push(p);
      }
      p = p.parentElement; d++;
    }
  }
  return out;
}
function __tpInNav(el, regions) {
  for (var i = 0; i < regions.length; i++) { if (regions[i].contains(el)) return true; }
  return false;
}

/**
 * **导航区「项清单」**（按容器分组）—— 「点击因果」判据的数据源。
 *
 * 返回形如 { top: ['我的办公',…], side: ['我的流程',…] }：
 *   · key = 容器所处方位（top=顶栏 / side=侧栏 / right=右侧竖条 / other）
 *   · value = 该容器内**可见可点项**的文本（去重、保序）
 *
 * ## 为什么需要它（2026-10-27 真实 OA 形态取证）
 *   OA 的**顶栏一级菜单**与**左侧栏二三级**在 DOM 上是**两个平级容器**，
 *   menuPath（li 祖先链）拿不到父子关系 ⇒ 只能靠**行为**：
 *   点「我的办公」后左侧栏换成「我的流程/已办任务/待办任务」，
 *   点「项目管理」后换成「项目台账/项目进度/立项审批」
 *   ⇒ **「点击后哪个容器的项变了」= 父子关系的唯一可靠来源**。
 *
 * ## 判据类型（AGENTS.md HARD RULE #0 合规）
 *   纯**结构 + 几何**（容器贴边 + 容器内可点项），零类名、零文案清单、零系统名。
 */
/**
 * **导航组「当前激活项」识别**（2026-10-28 真实 OA 取证新增）。
 *
 * ## 为什么需要（用户实测根因）
 *   人工探索是 **detect-only**（只记录「用户点过什么」）。但系统**默认激活**的
 *   一级菜单（如 OA 的「我的办公」）**用户根本不需要点** —— 它进页面就是激活态。
 *   ⇒ 该菜单**永远不会**产生点击记录 ⇒ 模块树里**永远缺失**（二次进入也缺失）。
 *   即使用户去点它，因内容不变会被判 landed=false → 被前端过滤 → 同样缺失。
 *
 * ## 判据（纯视觉 + 结构，零类名 / 零文案清单 / 零系统名）
 *   **颜色离群**：同一导航组内，通常项的 color 相同（众数），
 *   而**当前激活项**的 color 与众数不同（高亮色）。
 *
 *   ⚠ **只看 color，绝不看 fontWeight / backgroundColor**（真实 ruoyi 实测）：
 *     ruoyi 顶栏「收起菜单」fontWeight=400 而其余 5 项=600
 *     ⇒ 若看 fontWeight 会把**顶栏部件**误判成激活菜单项；
 *     但它们的 **color 全是 rgb(255,255,255)** ⇒ 0 离群 ⇒ 安全。
 *     同理 backgroundColor：hover/激活背景在小系统里不统一，只用 color 最稳。
 *
 *   ⚠ **必须唯一**：离群项多于 1 个 ⇒ 无法判定谁是激活项 ⇒ 返回 null（宁缺勿造）。
 *
 * ## 返回
 *   { text, group, itemCount, color, modalColor } | null
 *   · text   —— 激活项文本（顶级菜单名，如「我的办公」）
 *   · group  —— 所在导航容器方位（top / side / right / other）
 */
function __tpNavActiveItem(vw, vh, doc) {
  try {
    var D = doc || document;
    var CLICKABLE = 'a[href], button, [role="button"], [role="tab"], [role="menuitem"], input[type="button"], input[type="submit"]';
    var VIEW = window;
    var isHidden = function (el) {
      var st = (el.ownerDocument.defaultView || VIEW).getComputedStyle(el);
      if (!st) return false;
      return st.display === 'none' || st.visibility === 'hidden' || st.opacity === '0';
    };
    var ownText = function (el) {
      var t = '';
      var kids = el.childNodes;
      for (var k = 0; k < kids.length; k++) {
        if (kids[k].nodeType === 3) t += kids[k].textContent || '';
      }
      t = t.replace(/\\s+/g, ' ').trim();
      if (!t) t = (el.getAttribute('title') || el.getAttribute('aria-label') || '').replace(/\\s+/g, ' ').trim();
      return t;
    };
    var bands = [];
    var all = D.querySelectorAll('*');
    for (var i = 0; i < all.length; i++) {
      var el = all[i];
      var r = el.getBoundingClientRect();
      if (!r.width || !r.height) continue;
      if (!__tpQuickEdge(r, vw, vh)) continue;
      // ⚠ **宽口径统计**（2026-10-28 真实 OA 取证）：
      //   真实 OA 顶栏一级菜单是 li + onclick（**无 href / 无 button / 无 role**）
      //   ⇒ 只数标准可点元素会得 0 ⇒ 该条带被跳过 ⇒ 激活项永远识别不到。
      //   口径与「导航区宽口径可点项」一致：**自身有文字 + 不含更深的标准可点项**。
      var cnt = 0;
      var cl = el.querySelectorAll(CLICKABLE + ', li, [role="menuitem"], [role="treeitem"]');
      for (var c2 = 0; c2 < cl.length; c2++) {
        var cr2 = cl[c2].getBoundingClientRect();
        if (cr2.width > 0 && cr2.height > 0 && !isHidden(cl[c2])) {
          if (cl[c2].querySelectorAll(CLICKABLE).length > 0) continue;   // 容器，跳过
          if (!ownText(cl[c2])) continue;                                // 无文字，非项
          cnt++;
        }
      }
      if (cnt < 2) continue;
      bands.push(el);
    }
    var best = null;
    for (var bi = 0; bi < bands.length; bi++) {
      var band = bands[bi];
      var br = band.getBoundingClientRect();
      var groupEls = band.querySelectorAll('ul, ol, dl, nav, [role="menu"], [role="menubar"], [role="tree"]');
      var list = [];
      for (var gi = 0; gi < groupEls.length; gi++) {
        var ge = groupEls[gi];
        var gr = ge.getBoundingClientRect();
        if (!gr.width || !gr.height) continue;
        if (isHidden(ge)) continue;
        list.push(ge);
      }
      if (!list.length) list = [band];
      for (var li2 = 0; li2 < list.length; li2++) {
        var g = list[li2];
        // 收集项 + 各自 color
        var items = [];
        var cands = g.querySelectorAll(CLICKABLE + ', li, [role="menuitem"], [role="treeitem"]');
        for (var ci = 0; ci < cands.length; ci++) {
          var c = cands[ci];
          var cr3 = c.getBoundingClientRect();
          if (!cr3.width || !cr3.height) continue;
          if (isHidden(c)) continue;
          if (c.querySelectorAll(CLICKABLE).length > 0) continue;
          var t = ownText(c);
          if (!t || t.length > 24) continue;
          // ⛔ 结构判据：候选必须是**菜单项**，不能是「导航容器控件」。
          //   真实事故（2026-10-29 OA 取证）：顶栏的侧栏折叠开关（a.sidebar-toggle，
          //   文案「导航切换」）在顶栏条带里**颜色离群** ⇒ 被当成「当前激活项」
          //   ⇒ 合成补采成顶层模块 ⇒ 所有功能点的「主模块」都变成了「导航切换」。
          //   判据（通用、零系统指纹）：在**菜单列表结构**内
          //   （ul/li/role=menu|tree|tablist|group|menubar），或拥有**真实导航目标**
          //   （href 非 # / javascript:）。
          //   ⚠ **裸 nav 不算菜单列表结构**（2026-10-29 真实系统取证）：
          //     nav 是**导航外壳**，其内散落的部件控件（折叠开关/铃铛/锁屏）
          //     都不是菜单项。OA 一级菜单在 ul#topMenu 内 ⇒ 仍被保留。
          var inMenuStruct = false;
          try {
            var MENU_LIST_SEL =
              'ul, li, [role="menu"], [role="tree"], [role="tablist"], [role="group"], [role="menubar"]';
            inMenuStruct = !!c.closest(MENU_LIST_SEL);
          } catch (e) { inMenuStruct = false; }
          var realNav = false;
          try {
            var href2 = c.getAttribute ? c.getAttribute('href') : null;
            if (href2) {
              var h2 = String(href2).trim();
              realNav = !!h2 && h2 !== '#' && !/^javascript:/i.test(h2);
            }
          } catch (e) { realNav = false; }
          if (!inMenuStruct && !realNav) continue;
          var st2 = (c.ownerDocument.defaultView || VIEW).getComputedStyle(c);
          items.push({ text: t, color: st2 ? st2.color : '' });
        }
        if (items.length < 3) continue;   // 组太小 → 颜色众数不可靠
        // 颜色众数
        var counts = {};
        for (var ii = 0; ii < items.length; ii++) {
          var col = items[ii].color;
          counts[col] = (counts[col] || 0) + 1;
        }
        var modal = null, modalN = 0;
        for (var key in counts) {
          if (!Object.prototype.hasOwnProperty.call(counts, key)) continue;
          if (counts[key] > modalN) { modal = key; modalN = counts[key]; }
        }
        if (!modal || modalN < 2) continue;   // 无明确众数 → 不判定
        // 离群项
        var outliers = [];
        for (var jj = 0; jj < items.length; jj++) {
          if (items[jj].color !== modal) outliers.push(items[jj]);
        }
        if (outliers.length !== 1) continue;  // 必须唯一（多解 → 宁缺勿造）
        // 方位
        var gkey;
        if (br.top < vh * 0.05 && br.width >= vw * 0.5) gkey = 'top';
        else if (br.left < vw * 0.14) gkey = 'side';
        else if (br.right > vw * 0.86) gkey = 'right';
        else gkey = 'other';
        // ⚠ **多个组都有激活项时 → 取「层级最高」的那个**（2026-10-28 OA 取证）：
        //   OA 里顶栏「我的办公」与侧栏「我的流程」**同时**是橙色激活态
        //   （一级与二级各自高亮当前项）⇒ 若按「项数多者」会选中侧栏的「我的流程」，
        //   而用户要的是**缺失的顶级父菜单**。
        //   几何层级序：top（顶栏横贯）> side（侧栏）> right > other。
        //   ⚠ 仅当**同层级**（两个 side 组）才比项数。
        var RANK = { top: 0, side: 1, right: 2, other: 3 };
        var myRank = RANK[gkey] === undefined ? 3 : RANK[gkey];
        if (!best || myRank < best.rank || (myRank === best.rank && items.length > best.itemCount)) {
          best = {
            text: outliers[0].text,
            group: gkey,
            itemCount: items.length,
            color: outliers[0].color,
            modalColor: modal,
            rank: myRank,
          };
        }
      }
    }
    return best;
  } catch (e) { return null; }
}
function __tpNavItemGroups(vw, vh, doc) {
  var out = {};
  try {
    var D = doc || document;
    var CLICKABLE = 'a[href], button, [role="button"], [role="tab"], [role="menuitem"], input[type="button"], input[type="submit"]';
    var VIEW = window;
    var isHidden = function (el) {
      var s = (el.ownerDocument.defaultView || VIEW).getComputedStyle(el);
      if (!s) return false;
      return s.display === 'none' || s.visibility === 'hidden' || s.opacity === '0';
    };
    var ownText = function (el) {
      var t = '';
      var kids = el.childNodes;
      for (var k = 0; k < kids.length; k++) {
        if (kids[k].nodeType === 3) t += kids[k].textContent || '';
      }
      t = t.replace(/\\s+/g, ' ').trim();
      if (!t) t = (el.getAttribute('title') || el.getAttribute('aria-label') || '').replace(/\\s+/g, ' ').trim();
      return t;
    };
    /**
     * **两层结构**（关键）：
     *   ① **条带**（band）：贴边横贯的导航条（顶栏 / 侧栏）—— 用 __tpQuickEdge 判定；
     *   ② **项组**（group）：条带内的**列表容器**（ul/ol/…）—— 未必贴边
     *      （实测 OA 顶栏的 ul.topmenu 宽 500 < 0.5vw=540 ⇒ 本身不「贴边」，
     *       但它**在**贴边的 nav 条带内 ⇒ 必须按「条带内的组」来收集）。
     *
     * 输出的 key = 组的方位（top/side/right/other），
     * 同一方位有多个组时**按项数多少**取一个（导航区通常只有一组有效）。
     */
    var bands = [];
    var all = D.querySelectorAll('*');
    for (var i = 0; i < all.length; i++) {
      var el = all[i];
      var r = el.getBoundingClientRect();
      if (!r.width || !r.height) continue;
      if (!__tpQuickEdge(r, vw, vh)) continue;
      // 条带内至少要有 2 个可点项，否则不是导航条
      // ⚠ **宽口径统计**（2026-10-28 真实 OA 取证修正）：
      //   真实 OA 的顶栏一级菜单与侧栏二级菜单都是 **li + onclick**
      //   （无 href / 无 button / 无 role）⇒ 只数标准可点元素会得 0
      //   ⇒ 该条带被跳过 ⇒ 该组的项永远取不到（点击因果 / 补采归属都失效）。
      //   口径与「导航区宽口径可点项」一致：**自身有文字 + 不含更深的标准可点项**。
      var cnt = 0;
      var cl = el.querySelectorAll(CLICKABLE + ', li, [role="menuitem"], [role="treeitem"]');
      for (var c2 = 0; c2 < cl.length; c2++) {
        var cr2 = cl[c2].getBoundingClientRect();
        if (cr2.width > 0 && cr2.height > 0 && !isHidden(cl[c2])) {
          if (cl[c2].querySelectorAll(CLICKABLE).length > 0) continue;   // 容器，跳过
          if (!ownText(cl[c2])) continue;                                // 无文字，非项
          cnt++;
        }
      }
      if (cnt < 2) continue;
      bands.push(el);
    }
    // 条带 → 找条带内的「项组」：优先取列表容器（ul/ol/nav/dl），
    //   没有列表容器时把条带本身当组。
    for (var bi = 0; bi < bands.length; bi++) {
      var band = bands[bi];
      var br = band.getBoundingClientRect();
      var groupEls = band.querySelectorAll('ul, ol, dl, nav, [role="menu"], [role="menubar"], [role="tree"]');
      var list = [];
      for (var gi = 0; gi < groupEls.length; gi++) {
        var ge = groupEls[gi];
        var gr = ge.getBoundingClientRect();
        if (!gr.width || !gr.height) continue;
        if (isHidden(ge)) continue;
        list.push(ge);
      }
      if (!list.length) list = [band];
      for (var li2 = 0; li2 < list.length; li2++) {
        var g = list[li2];
        var gr2 = g.getBoundingClientRect();
        if (!gr2.width || !gr2.height) continue;
        // 组内收集「项」：没有更深可点项的候选（li + onclick 的写法也算项）
        var items = [];
        var seen = {};
        var cands = g.querySelectorAll(CLICKABLE + ', li, [role="menuitem"], [role="treeitem"]');
        for (var ci = 0; ci < cands.length; ci++) {
          var c = cands[ci];
          var cr3 = c.getBoundingClientRect();
          if (!cr3.width || !cr3.height) continue;
          if (isHidden(c)) continue;
          if (c.querySelectorAll(CLICKABLE).length > 0) continue;   // 容器，跳过
          var t = ownText(c);
          if (!t || t.length > 24) continue;
          if (seen[t]) continue;
          seen[t] = true;
          items.push(t);
        }
        if (items.length < 2) continue;
        // 方位：按**条带**的位置（组可能不贴边）
        var key;
        if (br.top < vh * 0.05 && br.width >= vw * 0.5) key = 'top';
        else if (br.left < vw * 0.14) key = 'side';
        else if (br.right > vw * 0.86) key = 'right';
        else key = 'other';
        if (!out[key] || items.length > out[key].length) out[key] = items;
      }
    }
    return out;
  } catch (e) { return {}; }
}
`;

/**
 * 内容指纹脚本（落地判定用）。
 *
 * ## 为什么不能用 body.innerText 前 300 字符（2026-10-26 真机实测缺陷）
 * 后台首页的**导航区文本通常排在 body 最前**（侧栏菜单 + 顶栏部件），
 * 前 300 字符几乎全是导航文本 → **内容区变化落在窗口之外 → 指纹不变 → landed=false
 * → 真菜单被判死**（实测真实 ruoyi：探索只产出 2 个节点，且都是污染节点）。
 * 这是**通用缺陷**：任何「导航区文本长 + 内容区靠后」的后台都会中招。
 *
 * ## 本脚本的判据
 *   ① **聚焦内容区**：主 frame 先识别并**排除全局导航区**（几何 + 结构），只对剩余可见文本做指纹；
 *      子 frame（tab 型系统的功能页）内部即内容区，不做排除。
 *   ② **全量散列**：不再截断前 N 字符 —— 内容区任何位置变化都会改变指纹。
 *   ③ **抗动态数字**：连续数字统一骨架化为 '#'（时间、计数、ID 不再造成假变化）。
 *   ④ **不含元素总数**：元素数随轮播/虚拟列表浮动 → 不参与指纹。
 *
 * @returns 字符串表达式 `(function (isMain) { ... })` —— 调用方需自行拼接实参
 *          （`(${src})(${isMain ? 'true' : 'false'})`），保持字符串求值以免疫 keepNames。
 */
/**
 * 内容区指纹的**函数体片段**（单一真源）。
 *
 * 定义 `__tpContentFingerprint(isMain)`：聚焦内容区（主 frame 排除全局导航区）、
 * 全量散列、数字骨架化 —— 用于落地判定。
 *
 * 抽成片段而非独立脚本，是为了能被 `getManualRecorderScript` **内联复用**，
 * 避免录制器里出现第三份指纹实现（历史上两份脚本漂移出过事故）。
 */
const CONTENT_FINGERPRINT_FN = `
/**
 * 内容区指纹（单一真源）。**可作用于任意文档**（支持 iframe 穿透）。
 *
 * @param isMain   是否主 frame（主 frame 排除全局导航区；子 frame 内部即内容区）
 * @param doc      目标文档（默认当前 document）
 * @param view     目标视口 window（默认当前 window）—— 必须与 doc 配套！
 * @param vw/vh    目标视口宽高（默认取 view 的）
 */
function __tpContentFingerprintIn(doc, view, isMain, vw, vh) {
  try {
    var D = doc || document;
    var W = view || window;
    var VW = vw || W.innerWidth || D.documentElement.clientWidth || 1;
    var VH = vh || W.innerHeight || D.documentElement.clientHeight || 1;
    var regions = isMain ? __tpNavShell(__tpNavRegions(VW, VH, D), VW, VH) : [];
    var isHidden = function (el) {
      var s = W.getComputedStyle(el);
      if (!s) return false;
      if (s.display === 'none' || s.visibility === 'hidden' || s.opacity === '0') return true;
      var r = el.getBoundingClientRect();
      return !(r.width > 0 && r.height > 0);
    };
    var h = 5381;
    var push = function (str) {
      for (var i = 0; i < str.length; i++) { h = ((h * 33) ^ str.charCodeAt(i)) >>> 0; }
    };
    if (!D.body) return 'nobody';
    var walker = D.createTreeWalker(D.body, NodeFilter.SHOW_TEXT, null);
    var node;
    while ((node = walker.nextNode())) {
      var parent = node.parentElement;
      if (!parent) continue;
      if (isHidden(parent)) continue;
      if (regions.length && __tpInNav(parent, regions)) continue;
      var t = (node.nodeValue || '').replace(/\\s+/g, ' ').trim();
      if (!t) continue;
      push(t.replace(/\\d+/g, '#'));
      push('|');
    }
    return h.toString(16);
  } catch (e) { return 'err'; }
}
/** 便捷入口：当前文档 + 当前视口 */
function __tpContentFingerprint(isMain) {
  return __tpContentFingerprintIn(document, window, isMain);
}
`;

/**
 * 内容指纹脚本（落地判定用）。
 *
 * ## 为什么不能用 body.innerText 前 300 字符（2026-10-26 真机实测缺陷）
 * 后台首页的**导航区文本通常排在 body 最前**（侧栏菜单 + 顶栏部件），
 * 前 300 字符几乎全是导航文本 → **内容区变化落在窗口之外 → 指纹不变 → landed=false
 * → 真菜单被判死**（实测真实 ruoyi：探索只产出 2 个节点，且都是污染节点）。
 * 这是**通用缺陷**：任何「导航区文本长 + 内容区靠后」的后台都会中招。
 *
 * ## 本脚本的判据
 *   ① **聚焦内容区**：主 frame 先识别并**排除全局导航区**（几何 + 结构），只对剩余可见文本做指纹；
 *      子 frame（tab 型系统的功能页）内部即内容区，不做排除。
 *   ② **全量散列**：不再截断前 N 字符 —— 内容区任何位置变化都会改变指纹。
 *   ③ **抗动态数字**：连续数字统一骨架化为 '#'（时间、计数、ID 不再造成假变化）。
 *   ④ **不含元素总数**：元素数随轮播/虚拟列表浮动 → 不参与指纹。
 *
 * @returns 字符串表达式 `(function (isMain) { ... })` —— 调用方需自行拼接实参
 *          （`(${src})(${isMain ? 'true' : 'false'})`），保持字符串求值以免疫 keepNames。
 */
/**
 * **导航组「当前激活项」识别脚本**（导出供单测同步调用）。
 *
 * 返回的脚本接受 `(vw, vh)`，返回 `{ text, group, itemCount, color, modalColor } | null`。
 *
 * ## 判据（纯视觉 + 结构，零类名 / 零文案清单 / 零系统名）
 *   同一导航组内，通常项的 `color` 相同（众数），
 *   而**当前激活项**的 `color` 与众数不同（高亮色）⇒ 唯一离群项 = 激活项。
 *
 * ⚠ **只看 color**（真实 ruoyi 实测）：顶栏「收起菜单」fontWeight=400 而其余 600
 *   ⇒ 看 fontWeight 会误伤顶栏部件；但它们 color 全同 ⇒ 0 离群 ⇒ 安全。
 * ⚠ **必须唯一**：离群项多于 1 个 ⇒ 无法判定 ⇒ 返回 null（宁缺勿造）。
 *
 * @param opts.vw 视口宽（默认取 window.innerWidth）
 * @param opts.vh 视口高（默认取 window.innerHeight）
 */
export function getActiveNavItemScript(opts: { vw?: number; vh?: number } = {}): string {
  const vw = opts.vw ?? 0;
  const vh = opts.vh ?? 0;
  return `
    (() => {
      ${NAV_REGION_JS}
      var w = ${vw} || window.innerWidth || document.documentElement.clientWidth || 1;
      var h = ${vh} || window.innerHeight || document.documentElement.clientHeight || 1;
      return __tpNavActiveItem(w, h, document);
    })()
  `;
}

export function getContentFingerprintScript(): string {
  return `
(function (isMain) {
  try {
    ${NAV_REGION_JS}
    ${CONTENT_FINGERPRINT_FN}
    return __tpContentFingerprint(isMain);
  } catch (e) { return 'err'; }
})
`;
}

/**
 * 「本次落地的那一个 iframe」的判定 —— **纯函数**（无 DOM 依赖，可直接单测）。
 *
 * ## 单一真源
 * 本函数既是 **Node 侧导出的纯逻辑**（供单测直接调用），
 * 又被**原样注入浏览器脚本**（`getManualRecorderScript` 内联 `${PICK_LANDED_IFRAME_FN}`）
 * ⇒ **只有一份实现**，不会像历史上两份几何脚本那样漂移。
 *
 * ## 输入快照形状（iframeStates() 产出）
 *   `{ el, src, area, sameOrigin, strict }`
 *   · el     = iframe 元素（**身份**比对用，不是 src 字符串）
 *   · src    = 该 iframe 当前地址
 *   · strict = 严格可见（未隐藏 ∧ 未移出视口 ∧ 面积>0）
 *   · area   = 面积
 *
 * ## 判定顺序（行为判据优先，零类名 / 零系统名 / 零文案清单）
 *   ① **已有元素地址变了** → 它就是本次落地的承载者
 *      （tab-iframe 系统复用同一 iframe 换 src —— 最常见）。
 *   ② **新出现的元素**（新开页签）→ 它是本次落地的承载者。
 *   ③ 都没有 → 返回 null（内容不在 iframe 里 ⇒ SPA / 主 frame 内容）。
 *
 * 同类候选中：**优先严格可见**（未被隐藏、未被移出视口），再比**面积**。
 */
export function pickLandedIframe<T extends { el: unknown; src: string; area: number; strict: boolean }>(
  before: T[],
  after: T[],
): T | null {
  const prev = before ?? [];
  const now = after ?? [];
  let changed: T | null = null;
  let fresh: T | null = null;
  const prevEls = prev.map((p) => p.el);
  for (const st of now) {
    if (prevEls.indexOf(st.el) < 0) {
      // 新出现的元素（新开页签）
      if (
        !fresh ||
        (st.strict && !fresh.strict) ||
        (st.strict === fresh.strict && st.area > fresh.area)
      ) {
        fresh = st;
      }
      continue;
    }
    const old = prev.find((p) => p.el === st.el);
    if (old && old.src !== st.src) {
      // 同一元素换了地址（tab-iframe 复用 iframe 换 src）
      if (
        !changed ||
        (st.strict && !changed.strict) ||
        (st.strict === changed.strict && st.area > changed.area)
      ) {
        changed = st;
      }
    }
  }
  // ① 地址变了（换页）优先于 ② 新开页签 —— 前者是「同一承载者换内容」，
  //    后者可能只是系统顺手开的新页签（未必是用户点的那个）。
  return changed ?? fresh ?? null;
}

/**
 * `pickLandedIframe` 的**浏览器侧函数体**（注入脚本用）。
 *
 * ⚠ 必须与 Node 侧实现**逐字等价**（单一真源）——
 *   故此处由 `pickLandedIframe.toString()` 生成，杜绝第二份实现漂移。
 */
const PICK_LANDED_IFRAME_FN = `
function __tpPickLandedIframe(before, after) {
  var prev = before || [];
  var now = after || [];
  var changed = null;
  var fresh = null;
  var prevEls = prev.map(function (p) { return p.el; });
  for (var i = 0; i < now.length; i++) {
    var st = now[i];
    if (prevEls.indexOf(st.el) < 0) {
      if (!fresh || (st.strict && !fresh.strict) || (st.strict === fresh.strict && st.area > fresh.area)) {
        fresh = st;
      }
      continue;
    }
    var old = null;
    for (var j = 0; j < prev.length; j++) { if (prev[j].el === st.el) { old = prev[j]; break; } }
    if (old && old.src !== st.src) {
      if (!changed || (st.strict && !changed.strict) || (st.strict === changed.strict && st.area > changed.area)) {
        changed = st;
      }
    }
  }
  return changed || fresh || null;
}
`;

/**
 * 页面内「具体功能点」抽取脚本（浏览器内执行，返回 RawAction[]）。
 *
 * @param excludeGlobalNav
 *   · `true`（主 frame / 纯 SPA / 顶层 URL 直达）：排除全局导航区（侧栏 + 顶栏），只采内容区控件。
 *   · `false`（子 iframe / tab 型系统的功能页）：iframe 内**就是内容区**，
 *     绝不能用主 frame 视口做几何剔除 —— iframe 局部视口极小，其内元素几乎都「贴边」，
 *     会把内容区整块误判成侧栏 → 按钮全被剔除（此坑已踩过）。
 *     此时改用 **ARIA 导航语义**（role=navigation/menubar/tree）做保守排除。
 *
 * 其余规则（表格行内操作链排除 / 分页排除 / 纯容器排除 / 稳定 selector 构造）见脚本内注释。
 */
/**
 * 页面内按钮抽取的**函数体片段**（单一真源）。
 *
 * 定义 `__tpExtractActions(excludeGlobalNav)`：扫描整页交互元素、排除导航区与
 * 表格行内操作链与分页控件、排除纯容器、构造稳定 selector。
 *
 * 抽成片段而非独立脚本，是为了能被 `getManualRecorderScript` **内联复用**，
 * 避免录制器里出现第三份抽取实现（历史上两份脚本漂移 → iframe 场景按钮全灭）。
 */
const ACTION_EXTRACT_FN = `
function __tpExtractActions(excludeGlobalNav, doc, viewControlSource) {
  try {
    // D = 目标文档：默认当前文档；传 doc 则在**另一个文档**（如主 frame 穿透进同源 iframe）里采集。
    const D = doc || document;
    // ⚠ **视口必须取「元素所属文档」自己的视口**：
    //   getBoundingClientRect 永远相对**元素所在文档**的视口；
    //   若用当前 window 的尺寸去比较 iframe 内元素的坐标，坐标系不一致 → 判据失真。
    const DV = D.defaultView || window;
    const vw = DV.innerWidth || D.documentElement.clientWidth || window.innerWidth || 1;
    const vh = DV.innerHeight || D.documentElement.clientHeight || window.innerHeight || 1;
    // 通用控件选择器：button / a[href] / input[button|submit] / [role=button] / 含 btn 类（通用 UI 约定，非系统指纹）
    const SEL = 'button, a[href], input[type="button"], input[type="submit"], [role="button"], [class*="btn"]';
    // 全局导航区（侧栏/顶栏）—— 仅主 frame 场景排除。
    // ⚠ 复用共享判据 __tpNavRegions/__tpNavShell（与内容指纹、录制器**同一份**实现），
    //   避免本文件内出现第二份几何口径而漂移（历史上两份脚本漂移 → 按钮全灭）。
    const navRegions = excludeGlobalNav
      ? __tpNavShell(__tpNavRegions(vw, vh, D), vw, vh)
      : [];
    const inNav = (el) => {
      for (const nr of navRegions) { if (nr.contains(el)) return true; }
      return false;
    };
    // iframe 模式下的保守排除：ARIA 导航语义容器（role=navigation/menubar/tree）。
    // 只用 ARIA 标准 role，不用任何框架类名。
    const ariaNav = (el) => {
      let p = el;
      for (let d = 0; p && d < 8; d++) {
        const role = (p.getAttribute && (p.getAttribute('role') || '')) || '';
        if (role === 'navigation' || role === 'menubar' || role === 'tree') return true;
        p = p.parentElement;
      }
      return false;
    };
    /**
     * 页脚区域判定（**标准语义**，零类名、零文案）：
     *   footer 标签 / role=contentinfo 地标 —— 两者都是 HTML/ARIA 标准页脚语义。
     *   页脚里通常是版权、品牌、协议链接 —— **每个页面都重复出现**的全局构件，
     *   不是「该页的功能点」（实测真实系统：页脚品牌链接随每页重复被采成功能点）。
     *   ⚠ **弹窗内的 footer 例外**：弹窗底部是「确认/取消」操作区，属真实功能点 →
     *     若其祖先是 dialog（原生标签或 role=dialog）则不排除。
     */
    const inFooter = (el) => {
      const f = el.closest ? el.closest('footer, [role="contentinfo"]') : null;
      if (!f) return false;
      if (f.closest('dialog, [role="dialog"]')) return false;
      return true;
    };
    /**
     * **可见表头单元格文本集合**（标准结构：th / role=columnheader，零类名）。
     *
     * 用途：识别「**字段枚举面板**」—— 例如表格工具栏里的「列设置」下拉，
     * 它把**表格自己的列名**（用户ID / 登录名称 / …）平铺出来。
     * 那不是页面功能点（用户不会去点列名），而是**数据结构的呈现**。
     * 判据完全基于「表头单元格 ↔ 候选元素文本」的对应关系，与具体系统无关。
     */
    const headerTexts = [];
    const headerEls = D.querySelectorAll('th, [role="columnheader"]');
    for (let hi = 0; hi < headerEls.length; hi++) {
      const he = headerEls[hi];
      const hst = DV.getComputedStyle ? DV.getComputedStyle(he) : window.getComputedStyle(he);
      if (hst.display === 'none' || hst.visibility === 'hidden' || hst.opacity === '0') continue;
      const hre = he.getBoundingClientRect();
      if (hre.width === 0 || hre.height === 0) continue;
      const htx = (he.textContent || '').replace(/\\s+/g, ' ').trim();
      if (!htx || htx.length > 24) continue;
      if (headerTexts.indexOf(htx) < 0) headerTexts.push(htx);
    }
    /**
     * **「数据表格」检测**（2026-10-29 用户实测反馈：「人工探索缺少列表，
     *   如果有列表的话需要探索出列表」）。
     *
     * ## 为什么需要
     *   「列表」是**页面级功能点**（contracts.ActionKind 的第一个成员 'list'）：
     *   契约里 nav-tree.extractPageActions（自动探索）与
     *   featureEvidenceExplorer（if (hasTable) actionKind = 'list'）
     *   **都有**这条产出路径；只有**人工探索**（录制器）只采按钮 ⇒ 列表页只出
     *   「查询/重置」而**没有「列表」** ⇒ 功能点缺失。
     *
     * ## 判据（与自动探索同口径，纯结构，零类名 / 零文案清单 / 零系统名）
     *   页面存在**表格**：可见 table / [role=grid] / [role=table]
     *   + **≥2 个可见表头单元格**（th / role=columnheader）。
     *   ⚠ **不要求数据行** —— 查询无结果的**空表**也是列表页
     *   （与自动探索侧 featureEvidenceExplorer 的 hasTable 同口径：只看表头）。
     *   ⚠ 「列选择器面板」是 ul[role=menu] > li[role=menuitem]（**不是 table**）
     *   ⇒ 本判据不会把它误当列表页。
     *
     * ## 产出
     *   一个「列表」功能点（kind='list'），selector 指向表格本身。
     */
    const hasDataTable = (() => {
      try {
        const tables = D.querySelectorAll('table, [role="grid"], [role="table"]');
        for (let ti = 0; ti < tables.length; ti++) {
          const tb = tables[ti];
          const tbst = DV.getComputedStyle ? DV.getComputedStyle(tb) : window.getComputedStyle(tb);
          if (tbst.display === 'none' || tbst.visibility === 'hidden' || tbst.opacity === '0') continue;
          const trect = tb.getBoundingClientRect();
          if (!trect.width || !trect.height) continue;
          // 表头：≥2 个可见单元格
          let headCount = 0;
          const heads = tb.querySelectorAll('th, [role="columnheader"]');
          for (let hi2 = 0; hi2 < heads.length; hi2++) {
            const he2 = heads[hi2];
            const hst2 = DV.getComputedStyle ? DV.getComputedStyle(he2) : window.getComputedStyle(he2);
            if (hst2.display === 'none' || hst2.visibility === 'hidden' || hst2.opacity === '0') continue;
            const hr2 = he2.getBoundingClientRect();
            if (!hr2.width || !hr2.height) continue;
            const htx2 = (he2.textContent || '').replace(/\\s+/g, ' ').trim();
            if (!htx2) continue;
            headCount++;
          }
          if (headCount < 2) continue;
          // ⚠ **不要求数据行**（2026-10-29 修正）：
          //   真实列表页查询无结果时就是**空表**（有表头、无数据行）——
          //   它**仍然是列表页**。自动探索侧同一判据
          //   （featureEvidenceExplorer：hasTable = tableInfo.columns.length > 0）
          //   也**只看表头**，两边必须同口径。
          //   而「列选择器面板」是 ul[role=menu] > li[role=menuitem]（**不是 table**）
          //   ⇒ 本判据只查 table/[role=grid]/[role=table]，天然不会把它当列表。
          return true;
        }
        return false;
      } catch (e) { return false; }
    })();
    /**
     * **纯图标按钮**判定：元素自身没有直接文字节点，名称只能来自 title/aria-label。
     * （页面上只显示一个图标，文字藏在属性里 ⇒ 那是「工具构件」而非「文字命令」。）
     */
    const isIconOnlyButton = (el) => {
      for (const cn of Array.from(el.childNodes)) {
        if (cn.nodeType === 3 && (cn.textContent || '').trim()) return false;
      }
      return true;
    };
    /**
     * **是否有导航目标**：a[href] 或表单提交控件 ⇒ 它会**去某个地方** ⇒ 是真功能。
     * （如「管理部门」「收起菜单」是链接，必须保留。）
     */
    const hasNavTarget = (el) => {
      if (el.tagName === 'A' && el.getAttribute('href')) return true;
      const t = (el.getAttribute('type') || '').toLowerCase();
      if (el.tagName === 'INPUT' && (t === 'submit' || t === 'button' || t === 'image')) return true;
      if ((el.getAttribute('role') || '') === 'link') return true;
      return false;
    };
    /**
     * **视图构件通用语义词表**（唯一真源；由 Node 侧以参数注入，避免浏览器侧维护第二份）。
     *
     * ⚠ **通用 UI 语义**（刷新/隐藏/显示/折叠/展开/全屏/列/视图/密度/排序…），
     *   与具体系统/框架无关；**仅用于「不采为功能点」**，不参与菜单/层级识别。
     */
    const __tpViewControlSource = viewControlSource ? new RegExp(viewControlSource, 'i') : null;
    const isViewControlText = (t) => {
      if (!t || !__tpViewControlSource) return false;
      return __tpViewControlSource.test(t);
    };
    /**
     * **表格「行内操作」列判定**（2026-10-29 真实 OA 取证新增）。
     *
     * ## 背景（用户实测反馈）
     *   列表页「操作」列里的按钮（撤回 / 跟踪 / 查看…）**是真实功能点**，
     *   但旧实现把**表格内所有元素**一刀切排除 ⇒ 这些按钮**完全采不到**。
     *   真实 OA「我的流程」列表（50 行 × 10 列）里，操作列有「撤回」「跟踪」两个按钮，
     *   用户明确要求必须采到。
     *
     * ## 为什么不能直接放开表格内元素
     *   表格里还有**数据列链接**（如「流程名称」列每行一个链接，文字 = 该行数据）。
     *   它们是**行数据**而不是**页面级功能点**（每行都不同、点进去是这条记录）。
     *   ⇒ 需要一个能区分「操作列」与「数据列」的**通用**判据。
     *
     * ## 通用判据（结构 + 统计，零类名 / 零系统名 / 零文案清单）
     *   区分「操作列」与「数据列」的**三个互补结构信号**（任一成立即判为操作列）：
     *
     *   **信号 A1 —— 格子里有多个动作**：
     *     操作列的格子常含**多个**动作按钮（编辑 / 删除 / 更多操作）⇒ 该列至少一行
     *     的格子里有 ≥2 个可交互元素。
     *     数据列的格子通常只有**一个**链接 ⇒ A1 不成立。
     *     · 实测真实 ruoyi「用户管理」：操作列某行有 3 个按钮 ⇒ A1 成立；
     *       数据列（登录名称）每行 1 个链接 ⇒ A1 不成立。
     *
     *   **信号 A2 —— 动作文字 ≠ 整格文字**：
     *     操作列里链接文字只是格子的一部分（格子 = 「编辑 删除 更多操作」），
     *     数据列里链接文字**就是**整格文字。
     *     · 实测真实 OA：操作列 A2=**true**；流程名称列 A2=**false**（50/50 行都相等）。
     *
     *   **信号 B —— 每行同一个动作**：
     *     操作列每行的动作**完全相同**（每行都是「查看」/「撤回」）⇒ B 成立。
     *     数据列每行的文字**各不相同**（开票申请/工时补录/请假申请…）⇒ B 不成立。
     *     · 实测真实 OA：操作列 B=**true**（2 种文本 / 50 行）；
     *       流程名称列 B=**false**（14 种文本 / 50 行）。
     *
     * ## 为什么用离散信号而不是「重复率阈值」
     *   重复率（不同文本数 ÷ 行数）在真实数据里**无法一刀切**：
     *     · OA 操作列 2/50 = 0.04     · OA 数据列 14/50 = 0.28
     *     · 小表格操作列 2/3 = 0.67    · 小表格数据列 3/3 = 1.00
     *   单一阈值要么漏掉小表格、要么误判大表格 ⇒ **不可用**。
     *   信号 A1 / A2 / B 都是**离散判定**（个数 / 相等 / 全同），与行数无关 ⇒ 稳定。
     *
     * ## 判定为「操作列」的条件
     *   **A1 成立** 或 **A2 成立** 或 **B 成立** ⇒ 判为操作列。
     *   ⚠ **不设「有交互的行数 ≥ 2」的硬门槛**：
     *     实测真实 ruoyi「用户管理」只有 2 行数据，其中仅 **1 行**有操作按钮
     *     （另一行的操作入口不同）⇒ 硬门槛会把**真操作列**误杀。
     *     按「宁可留噪声也不误杀真功能」的原则去掉硬门槛；
     *     数据列靠 A1/A2/B **三个信号同时不成立**来排除（离散判定 ⇒ 依然稳）。
     *   ⚠ 信号 B 在只有 1 行时**退化**（任何单链接都满足「文本全同」）⇒
     *     故 B **额外要求 rowsWithAct ≥ 2**。
     *
     * ## 覆盖的表格形态（都是标准 HTML 结构，无框架假设）
     *   · 普通 table/tbody/tr/td
     *   · **表格被拆成 header/body 两个 table** 的形态（bootstrap-table 的 fixed-table-*：
     *     实测 OA 的数据行在**另一个** table 里，其 thead 与主 table 的 thead **列序一致**）
     *   · 固定列 / 虚拟滚动（对**每个** table 分别判定 ⇒ 多列表页也覆盖）
     *   · 单元格内**嵌套子表格**（子表格元素不计入本格 ⇒ 互不干扰）
     *
     * ## 返回值
     *   Set<Node>：被判为「行内操作」的可交互元素集合（其余表格内元素仍排除）。
     */
    const collectRowActionEls = () => {
      const result = new Set();
      try {
        const ACT = 'a[href],button,[role="button"],input[type="button"],input[type="submit"],[onclick]';
        /**
         * 取单元格内的**直接**可交互元素（**不含嵌套子表格的元素**）——
         * 否则子表格的动作会被算到父格的列统计里 ⇒ 两个表格互相干扰。
         */
        const directActs = (td) => {
          const out = [];
          const all = td.querySelectorAll(ACT);
          for (let i = 0; i < all.length; i++) {
            const el = all[i];
            // 若该元素位于**嵌套的另一个 table** 内 ⇒ 属于那个子表格，不算本格
            let nested = false;
            let p = el.parentElement;
            for (let d = 0; d < 6 && p && p !== td; d++) {
              if (p.tagName === 'TABLE') { nested = true; break; }
              p = p.parentElement;
            }
            if (!nested) out.push(el);
          }
          return out;
        };
        // ⚠ **对每个 table 分别判定** —— 页面可能有多个列表；
        //   也不依赖「哪个 table 行数最多」（bootstrap-table fixed-header 形态下
        //   表头与数据分属两个 table，数据行在后者 ⇒ 逐个判定天然覆盖）。
        const tables = D.querySelectorAll('table');
        for (let ti = 0; ti < tables.length; ti++) {
          const rows = Array.from(tables[ti].querySelectorAll('tbody tr'));
          // ⚠ **不设「行数 ≥ 2」门槛**：只有 1 行数据的表格里，
          //   操作列按钮同样是真功能点（真实系统常见「搜索无结果」的单行表格）。
          if (rows.length < 1) continue;
          const maxCols = rows.reduce((m, tr) => Math.max(m, tr.children.length), 0);
          for (let ci = 0; ci < maxCols; ci++) {
            const ownTexts = [];
            let rowsWithAct = 0;
            let hasPartialText = false;   // 信号 A2：存在「元素文字 ≠ 整格文字」的行
            let hasMultiAct = false;      // 信号 A1：存在「格子里有 ≥2 个动作」的行
            const els = [];
            for (let ri = 0; ri < rows.length; ri++) {
              const td = rows[ri].children[ci];
              if (!td) continue;
              const cellText = (td.textContent || '').replace(/\\s+/g, ' ').trim();
              const acts = directActs(td);
              if (!acts.length) continue;
              rowsWithAct++;
              // 信号 A1：同一格里多个动作（编辑 / 删除 / 更多操作）
              if (acts.length >= 2) hasMultiAct = true;
              for (let ai = 0; ai < acts.length; ai++) {
                const el = acts[ai];
                const own = Array.from(el.childNodes)
                  .filter((n) => n.nodeType === 3)
                  .map((n) => n.textContent || '')
                  .join('')
                  .replace(/\\s+/g, ' ')
                  .trim();
                if (own) ownTexts.push(own);
                els.push(el);
                if (own && own !== cellText) hasPartialText = true;
              }
            }
            if (rowsWithAct < 1) continue;
            // **信号 B**：该列每行的动作文字**完全相同**（每行都是同一个动作）
            //   ⚠ 只有 1 行时该信号退化（任何单链接都满足「文本全同」）⇒ 额外要求 ≥2 行。
            const distinct = new Set(ownTexts);
            const sameEveryRow =
              rowsWithAct >= 2 && distinct.size === 1 && ownTexts.length >= rowsWithAct;
            // **信号 A1 / A2 / B 任一成立** ⇒ 判为「操作列」
            if (!hasMultiAct && !hasPartialText && !sameEveryRow) continue;
            for (let ei = 0; ei < els.length; ei++) result.add(els[ei]);
          }
        }
      } catch (e) { /* ignore */ }
      return result;
    };
    /** 判为「行内操作」的元素集合（表格内可交互元素白名单） */
    const rowActionEls = collectRowActionEls();
    /**
     * **表格内元素排除**（结构判据，零类名）：
     *   表头/表体/数据行内的链与按钮**随每行数据重复**，不是页面级功能点；
     *   **例外**：被判定为「操作列」的行内按钮（撤回/跟踪/查看…）**是真实功能点**，
     *   用户明确要求必须采集（2026-10-29 实测反馈）。
     */
    const inTableButNotRowAction = (el) => {
      if (!el.closest) return false;
      if (!el.closest('table, thead, tbody, tfoot')) return false;
      return !rowActionEls.has(el);
    };
    const out = [];
    const seen = new Set();
    for (const h of D.querySelectorAll(SEL)) {
      const style = window.getComputedStyle(h);
      const rect = h.getBoundingClientRect();
      if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0' || rect.width === 0 || rect.height === 0) continue;
      // ⚠ **视口外排除**（几何判据，通用）：
      //   元素**横向完全在视口之外**（left ≥ vw 或 right ≤ 0）⇒ 它位于被推出屏幕的
      //   隐藏面板（如收起态的右侧设置抽屉）里 —— 用户无法看到、无法点击，
      //   绝不该作为「该页的功能点」。实测真实纯管理后台：右侧抽屉里的
      //   「清空缓存」按钮随**每个**页面都出现在采集结果里（纯噪声）。
      //   ⚠ **只判横向、不判纵向**：纵向出界（内容在首屏之下）是**正常的可滚动内容**，
      //   那是真实功能点，必须保留；横向出界才是「被移出屏幕」。
      if (rect.left >= vw || rect.right <= 0) continue;
      if (inNav(h)) continue;
      if (ariaNav(h)) continue;
      // 页脚区域排除（标准语义）：版权/品牌/协议链接是全局构件，不是页面功能点
      if (inFooter(h)) continue;
      // 表格内元素排除（结构判据，零类名）：表头/表体/数据行内的链与按钮是
      // **随每行数据重复**的操作，不是页面级功能点。
      // ⚠ **例外**：被判为「操作列」的行内按钮（撤回/跟踪/查看…）**是真实功能点**，
      //   必须采集（2026-10-29 用户实测反馈：「列表的操作列 按钮未采集齐全」）。
      if (inTableButNotRowAction(h)) continue;
      const role = h.getAttribute('role') || '';
      const clsLower = String(h.getAttribute('class') || '').toLowerCase();
      // 分页控件排除（结构语义 + 文本形态，零类名）：页码/首尾页/上下页/跳转条是翻页。
      const inPagerBox =
        (role === 'navigation' && /page|pagination/i.test(h.getAttribute('aria-label') || '')) ||
        /pagination|paginator|pager/.test(clsLower);
      const t0 = (h.textContent || '').replace(/\\s+/g, ' ').trim() ||
        h.getAttribute('aria-label') || h.getAttribute('title') || '';
      const looksLikePage =
        /^\\d+$/.test(t0) ||
        /^(首页|末页|尾页|上一页|下一页|跳转|前往)/.test(t0) ||
        /^[‹›«»]+$/.test(t0) ||
        /^\\.{2,}$/.test(t0) ||
        /^\\d+(\\s+\\d+){1,3}$/.test(t0) ||
        /共\\s*\\d+\\s*条/.test(t0);
      if (inPagerBox || looksLikePage) continue;
      // ===== V. **视图构件排除**（纯图标 + 通用 UI 语义，零类名、零系统指纹）=====
      //
      // 背景（2026-10-27 用户实测反馈：「屏蔽刷新 隐藏 折叠这些非功能的东西」）：
      //   表格/面板工具条上的**纯图标按钮**（自身无文字，名称只来自 title/aria-label）
      //   ——「刷新」「隐藏/显示搜索」「显示卡片视图」「折叠」「刷新部门」……
      //   它们是**视图/工具构件**，不是该页的业务功能点。
      //
      // 判据（三条同时成立才排除，缺一不可 —— 宁可留噪声也不误杀真功能）：
      //   ① **纯图标**：元素自身没有直接文字节点（页面上只显示图标），
      //      名称只能来自 title / aria-label ⇒ 用户看到的是图标，不是文字命令；
      //   ② **无导航目标**：不是 a[href]（有链接 = 导航到某处 = 真功能，如「管理部门」），
      //      也不是表单提交控件 ⇒ 它是**就地**的视图操作；
      //   ③ 命中**视图构件通用语义词表**（刷新/隐藏/显示/折叠/展开/全屏/列/视图…）。
      //      ⚠ 该词表是**通用 UI 语义**（与项目已有的 DANGEROUS_SOURCE 同性质），
      //        与具体系统/框架无关；且**仅用于「不采为功能点」**，
      //        不参与菜单/层级识别（与危险词用法一致）。
      //
      // ⚠ 双重条件的必要性：单靠词表会误杀「刷新数据」这类真功能（文字按钮）；
      //   单靠「纯图标」会误杀「收起菜单」「管理部门」这类真功能（有 href / 文字）。
      // ⚠ 纯图标按钮的 t0 来自 title/aria-label 兜底（自身无文字）⇒ 即它的「名称」
      if (isIconOnlyButton(h) && !hasNavTarget(h) && isViewControlText(t0)) {
        continue;
      }
      // ===== 容器 / 字段枚举面板排除（结构 + 语义判据，零类名、零文案清单）=====
      //
      // 背景（2026-10-27 真实 ruoyi 用户管理页实测 + 浏览器取证）：
      //   ① 「新增 修改 删除 导入 导出」这条**聚合条目** = 按钮组容器（role=group），
      //      它把 5 个子按钮的文字拼在一起被当成一个按钮采了 → 与 5 个单项**重复**；
      //   ② 「用户ID 登录名称 用户名称 部门 邮箱 手机 用户状态 创建时间 操作」
      //      = 表格工具栏的「列选择器」面板，里面平铺的是**表格自己的列名**，
      //      不是页面功能点。
      //
      // R1（容器判据）：元素**自身没有直接文本**（文字全部来自后代）
      //     + 其后代可交互元素的直接文本拼接后 == 自身文本
      //     ⇒ 它是**容器 / 按钮组**，不是一个可点击的功能点。
      //     ⚠ 旧实现只累加「无子节点的叶子后代」；而真实按钮内含 <i> 图标子元素
      //       → 叶子集合为空 → sum 为空 → 容器漏网（这正是聚合重复条目的来源）。
      //
      // R2（字段枚举面板判据）：元素文本里含 **≥2 个可见表头单元格文本**，
      //     且它们覆盖了自身文本的大部分 ⇒ 它在枚举「表格有哪些列」，不是功能点。
      //     额外要求「自身无直接文本」—— 即它是个**纯聚合容器**，避免误杀真实按钮。
      const ownDirectText = (el) => {
        let s2 = '';
        for (const cn of Array.from(el.childNodes)) {
          if (cn.nodeType === 3) s2 += cn.textContent || '';
        }
        return s2.replace(/\\s+/g, ' ').trim();
      };
      const selfOwnText = ownDirectText(h);
      if (!selfOwnText) {
        const parts = [];
        for (const kid of Array.from(h.querySelectorAll(SEL))) {
          const kt = ownDirectText(kid);
          if (kt) parts.push(kt);
        }
        if (parts.length >= 1) {
          const joined = parts.join(' ').replace(/\\s+/g, '');
          const own = t0.replace(/\\s+/g, '');
          if (joined && joined === own) continue;   // R1：容器 / 按钮组
        }
        // R2：字段枚举面板（列选择器）
        if (t0 && headerTexts.length >= 2) {
          let hitCount = 0;
          let hitLen = 0;
          for (const ht of headerTexts) {
            if (t0.indexOf(ht) >= 0) { hitCount++; hitLen += ht.length; }
          }
          const ownLen = t0.replace(/\\s+/g, '').length;
          if (hitCount >= 2 && hitLen >= ownLen * 0.5) continue;
        }
      }
      const tag = h.tagName.toLowerCase();
      if (tag === 'input') {
        const t = (h.getAttribute('type') || '').toLowerCase();
        if (t !== 'button' && t !== 'submit') continue;
      }
      let text = t0 || h.getAttribute('alt') || '';
      if (!text) continue;
      if (text.length > 40) continue;
      // 稳定路径 selector（用例阶段靠它二次导航定位，必须可唯一定位，不能为空）：
      //   规则：id → data-testid → class+tag（同名兄弟用 nth-of-type 消歧）→ 完整结构路径。
      const stateCls = /open|active|selected|disabled|checked|hover|focus|expanded|collapsed|show|hidden/i;
      const stableCls = (h.getAttribute('class') || '').trim().split(/\\s+/)
        .filter((c) => c && !stateCls.test(c)).slice(0, 2).join('.');
      const nthOf = (el) => {
        const p = el.parentElement;
        if (!p) return '';
        const sameTag = Array.from(p.children).filter((c) => c.tagName === el.tagName);
        return sameTag.length > 1 ? ':nth-of-type(' + (sameTag.indexOf(el) + 1) + ')' : '';
      };
      const selfSel = tag + (stableCls ? '.' + stableCls : '') + nthOf(h);
      const finalSel = h.id
        ? '#' + h.id
        : h.getAttribute('data-testid')
          ? "[data-testid='" + h.getAttribute('data-testid') + "']"
          : selfSel;
      let uniqueSel = finalSel;
      try {
        if (D.querySelectorAll(finalSel).length > 1) {
          const parts = [];
          let cur = h;
          while (cur && cur !== document.body && parts.length < 10) {
            let seg = cur.tagName.toLowerCase();
            if (cur.id) { parts.unshift(seg + '#' + cur.id); break; }
            const ccl = cur === h && stableCls ? '.' + stableCls : '';
            parts.unshift(seg + ccl + nthOf(cur));
            cur = cur.parentElement;
          }
          const pathSel = parts.join('>');
          if (pathSel) uniqueSel = pathSel;
        }
      } catch (e) {
        // selector 构造失败时退回 selfSel（至少可定位首元素），不丢节点
      }
      const key = uniqueSel + '|' + text;
      if (seen.has(key)) continue;
      // ⚠⚠ **行内操作按钮按「文本」去重**（2026-10-29 用户实测反馈新增）：
      //   操作列的同一个动作（撤回/跟踪/查看…）在**每一行都重复**
      //   （真实 OA：50 行 × 2 个动作 = 100 个同文本元素）。
      //   若按 selector 去重 ⇒ 产出 **100 条同名功能点** ⇒ 功能点表被灌水。
      //   ⇒ 行内操作按钮**按文本合并成一条**（selector 指向**第一行**的实例，
      //      用例阶段照样能定位到并点击）。
      //   ⚠ 只对**行内操作**按钮生效；表格外的工具栏按钮仍按 selector 去重
      //     （同名不同位置的按钮是两个不同功能点，如两个「新增」）。
      if (rowActionEls.has(h)) {
        const rowKey = 'rowAction|' + text;
        if (seen.has(rowKey)) continue;
        seen.add(rowKey);
      }
      seen.add(key);
      out.push({ text: text, selector: uniqueSel, tag: tag, href: tag === 'a' ? (h.getAttribute('href') || '') : '' });
    }

    // ⚠⚠ **「列表」功能点**（2026-10-29 用户实测反馈：「人工探索缺少列表，
    //   如果有列表的话需要探索出列表」）。
    //
    //   「列表」是**页面级功能点**（contracts.ActionKind 的 'list'）：
    //   自动探索侧早有这条产出路径（nav-tree.extractPageActions 的 hasDataGrid、
    //   featureEvidenceExplorer 的 hasTable ⇒ list），只有**人工探索**只采按钮
    //   ⇒ 列表页只出「查询/重置」而没有「列表」⇒ 功能点缺失。
    //
    //   判据：hasDataTable（可见表格 + ≥2 表头 + ≥1 数据行，纯结构零类名）。
    //
    //   ⚠ **与「列选择器面板」的区别**（上一轮已屏蔽的那个）：
    //     「列选择器」是**表格工具栏上的下拉**（里面平铺的是列名清单），
    //     它不是列表本身；本条指向**表格元素**，二者不冲突。
    if (hasDataTable) {
      let listSel = '';
      try {
        const tables = D.querySelectorAll('table, [role="grid"], [role="table"]');
        for (let ti2 = 0; ti2 < tables.length && !listSel; ti2++) {
          const tb2 = tables[ti2];
          const tbst2 = DV.getComputedStyle ? DV.getComputedStyle(tb2) : window.getComputedStyle(tb2);
          if (tbst2.display === 'none' || tbst2.visibility === 'hidden' || tbst2.opacity === '0') continue;
          const trect2 = tb2.getBoundingClientRect();
          if (!trect2.width || !trect2.height) continue;
          // 稳定选择器：优先 id，其次「唯一路径」（与按钮 selector 同口径）
          if (tb2.id) {
            listSel = '#' + tb2.id;
          } else {
            const segs = [];
            let cur2 = tb2;
            let guard2 = 0;
            while (cur2 && cur2 !== document.body && guard2++ < 10) {
              const tag2 = cur2.tagName.toLowerCase();
              if (cur2.id) { segs.unshift(tag2 + '#' + cur2.id); break; }
              let sameTag = 0;
              let idx = 1;
              let sib = cur2.previousElementSibling;
              while (sib) { if (sib.tagName === cur2.tagName) sameTag++; sib = sib.previousElementSibling; }
              segs.unshift(tag2 + (sameTag ? ':nth-of-type(' + idx + ')' : ''));
              cur2 = cur2.parentElement;
            }
            listSel = segs.join('>');
          }
          // 校验唯一性：命中多个则退到更简的标签选择器
          if (listSel && D.querySelectorAll(listSel).length > 1) {
            const tagOnly = tb2.tagName.toLowerCase();
            listSel = D.querySelectorAll(tagOnly).length === 1 ? tagOnly : '';
          }
          if (listSel) break;
        }
      } catch (e2) { /* 构造失败则用空 selector（仍保留功能点） */ }
      const listKey = (listSel || 'table') + '|列表';
      if (!seen.has(listKey)) {
        seen.add(listKey);
        // ⚠ **插到最前**（2026-10-29）：表格工具栏上还有一个「列」按钮
        //   （列选择器开关，上一轮按用户要求改名「列表」）⇒ 同页会有两个「列表」。
        //   下游去重口径是「同父+同名保留先出现的」⇒ 必须让**表格**那条先出现，
        //   否则「列表」会指向那个按钮而不是表格（语义错，且用例阶段要靠它定位列表）。
        out.unshift({ text: '列表', selector: listSel, tag: 'table', href: '' });
      }
    }
    return out;
  } catch (e) {
    return [];
  }
}
`;

/**
 * 页面内「具体功能点」抽取脚本（浏览器内执行，返回 RawAction[]）。
 *
 * @param excludeGlobalNav
 *   · `true`（主 frame / 纯 SPA / 顶层 URL 直达）：排除全局导航区（侧栏 + 顶栏），只采内容区控件。
 *   · `false`（子 iframe / tab 型系统的功能页）：iframe 内**就是内容区**，
 *     绝不能用主 frame 视口做几何剔除 —— iframe 局部视口极小，其内元素几乎都「贴边」，
 *     会把内容区整块误判成侧栏 → 按钮全被剔除（此坑已踩过）。
 *     此时改用 **ARIA 导航语义**（role=navigation/menubar/tree）做保守排除。
 *
 * 其余规则（表格行内操作链排除 / 分页排除 / 纯容器排除 / 稳定 selector 构造）见 `ACTION_EXTRACT_FN` 内注释。
 */
export function getActionExtractScript(opts: { excludeGlobalNav?: boolean } = {}): string {
  const excludeGlobalNav = opts.excludeGlobalNav !== false;
  return `
    (() => {
      ${NAV_REGION_JS}
      ${ACTION_EXTRACT_FN}
      return __tpExtractActions(${excludeGlobalNav ? 'true' : 'false'}, undefined, ${JSON.stringify(VIEW_CONTROL_SOURCE)});
    })()
  `;
}

/**
 * 完整动作词表（faithful 于参考项目 extractButtonsFromDOM 的意图判定，
 * 补齐了 batch_delete / auth / 重置·配置·设置 / 下载 / 同步 / 注销·强退 / 发布·上传·录入 等）。
 * 顺序即优先级：越靠前越先命中（批量删除必须排在删除之前）。
 */
/**
 * **视图构件通用语义词表**（唯一真源，Node 侧定义 → 注入浏览器脚本）。
 *
 * ## 性质（AGENTS.md HARD RULE #0 合规说明）
 * 这些是**通用 UI 语义**（刷新 / 隐藏 / 显示 / 折叠 / 展开 / 全屏 / 列 / 视图 /
 * 密度 / 排序 / 最大化 …），在**任何**管理系统的工具条上含义都一样，
 * 与具体系统名 / 框架类名 / 厂商无关。
 *
 * ## 用途边界（与危险词 DANGEROUS_SOURCE 完全同性质）
 * **仅用于「不把该控件采为页面功能点」**，
 * **绝不参与菜单/层级/容器识别** —— 因此不构成「按文案识别系统」。
 *
 * ## 为什么要配合「纯图标 + 无导航目标」双重条件
 * 单靠词表会误杀「刷新数据」这类**带文字**的真功能按钮；
 * 单靠「纯图标」会误杀「收起菜单」「管理部门」这类**有链接**的真功能。
 * 三条同时成立（纯图标 ∧ 无导航目标 ∧ 命中词表）才排除 ⇒ 宁可留噪声也不误杀。
 */
export const VIEW_CONTROL_SOURCE =
  '刷新|隐藏|显示|折叠|收起|展开|全屏|最大化|最小化|还原|密度|排序|设置视图|刷新视图|switch|view|refresh|collapse|expand|fullscreen|zoom|density|sort';

/** 视图构件判定（Node 侧，唯一真源） */
export const VIEW_CONTROL_TEXT = new RegExp(VIEW_CONTROL_SOURCE, 'i');

const ACTION_DICTIONARY: Array<{ re: RegExp; kind: ActionKind; label: string }> = [
  // ⚠ **list 必须在最前**（2026-10-27 用户实测反馈：「列表都显示的是 列，你改成列表」）：
  //   表格工具栏上的「列」按钮 = **字段/列表视图选择器**（点开是一张列名清单），
  //   它的业务语义是「列表」而非某个 CRUD 动作 ⇒ kind=list、label=列表。
  //   ⚠ 「列」必须排在最前：否则「列」会被后面的「详情/查看」等规则先命中。
  { re: /^列$|列设置|字段设置|^列表$|列视图|^columns?$|^list$/i, kind: 'list', label: '列表' },
  { re: /新增|添加|创建|新建|发布|上传|录入|保存|提交|create|add|insert|new|save|submit/i, kind: 'create', label: '新增' },
  { re: /批量删除|批量清理|batch\s*delete|batchdelete/i, kind: 'batch_delete', label: '批量删除' },
  { re: /删除|移除|清理|注销|强退|delete|remove|drop/i, kind: 'delete', label: '删除' },
  { re: /修改|编辑|更新|重置|配置|设置|调整|edit|update|setting/i, kind: 'update', label: '修改' },
  { re: /授权|权限|分配角色|auth|permission|role/i, kind: 'auth', label: '授权' },
  { re: /审核|审批|复核|approv|review/i, kind: 'permission', label: '审核' },
  { re: /导出|下载|export|download/i, kind: 'export', label: '导出' },
  { re: /导入|同步|import|sync/i, kind: 'import', label: '导入' },
  { re: /详情|明细|detail/i, kind: 'detail', label: '查看详情' },
  {
    re: /查询|搜索|筛选|刷新|查看|预览|search|query|filter|refresh|view|preview/i,
    kind: 'query',
    label: '查询',
  },
];

/** 把按钮/链接文字归类为 contracts.ActionKind；无匹配按「查看」兜底 */
export function classifyActionType(text: string): { kind: ActionKind; label: string } {
  for (const d of ACTION_DICTIONARY) {
    if (d.re.test(text)) return { kind: d.kind, label: d.label };
  }
  // 纯数字按钮（分页页码）按通用语义归为查询/翻页，不依赖任何系统名
  if (/^\d+$/.test(text)) return { kind: 'query', label: `第${text}页` };
  // ⚠ **other 兜底不再加「查看」前缀**（2026-10-26 用户实测反馈）：
  //   「查看」本身是一个**动作语义**（detail）→ 加在无关按钮上会让标签失真，
  //   且把「展开/折叠」「columns」「CSV TXT MS」这类工具栏按钮显示成
  //   「查看展开/折叠」「查看columns」→ 整个模块树看起来「一坨」（实测截图）。
  //   现：**原样保留按钮文字**（诚实、可读），动作语义仍标 other（表示「非业务动作」）。
  return { kind: 'other', label: text ? text.slice(0, 20) : '未命名操作' };
}

/**
 * 原始动作 → ActionSpec（归一化标签 + 动作语义）。
 *
 * ⚠ **同页同名合并**：同一页面出现两个「删除」按钮（不同 selector）时只保留一个
 * —— 与下游 mergeActions 的既有口径一致（功能点表按「类型:标签」去重），
 * 避免同一功能点重复占行。
 */
export function rawActionsToSpecs(raw: RawAction[], pageUrl?: string): ActionSpec[] {
  const out: ActionSpec[] = [];
  const seen = new Set<string>();
  for (const r of raw) {
    const { kind, label } = classifyActionType(r.text);
    const key = `${kind}:${label}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      label,
      kind,
      selector: r.selector,
      text: r.text,
      url: r.href || pageUrl,
    });
  }
  return out;
}


/**
 * 人工探索录制器脚本（**浏览器内注入**，2026-10-26「人工探索按钮级对齐」新增）。
 *
 * ## 职责
 * 在人工接管浏览器的**每个 frame** 内注入本脚本，各自独立捕获点击：
 *  1. 记录原始点击（文字 / selector / 时间 / 归属菜单 / 动作语义 / DOM 层级信号）；
 *  2. **点击菜单后即时快照**：在**人工当时看到的那一页**内直接读 DOM，
 *     把该页真实按钮全量收下（detect-only，**绝不点击任何按钮**）；
 *  3. **落地判定**：点完必须**真的落地到新页面**才算一个菜单节点
 *     （点「全屏」「消息」这类 UI 部件 → 只记点击，不产节点、不产按钮）。
 *
 * ## 为什么必须逐 frame 注入（关键约束）
 * **跨 frame 的 DOM 事件不冒泡到父 document** —— 只在主 frame 挂 click 监听器的话，
 * iframe 型系统（tab-iframe / AdminLTE 类）里人工点 iframe 内的按钮**根本录不到**。
 * 故本脚本必须注入到主 frame **和每个子 frame**（由调用方用 `evaluateInFrames` 逐 frame 注入）。
 *
 * ## 为什么落地判定用「内容区指纹」而不是 body 文本前 N 字符
 * 后台首页的**导航区文本通常排在 body 最前**，前 300 字符几乎全是导航文本
 * → 内容区变化落在窗口之外 → 指纹恒不变 → 真菜单被判死（已在第一次探索实测确认）。
 * 本脚本复用 `CONTENT_FINGERPRINT_FN`（聚焦内容区、排除导航区、全量散列、数字骨架化）。
 *
 * ## 判据类型（AGENTS.md HARD RULE #0）
 * 只有三类：**结构**（标签/ARIA/列表语义）、**几何**（相对该 frame 视口的比例）、
 * **行为**（点击后是否真的落地）。**零系统名 / 零框架类名 / 零文案清单。**
 *
 * @param settleMs 点击后等待渲染稳定再采按钮的时长（毫秒）
 * @returns 可直接 `frame.evaluate(<脚本>)` 的字符串表达式
 */
export function getManualRecorderScript(settleMs = 700): string {
  return `
(function () {
  try {
    var SETTLE_MS = ${Math.max(100, settleMs)};
    if (window.__tpRecorder) { try { document.removeEventListener('click', window.__tpRecorder, true); } catch (e) {} }
    window.__tpClicks = window.__tpClicks || [];
    window.__tpLastMenu = '';
    // ⚠ **录制会话起点**（补采项用它排到点击流最前，见 synthesizeActiveItem）
    if (!window.__tpSessionStart) window.__tpSessionStart = Date.now();

    // ---- 可点击元素（HARD RULE #0：只用标准元素 + ARIA role，禁止框架类名）----
    var SEL = 'a[href],button,[role="button"],[role="tab"],[role="menuitem"],input[type="button"],input[type="submit"]';

    /**
     * **导航区内的「宽口径可点项」判定**（2026-10-27 真实 OA 形态取证）。
     *
     * ## 为什么需要
     *   有些系统的顶栏/侧栏菜单项**不是** a[href]/button/[role=button] ——
     *   可能是 li/div/span + onclick，甚至只有文字没有链接。
     *   旧实现的 closest(SEL) 找不到它们 ⇒ **点击被完全丢弃**（连日志都没有）
     *   ⇒ 用户「点了顶栏一级菜单，但列表里没有」。
     *
     * ## 判据（结构 + 几何，零类名、零文案清单、零系统名）
     *   ① 该元素**在导航区内**（贴边条带：顶栏横贯 / 侧栏窄条 —— 复用 __tpQuickEdge，
     *      几何范围天然限定了「只有导航区的元素会被放宽」）；
     *   ② 它**自身有可读文字**（不是纯图标、不是容器）；
     *   ③ 它**不含更深层的可点项**（否则它是容器，文字来自后代）。
     *
     * ## 为什么只在导航区内放宽（噪声控制）
     *   内容区放宽会把表格里的每个 td、每个文本段落都变成"可点项" ⇒ 噪声暴涨。
     *   几何限定后，放宽范围**只有导航区那一小块** ⇒ 噪声可控。
     *   且最终是否产节点仍由**落地判定**兜底（点了不换页 ⇒ 不是菜单）。
     */
    var isNavLooseClickable = function (el) {
      // ② 自身有可读文字
      var t = textOf(el);
      if (!t || t.length > 40) return false;
      // ③ 不含更深层可点项（是容器而非项）
      if (el.querySelectorAll(SEL).length > 0) return false;
      // ① 在导航区内（自身或祖先贴边）
      var vw = window.innerWidth || document.documentElement.clientWidth || 1;
      var vh = window.innerHeight || document.documentElement.clientHeight || 1;
      var p = el, d = 0;
      while (p && p !== document.body && d < 8) {
        var r = p.getBoundingClientRect ? p.getBoundingClientRect() : null;
        if (r && r.width > 0 && r.height > 0 && __tpQuickEdge(r, vw, vh)) return true;
        p = p.parentElement; d++;
      }
      return false;
    };

    var isVisible = function (n) {
      if (!n) return false;
      if (n.getAttribute && n.getAttribute('aria-hidden') === 'true') return false;
      var r = n.getBoundingClientRect ? n.getBoundingClientRect() : null;
      if (r && (r.width === 0 || r.height === 0)) return false;
      return true;
    };

    var textOf = function (n) {
      if (!n) return '';
      var aria = n.getAttribute ? n.getAttribute('aria-label') : '';
      if (aria && aria.trim()) return aria.trim().slice(0, 40);
      var direct = '';
      if (n.childNodes) {
        for (var i = 0; i < n.childNodes.length; i++) {
          if (n.childNodes[i].nodeType === 3) direct += n.childNodes[i].textContent;
        }
      }
      direct = (direct || '').replace(/\\s+/g, ' ').trim();
      if (direct) return direct.slice(0, 40);
      return (n.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 40);
    };

    var describe = function (n) {
      if (!n) return '';
      if (n.id) return '#' + n.id;
      if (n.className && typeof n.className === 'string' && n.className.trim()) {
        return '.' + n.className.trim().split(/\\s+/).join('.');
      }
      return n.tagName ? n.tagName.toLowerCase() : '';
    };

    /**
     * **是否主 frame**（跨域时 window.top 访问会抛错 → catch 后按子 frame 处理）。
     *
     * ⚠ 子 frame 内**不做导航区几何判定**：iframe 的局部视口很小 →
     *   其内元素几乎都「贴边」→ 会被误判成「菜单项」（实测 iframe 内的
     *   「新增」按钮被记成 kind=menu，动作语义丢失）。
     *   子 frame 内**一切都是内容区**，与 page-probe 的 excludeGlobalNav=false 同口径。
     */
    var IS_MAIN = true;
    try { IS_MAIN = (window.top === window); } catch (e) { IS_MAIN = false; }

    /**
     * 导航区判定（几何，与自动探索同口径，零类名）：
     * 侧栏 = 贴边竖向窄条；顶栏 = 贴顶横向矮条。命中 ⇒ 本次点击是「菜单项」。
     * **仅主 frame 生效**（子 frame 内一律视为内容区）。
     */
    var inNavZone = function (el) {
      if (!IS_MAIN) return false;
      var vw = window.innerWidth || document.documentElement.clientWidth || 1;
      var vh = window.innerHeight || document.documentElement.clientHeight || 1;
      var p = el, d = 0;
      while (p && p !== document.body && d < 8) {
        var r = p.getBoundingClientRect ? p.getBoundingClientRect() : null;
        if (r && r.width > 0 && r.height > 0) {
          // ⚠ **阈值必须与 page-probe 的 navRegions 完全一致** —— 统一走共享判据
          //   __tpQuickEdge（单一真源，避免两份字面量漂移）：
          //   侧栏：贴边(0.14/0.86) + 窄(≤0.4vw) + 高(≥0.25vh)
          //   顶栏：贴顶(≤**0.05**vh) + 矮(≤0.22vh) + 宽(≥0.5vw)
          //   **贴顶阈值 0.05 不可放宽到 0.12** —— 实测 SPA 页内容区顶部的工具栏
          //   （top≈76px、高≈30px、宽≈1160）会命中 0.12 判据 → **页面按钮被误判成菜单**
          //   → 动作语义丢失（真实浏览器实测暴露）。
          if (__tpQuickEdge(r, vw, vh)) return true;
        }
        p = p.parentElement; d++;
      }
      return false;
    };

    /**
     * DOM 层级（结构信号，与系统无关）：向上穿过的「列表容器」个数。
     * 用于修正「点击顺序 ≠ 层级」——依次点几个同级 tab 不应被串成深层链。
     */
    var domLevel = function (el) {
      var lvl = 0, p = el.parentElement, d = 0;
      while (p && p !== document.body && d < 12) {
        var tag = p.tagName;
        var role = (p.getAttribute && (p.getAttribute('role') || '').toLowerCase()) || '';
        if (tag === 'UL' || tag === 'OL' || role === 'menu' || role === 'group' || role === 'tree' || role === 'menubar') lvl++;
        p = p.parentElement; d++;
      }
      return lvl;
    };

    /**
     * DOM 祖先菜单链（**权威层级信号**）：真实 ul/li 嵌套里的祖先菜单标题。
     * 只依赖 ul/li 标准列表结构（结构判据，非框架类名）。
     */
    var menuPath = function (el) {
      var path = [];
      var li = el.closest ? el.closest('li') : null;
      var guard = 0;
      while (li && guard++ < 12) {
        var outer = li.parentElement ? li.parentElement.closest('li') : null;
        if (!outer) break;
        var t = '';
        for (var cn = outer.firstChild; cn; cn = cn.nextSibling) {
          if (cn.nodeType === 1 && !/^UL$/i.test(cn.tagName)) t += ' ' + (cn.textContent || '');
        }
        t = t.replace(/\\s+/g, ' ').trim();
        if (t) path.unshift(t.slice(0, 40));
        li = outer;
      }
      return path;
    };

    /**
     * 动作语义分类（**通用业务动词**，与 contracts 的 ModuleNode.actionKind 同枚举；
     * 不含任何系统/框架指纹）。与 Node 侧 classifyActionType 同一套词表。
     */
    var classifyAction = function (t) {
      t = (t || '').trim();
      // ⚠ **list 必须排最前**（与 Node 侧 ACTION_DICTIONARY 同口径）：
      //   「列」= 表格字段/列表视图选择器 ⇒ 业务语义是「列表」。
      if (/^列$|列设置|字段设置|^列表$|列视图|^columns?$|^list$/i.test(t)) return 'list';
      if (/新增|新建|添加|创建|add|create|new/i.test(t)) return 'create';
      if (/批量删除|批量清理|batch\\s*delete/i.test(t)) return 'batch_delete';
      if (/删除|移除|清理|注销|强退|delete|remove/i.test(t)) return 'delete';
      if (/编辑|修改|更新|edit|update/i.test(t)) return 'update';
      if (/授权|权限|分配角色|auth|permission|role/i.test(t)) return 'auth';
      if (/审核|审批|复核|approv|review/i.test(t)) return 'permission';
      if (/重置|清空|reset/i.test(t)) return 'reset';
      if (/详情|查看|detail|view/i.test(t)) return 'detail';
      if (/导入|上传|import|upload/i.test(t)) return 'import';
      if (/导出|下载|export|download/i.test(t)) return 'export';
      if (/查询|搜索|检索|search|query|filter/i.test(t)) return 'query';
      if (/列表|list/i.test(t)) return 'list';
      return 'other';
    };

    ${NAV_REGION_JS}
    ${CONTENT_FINGERPRINT_FN}
    ${ACTION_EXTRACT_FN}
    ${PICK_LANDED_IFRAME_FN}
    // 视图构件通用语义词表（Node 侧唯一真源注入；仅用于「不采为功能点」）
    var __tpViewControlSource = new RegExp(${JSON.stringify(VIEW_CONTROL_SOURCE)}, 'i');

    /**
     * **可见 iframe 的 src 集合**（落地判定的关键信号）。
     *
     * ⚠ tab-iframe 型系统（AdminLTE 类）点菜单的真实落地方式是
     *   **改现有 iframe 的 src**（iframe 数量不变、主 URL 不变、主 frame 内容区文本不变）
     *   → 只看「URL / 指纹 / iframe 数量」三个信号会**全部漏判** → 真菜单被判死。
     *   故必须比较「可见 iframe 的 src 是否变了」。
     *   （真实浏览器实测发现：这是 tab 型系统落地的唯一可观测信号。）
     */
    var visibleIframeSrcs = function () {
      var out = [];
      var ifs = document.querySelectorAll('iframe');
      for (var i = 0; i < ifs.length; i++) {
        var r = ifs[i].getBoundingClientRect();
        if (!r.width || !r.height) continue; // 只看可见的
        out.push(ifs[i].src || '');
      }
      return out.join('|');
    };

    /**
     * **iframe 状态快照**（精确定位「本次落地的那一个 iframe」用）。
     *
     * ## 为什么必须有它（2026-10-29 真实 OA 取证根因）
     *   落地判据③「可见 iframe 的 src 变」只说明「**某个** iframe 变了」，
     *   **没说明变的是哪一个** ⇒ 采按钮时只能靠「DOM 顺序最后一个」去猜。
     *   猜错的后果（真实事故）：
     *     OA 人工探索里，菜单「我的流程」的按钮快照里混进了
     *     「项目总览」页的「我参与/我创建/新建项目」与「问题工单」页的「新建工单」，
     *     且这些按钮的 URL 指向别的页面 ⇒ **功能点与实际系统不符**。
     *   根因是**两处叠加**：
     *     ① 目标 iframe 用「最后一个」猜（DOM 顺序 ≠ 当前激活）；
     *     ② **补采窗口长达 8.4s 且每轮重新解析目标 iframe** ——
     *        用户在这段时间里点了下一个菜单 ⇒ 旧菜单的快照把**新页面的按钮**吸进来，
     *        而合并是「只增不减」⇒ 污染**永久留存**。
     *
     * ## 正解（行为判据优先，零类名/零系统名）
     *   以**元素身份**比对点击前后的地址 ⇒ 精确知道「变的是哪一个 iframe」，
     *   锁定它采按钮；补采时校验「锁定目标没被换页」，一旦换页立即停止补采。
     *
     * @returns Array<{ el, src, area, strict }>
     *   · el     = iframe 元素（身份比对用）
     *   · src    = 该 iframe 当前的地址（同源取 location.href，跨域退回 src 属性）
     *   · area   = 面积（兜底排序用）
     *   · strict = 严格可见（样式未隐藏 ∧ 未被移出视口 ∧ 面积>0）
     */
    var iframeStates = function () {
      var out = [];
      var ifs = document.querySelectorAll('iframe');
      var vw = window.innerWidth || document.documentElement.clientWidth || 1;
      var vh = window.innerHeight || document.documentElement.clientHeight || 1;
      for (var i = 0; i < ifs.length; i++) {
        var el = ifs[i];
        var src = '';
        var sameOrigin = false;
        var cw = null;
        // ⚠ **先判同源再读 location**（跨域读 .location.href 会抛 SecurityError
        //   并在控制台留噪声）—— 同源判定用 document 访问（跨域必抛）。
        try {
          cw = el.contentWindow;
          if (cw && cw.document) {
            sameOrigin = true;
            src = (cw.location && cw.location.href) || (el.getAttribute('src') || '');
          }
        } catch (e) { /* 跨域 */ }
        if (!src) src = el.getAttribute('src') || '';
        var r = el.getBoundingClientRect ? el.getBoundingClientRect() : null;
        var area = r ? r.width * r.height : 0;
        var st = null;
        try {
          st = el.ownerDocument && el.ownerDocument.defaultView
            ? el.ownerDocument.defaultView.getComputedStyle(el)
            : window.getComputedStyle(el);
        } catch (e2) { /* ignore */ }
        var hidden = !!(st && (st.display === 'none' || st.visibility === 'hidden' || st.opacity === '0'));
        var offScreen = !!(r && (r.right <= 0 || r.left >= vw || r.bottom <= 0 || r.top >= vh));
        out.push({
          el: el,
          src: src,
          area: area,
          sameOrigin: sameOrigin,
          strict: !hidden && !offScreen && area > 0,
        });
      }
      return out;
    };

    /**
     * 落地判定（四信号，任一成立即落地）：
     *   ① 主 frame URL 变            —— 真跳页
     *   ② 内容区指纹变              —— 同页切换视图
     *   ③ iframe 数量变              —— 新开了 tab
     *   ④ **可见 iframe 的 src 变**   —— tab-iframe 型系统切换功能页（最常见！）
     * @param before {url, fp, frames, iframeSrcs}
     */
    var landedCheck = function (before) {
      var nowUrl = location.href;
      // ⚠ 结构性信号分支也**必须返回 fp** —— 调用方要用它判断「内容是否已稳定」
      //   （iframe src 立刻变，但功能页内容还在异步加载 ⇒ 不能马上采按钮）。
      var fpNow = __tpContentFingerprint(IS_MAIN);
      // ---- 信号①：主 frame URL 变（真跳页）----
      if (before.url && nowUrl !== before.url) return { landed: true, url: nowUrl, fp: fpNow };
      // ---- 信号②：iframe 数量变（新开 tab）----
      var framesNow = document.querySelectorAll('iframe').length;
      if (typeof before.frames === 'number' && framesNow !== before.frames) {
        return { landed: true, url: nowUrl, fp: fpNow };
      }
      // ---- 信号③：**可见 iframe 的 src 变**（tab-iframe 型切换功能页，最常见）----
      var srcsNow = visibleIframeSrcs();
      if (typeof before.iframeSrcs === 'string' && srcsNow !== before.iframeSrcs) {
        return { landed: true, url: nowUrl, fp: fpNow };
      }
      // ---- 信号④：内容区指纹变（**仅当页面已稳定**才采信）----
      //
      // ⚠ **指纹必须「稳定后再比」**（2026-10-27 真实浏览器实测根因）：
      //   内容区常有**异步加载中间态**（实测：主 frame 从「数据加载中，请稍候...」
      //   变为真实内容），这会让指纹在**页面还没真正换页**时就发生变化。
      //   若直接用「变了就算落地」⇒ **仅展开子菜单的父级菜单**（页面根本没换）
      //   会被误判成落地 ⇒ 采按钮时穿透了**上一个页面**的 iframe
      //   ⇒ 同一批按钮挂到两个父节点下（用户反馈的「按钮存在重复」第二类）。
      //
      //   修法：指纹变化必须**持续**存在（连续两个采样窗口都与「点击前」不同）
      //   才认为是真落地 —— 异步中间态（「数据加载中…」被替换）会在下一个窗口
      //   收敛回稳定值，此时指纹第二次采样若**又变了**说明仍在动 → 继续等；
      //   若第二次采样与第一次**一致**（说明已稳定在中途值）才算落地。
      var fp = fpNow;
      if (before.fp && fp && fp !== before.fp) {
        // 指纹变了 → 需二次确认（页面是否已稳定在中途值）
        return { landed: 'pending', url: nowUrl, fp: fp };
      }
      return { landed: false, url: nowUrl, fp: fp };
    };

    /**
     * **解析「本次落地的那一个 iframe」**（2026-10-29 真实 OA 取证修复核心）。
     *
     * ## 为什么必须解析（而不是「取最后一个可见 iframe」）
     *   OA 是 **tab-iframe 型**系统：主 frame 内**同时存在多个 iframe**
     *   （每个已打开页签一个），且**点下一个菜单会切换/新建 iframe**。
     *   旧实现「从后往前取最后一个有宽高的 iframe」有两个致命问题：
     *     ① **DOM 顺序 ≠ 当前激活**（页签多时必错）；
     *     ② 补采窗口长达 8.4s，**每轮都重新解析** ⇒ 用户在窗口内点了下一个菜单，
     *        旧菜单的按钮快照把**新页面的按钮**吸了进来，且合并「只增不减」
     *        ⇒ **污染永久留存**。
     *   真实后果（OA 真机数据）：菜单「我的流程」的按钮里混进了
     *   「项目总览」页的「我参与/我创建/新建项目」与「问题工单」页的「新建工单」，
     *   且这些按钮的 URL 指向别的页面 ⇒ **功能点与实际系统不符**。
     *
     * ## 正解（行为判据优先，零类名 / 零系统名 / 零文案清单）
     *   按**元素身份**比对点击前后的地址快照，判定「哪一个 iframe 换了页」：
     *     ① **已有元素地址变了** → 它就是本次落地的承载者（tab-iframe 复用同一 iframe 换 src）；
     *     ② **新出现的元素**（新开页签）→ 它是本次落地的承载者；
     *     ③ 都没有 ⇒ **不是 iframe 承载的内容**（SPA / 主 frame 内容）⇒ 不采 iframe。
     *   同类候选中优先「严格可见」（未被隐藏、未被移出视口），再比面积。
     *
     * @param beforeStates 点击前的 iframe 快照（iframeStates()）
     * @returns iframe 状态对象 或 null（表示内容不在 iframe 里）
     */
    var resolveTargetEl = function (beforeStates) {
      return __tpPickLandedIframe(beforeStates, iframeStates());
    };

    var capture = function (e) {
      var t = e.target;
      var el = (t && t.closest) ? t.closest(SEL) : null;
      // ⚠ **宽口径兜底**（2026-10-27 真实 OA 形态）：
      //   导航区里的菜单项可能不是标准可点元素（li/div/span + onclick），
      //   旧实现直接 return ⇒ **点击被完全丢弃**。
      //   这里用「导航区内 + 自身有文字 + 非容器」兜底接住它。
      if (!el) {
        var cand = (t && t.closest) ? t.closest('*') : null;
        if (cand && isNavLooseClickable(cand)) el = cand;
      }
      if (!el || !isVisible(el)) return;
      var text = textOf(el || t);
      // 无文本的图标/装饰元素无法命名 → 诚实跳过，不造假
      if (!text) return;

      var kind = inNavZone(el) ? 'menu' : 'action';
      // ⚠ **本项所属的导航容器方位**（点击前就算）：
      //   在「点击前的导航区项清单」里反查本项文本出现在哪一组 ⇒ 得到 group。
      //   前端据此把「navChange 换组后的项」与「本项」配对。
      var navGroup = undefined;
      var before = {
        url: location.href,
        fp: __tpContentFingerprint(IS_MAIN),
        frames: document.querySelectorAll('iframe').length,
        iframeSrcs: visibleIframeSrcs(),
        // ⚠ **点击前的 iframe 元素身份快照**（2026-10-29 真实 OA 取证修复）：
        //   落地时按**元素身份**比对前后地址 ⇒ 精确知道「哪一个 iframe 换了页」
        //   ⇒ 锁定它采按钮 ⇒ **杜绝把别的页面的按钮吸进本菜单**。
        //   （旧实现「取最后一个可见 iframe」+ 补采每轮重解析 ⇒ 跨页串味。）
        iframeStates: IS_MAIN ? iframeStates() : [],
        // ⚠ **点击前的导航区项清单**（「点击因果」判据的数据源）：
        //   点一级菜单后，**另一个导航容器的项会整体换掉**（OA 形态）：
        //   点「我的办公」→ 侧栏换成「我的流程/已办任务/待办任务」，
        //   点「项目管理」→ 侧栏换成「项目台账/项目进度/立项审批」。
        //   ⇒ 「点击后哪个容器的项变了」= 父子关系的唯一可靠来源
        //   （DOM 上两个容器平级，menuPath 拿不到）。
        navGroups: IS_MAIN ? __tpNavItemGroups(window.innerWidth, window.innerHeight, document) : {},
      };
      // 反查本项在哪个导航组
      try {
        var groups = before.navGroups || {};
        for (var gk2 in groups) {
          if (!Object.prototype.hasOwnProperty.call(groups, gk2)) continue;
          if (groups[gk2].indexOf(text) >= 0) { navGroup = gk2; break; }
        }
      } catch (e) { /* ignore */ }

      var rec = {
        url: location.href,
        text: text,
        selector: describe(el || t),
        timestamp: Date.now(),
        kind: kind,
        domLevel: domLevel(el),
        menuPath: kind === 'menu' ? menuPath(el) : undefined,
        navGroup: kind === 'menu' ? navGroup : undefined,
        parentMenu: kind === 'action' ? (window.__tpLastMenu || undefined) : undefined,
        actionKind: kind === 'action' ? classifyAction(text) : undefined,
        actionSelector: kind === 'action' ? describe(el || t) : undefined,
        actionText: kind === 'action' ? text : undefined,
        // 落地判定与按钮快照在下面异步补齐（等页面渲染稳定）
        landed: false,
        pageActions: undefined,
        // ⚠ **点击因果**：点击后**哪个导航容器的项变了** + 变成的新项
        //   （落地判定通过后填入；用于推导父子关系）
        navChange: undefined,
      };
      window.__tpClicks.push(rec);
      if (kind === 'menu') window.__tpLastMenu = text;

      if (kind !== 'menu') return;

      // 菜单点击 → 等渲染稳定 → 落地判定 → 真落地才采该页全量按钮
      //
      // ⚠ **落地判定语义一律不改**（改它会引入回归）：
      //   ① 主 frame URL 变            —— 真跳页
      //   ② iframe 数量变              —— 新开了 tab
      //   ③ **可见 iframe 的 src 变**   —— tab-iframe 型系统切换功能页（最常见！）
      //   ④ 内容区指纹变（**仅当页面已稳定**才采信）—— 同页切换视图
      // 本段只做一件事：**落地后补采一次按钮并合并**（见下）。
      var finalize = function (res) {
        rec.landed = res.landed;
        rec.url = res.url;
        // 未落地 = UI 部件（如「全屏」「消息」）→ 不产节点、不产按钮
        if (res.landed !== true) return;

        /**
         * **采该页按钮**（detect-only，绝不点击）。
         *
         * ⚠ **采哪一页的按钮**（tab-iframe 型的关键）：
         *   菜单点击发生在**主 frame**（侧栏在主 frame），但**功能页在子 iframe 内**。
         *   若在主 frame 里采 → 采到的是侧栏链接 + 顶栏部件（用户管理/全屏/消息…），
         *   **完全不是该功能页的按钮**（实测）。
         *   故：主 frame 落地后 → 找**可见的同源 iframe**，进它的 document 采；
         *       子 frame 内点击 → 直接采自己（这里就是内容区）。
         */
        /**
         * **本次落地所承载的内容 iframe**（锁定后不再改变）。
         *
         * ⚠ **锁定时机**：落地判定通过（res.landed === true）的时刻，
         *   此刻「点击前 vs 点击后」的 iframe 地址快照可用来**按元素身份**
         *   判定「哪一个 iframe 换了页」⇒ 那就是本次落地的承载者。
         *   锁定后所有补采轮次只从它采 ⇒ **杜绝跨页串味**。
         */
        var lockedTarget = null;
        if (IS_MAIN) {
          try {
            lockedTarget = resolveTargetEl(before && before.iframeStates);
          } catch (e) { lockedTarget = null; }
        }
        /**
         * **锁定目标在锁定那一刻的地址**（漂移检测基准）。
         *
         * ⚠ **为什么必须记地址、不能只记元素**（2026-10-29 真实 OA 取证）：
         *   tab-iframe 系统**复用同一个 iframe 元素换 src** ⇒
         *   补采窗口内用户点了下一个菜单时，**元素还是那个元素，内容已换成新页**！
         *   ⇒ 只锁元素仍会采到新页面的按钮 ⇒ **必须同时锁定地址**。
         *   地址变了 ⇒ 本次落地页已被替换 ⇒ **立即停止补采**（保留已采到的）。
         */
        var lockedSrc = '';
        try {
          if (lockedTarget && lockedTarget.el) {
            var lcw0 = lockedTarget.el.contentWindow;
            lockedSrc = (lcw0 && lcw0.location && lcw0.location.href) || lockedTarget.el.getAttribute('src') || '';
          }
        } catch (e) { lockedSrc = ''; }

        /**
         * **锁定目标是否已漂移**（换页 / 被销毁 ⇒ 停止补采）。
         */
        var targetDrifted = function () {
          if (!IS_MAIN) return false;
          if (!lockedTarget || !lockedTarget.el) return false;
          var alive = false;
          try {
            alive = document.contains ? document.contains(lockedTarget.el) : true;
          } catch (e) { alive = false; }
          if (!alive) return true;    // iframe 被销毁（关页签）⇒ 本页已不在
          if (!lockedSrc) return false;
          var cur = '';
          try {
            var ccw = lockedTarget.el.contentWindow;
            cur = (ccw && ccw.location && ccw.location.href) || lockedTarget.el.getAttribute('src') || '';
          } catch (e2) { cur = ''; }
          if (!cur) return false;
          return cur !== lockedSrc;
        };

        /**
         * **目标文档里是否存在可见表格**（用于「表格还没渲染完 ⇒ 继续等」判据）。
         * 与 __tpExtractActions 里的 hasDataTable 同口径（纯结构，零类名）。
         */
        var targetHasVisibleTable = function (doc) {
          if (!doc) return false;
          try {
            var dv = doc.defaultView || window;
            var tables = doc.querySelectorAll('table, [role="grid"], [role="table"]');
            for (var i = 0; i < tables.length; i++) {
              var tb = tables[i];
              var st = dv.getComputedStyle ? dv.getComputedStyle(tb) : window.getComputedStyle(tb);
              if (st.display === 'none' || st.visibility === 'hidden' || st.opacity === '0') continue;
              var r = tb.getBoundingClientRect();
              if (!r.width || !r.height) continue;
              return true;
            }
            return false;
          } catch (e) { return false; }
        };
        var collectActions = function () {
          var targetDoc = null;
          var targetUrl = res.url;
          if (IS_MAIN) {
            // ⚠⚠ **锁定本次落地的那一个 iframe**（2026-10-29 真实 OA 取证修复核心）。
            //
            // 旧实现「从后往前取最后一个有宽高的 iframe」有两个致命缺陷：
            //   ① DOM 顺序 ≠ 当前激活（页签多时必取错）；
            //   ② **补采每轮都重新解析** ⇒ 补采窗口内用户点了下一个菜单，
            //      旧菜单的快照把**新页面的按钮**吸了进来（且合并只增不减 ⇒ 永久污染）。
            // 真实后果（OA 真机数据）：「我的流程」的按钮里混进「项目总览」的
            // 「我参与/我创建/新建项目」与「问题工单」的「新建工单」。
            //
            // 正解：落地时**按元素身份比对**点击前后地址，锁定「换页的那个 iframe」，
            //      之后所有补采轮次**只从这个锁定的 iframe 采**。
            //      若锁定的 iframe 已不在文档中（被销毁）⇒ 停止补采，绝不取别的 iframe。
            var locked = lockedTarget;
            if (locked && locked.el) {
              var stillThere = false;
              try {
                stillThere = document.contains ? document.contains(locked.el) : true;
              } catch (e0) { stillThere = false; }
              if (stillThere) {
                try {
                  var lcw = locked.el.contentWindow;
                  if (lcw && lcw.document) {
                    targetDoc = lcw.document;
                    // ⚠ **按钮的 URL 必须是功能页自己的地址**（iframe 的地址），
                    //   不是主 frame 的地址 —— 用例阶段靠它导航取证，用主 frame 地址会指错页面。
                    try { targetUrl = lcw.location.href || locked.el.src || targetUrl; } catch (e2) {}
                  }
                } catch (err) { /* 跨域 iframe → 跳过 */ }
              }
            } else {
              // ⚠ **兜底**：地址比对没解析出目标（纯 SPA 切换、或 iframe 在解析后才出现）
              //   ⇒ 退而求其次选「严格可见（同源 ∧ 未隐藏 ∧ 未移出视口）且面积最大」的 iframe。
              //   ⛔ **绝不回退到主 frame 采样**：主 frame 里是**侧栏菜单链接 + 顶栏部件**，
              //   采出来根本不是该功能页的按钮（实测正是如此）。
              //   ⚠ 若主 frame 连一个可见同源 iframe 都没有 ⇒ 说明内容确实在主 frame（SPA）
              //     ⇒ 这时由下方 else 分支（excludeGlobalNav=true）处理，**排除全局导航区**。
              var fb = null;
              try {
                var fs = iframeStates();
                for (var fsi = 0; fsi < fs.length; fsi++) {
                  var fst = fs[fsi];
                  if (!fst.strict || !fst.sameOrigin) continue;
                  if (!fb || fst.area > fb.area) fb = fst;
                }
                if (fb && fb.el) {
                  var fbcw = fb.el.contentWindow;
                  if (fbcw && fbcw.document) {
                    targetDoc = fbcw.document;
                    try { targetUrl = fbcw.location.href || fb.el.src || targetUrl; } catch (e3) {}
                  }
                }
              } catch (e4) { /* ignore */ }
            }
          }
          var raw = [];
          try {
            if (targetDoc) {
              // iframe 内**就是内容区** → 绝不能用主 frame 视口做几何剔除（会全灭）
              raw = __tpExtractActions(false, targetDoc, __tpViewControlSource.source) || [];
            } else {
              // 无 iframe（SPA 场景）→ 在主 frame 内采，但**必须排除全局导航区**
              // （否则会把侧栏菜单链接 + 顶栏部件当成该页的功能点 —— 实测正是如此）
              raw = __tpExtractActions(true, undefined, __tpViewControlSource.source) || [];
            }
          } catch (err) { raw = []; }
          var out = raw.map(function (r) {
            // ⚠ **actionLabel 用分类后的标签**（2026-10-27 用户反馈：「列」应显示为「列表」）。
            //   浏览器侧的 classifyAction 与 Node 侧 classifyActionType 是**同一套词表**
            //   （kind/label 一一对应）⇒ 两者结果一致。
            var k = classifyAction(r.text);
            var lb = r.text;
            if (k === 'list') lb = '列表';
            return {
              text: r.text,
              selector: r.selector,
              url: targetUrl,
              actionKind: k,
              actionLabel: lb,
            };
          });
          out.__targetDoc = targetDoc;   // 供「表格是否渲染完」判据使用
          return out;
        };

        rec.pageActions = collectActions();

        // ⚠ **计算「点击因果」信号**（父子关系的唯一可靠来源，OA 形态必需）：
        //   对比「点击前」与「点击后」的导航区项清单，找出**哪个容器换了**。
        //   rec.navChange = { group: 'side', items: ['项目台账','项目进度','立项审批'] }
        //   ⇒ 前端据此把这些项挂到本次点击的菜单下面。
        //   ⚠ 只认**整体替换**（变化项 ≥ 半数 ⇒ 换了一组）；
        //   局部增删（展开一个子菜单）不算 —— 那是 DOM 祖先链能覆盖的情况。
        try {
          var afterGroups = IS_MAIN
            ? __tpNavItemGroups(window.innerWidth, window.innerHeight, document)
            : {};
          var bg = (before && before.navGroups) || {};
          for (var gk in afterGroups) {
            if (!Object.prototype.hasOwnProperty.call(afterGroups, gk)) continue;
            var bItems = bg[gk] || [];
            var aItems = afterGroups[gk] || [];
            if (!aItems.length) continue;
            // 变化项占比 ≥ 50% ⇒ 视为「这一组被整体替换」
            var changed = 0;
            for (var ai = 0; ai < aItems.length; ai++) {
              if (bItems.indexOf(aItems[ai]) < 0) changed++;
            }
            if (aItems.length >= 2 && changed / aItems.length >= 0.5) {
              rec.navChange = { group: gk, items: aItems };
              break;
            }
          }
        } catch (e) { /* 忽略 */ }

        // ⚠⚠ **持续补采并合并**（2026-10-27 真实浏览器实测根因）：
        //   功能页是**异步加载**的 —— 实测时序（真实 ruoyi 用户管理页）：
        //     t= 923ms → 按钮 8 个，iframe 内容 70 字符（「列」还不存在）
        //     t=2028ms → iframe 内容 146 字符（「列」已渲染）
        //     t=2236ms → iframe 内容 306 字符（全部渲染完）
        //   **只补采一次**会在「渲染完成之前」就采完 ⇒ 后渲染的按钮整批丢失
        //   （实测：补采落在 t≈1620ms，而「列」t≈2028ms 才出现 ⇒ 漏掉）。
        //
        //   修法（**不动落地判定语义**，零回归风险）：
        //   落地后**连续补采若干次**，直到「连续两次采到的按钮集合一致」= 内容已稳定；
        //   每次按 selector+文本**去重合并**（后采到的补上缺失的，不覆盖已有的）。
        //   上限 6 次窗口（6×700ms ≈ 4.2s），超时就以最后一次为准。
        var collectRounds = 0;
        var lastSig = '';
        var stableRounds = 0;
        var mergeMore = function () {
          // ⚠⚠ **漂移闸门**（2026-10-29 真实 OA 取证修复核心）：
          //   补采窗口长达 8.4s。期间用户很可能点了**下一个菜单** ——
          //   此时本次落地页已被替换（tab-iframe 复用同一元素换 src），
          //   若继续补采 ⇒ **把下一个页面的按钮并进本菜单**，
          //   而合并是「只增不减」⇒ **污染永久留存**。
          //   真实后果（OA 真机数据）：「我的流程」里混进「项目总览」的
          //   「我参与/我创建/新建项目」与「问题工单」的「新建工单」。
          //   正解：**漂移即停**，保留已采到的（且已采到的来自正确页面）。
          if (targetDrifted()) return;
          var more;
          try {
            more = collectActions() || [];
          } catch (err) { more = []; }
          var merged = rec.pageActions ? rec.pageActions.slice() : [];
          var seen = {};
          // ⚠ **去重键用「文本」而非 selector+文本**（2026-10-27 实测）：
          //   同一个按钮在**首采**与**补采**时，selector 可能不同 ——
          //   实测「新增」首采是 a.btn.btn-success:nth-of-type(1)、
          //   补采变成 toolbar>a.btn.btn-success:nth-of-type(1)
          //   （DOM 稍变 ⇒ 唯一路径构造结果变了）⇒ 用 selector 会判成两个按钮 ⇒ 重复。
          //   **文本**才是功能的稳定标识（同页同名合并，与 rawActionsToSpecs 同口径）。
          for (var mi = 0; mi < merged.length; mi++) {
            seen[merged[mi].text] = true;
          }
          for (var ni = 0; ni < more.length; ni++) {
            var key = more[ni].text;
            if (seen[key]) continue;
            seen[key] = true;
            merged.push(more[ni]);
          }
          rec.pageActions = merged;
          // 稳定性判据：连续两次的按钮集合一致 ⇒ 内容已渲染完
          var sig = merged.map(function (x) { return x.text; }).join('\u0001');
          if (sig === lastSig) { stableRounds++; } else { stableRounds = 0; }
          lastSig = sig;
          collectRounds++;
          // ⚠⚠ **「表格未渲染完」显式判据**（2026-10-29 真机实测）：
          //   目标文档里**已有可见表格**，但本轮采到的按钮集合里**没有**「列表」项
          //   ⇒ 表格**还没渲染完**（表格一出现，「列表」项必然被采到）
          //   ⇒ 明确未就绪 ⇒ **不许**因「集合看起来稳定」而提前停止。
          //   这比「盲等多轮」更准：稳定但缺表格 = 假稳定。
          // ⚠ 用 **more（本轮原始采集）** 判断，不要用 merged：
          //   merged 的元素是**已映射**的 pageActions（{text, selector, url,
          //   actionKind, actionLabel}）—— **没有 tag 字段** ⇒ 用它判断永远 false。
          var gotList = false;
          for (var li3 = 0; more && li3 < more.length; li3++) {
            if (more[li3].tag === 'table') { gotList = true; break; }
          }
          var tablePending = false;
          try {
            var mdoc = more && more.__targetDoc;
            if (mdoc && targetHasVisibleTable(mdoc) && !gotList) tablePending = true;
          } catch (e4) { /* ignore */ }
          // ⚠⚠ **稳定判据必须「连续 3 轮相同 + 至少 4 轮」**（2026-10-29 真机实测修正）：
          //   真实 ruoyi「用户管理」页的采集时序（Chromium 实测）：
          //     t+1053ms  n=8  [管理部门/搜索/重置/新增/修改/删除/导入/导出]
          //     t+1377ms  n=8  （同上）
          //     t+2389ms  n=10 [.../列表/列]      ← 表格与列按钮**晚到 ~1.3s**
          //   旧判据「连续 2 轮相同即停」会在 t+1377 就收敛 ⇒
          //   **表格类元素整批丢失**（列表页因此没有「列表」功能点）。
          //   ⇒ 表格/列按钮是典型「晚到」元素，必须多等几轮。
          // ⚠ **表格未渲染完 ⇒ 不许停**（假稳定）
          //   tablePending：目标文档里**已有可见表格**却没采到「列表」项
          //   ⇒ 表格渲染了但提取不到 ⇒ 明确未就绪 ⇒ 继续等。
          if (tablePending && collectRounds >= 12) return;   // 表格迟迟不来 ⇒ 放弃等待（防无限等）
          // ⚠⚠ **最少 6 轮才允许因「稳定」而停**（2026-10-29 真机实测）：
          //   真实 ruoyi「用户管理」页，**表格元素本身也是后渲染的**：
          //     t+1.0s~t+3.3s  页面里**还没有 table 元素**
          //     t+3.6s          table 出现 ⇒「列表」与「列」按钮同时可采
          //   ⇒ 表格**未出现**时，「表格可见性」判据无法生效（它是后渲染的），
          //     只能靠**时间下限**兜底：至少 6 轮（≈4.2s）再考虑收敛。
          //   代价仅是录制多花 2-3 秒；收益是不再随机丢表格类功能点。
          if (!tablePending && stableRounds >= 3 && collectRounds >= 6) return;   // 已稳定（且已过时间下限）
          // ⚠ **上限 12 轮**（12×700ms ≈ 8.4s）：实测表格类元素最晚在 t+3.6s 才出现，
          //   8 轮（5.6s）余量太紧 ⇒ 偶发采不到「列表」。宁可多等，不可漏采。
          if (collectRounds >= 12) return;                       // 上限
          setTimeout(mergeMore, SETTLE_MS);
        };
        setTimeout(mergeMore, SETTLE_MS);
      };
      // 落地判定（含「页面稳定后再确认」的二次采样）
      //
      // 指纹类信号需要**连续确认**（pending 的正确语义）：
      //   第 1 次采样：指纹变了但**还没稳定** → 'pending'（可能是异步中间态）；
      //   第 2 次采样：
      //     · 指纹与第 1 次**相同** → **已稳定在中途值** → 判定为真落地 ✓
      //     · 指纹又变了   → 仍在动 → 继续等（最多 4 次窗口）；
      //     · 指纹回到点击前 → 异步中间态的假变化 → **未落地**。
      //
      // ⚠⚠ **2026-10-27 修正**：旧实现里 pending 只会一直等下去，最后判「未落地」——
      //   而「无 href 的菜单项 + 内容区同步换页」这种形态（真实 OA 顶栏 li+onclick）
      //   **永远**走 pending 分支 ⇒ 真菜单被判死 ⇒ 顶栏一级菜单采不到。
      var confirmFingerprint = function (firstFp, attempt) {
        if (attempt >= 4) {
          // 等太久仍未稳定 → 保守判**落地**（宁可多采，也不要漏真菜单）
          finalize({ landed: true, url: location.href });
          return;
        }
        setTimeout(function () {
          var res = landedCheck(before);
          if (res.landed === true) { finalize(res); return; }
          if (res.landed === 'pending') {
            // 与上一次 pending 的指纹比较：**相同 = 已稳定** ⇒ 落地
            if (res.fp && firstFp && res.fp === firstFp) {
              finalize({ landed: true, url: res.url });
              return;
            }
            confirmFingerprint(res.fp, attempt + 1);
            return;
          }
          // landed === false：指纹已回到点击前（异步中间态的假变化）→ 未落地
          finalize({ landed: false, url: res.url });
        }, SETTLE_MS);
      };
      setTimeout(function () {
        var res = landedCheck(before);
        if (res.landed === 'pending') {
          confirmFingerprint(res.fp, 1);
          return;
        }
        finalize(res);
      }, SETTLE_MS);
    };

    /**
     * **激活项补采**（2026-10-28 真实 OA 取证新增）。
     *
     * ## 根因
     *   人工探索是 **detect-only**（只记「用户点过什么」）。
     *   但系统**默认激活**的一级菜单（如 OA 的「我的办公」）**用户根本不需要点**
     *   —— 进页面它就是激活态 ⇒ **永远不会**产生点击记录 ⇒ 模块树里**永远缺失**
     *   （用户实测：二次进入也缺失）。
     *   即使用户去点它，因内容不变会被判 landed=false ⇒ 被前端过滤 ⇒ 同样缺失。
     *
     * ## 做法
     *   启动时 / 每次落地后，检测导航区里的**当前激活项**（__tpNavActiveItem：
     *   组内**颜色离群**项，零类名 / 零文案清单 / 零系统名）。
     *   若它**尚未被记录过**，就**合成**一条菜单记录补进去
     *   （synthetic=true ⇒ 前端据此知道它是「补采」而非「点出来的」）。
     *
     * ## 为什么合成项 landed=true
     *   它就是**当前正在展示**的那一页的入口 ⇒ 落地成立（不是 UI 部件）。
     *
     * ## 去重
     *   文本相同 ⇒ 已记录 ⇒ 不重复补（用户点过它就以点击记录为准）。
     */
    var synthesizeActiveItem = function () {
      try {
        if (!IS_MAIN) return;                    // 子 frame 无全局导航区
        var vw = window.innerWidth || document.documentElement.clientWidth || 1;
        var vh = window.innerHeight || document.documentElement.clientHeight || 1;
        var active = __tpNavActiveItem(vw, vh, document);
        if (!active || !active.text) return;
        // 已记录过 → 不补（用户点过它就以点击记录为准）
        for (var i = 0; i < window.__tpClicks.length; i++) {
          var c = window.__tpClicks[i];
          if (c && c.text === active.text && c.kind === 'menu') return;
        }
        // ⚠ **子组归属**：激活项所在组是「父容器」，**其它组**的项是它的子菜单。
        //   依据（真实 OA 形态取证）：激活的「我的办公」在顶栏（top 组），
        //   而**侧栏**（side 组）此刻显示的「我的流程/已办任务/待办任务…」就是它的
        //   二级菜单 —— 即「父容器激活时，子容器显示的是它的子菜单」。
        //   ⇒ 把其它组当前项写进 navChange ⇒ 前端「点击因果」通道即可把
        //     用户后续点到的侧栏项挂到该父菜单下（与点击换组产生的效果同构）。
        var navChange = undefined;
        try {
          var groups = __tpNavItemGroups(vw, vh, document) || {};
          for (var gk in groups) {
            if (!Object.prototype.hasOwnProperty.call(groups, gk)) continue;
            if (gk === active.group) continue;
            var gItems = groups[gk] || [];
            if (gItems.length < 2) continue;
            navChange = { group: gk, items: gItems };
            break;
          }
        } catch (e2) { /* 忽略 */ }

        var rec = {
          url: location.href,
          text: active.text,
          selector: '',
          // ⚠⚠ **时间戳取「本次录制会话的最早时刻」**（2026-10-28 实测）：
          //   前端「点击因果」映射是**边遍历边建立**的 ⇒ 父菜单必须排在子项**之前**，
          //   否则子项先被处理完、找不到父 → 挂不上。
          //   补采的「默认激活父菜单」在逻辑上是**最先存在**的那个 ⇒ 排最前。
          timestamp: window.__tpSessionStart || (window.__tpSessionStart = Date.now()),
          kind: 'menu',
          domLevel: 0,
          // 顶级激活项 → 空祖先链 = 根级（与「点击因果」的顶级项同口径）
          menuPath: [],
          navGroup: active.group,
          parentMenu: undefined,
          actionKind: undefined,
          actionSelector: undefined,
          actionText: undefined,
          // 它当前就是被展示的那一页 ⇒ 落地成立
          landed: true,
          pageActions: undefined,
          navChange: navChange,
          // ⚠ **合成标记**：前端据此区分「补采的当前页入口」与「用户点出来的项」
          synthetic: true,
        };
        window.__tpClicks.push(rec);
        if (rec.kind === 'menu') window.__tpLastMenu = rec.text;
      } catch (e) { /* 补采失败不影响录制 */ }
    };

    // ⚠ **启动时补采一次**（用户还没点任何东西时，当前激活项就是「默认父菜单」）
    //   延后一点等首屏渲染完（否则导航区还没建好 → 检测不到）。
    setTimeout(synthesizeActiveItem, 400);
    setTimeout(synthesizeActiveItem, 1200);

    window.__tpRecorder = capture;
    document.addEventListener('click', capture, true);
    return true;
  } catch (e) {
    return false;
  }
})()
`;
}
