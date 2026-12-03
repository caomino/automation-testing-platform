/**
 * @file playwright-engine.ts
 * @description McpEngine 的 Playwright 实现（DOM 语义抽象 + 浏览器控制）
 * @frozen v1.0 — 接口冻结；DOM 提取逻辑可按 70 项矩阵持续增强，接口不变
 */
import { chromium, type Browser, type BrowserContext, type CDPSession, type Download, type Frame, type Locator, type Page, type Route, type WebSocket as PlaywrightWebSocket } from 'playwright';
import type { ModuleNode, CaseRow, ExecutionStepResult, ScreenshotRef } from '@test-platform/contracts';
import type { EngineConfig, SemanticNode, BrowserCommand, CaptureEngine, ExploredElement, PlaywrightStorageState, ReadOnlyClickPurpose, ReadOnlyClickResult } from './types.js';
import { randomUUID } from 'node:crypto';
import { basename } from 'node:path';
import { exploreViaMenus } from './menu-explorer.js';
import { semanticNodesToElements } from './semantic-elements.js';
import { toSafeBrowserExpression } from './eval-expr.js';

/**
 * 有头浏览器通用视口下限（R47）。
 *
 * 依据：宽表格最右操作列与双列表单在 <1600px 时会被挤出可视区 / 压成单列，
 * `page-probe` 的「横向完全出界 ⇒ 不可见」判据会把最右按钮剔除 ⇒ 功能点漏采，
 * 用户侧则表现为「页面显示不全」。阈值是几何事实，与具体系统无关
 * （HARD RULE #0：零系统名 / 零页面名 / 零控件清单），
 * 且与「探索前视口 ≥1600px」的既有几何规范一致。
 */
export const VISIBLE_VIEWPORT_MIN = { width: 1600, height: 900 } as const;

/**
 * 有头模式下确保页面视口不低于通用下限。
 *
 * ⭐ R47：R46 只在 CDP 复用分支加了兜底，但人工接管登录窗口走的是 **launch 分支**
 *   （`--start-maximized` 在该环境 Chrome for Testing 下未真正最大化，实测 929×917），
 *   双列表单因此挤成单列 = 用户截图「二次探索直接打开地址显示不全」。
 *   本函数由 launch / CDP 两条有头路径共同调用；`resolveViewport()` 语义保持不变
 *   （不回归无头基线，也不覆盖本来就够宽的窗口）。
 */
export async function ensureVisibleViewport(
  page: Page,
  min: { width: number; height: number } = VISIBLE_VIEWPORT_MIN,
): Promise<void> {
  const current = page.viewportSize?.();
  if (current && current.width >= min.width) return;
  const apply = page.setViewportSize?.bind(page);
  if (!apply) return;
  await apply({ width: min.width, height: min.height }).catch(() => {});
}

/** 浏览器内 DOM 遍历：返回语义节点树（JSON 可序列化）
 *  策略：识别导航容器（NAV/sidebar/menu）提取菜单项作为根模块，
 *  主内容区按容器分组，避免 BODY 单点导致模块树扁平。
 */
export const DOM_WALK = `
(function walk(root) {
  const interactiveTags = new Set(['A','BUTTON','INPUT','SELECT','TEXTAREA','SUBMIT']);
  const containerTags = new Set(['DIV','SECTION','ASIDE','NAV','UL','OL','LI','FORM','TABLE','DETAILS','HEADER','FOOTER','MAIN','ARTICLE']);
  // 通用判据（AGENTS.md HARD RULE #0）：**只用 HTML5 标准元素 + ARIA 标准 role + 几何形态**。
  // 禁止列任何框架/系统类名（历史违规已清除：class*=sidebar / class*=menu / class*=layout /
  // .el-menu / .ant-menu / .n-menu 等）。理由：OA 顶栏 nav 装一级菜单（要收）、
  // ruoyi 顶栏 nav 装部件（要排），类名清单必错其一。
  const navRoles = ['navigation', 'menubar', 'tree'];
  // 无布局引擎（jsdom 单测，rect 恒为 0）时为 false → 几何判据自动跳过，退化为结构判据
  const layoutAvailable = (function () {
    try {
      const r = document.body.getBoundingClientRect();
      return r.width > 0 || r.height > 0;
    } catch (e) {
      return false;
    }
  })();
  function stableSelector(el) {
    if (el.id) return '#' + el.id;
    const dataAttrs = ['data-testid','data-id','data-key','name'];
    for (const a of dataAttrs) { const v = el.getAttribute(a); if (v) return el.tagName.toLowerCase() + '[' + a + '="' + v + '"]'; }
    const parts = []; let n = el;
    while (n && n.nodeType === 1 && parts.length < 4) { parts.unshift(n.tagName.toLowerCase()); n = n.parentElement; }
    return parts.join(' > ');
  }
  /** 几何形态：侧栏=贴边竖向窄条 / 顶栏=贴顶横向矮条；内容主区天然皆不满足。 */
  function isNavZoneShape(el) {
    const r = el.getBoundingClientRect();
    const vw = window.innerWidth || document.documentElement.clientWidth || 1;
    const vh = window.innerHeight || document.documentElement.clientHeight || 1;
    if (r.width <= 0 || r.height <= 0) return false;
    // 贴边约束是必需的：内容区表格列 / 页脚条同样满足"窄/矮"，但不贴边（实测 AntD Pro）。
    if ((r.left <= vw * 0.12 || r.right >= vw * 0.88) && r.width <= vw * 0.45 && r.height >= vh * 0.2) return true;
    if (r.top <= vh * 0.12 && r.height <= vh * 0.15 && r.width >= vw * 0.35) return true;
    return false;
  }
  function hasNavRole(el) {
    // 几何先行：内容主区（既宽又高）不是导航区，从源头排除内容卡片/快捷入口。
    // 兜底：无布局引擎的环境（jsdom 单测，rect 恒为 0）跳过几何判据，退化为结构判据。
    if (layoutAvailable && !isNavZoneShape(el)) return false;
    if (el.tagName === 'NAV') return true; // HTML5 标准语义元素
    const role = (el.getAttribute('role') || '').toLowerCase();
    return navRoles.includes(role);
  }
  function isVisible(el) {
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden') return false;
    const r = el.getBoundingClientRect();
    if (r.width > 0 && r.height > 0) return true;
    // ⛔ 2026-11-15 真机取证修正（只增不改）：原判据只看**自身** rect
    //   ⇒ 浮动/绝对定位子元素导致的「父容器高度塌陷」（自身 rect 高度为 0）
    //   会让**整棵子树**被剪掉 ⇒ 表单字段、工具栏按钮全部采不到
    //   （真机实测：角色管理页表单 5 个可见输入框，DOM_WALK 输出 0 个）。
    //   现补：自身塌陷但**子树内存在真实可见元素**时，仍视为可见（只增不减）。
    //   ⛔ 硬红线不动：display:none / visibility:hidden 一律仍判不可见。
    //   ⚠ 本段位于 DOM_WALK 模板字符串内（浏览器内执行），注释中**不可出现反引号**。
    if (el.children && el.children.length > 0) {
      const candidates = el.querySelectorAll('input,select,textarea,button,a,table');
      for (let i = 0; i < candidates.length; i++) {
        const d = candidates[i];
        const ds = window.getComputedStyle(d);
        if (ds.display === 'none' || ds.visibility === 'hidden') continue;
        const b = d.getBoundingClientRect();
        if (b.width > 0 && b.height > 0) return true;
      }
    }
    return false;
  }
  function toNode(el, skipEls) {
    const tag = el.tagName; const role = el.getAttribute('aria-role') || el.getAttribute('role');
    const text = (el.textContent || '').trim().slice(0, 200);
    const type = el.getAttribute('type') || el.getAttribute('data-type') || undefined;
    // 分离：name 仅取原生 DOM name；aria-label 单独成字段，优先作为可读标签（修复 theSelect 类泄漏）
    const name = el.getAttribute('name') || undefined;
    const ariaLabel = el.getAttribute('aria-label') || undefined;
    const placeholder = el.getAttribute('placeholder') || undefined;
    const href = tag === 'A' ? el.getAttribute('href') : undefined;
    const r = el.getBoundingClientRect();
    const isInput = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
    const isSubmit = (tag === 'BUTTON' && (type === 'submit' || /提交|保存|新增|删除|修改/.test(text))) || type === 'submit';
    const interactive = interactiveTags.has(tag) || !!role || el.onclick != null;
    // 关联 <label> 文本：控件被 label 包裹（closest）时取其可读文本，作为字段标签候选
    const labelFor = (() => {
      const l = el.closest('label');
      const t = l ? (l.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 60) : '';
      return t || undefined;
    })();
    // 显式关联标签：label for="控件id" 文本（HTML 标准关联，**非包裹式**）。
    // 背景（2026-10-27 批次 B）：后台表单大量使用 for 关联而非包裹，
    // 只认 closest('label') 会让这些控件**没有可读标签** → 字段名退化为 DOM name/token
    // → 被 isLeakedToken 整条丢弃 → 表单字段永远采不到。
    // ⚠ 只增不改：原 labelFor 取值与优先级**完全不动**，本项仅在原链全空时补充（见下方 label 优先级）。
    // ⚠ 本函数位于 DOM_WALK 模板字符串内（浏览器内执行），注释中**不可出现反引号**。
    const labelByFor = (() => {
      const id = el.getAttribute('id');
      if (!id) return undefined;
      // 同一 document 内的 label[for] —— 通用 HTML 语义，不涉及任何系统特征。
      // ⚠ 本函数运行在**浏览器内**（DOM 遍历脚本），字符串用普通引号拼接，
      //   不可用反引号模板（会破坏外层脚本字符串）。
      const sel = 'label[for="' + id.replace(/"/g, '\\"') + '"]';
      const explicit = el.ownerDocument && el.ownerDocument.querySelector(sel);
      const t = explicit ? (explicit.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 60) : '';
      return t || undefined;
    })();
    // aria-labelledby → 引用元素的文本（无障碍标准关联）
    const labelByAria = (() => {
      const ids = el.getAttribute('aria-labelledby');
      if (!ids) return undefined;
      const doc = el.ownerDocument;
      if (!doc) return undefined;
      const parts = ids.split(/\s+/).filter(Boolean)
        .map((x) => (doc.getElementById(x)?.textContent || '').trim())
        .filter(Boolean);
      const t = parts.join(' ').replace(/\s+/g, ' ').slice(0, 60);
      return t || undefined;
    })();
    // ⭐ 2026-11-23 真机取证（OA 公户借款/现金借款表单）：
    //   后台表单普遍是「<td>借款单据号：</td><td><input id="loadNo"></td>」，
    //   既没有 label[for] 也没有 aria-label/aria-labelledby ⇒ 上面三条链全空，
    //   label 兜底到 DOM name（loadNo / cashNo …）⇒ 下游 isLeakedToken 判为机器标识符
    //   整条丢弃 ⇒ fields=0 ⇒ create/update 的必填/格式/长度/取消场景全部无法生成。
    //   正解：取**控件所在单元格的前一个兄弟单元格**的可见文本作为标签。
    //   ⚠ 纯 DOM 结构判据：要求前一单元格不含任何交互控件（避免把表格数据行当前置标签），
    //     且文本长度受控（避免把整段单元格内容当字段名）；零系统名 / 零中文文案清单。
    // cellLabelRaw 保留装饰符（* / 冒号）：下方必填判据要看原始 '*'，不能看清洗后的字段名。
    const cellLabelRaw = (() => {
      if (!isInput) return undefined;
      const cell = el.closest('td, th');
      if (!cell) return undefined;
      const prev = cell.previousElementSibling;
      if (!prev || prev.querySelector('input, select, textarea, button, a')) return undefined;
      const t = (prev.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 60);
      return (t && t.length <= 26) ? t : undefined;
    })();
    const labelByCell = (() => {
      if (!cellLabelRaw) return undefined;
      const t = cellLabelRaw
        .replace(/^[*＊:：,，、.\s]+/, '')
        .replace(/[*＊:：,，、.\s]+$/, '')
        .slice(0, 60);
      return (t && t.length <= 24) ? t : undefined;
    })();
    // 表格行选择类复选框（bootstrap-table 的 btSelectAll/btSelectItem 等）：不是业务表单字段，排除出字段采集
    const isSelectionControl =
      tag === 'INPUT' && (type === 'checkbox' || type === 'radio') &&
      /^(btselect(all|item)?|selectall|selectitem|checkall|checkitem|gridselect|rowselection|listselect|batchselect)$/i.test(name || '');
    // —— @T3 字段约束语义（只读抽取） —— //
    const node = {
      tag: tag, role: role || undefined, text: text || undefined, name: name || undefined,
      ariaLabel: ariaLabel, labelFor, labelByFor, labelByAria, labelByCell, isSelectionControl,
      type: type || undefined, placeholder: placeholder, selector: stableSelector(el), href: href || undefined,
      children: [], rect: { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) },
      interactive, isDataControl: isInput || isSubmit,
      ariaHasPopup: el.getAttribute('aria-haspopup') || undefined,
      safeReadOnlyOpener: el.hasAttribute('data-safe-opener') || el.hasAttribute('data-readonly-opener') || el.hasAttribute('data-safe-sample') || el.hasAttribute('data-readonly-sample') || undefined,
    };
    // 必填：required / aria-required / 标签含 * 或「必填」
    // ⭐ 2026-11-23：表格布局表单的标签在前一单元格，同样纳入既有必填判据（只增不改）。
    const reqAttr = el.getAttribute('required') !== null || (el.getAttribute('aria-required') || '').toLowerCase() === 'true';
    const labelText = (() => {
      const l = el.closest('label');
      const base = l ? l.textContent || '' : (el.getAttribute('aria-label') || el.getAttribute('title') || '');
      return cellLabelRaw ? base + ' ' + cellLabelRaw : base;
    })();
    const required = reqAttr || /[*\u2731]/.test(labelText) || /必填|必选/.test(labelText);
    if (required) node.required = true;
    const ro = el.getAttribute('readonly') !== null; if (ro) node.readonly = true;
    const dis = el.getAttribute('disabled') !== null; if (dis) node.disabled = true;
    const ml = el.getAttribute('minlength'); if (ml) node.minLength = parseInt(ml, 10);
    const xl = el.getAttribute('maxlength'); if (xl) node.maxLength = parseInt(xl, 10);
    const mn = el.getAttribute('min'); if (mn && !isNaN(Number(mn))) node.minimum = Number(mn);
    const mx = el.getAttribute('max'); if (mx && !isNaN(Number(mx))) node.maximum = Number(mx);
    const pat = el.getAttribute('pattern'); if (pat) node.pattern = pat;
    const mult = el.getAttribute('multiple') !== null; if (mult) node.multiple = true;
    if (tag === 'INPUT' && (type === 'checkbox' || type === 'radio')) {
      node.checked = !!el.checked;
    }
    // 枚举可选项（select / radio / checkbox-group）
    if (tag === 'SELECT') {
      const opts = Array.from(el.options || []).map((o) => (o.textContent || '').trim()).filter(Boolean);
      if (opts.length) node.options = opts;
    } else if (type === 'radio' || type === 'checkbox') {
      // 同 name 的 radio/checkbox 视为一组枚举
      const grp = el.getAttribute('name');
      if (grp) {
        const sibs = Array.from(el.form ? el.form.querySelectorAll('input[name="' + grp + '"]') : []).map((s) => (s.getAttribute('value') || s.getAttribute('aria-label') || s.getAttribute('title') || s.textContent || '').trim()).filter(Boolean);
        if (sibs.length) node.options = sibs;
      }
    }
    // 表格 / 分页 / 排序 / 筛选语义
    if (tag === 'TABLE') {
      const headCells = Array.from(el.querySelectorAll('th')).map((th) => (th.textContent || '').trim()).filter(Boolean);
      node.columns = headCells;
      const bodyRows = el.querySelectorAll('tbody tr');
      node.rowCount = bodyRows.length;
      // HARD RULE #0：分页识别改用 ARIA 语义（仅打元数据标记，不参与菜单识别）。
      // 兼容两种常见结构：① 分页是表格祖先（角色 navigation/aria-label 含 page）；
      // ② 分页是表格同级兄弟（如 RuoYi 的 .pagination 兄弟 div，在父容器内）。
      const paginationEl = el.closest('[role="navigation"][aria-label], [aria-label*="page" i]')
        || el.parentElement?.querySelector('[role="navigation"][aria-label*="page" i], [aria-label*="page" i], [class*="pagination" i]');
      if (paginationEl) {
        node.hasPagination = true;
        node.paginationInfo = (paginationEl.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 60);
      }
      const sortableHeaders = el.querySelectorAll('[aria-sort], th[aria-sort]');
      if (sortableHeaders.length) {
        node.hasSorting = true;
        node.sortableColumns = Array.from(sortableHeaders).map((h) => (h.textContent || '').trim()).filter(Boolean);
      }
    }
    const className = (el.getAttribute('class') || '').toLowerCase();
    const containers = [];
    const uncovered = [];
    const expanded = el.getAttribute('aria-expanded');
    const addContainer = (kind, extra) => containers.push({ kind, ref: node.selector, selector: node.selector, label: name || text || undefined, ...(expanded === null ? {} : { expanded: expanded === 'true' }), ...extra });
    if (role === 'tab' || /(^|[\\s_-])tabs?([\\s_-]|$)/.test(className)) addContainer('tab', {});
    if (role === 'dialog' || /(^|[\\s_-])dialog([\\s_-]|$)/.test(className)) addContainer('dialog', {});
    if (/drawer/.test(className)) addContainer('drawer', {});
    if (tag === 'DETAILS' || /accordion|collapse/.test(className)) addContainer('collapse', {});
    const isVirtualList = /virtual[-_ ]?list|react-window|vue-virtual|virtualized/.test(className);
    if (isVirtualList) {
      node.isVirtualList = true;
      node.columns = Array.from(el.querySelectorAll('[role="columnheader"], th')).map((h) => (h.textContent || '').trim()).filter(Boolean);
      node.rowCount = el.querySelectorAll('[role="row"], li, [data-index]').length;
      node.hasPagination = false;
      node.hasSorting = false;
      node.hasFilter = false;
      addContainer('virtual_list', {});
    }
    // —— div 自绘表格的列名（批次 B，2026-10-27）——
    // 背景：后台框架（Element / Ant Design 等）常用 div 模拟表格，**没有 table/th 元素**，
    // 原实现只在 tag==='TABLE' 时取列名 ⇒ 这些页面的 columns 恒为空
    // ⇒ 派生不出任何 list.column.* 覆盖键 ⇒ 列表列名永远采不到（真实系统必现）。
    //
    // ⛔ HARD RULE #0：判据只用**通用网格语义**（ARIA role / 结构特征），
    //    **不出现任何框架 class 名**。
    // ⛔ 只增不改：仅在「原路径没取到列名」时补充。
    // ⚠ 本段位于 DOM_WALK 模板字符串内（浏览器内执行），注释中**不可出现反引号**。
    if (!node.columns || node.columns.length === 0) {
      const gridCols = Array.from(el.querySelectorAll('[role="columnheader"]'))
        .map((h) => (h.getAttribute('aria-label') || h.textContent || '').trim())
        .filter(Boolean);
      if (gridCols.length > 0) {
        node.columns = gridCols;
      } else if (!el.closest('table')) {
        // ⭐ R62：结构兜底**只**给「无原生 table 祖先」的 div 自绘网格。
        //   真机事故（OA 已办任务）：tbody / table 被当行容器时，第一条 tr 是数据行，
        //   于是 1 / 童琳 / 2026-11-16 10:13:24 / 4小时21分29秒 这类记录值被写成 columns，
        //   用例 expected 把整表真实数据当表头贴出来。
        //   原生表格只认 th 标签 / ARIA columnheader 表头语义；没有就诚实留空，
        //   绝不拿数据行冒充。纯 DOM 结构判据，零系统名 / 零中文词表。
        // 兜底：结构判据 —— 「表」的定义是**多行、每行单元格数一致**。
        // 采集容器内所有「行候选」（自身子元素 ≥2 且同标签的行），
        // 只在存在 **≥2 行且这些行的单元格数相同** 时才认定为表格，
        // 并取第一行作为表头行。
        //
        // ⛔ 为什么不按文案判断（AGENTS.md HARD RULE #2）：
        //   按钮组/卡片列表的文本也是中文动作词或字段词，按文案列清单会变成
        //   「按文案识别系统」，且文案清单永远追不全。本判据只用**结构**，
        //   在任何系统的任何列表上都成立。
        // ⛔ 为什么能排除按钮组：按钮组只有 1 行 ⇒ 行数 <2 ⇒ 不命中；
        //   卡片列表各卡片内部结构各异 ⇒ 单元格数不一致 ⇒ 不命中。
        const rowCandidates = Array.from(el.children).filter((c) => {
          if (!/^(DIV|SPAN|LI|TD|TR)$/.test(c.tagName)) return false;
          const kids = Array.from(c.children);
          if (kids.length < 2) return false;
          return kids.every((k) => /^(DIV|SPAN|LI|TD|TH)$/.test(k.tagName));
        });
        if (rowCandidates.length >= 2) {
          const cellCount = rowCandidates[0].children.length;
          const consistent = rowCandidates.every((r) => r.children.length === cellCount);
          if (consistent) {
            const cols = Array.from(rowCandidates[0].children)
              .map((c) => (c.getAttribute('aria-label') || c.getAttribute('data-title') || c.getAttribute('title') || c.textContent || '').trim())
              .filter(Boolean);
            // 区分度门槛：列名需互不相同（真表头不重名；重复多半是抓到同一格的多个文本源）
            const distinct = new Set(cols);
            if (cols.length > 1 && distinct.size === cols.length) node.columns = cols;
          }
        }
      }
    }
    if (tag === 'IFRAME') {
      const src = el.getAttribute('src') || '';
      let crossOrigin = false;
      try { crossOrigin = !!src && new URL(src, document.baseURI).origin !== window.location.origin; } catch (e) { crossOrigin = true; }
      addContainer('iframe', { crossOrigin });
      if (crossOrigin) uncovered.push({ kind: 'cross_origin_iframe', reason: '跨域 iframe 不可读' });
    }
    if (el.shadowRoot) addContainer('shadow', { shadowDom: 'open' });
    if (el.getAttribute('data-shadow-dom') === 'closed') {
      addContainer('shadow', { shadowDom: 'closed' });
      uncovered.push({ kind: 'closed_shadow_dom', reason: 'closed Shadow DOM 不可读' });
    }
    if (tag === 'CANVAS') uncovered.push({ kind: 'canvas', reason: 'Canvas 像素语义不可读' });
    if (containers.length) node.containers = containers;
    if (uncovered.length) node.uncovered = uncovered;
    // 筛选区识别（含筛选/查询按钮或 filter 容器）
    const isFilterArea = /筛选|查询|搜索|filter/i.test(text) || el.getAttribute('class') && /filter|search|query/i.test(el.getAttribute('class') || '');
    if (isFilterArea && (el.querySelector('input, select') || /筛选|查询/.test(text))) {
      node.hasFilter = true;
      const ff = Array.from(el.querySelectorAll('input, select')).map((f) => (f.getAttribute('name') || f.getAttribute('placeholder') || f.getAttribute('aria-label') || '')).filter(Boolean);
      if (ff.length) node.filterFields = ff;
    }
    const childElements = Array.from(el.children);
    if (tag === 'IFRAME' && !node.uncovered?.some((item) => item.kind === 'cross_origin_iframe')) {
      try { childElements.push(...Array.from(el.contentDocument?.body?.children || [])); } catch (e) { uncovered.push({ kind: 'cross_origin_iframe', reason: '同源 iframe 读取失败，需人工复核' }); }
    }
    if (el.shadowRoot) childElements.push(...Array.from(el.shadowRoot.children));
    for (const child of childElements) {
      if (child.nodeType === 1 && isVisible(child)) {
        // ⛔ 只增不改：skipEls 用于「已被别处采集过的子树」不再重复采集
        //   （导航区 / <main> / <form> / 同源 iframe 已单独采集 ⇒ 这里跳过，避免同一元素出两遍）。
        if (skipEls && skipEls.has(child)) continue;
        const cn = toNode(child, skipEls);
        if (cn.interactive || containerTags.has(cn.tag) || cn.children.length || cn.containers?.length || cn.uncovered?.length) node.children.push(cn);
      }
    }
    return node;
  }
  function extractNavModules(el) {
    const modules = [];
    const seenContainers = new Set();
    // Find nav/menu containers
    const navContainers = [];
    if (hasNavRole(el) && isVisible(el)) navContainers.push(el);
    // Check descendants
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_ELEMENT, {
      acceptNode: function(node) {
        if (node.nodeType === 1 && hasNavRole(node) && isVisible(node)) return NodeFilter.FILTER_ACCEPT;
        return NodeFilter.FILTER_SKIP;
      }
    });
    let n;
    while ((n = walker.nextNode())) navContainers.push(n);
    // Also check entire document for teleport/portal nav elements
    if (root === document.body) {
      const docWalker = document.createTreeWalker(document.body, NodeFilter.SHOW_ELEMENT, {
        acceptNode: function(node) {
          if (node.nodeType === 1 && node !== root && hasNavRole(node) && isVisible(node)) {
            return NodeFilter.FILTER_ACCEPT;
          }
          return NodeFilter.FILTER_SKIP;
        }
      });
      let dn;
      while ((dn = docWalker.nextNode()) && navContainers.length < 30) navContainers.push(dn);
    }
    // Deduplicate nested containers
    const uniqueContainers = [];
    for (const cont of navContainers) {
      const key = stableSelector(cont);
      if (!seenContainers.has(key)) {
        let isNested = false;
        for (const existing of uniqueContainers) {
          if (existing.contains(cont)) { isNested = true; break; }
        }
        if (!isNested) {
          seenContainers.add(key);
          uniqueContainers.push(cont);
        }
      }
    }
    // Process each nav container
    for (const nav of uniqueContainers) {
      // Broad selector set for menu items
      // 结构判据：列表项 / 链接 / 菜单·树 role（零类名，HARD RULE #0）
      const items = nav.querySelectorAll('li, a[href], [role="menuitem"], [role="treeitem"]');
      const seen = new Set();
      for (const item of items) {
        if (!isVisible(item)) continue;
        const key = (item.textContent || '').trim().toLowerCase();
        if (!key || seen.has(key) || key.length > 30) continue;
        seen.add(key);
        const text = (item.textContent || '').trim().slice(0, 100);
        const link = item.querySelector('a[href]') || (item.tagName === 'A' ? item : null);
        const node = {
          tag: item.tagName,
          text: text,
          name: text,
          selector: stableSelector(item),
          href: link ? link.getAttribute('href') || undefined : undefined,
          role: 'menuitem',
          interactive: true,
          children: [],
          rect: { x: 0, y: 0, w: 0, h: 0 },
        };
        // 子项：列表项的直接子列表（结构判据，与框架无关）
        const subItems = item.querySelectorAll(':scope > ul > li, :scope > ol > li, :scope > [role="menu"] > li, :scope > [role="group"] > li');
        if (subItems.length > 0) {
          for (const sub of subItems) {
            if (!isVisible(sub)) continue;
            const subText = (sub.textContent || '').trim().slice(0, 100);
            if (subText && subText !== text) {
              node.children.push({
                tag: sub.tagName,
                text: subText,
                name: subText,
                selector: stableSelector(sub),
                href: undefined,
                role: 'menuitem',
                interactive: true,
                children: [],
                rect: { x: 0, y: 0, w: 0, h: 0 },
              });
            }
          }
        }
        modules.push(node);
      }
      // If no items found with li/a selectors, try direct text children
      if (modules.length === 0) {
        const directChildren = nav.children;
        for (const child of directChildren) {
          if (child.nodeType === 1 && isVisible(child)) {
            const childText = (child.textContent || '').trim().slice(0, 100);
            if (childText && childText.length < 30 && child.children.length <= 3) {
              modules.push({
                tag: child.tagName,
                text: childText,
                name: childText,
                selector: stableSelector(child),
                href: undefined,
                role: 'menuitem',
                interactive: true,
                children: [],
                rect: { x: 0, y: 0, w: 0, h: 0 },
              });
            }
          }
        }
      }
    }
    return modules;
  }
  /**
   * 收集「导航容器」元素集合（用于正文采集时跳过，避免同一元素出两遍）。
   * 判据与 extractNavModules 完全一致（HTML5 NAV + ARIA navigation/menubar/tree + 几何贴边形态），
   * ⛔ 零框架/系统类名（AGENTS.md HARD RULE #0）。
   */
  function collectNavRoots(rootEl) {
    const roots = [];
    const seen = new Set();
    const walker = document.createTreeWalker(rootEl, NodeFilter.SHOW_ELEMENT, {
      acceptNode: function(node) {
        if (node.nodeType === 1 && hasNavRole(node) && isVisible(node)) return NodeFilter.FILTER_ACCEPT;
        return NodeFilter.FILTER_SKIP;
      }
    });
    let n;
    while ((n = walker.nextNode())) {
      if (!seen.has(n)) { seen.add(n); roots.push(n); }
    }
    return roots;
  }
  /**
   * 采集**正文内容**（工具栏按钮 / 表格 / 表单字段 / 同源 iframe 内内容）。
   *
   * ⛔ 2026-11-15 真机取证修正（只增不改）：
   *   原三条策略**只返回导航项**（策略 1 额外返回 <main> 与 <form>）⇒
   *   功能页的工具栏按钮、表格、表单字段**全部不可见**；
   *   「应用壳 + 同源 iframe 承载功能页」形态下更是**一个功能页元素都采不到**
   *   （真机实测：应用首页 DOM_WALK 只出 15 个导航节点；角色管理页表单 5 个可见输入框输出 0 个）。
   *   ⇒ 后果：功能点全部「未定位到入口」⇒ needs_review ⇒ 只剩 1 步的最小用例。
   *   现补：正文内容**额外**并入输出；导航项仍原样保留（只增不减，不改既有菜单语义）。
   *   ⚠ 本段位于 DOM_WALK 模板字符串内（浏览器内执行），注释中**不可出现反引号**。
   */
  function collectPageContent(rootEl, covered) {
    const out = [];
    for (const child of Array.from(rootEl.children)) {
      if (child.nodeType !== 1 || !isVisible(child)) continue;
      if (covered && covered.has(child)) continue;
      const cn = toNode(child, covered);
      if (cn.children.length > 0 || cn.interactive || containerTags.has(cn.tag)
        || cn.containers?.length || cn.uncovered?.length || cn.isVirtualList) {
        out.push(cn);
      }
    }
    return out;
  }
  const rootEl = root || document.body;
  // Strategy 1: Extract navigation menu items as root modules
  const navModules = extractNavModules(rootEl);
  if (navModules.length > 0) {
    const contentModules = [];
    // covered：已被单独采集过的子树（正文采集时跳过，避免同一元素出两遍）
    const covered = new Set();
    const mainContent = rootEl.querySelector('main, [role="main"]');
    if (mainContent && isVisible(mainContent)) {
      const mc = toNode(mainContent, covered);
      covered.add(mainContent);
      if (mc.children.length > 0 || mc.interactive) contentModules.push(mc);
    }
    const forms = rootEl.querySelectorAll('form');
    for (const form of forms) {
      if (!isVisible(form)) continue;
      const fn = toNode(form, covered);
      covered.add(form);
      if (fn.children.length > 0 || fn.isDataControl) contentModules.push(fn);
    }
    // ⛔ 2026-11-15 真机取证修正（只增不改）：原策略在「识别到导航」时只返回
    //   导航项 + <main> + <form> ⇒ **应用壳 + 同源 iframe 承载功能页**的形态下，
    //   iframe 内的功能页内容（工具栏按钮 / 表格 / 表单字段）**完全不可见**
    //   （真机实测：应用首页 DOM_WALK 只出 15 个导航节点，功能页一个元素都没有）。
    //   ⇒ 功能点全部「未定位到入口」⇒ needs_review ⇒ 只剩 1 步的最小用例。
    //   现补：把**可见的同源 iframe** 也纳入内容（toNode 已把 iframe 的
    //   contentDocument.body.children 并入 children，跨域 iframe 自动跳过）。
    //   ⚠ 本段位于 DOM_WALK 模板字符串内（浏览器内执行），注释中**不可出现反引号**。
    const frames = rootEl.querySelectorAll('iframe');
    for (let i = 0; i < frames.length; i++) {
      const frame = frames[i];
      if (!isVisible(frame)) continue;
      let innerDoc = null;
      try { innerDoc = frame.contentDocument; } catch (e) { innerDoc = null; }
      if (!innerDoc || !innerDoc.body) continue;
      const fr = toNode(frame, covered);
      covered.add(frame);
      if (fr.children.length > 0) contentModules.push(fr);
    }
    // ⛔ 2026-11-15：正文内容补采（导航项原样保留，这里只增不减）。
    for (const navRoot of collectNavRoots(rootEl)) covered.add(navRoot);
    const pageContent = collectPageContent(rootEl, covered);
    return [...navModules, ...contentModules, ...pageContent];
  }
  // Strategy 2: Broader nav detection across entire document
  const allNavs = document.querySelectorAll('nav, [role="navigation"], [role="menubar"], [role="tree"]');
  const fallbackModules = [];
  const fbSeen = new Set();
  for (const nav of allNavs) {
    if (!isVisible(nav)) continue;
    const items = nav.querySelectorAll('li, a, [role="menuitem"]');
    for (const item of items) {
      if (!isVisible(item)) continue;
      const text = (item.textContent || '').trim().slice(0, 100);
      const key = text.toLowerCase();
      if (!text || text.length > 30 || fbSeen.has(key)) continue;
      fbSeen.add(key);
      fallbackModules.push({
        tag: item.tagName,
        text: text,
        name: text,
        selector: stableSelector(item),
        href: item.tagName === 'A' ? item.getAttribute('href') || undefined : undefined,
        role: 'menuitem',
        interactive: true,
        children: [],
        rect: { x: 0, y: 0, w: 0, h: 0 },
      });
    }
  }
  if (fallbackModules.length > 0) {
    // ⛔ 2026-11-15 真机取证修正（只增不改）：策略 2 原**只返回导航项** ⇒
    //   页面的工具栏按钮 / 表格 / 表单字段 / 同源 iframe 内容全部不可见
    //   ⇒ 功能点「未定位到入口」⇒ 只剩 1 步的最小用例。
    //   现补：正文内容**额外**并入（导航项原样保留）。
    const covered2 = new Set();
    for (const nav of allNavs) covered2.add(nav);
    const pageContent2 = collectPageContent(rootEl, covered2);
    return [...fallbackModules, ...pageContent2];
  }
  // Strategy 3: Final fallback - return top-level containers from body
  if (rootEl && rootEl.children.length > 0) {
    const roots = [];
    for (const child of rootEl.children) {
      if (child.nodeType === 1 && isVisible(child)) {
        const cn = toNode(child);
        if (cn.children.length > 0 || cn.interactive || containerTags.has(cn.tag) || cn.containers?.length || cn.uncovered?.length || cn.isVirtualList) {
          roots.push(cn);
        }
      }
    }
    if (roots.length > 0) return roots;
  }
  return [];
})`;

/**
 * 递归把整棵模块树标记为 needs_review，并写入原因。
 * 用于「探索退化」场景：产出仍返回（便于人工审核补充），但绝不以 covered 伪装成功。
 * 契约兼容：仅使用 ModuleNode 既有字段 status / reviewReason，不新增契约字段。
 */
export function markTreeNeedsReview(nodes: ModuleNode[], reason: string): ModuleNode[] {
  for (const n of nodes) {
    n.status = 'needs_review';
    n.reviewReason = reason;
    if (n.children.length > 0) markTreeNeedsReview(n.children, reason);
  }
  return nodes;
}

export class PlaywrightEngine implements CaptureEngine {
  private browser: Browser | null = null;
  private context: BrowserContext | null = null;
  private page: Page | null = null;
  /** 证据点击使用的临时隔离上下文；客户端写入只发生在这里，恢复 base 时整体丢弃。 */
  private readOnlyContext: BrowserContext | null = null;
  private readOnlyPage: Page | null = null;
  private readonly config: EngineConfig;
  private navigationPath: string[] = [];
  /** 所有已打开的页面（含用户点击门户业务系统后自动弹出的新标签页），最新活动页优先 */
  private pages: Page[] = [];
  /** 最近一次活跃的页面（新标签页出现或页面被点击后更新） */
  private activePage: Page | null = null;
  /**
   * 上一次 exploreModules 是否退化为「单页静态 DOM 兜底」。
   * 供 stage-explore 的粒度闸门读取：true 表示本次产出只有目录级颗粒度，不可当成成功探索。
   */
  lastExploreDegraded = false;

  /**
   * 真实页直点模式（运行时可切换）：true 时 runReadOnlyClick 跳过沙箱副本，
   * 直接在当前真实页面上点击（用例生成二次探索用 —— 用户可见浏览器里"像人一样点击"）。
   * 构造时取 config.clickOnLivePage 初始值；orchestrator 可在复用登录引擎时运行时置 true。
   */
  clickOnLivePage = false;

  constructor(config: EngineConfig) {
    // ⚠️ 2026-11-15：**浅拷贝**引擎配置 ——
    //   `setReadOnlyClickPolicy` 会在运行时改写 `readOnlyClickPolicy`；
    //   若直接持有调用方的 config 对象 ⇒ 会把调用方的配置一并改掉
    //   （同一份 config 被复用于多个 stage 时 ⇒ 档位泄漏到别的阶段）。
    this.config = { ...config };
    this.clickOnLivePage = config.clickOnLivePage === true;
  }

  /**
   * 运行时下发只读点击档位（`strict` / `allow_all`）。
   *
   * ⚠️ 2026-11-15 真机取证修正（**策略送不到复用中的引擎 ⇒ 真机恒为 strict**）：
   *   `readOnlyClickPolicy` 原本只在**构造时**注入，而真实链路里登录阶段创建的
   *   接管浏览器会被 explore / case 阶段**长期复用** ⇒ 策略在登录那一刻固化
   *   ⇒ 前端屏④「只读点击：放行」开关（PRD:688 明确可配置）对真机**完全无效**
   *   ⇒ create/update 功能点 100% 结构性 needs_review。
   *   正解：提供运行时 setter，让编排层在**每次 stage 开始时**把当次策略下发到实际使用的引擎。
   *
   * ⚠️ 边界（不变）：只切换**既有**档位，不新增点击语义；
   *   四道硬约束（写操作词 / icon-only / 表单控件 / switch）在两档下全部生效 ⇒ AC-12 不变。
   */
  setReadOnlyClickPolicy(policy: 'strict' | 'allow_all'): void {
    this.config.readOnlyClickPolicy = policy;
  }

  /**
   * 解析浏览器视口（2026-11-13 用户要求「探索打开浏览器时要铺满整个窗口」）。
   *
   * 优先级：① 显式配置 viewport 原样使用；② 可见浏览器 ⇒ `null`
   * （Playwright 语义：不覆盖视口，视口 = 窗口实际尺寸），配合 launch 的
   * `--start-maximized` 即铺满屏幕；③ 无头模式没有可最大化的窗口，
   * 沿用既有尺寸，避免改动无头测试基线。
   *
   * ⛔ 为什么不能写死 1366×768：真机 OA 列表页「操作」列在最右，
   * 窄视口下最右侧按钮（如「撤回」）被挤到横向滚动区之外，
   * `page-probe` 的「横向完全出界 ⇒ 不可见」判据会把它剔除 ⇒ 功能点漏采。
   * 判据是通用的（任何系统、任何宽表格都成立），不是针对某个系统的补丁。
   */
  private resolveViewport(): { width: number; height: number } | null {
    if (this.config.viewport) return this.config.viewport;
    return this.config.headless ? { width: 1366, height: 768 } : null;
  }

  async launch(): Promise<void> {
    this.navigationPath = [];
    const cdpUrl = this.config.cdpUrl || process.env.TEST_PLATFORM_CDP_URL;
    if (cdpUrl) {
      // 连接已运行浏览器（agent-browser / 用户 Chrome）：复用其已登录会话。
      // 登录/探索直接在该浏览器上进行，免验证码、免 pwMCP 独立开窗（换方式打开系统）。
      console.log(`[engine-mcp] connecting to existing browser via CDP ${cdpUrl}`);
      this.browser = await chromium.connectOverCDP(cdpUrl);
    } else {
      this.browser = await chromium.launch({
        headless: this.config.headless,
        executablePath: this.config.executablePath,
        args: [
          '--ignore-certificate-errors',
          '--ignore-ssl-errors',
          // 可见浏览器窗口最大化 + 显式窗口尺寸；视口由 resolveViewport() 的 null 跟随窗口实际尺寸。
          // ⭐ R47：`--start-maximized` 单独使用在 Chrome for Testing 该环境下不生效
          //   （实测窗口 929×917），补 `--window-size` 让物理窗口也达到通用下限；
          //   页面级仍由 ensureVisibleViewport() 兜底，两条保障互不依赖。
          // CDP 连接模式下窗口由对方进程控制，这里的 args 不生效（launch 分支才走到）。
          ...(this.config.headless
            ? []
            : ['--start-maximized', `--window-size=${VISIBLE_VIEWPORT_MIN.width},${VISIBLE_VIEWPORT_MIN.height}`]),
          ...(this.config.manualTakeover ? ['--remote-debugging-port=0'] : []),
        ],
      });
    }

    const contextOptions: {
      viewport: { width: number; height: number } | null;
      ignoreHTTPSErrors: boolean;
      storageState?: PlaywrightStorageState | string;
    } = {
      viewport: this.resolveViewport(),
      ignoreHTTPSErrors: true,
    };

    if (this.config.storageState) {
      contextOptions.storageState = this.config.storageState;
    }

    // 连接模式：优先复用浏览器已有 context（保留其登录会话与已开页面），否则新建
    let reusablePage: Page | null = null;
    if (cdpUrl) {
      const existing = this.browser.contexts().find((c) => c.pages().length > 0);
      this.context = existing ?? (await this.browser.newContext(contextOptions));
      // ⚠ **必须复用已存在的页面**，不能 newPage（2026-10-23 真实 OA 实测修复）：
      //   会话 cookie（`expires=-1`，如 JSESSIONID / zhuox.session.id）**只存在于浏览器内存中
      //   那个页面的上下文**。`connectOverCDP` 时 Playwright 的 cookie 视图**读不到会话 cookie**
      //   （实测 `ctx.cookies()` 只返回 `_secretKey`/`_lang`，缺 `zhuox.session.id`），
      //   于是 newPage 出来的页**丢失登录态** → 被重定向到登录页 → 探索产出垃圾树。
      //   实测对照：同一 context 下「已存在的页」登录态正常（顶栏 5 项）、
      //   「newPage 的页」跳到 /bpms/login。
      reusablePage =
        this.context.pages().find((p) => {
          try {
            return !p.isClosed() && !p.url().startsWith('about:blank');
          } catch {
            return false;
          }
        }) ?? null;
      if (reusablePage) {
        console.log('[engine-mcp] 复用浏览器中已存在的页面（保留其登录会话）');
      }
    } else {
      this.context = await this.browser.newContext(contextOptions);
    }
    // 追踪新标签页（如门户「业务系统」点击后弹出的子系统页）：后续 getCurrentUrl /
    // 会话捕获 / 探索必须落在最新活动页，否则 capturedUrl 永远停在门户工作台。
    this.context.on('page', (p) => {
      if (!this.pages.includes(p)) this.pages.push(p);
      this.activePage = p;
      p.bringToFront().catch(() => {});
      p.on('close', () => {
        this.pages = this.pages.filter((x) => x !== p);
        if (this.activePage === p) this.activePage = this.pages[this.pages.length - 1] ?? null;
      });
    });
    // 复用已存在的页面（保留会话 cookie）；否则新开一个
    this.page = reusablePage ?? (await this.context.newPage());
    this.page.setDefaultTimeout(this.config.timeoutMs ?? 30000);
    this.pages = [this.page];
    this.activePage = this.page;

    // ⭐ R46/R47：有头模式下窗口偏窄时显式给足宽度；失败静默，不改任何判定、不抛错。
    //   - CDP 复用分支：`--start-maximized` / `--window-size` 由对方进程控制，本引擎 args 不生效；
    //   - launch 分支（人工接管登录窗口）：R46 遗漏，实测 929×917 ⇒ 双列表单挤成单列。
    //   ⇒ R47 统一在 launch() 末尾对**两条有头路径**做页面级兜底。
    //   阈值是「宽页面所需视口」这一几何事实，与具体系统无关（HARD RULE #0）。
    //   ⛔ 无头模式（resolveViewport 固定 1366×768）不参与，避免改动无头测试基线。
    if (this.config.headless !== true && !this.config.viewport) {
      await ensureVisibleViewport(this.page);
    }
  }

  /** 最新活动页：新标签页优先（用户手动跳转/门户业务系统弹窗），否则回退主页面 */
  private currentPage(): Page {
    try {
      if (this.readOnlyPage && !this.readOnlyPage.isClosed()) return this.readOnlyPage;
    } catch { /* fallthrough */ }
    // 优先最近活动页；mock 场景（测试注入对象字面量）无 isClosed，用 try 兜底
    try {
      if (this.activePage && !(this.activePage as any).isClosed?.()) return this.activePage;
    } catch { /* fallthrough */ }
    try {
      if (this.page && !(this.page as any).isClosed?.()) return this.page;
    } catch { /* fallthrough */ }
    const alive = this.pages.filter((p) => {
      try { return !(p as any).isClosed?.(); } catch { return true; }
    });
    if (alive.length > 0) return alive[alive.length - 1];
    // 测试场景：直接注入 engine.page 对象字面量（未走 launch，pages 为空）→ 回退 this.page
    if (this.page) return this.page;
    throw new Error('engine not launched');
  }

  private async createReadOnlySandbox(sourcePage: Page): Promise<Page> {
    if (!this.browser) throw new Error('engine not launched');
    await this.discardReadOnlySandbox();
    const sourceContext = sourcePage.context();
    const storageState = await sourceContext.storageState();
    const html = await sourcePage.content();
    const sourceUrl = sourcePage.url();
    const sessionStorage = await sourcePage.evaluate(() => Object.fromEntries(
      Array.from({ length: window.sessionStorage.length }, (_, index) => {
        const key = window.sessionStorage.key(index) ?? '';
        return [key, window.sessionStorage.getItem(key) ?? ''];
      }).filter(([key]) => key),
    )).catch(() => ({} as Record<string, string>));
    const context = await this.browser.newContext({
      // 沙箱副本与主 context 同口径：铺满窗口，避免窄视口下横向按钮被判为不可见。
      viewport: this.resolveViewport(),
      ignoreHTTPSErrors: true,
      storageState,
    });
    try {
      const sandbox = await context.newPage();
      sandbox.setDefaultTimeout(this.config.timeoutMs ?? 30_000);
      await sandbox.addInitScript((entries: Record<string, string>) => {
        for (const [key, value] of Object.entries(entries)) window.sessionStorage.setItem(key, value);
      }, sessionStorage);
      if (/^https?:\/\//i.test(sourceUrl)) {
        const initialUrl = sourceUrl.replace(/#.*$/, '');
        const initialize = async (routeValue: Route): Promise<void> => {
          const request = routeValue.request();
          // 主文档：fulfill 本地副本（复制页语义 —— 服务器页面可能已变化，沙箱必须与采集时一致）
          if (request.method() === 'GET' && request.isNavigationRequest() && request.resourceType() === 'document' && request.url().replace(/#.*$/, '') === initialUrl) {
            await routeValue.fulfill({ body: html, contentType: 'text/html' });
            return;
          }
          // 只读资源放行（GET = 只读语义）：CSS/JS/图片/同源 XHR 必须真实加载，
          // 否则页面 JS 行为全部失效 —— 无 href 菜单（JS handler 驱动）点击零反应、
          // 动态渲染内容采不到，探索/二次采集在死文档上进行（真实事故：沙箱裸 HTML）。
          // 写请求（POST/PUT/DELETE/PATCH）与非 GET 一律拦截 —— 只读红线不变。
          if (request.method() === 'GET') {
            await routeValue.fallback();
            return;
          }
          await routeValue.abort('blockedbyclient');
        };
        await context.route('**/*', initialize);
        try {
          await sandbox.goto(sourceUrl, { waitUntil: 'domcontentloaded' });
        } finally {
          await context.unroute('**/*', initialize);
        }
      } else {
        await sandbox.setContent(html, { waitUntil: 'domcontentloaded' });
      }
      this.readOnlyContext = context;
      this.readOnlyPage = sandbox;
      return sandbox;
    } catch (error) {
      await context.close().catch(() => {});
      throw error;
    }
  }

  private async discardReadOnlySandbox(): Promise<void> {
    const context = this.readOnlyContext;
    this.readOnlyContext = null;
    this.readOnlyPage = null;
    await context?.close().catch(() => {});
  }

  async navigate(url: string): Promise<void> {
    await this.discardReadOnlySandbox();
    const page = this.currentPage();
    // ⛔ 2026-11-09 真机取证修正：**不要等 `load` 事件**。
    //   真实事故：目标系统存在挂起请求（心跳/统计/慢外域）⇒ `load` 永不触发
    //   ⇒ `page.goto(..., { waitUntil: 'load' })` **永久挂起**
    //   ⇒ 二次探索整段预算（实测 414 秒）被这一行吃光 ⇒ 138 个功能点全部零证据。
    //   正解：等 `domcontentloaded`（DOM 就绪即可，SPA 后续自行渲染），
    //   下方已有 1.5s + waitForSelector + 登录表单等待 + 最终安全等待 ⇒ 渲染时序有保障。
    //   与 `mcp-adapter.navigate` 的既有设计一致（那边也是 fire-and-forget 导航 + 显式等待）。
    try {
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30_000 });
    } catch (e) {
      // ⛔ 只对**超时**宽容（页面可能已部分加载，继续按当前 DOM 走）；
      //   其它异常（连接被拒等）必须**继续抛出** ——
      //   否则会破坏「page 操作抛错 ⇒ result=failed」的既有契约（engine-behavior.verify.ts）。
      const msg = e instanceof Error ? e.message : String(e);
      const isTimeout = /Timeout|timeout/i.test(msg) || (e as { name?: string })?.name === 'TimeoutError';
      if (!isTimeout) throw e;
      console.warn('[engine] navigate 超时，按当前页面继续:', msg);
    }
    this.navigationPath.push(url);
    // Wait for SPA rendering: give JavaScript time to render navigation/menus
    await new Promise((resolve) => setTimeout(resolve, 1500));
    // Try waiting for common navigation elements to appear
    try {
      await page.waitForSelector('nav, [role="navigation"], [role="menubar"], [role="tree"]', {
        timeout: 5000,
      });
    } catch {
      // Navigation elements not found within timeout - continue anyway
    }
    // Try waiting for login form elements (for login pages)
    try {
      await page.waitForSelector(
        'input[type="password"], .login-form, .login-container, [class*="login"], [class*="Login"]',
        { timeout: 3000 }
      );
    } catch {
      // Login form not found - may already be logged in or non-login page
    }
    // Final safety wait: ensure SPA has rendered enough content
    try {
      await page.waitForFunction(() => {
        const root = document.querySelector('#app, #root, #__nuxt, #__next');
        if (!root) return document.body && document.body.children.length > 0;
        // SPA root should have children (app mounted)
        return root.children.length > 0 || (document.body && document.body.textContent && document.body.textContent.trim().length > 10);
      }, { timeout: 5000 });
    } catch {
      // Could not detect SPA rendering, continue anyway
    }
  }

  async extractSemanticDom(rootSelector?: string): Promise<SemanticNode[]> {
    const page = this.currentPage();
    const result = await page.evaluate(
      ({ fn, selector }: { fn: string; selector: string | null }) => {
        const f = new Function('return (' + fn.trim() + ')')();
        const root = selector ? (globalThis as any).document.querySelector(selector) : null;
        return f(root);
      },
      { fn: DOM_WALK, selector: rootSelector ?? null },
    );
    return result as SemanticNode[];
  }

  async exploreModules(): Promise<ModuleNode[]> {
    const page = this.currentPage();
    const subsystemId = this.config.subsystemId ?? '';
    const systemId = this.config.systemId ?? subsystemId;
    this.lastExploreDegraded = false;
    let degradeReason = '菜单遍历返回空结果（未识别到导航菜单）';
    // 优先：结构化菜单遍历（一次性抽导航层级 + 逐叶子采功能点 + 全局去重）
    try {
      const menuTree = await exploreViaMenus(page, {
        subsystemId,
        systemId,
      });
      if (menuTree.length > 0) return menuTree;
    } catch (e) {
      degradeReason = `菜单遍历抛错: ${e instanceof Error ? e.message : String(e)}`;
      console.error('[explore] exploreViaMenus 失败:', e);
    }

    // ⚠ **未登录时不得降级**（2026-10-23 实测修复）：
    //   会话过期时页面被重定向到登录页。若继续走「单页 DOM 提取」，
    //   会把**登录页的表单文案/页脚**当成语义节点采进树 → 产出
    //   「欢迎登录…」「Copyright © …」这类垃圾节点、层级虚高（如 12 层），
    //   看起来像探索成功、实则完全无效（实测真实 OA 上踩到）。
    //   处置：判定为登录页 → 明确报「未登录」，返回空树 + 置退化标记，**不产出垃圾**。
    //   判据复用 hasLoginForm（已按**可见性**修正：登录成功后残留的隐藏表单不算）。
    try {
      if (await this.hasLoginForm()) {
        this.lastExploreDegraded = true;
        console.error(
          '[explore][未登录] 当前页面是登录页（存在可见密码框）→ 拒绝探索并放弃降级提取' +
            '（会话可能已过期，请重新登录后再探索）',
        );
        return [];
      }
    } catch {
      // 登录态自检失败不阻断：保持原有降级行为
    }

    // 退化路径：单页静态 DOM 提取。
    // 【禁止静默降级】此路径只能产出「容器=module / 可交互叶子=action」的单页浅层树，
    // 拿不到菜单层级、也不含逐叶子进页采集的操作级功能点 —— 正是「探索只抓父集目录」的现场。
    // 因此必须：①醒目告警 ②置退化标志供上层闸门读取 ③整树标 needs_review，绝不伪装成功。
    console.error(
      `[explore][DEGRADED] ${degradeReason} → 退化为单页 DOM 提取，颗粒度可能仅到目录级，结果已整体标记 needs_review`,
    );
    this.lastExploreDegraded = true;
    const dom = await this.extractSemanticDom();
    const nodes = this.domToModules(dom, null, 0, subsystemId);
    return markTreeNeedsReview(
      nodes,
      `菜单遍历失败（${degradeReason}），退化为单页 DOM 提取，颗粒度可能仅到目录级`,
    );
  }

  async extractPageElements(url?: string): Promise<ExploredElement[]> {
    if (url) {
      await this.navigate(url);
      const page = this.currentPage();
      await page?.waitForLoadState('networkidle').catch(() => {});
    }

    const dom = await this.extractSemanticDom();
    return semanticNodesToElements(dom);
  }

  private isFormNode(node: SemanticNode): boolean {
    const formTags = ['INPUT', 'SELECT', 'TEXTAREA', 'FORM'];
    return formTags.includes(node.tag);
  }

  /** 是否为表单控件节点（含 SELECT/TEXTAREA/FORM/INPUT） */
  private isFormNodeSafe(node: SemanticNode): boolean {
    return this.isFormNode(node);
  }

  private toExploredElement(node: SemanticNode): ExploredElement {
    const tag = node.tag.toLowerCase();
    // 表格行选择类复选框（btSelectAll/btSelectItem 等）不是业务表单字段，排除出 isFormControl，避免泄漏为查询字段
    const isFormControl = ['input', 'select', 'textarea', 'form'].includes(tag) && !node.isSelectionControl;
    const suggestedAction = this.inferAction(tag, node);
    // 可读标签优先级：aria-label > placeholder > 关联 label > DOM name（最后兜底，疑似 token 由下游过滤）
    const label = node.ariaLabel || node.placeholder || node.labelFor || node.name;

    const el: ExploredElement & { role?: string; ariaHasPopup?: string; safeReadOnlyOpener?: boolean } = {
      ref: node.selector,
      tag,
      text: node.text,
      selector: node.selector,
      interactive: node.interactive,
      label,
      inputType: node.type,
      href: node.href,
      isFormControl,
      suggestedAction,
      role: node.role,
      ariaHasPopup: node.ariaHasPopup,
      safeReadOnlyOpener: node.safeReadOnlyOpener,
    };
    // —— @T3 透传字段约束语义（只读抽取） —— //
    if (node.required !== undefined) el.required = node.required;
    if (node.minLength !== undefined) el.minLength = node.minLength;
    if (node.maxLength !== undefined) el.maxLength = node.maxLength;
    if (node.minimum !== undefined) el.minimum = node.minimum;
    if (node.maximum !== undefined) el.maximum = node.maximum;
    if (node.pattern !== undefined) el.pattern = node.pattern;
    if (node.options !== undefined) el.options = node.options;
    if (node.multiple !== undefined) el.multiple = node.multiple;
    if (node.readonly !== undefined) el.readonly = node.readonly;
    if (node.disabled !== undefined) el.disabled = node.disabled;
    if (node.checked !== undefined) el.checked = node.checked;
    // 表格与虚拟列表语义
    // 批次 B：div 自绘表格（无 <table> 标签）也要能产出 tableInfo —— 否则列名采到了也用不上。
    // 判据：要么是真 table，要么是虚拟列表，要么**确实取到了列名**（说明该节点是网格容器）。
    if ((tag === 'table' || node.isVirtualList || (node.columns && node.columns.length > 0))
      && (node.columns || node.hasPagination || node.hasSorting || node.hasFilter || node.isVirtualList)) {
      el.tableInfo = {
        columns: node.columns ?? [],
        rowCount: node.rowCount ?? 0,
        hasPagination: !!node.hasPagination,
        paginationInfo: node.paginationInfo,
        hasSorting: !!node.hasSorting,
        sortableColumns: node.sortableColumns,
        hasFilter: !!node.hasFilter,
        filterFields: node.filterFields,
        isVirtualList: node.isVirtualList,
      };
    }
    if (node.containers?.length) el.containers = node.containers;
    if (node.uncovered?.length) el.uncovered = node.uncovered;
    return el;
  }

  /**
   * 跨 frame 定位（通用判据，零系统指纹）。
   *
   * ⛔ 2026-11-15 真机取证修正（ruoyi / OA「应用壳 + 同源 iframe 承载功能页」形态）：
   *   Playwright 的 `page.locator(sel)` **只在主 frame 的 DOM 里查找**，
   *   而功能页元素（工具栏「新增」/ 行内「修改」/ 表格 / 表单）**全部在同源 iframe 内**
   *   ⇒ 主 frame count=0 ⇒ 只读点击恒被拒（reason: count=0）
   *   ⇒ iframe 承载的入口永远点不开 ⇒ create/update 功能点**结构性** needs_review
   *   （真机 ruoyi：38 个功能点全灭；实测 `*:text-is("新增")` 主 frame count=0、
   *     功能页 frame count=1）。
   *
   *   正解：主 frame 命中数 ≠ 1 时，**遍历全部 frame** 找**全局唯一**匹配，
   *         并在**该 frame 内**点击。命中总数 ≠ 1 ⇒ 仍按原语义拒绝
   *         （「selector 精确匹配一个当前 DOM 节点」），**不扩大歧义**。
   *
   *   ⚠ 安全边界完全不变：危险写操作词 / icon-only / 表单控件 / switch 的判定
   *     都在**元素语义**上做（跨 frame 一样成立），写请求拦截与沙箱在 page 级别
   *     ⇒ AC-12（写操作零点击）不受影响。
   *
   * ⭐ R80（2026-11-24 真库取证）：多命中时按**唯一可见节点**收敛。
   *   真机「应用壳 + 主内容 iframe + 弹层 iframe + 多 tab」形态下，同一个行内动作
   *   selector 会在隐藏弹窗模板 / 后台 tab / 当前 iframe 里**重复出现** ⇒ 旧实现
   *   `total !== 1` 一律拒绝，报错「只读点击要求 selector 精确匹配一个当前 DOM 节点」
   *   （真库 `OA_WDBG_FKSQ_03` / `_04` 的 uncovered 反复记录）⇒ 表单态永远采不到。
   *   ✅ 行为 > 结构：人实际能点的只有**唯一可见**的那个节点；隐藏副本不是可交互入口。
   *   ⛔ 两个及以上可见命中仍是真歧义 ⇒ **原样拒绝**，绝不扩大歧义、绝不误点。
   *   ⛔ 判据只看可见性，零系统名 / 零页面名 / 零中文控件词表（HARD RULE #0）。
   */
  private async locateUniqueAcrossFrames(
    page: Page,
    selector: string,
  ): Promise<{ locator: Locator; frame: Frame } | undefined> {
    const hits: Array<{ locator: Locator; frame: Frame; visible: boolean }> = [];
    for (const frame of page.frames()) {
      try {
        const loc = frame.locator(selector);
        const n = await loc.count();
        for (let index = 0; index < n; index += 1) {
          const one = loc.nth(index);
          let visible = false;
          try {
            visible = await one.isVisible();
          } catch {
            // frame 在探测期间被销毁 / 跨域不可读 ⇒ 该候选不可判定，按不可计入处理。
            continue;
          }
          hits.push({ locator: one, frame, visible });
        }
      } catch {
        // 跨域 frame 访问会抛错 ⇒ 跳过（不可读，不猜测）。
      }
    }
    // ① 原有严格语义：全局只有一个可定位候选 ⇒ 直接放行，行为零变化。
    if (hits.length === 1) return hits[0];
    // ② 多命中（隐藏弹窗模板 / 后台 iframe / 多个 tab）⇒ 只认唯一可见节点。
    const visible = hits.filter((hit) => hit.visible);
    if (visible.length === 1) return visible[0];
    // ③ 零可见 / 多个可见 ⇒ 真歧义，仍按原语义拒绝，不扩大歧义。
    return undefined;
  }

  async runReadOnlyClick(selector: string, purpose: ReadOnlyClickPurpose): Promise<ReadOnlyClickResult> {
    let page = this.currentPage();
    const beforeUrl = page.url();
    let locator = page.locator(selector);
    let createdSandbox = false;
    try {
      if (await locator.count() !== 1) {
        // ⛔ 2026-11-15：iframe 承载型系统里功能页元素不在主 frame ⇒ 必须跨 frame 找。
        const across = await this.locateUniqueAcrossFrames(page, selector);
        if (!across) return { status: 'blocked', beforeUrl, reason: '只读点击要求 selector 精确匹配一个当前 DOM 节点' };
        locator = across.locator;
      }
      const semantics = await locator.evaluate((element) => {
        const el = element as HTMLElement;
        const tag = el.tagName.toLowerCase();
        const role = (el.getAttribute('role') || '').toLowerCase();
        const type = (el.getAttribute('type') || '').toLowerCase();
        const text = `${el.textContent || ''} ${el.getAttribute('aria-label') || ''} ${el.getAttribute('title') || ''}`.trim();
        const className = el.className?.toString().toLowerCase() || '';
        return {
          tag, role, type, text, className,
          href: tag === 'a' ? el.getAttribute('href') || '' : '',
          hasPopup: (el.getAttribute('aria-haspopup') || '').toLowerCase(),
          safeOpener: el.hasAttribute('data-safe-opener') || el.hasAttribute('data-readonly-opener'),
          safeSample: el.hasAttribute('data-safe-sample') || el.hasAttribute('data-readonly-sample'),
          expanded: el.getAttribute('aria-expanded'),
          isSummary: tag === 'summary',
        };
      });
      const normalized = semantics.text.toLowerCase().replace(/[^a-z0-9\u4e00-\u9fff]+/g, '');
      const dangerous = /提交|保存|删除|移除|导入|导出|发布|审批|同意|驳回|submit|save|delete|remove|import|export|publish|approve|reject/.test(normalized);
      const iconOnly = !semantics.text;
      const formControl = ['input', 'select', 'textarea', 'option'].includes(semantics.tag) || ['checkbox', 'radio', 'file', 'submit'].includes(semantics.type);
      const isSwitch = semantics.role === 'switch' || /switch|toggle/.test(semantics.className);
      const safeHref = (() => {
        if (!semantics.href) return false;
        try { const next = new URL(semantics.href, beforeUrl); return next.origin === new URL(beforeUrl).origin && !/delete|remove|destroy|submit|approve|reject|publish|import|export|reset|clear/i.test(`${next.pathname}${next.search}`); } catch { return false; }
      })();
      const allowedDocumentUrl = semantics.tag === 'a' && safeHref
        ? new URL(semantics.href, beforeUrl).href.replace(/#.*$/, '')
        : undefined;
      // 只读点击安全策略（页面可配置，engine config 注入）：
      //   strict    —— 仅放行 a[href] / aria-haspopup=dialog / data-safe-opener（默认）
      //   allow_all —— 放行所有非写操作按钮/链接（新增/详情/查询/修改等），
      //               但仍由上方 dangerous 拦截提交/保存/删除/导入/导出/审核等写操作，
      //               并由沙箱拦截一切非预置网络请求与下载（只读红线不变）。
      const clickPolicy = this.config.readOnlyClickPolicy ?? 'strict';
      const allowed = purpose === 'container'
        ? (semantics.role === 'tab' || semantics.isSummary || semantics.expanded !== null)
        : purpose === 'sample'
          ? semantics.safeSample
          : clickPolicy === 'allow_all'
            // ⚠️ allow_all 档位：放行所有**非写操作**的 a/button（真机 ruoyi：
            //   `<a class="btn btn-success">新增</a>` 框架渲染、无 href ⇒ strict 档位永远拒掉
            //   ⇒ create/update 功能点结构性 needs_review，真机 38 个）。
            //   ⚠️ 上方四道硬约束（写操作词 / icon-only / 表单控件 / switch）**仍然全部生效**
            //   ⇒ AC-12（写操作零点击）不变。
            ? (['a', 'button'].includes(semantics.tag))
            : ((semantics.tag === 'a' && safeHref) || (['a', 'button'].includes(semantics.tag) && (semantics.hasPopup === 'dialog' || semantics.safeOpener)));
      if (dangerous || iconOnly || formControl || isSwitch || !allowed) {
        return { status: 'blocked', beforeUrl, reason: '目标节点不满足只读点击语义约束' };
      }

      // 真实页直点模式（clickOnLivePage）：跳过沙箱副本，直接在当前真实页面上点击 ——
      // 用例生成二次探索要求用户可见浏览器里"像人一样点击"、页面保持真实渲染。
      // 安全不依赖沙箱：写请求 route 拦截 / 客户端写入守卫 / 下载与弹窗拦截在真实页同样生效。
      if (!this.clickOnLivePage && page.context() === this.context) {
        page = await this.createReadOnlySandbox(page);
        createdSandbox = true;
        locator = page.locator(selector);
        if (await locator.count() !== 1) {
          // 沙箱副本同样可能是「应用壳 + iframe」形态 ⇒ 跨 frame 再找一次。
          const across = await this.locateUniqueAcrossFrames(page, selector);
          if (!across) {
            await this.discardReadOnlySandbox();
            return { status: 'blocked', beforeUrl, reason: '隔离上下文中 selector 未精确匹配当前 DOM 节点' };
          }
          locator = across.locator;
        }
      }

      let writeRequest: { method: string; url: string } | undefined;
      let downloaded = false;
      let allowExpectedNavigation = false;
      const onWebSocket = (socket: PlaywrightWebSocket): void => {
        writeRequest = { method: 'WebSocket', url: socket.url() };
      };
      const route = async (routeValue: Route): Promise<void> => {
        const request = routeValue.request();
        const method = request.method().toUpperCase();
        const allowedNavigation = allowExpectedNavigation
          && method === 'GET'
          && request.isNavigationRequest()
          && request.resourceType() === 'document'
          && request.url().replace(/#.*$/, '') === allowedDocumentUrl;
        if (allowedNavigation) {
          await routeValue.fallback();
          return;
        }
        // GET = 只读语义，一律放行：点击菜单/按钮触发的页面跳转，其新页面的 CSS/JS/XHR
        // 必须真实加载，否则页面渲染成裸 HTML（真实事故：直点模式下每个被点击进入的页面
        // 都因"点击期间拦截一切非导航请求"而变成死文档）。写请求（POST/PUT/DELETE/PATCH）
        // 与非 GET 一律拦截 —— 只读红线不变。
        if (method === 'GET') {
          await routeValue.fallback();
          return;
        }
        writeRequest = { method, url: request.url() };
        await routeValue.abort('blockedbyclient');
      };
      const onDownload = (download: Download): void => {
        downloaded = true;
        void download.delete().catch(() => {});
      };
      let popupDetected = false;
      const popups = new Set<Page>();
      const onPopup = (popup: Page): void => {
        if (popup === page) return;
        popupDetected = true;
        popups.add(popup);
        popup.on('download', onDownload);
        void popup.close().catch(() => {});
      };
      const guardKey = `__testPlatformReadOnlyGuard_${randomUUID()}`;
      await page.evaluate((key) => {
        const snapshot = (storage: Storage): Record<string, string> => Object.fromEntries(Array.from(
          { length: storage.length },
          (_, index) => {
            const itemKey = storage.key(index) ?? '';
            return [itemKey, storage.getItem(itemKey) ?? ''];
          },
        ).filter(([itemKey]) => itemKey));
        const safeSnapshot = (name: 'localStorage' | 'sessionStorage'): Record<string, string> | undefined => {
          try { return snapshot(globalThis[name]); } catch { return undefined; }
        };
        const state: { writes: string[]; restores: Array<() => void>; storage: { local?: Record<string, string>; session?: Record<string, string> } } = {
          writes: [],
          restores: [],
          storage: { local: safeSnapshot('localStorage'), session: safeSnapshot('sessionStorage') },
        };
        const rejectWrite = (name: string): (() => never) => () => {
          state.writes.push(name);
          throw new Error(`read-only interaction blocked ${name}`);
        };
        const wrap = (target: object | undefined, name: string, label: string): void => {
          if (!target || typeof (target as Record<string, unknown>)[name] !== 'function') return;
          const record = target as Record<string, unknown>;
          const original = record[name];
          record[name] = rejectWrite(label);
          state.restores.push(() => { record[name] = original; });
        };
        const wrapConstructor = (target: object | undefined, name: string, label: string): void => {
          if (!target || typeof (target as Record<string, unknown>)[name] !== 'function') return;
          const record = target as Record<string, unknown>;
          const original = record[name];
          record[name] = function blockedConstructor(): never {
            state.writes.push(label);
            throw new Error(`read-only interaction blocked ${label}`);
          };
          state.restores.push(() => { record[name] = original; });
        };
        wrap(globalThis, 'fetch', 'fetch');
        wrap(globalThis.XMLHttpRequest?.prototype, 'open', 'XMLHttpRequest.open');
        wrap(globalThis.Navigator?.prototype, 'sendBeacon', 'navigator.sendBeacon');
        wrap(globalThis.HTMLFormElement?.prototype, 'submit', 'HTMLFormElement.submit');
        wrap(globalThis.HTMLFormElement?.prototype, 'requestSubmit', 'HTMLFormElement.requestSubmit');
        wrapConstructor(globalThis, 'WebSocket', 'WebSocket');
        wrapConstructor(globalThis, 'EventSource', 'EventSource');
        const preventAnchorNavigation = (event: MouseEvent): void => {
          if (event.target instanceof Element && event.target.closest('a[href]')) event.preventDefault();
        };
        document.addEventListener('click', preventAnchorNavigation, true);
        state.restores.push(() => { document.removeEventListener('click', preventAnchorNavigation, true); });
        wrap(Storage.prototype, 'setItem', 'Storage.setItem');
        wrap(Storage.prototype, 'removeItem', 'Storage.removeItem');
        wrap(Storage.prototype, 'clear', 'Storage.clear');
        wrap(globalThis.IDBObjectStore?.prototype, 'add', 'IndexedDB.add');
        wrap(globalThis.IDBObjectStore?.prototype, 'put', 'IndexedDB.put');
        wrap(globalThis.IDBObjectStore?.prototype, 'delete', 'IndexedDB.delete');
        wrap(globalThis.IDBObjectStore?.prototype, 'clear', 'IndexedDB.clear');
        wrap(globalThis.IDBFactory?.prototype, 'deleteDatabase', 'IndexedDB.deleteDatabase');
        // A delayed callback could outlive the network route guard, so deny scheduling new work during this click window.
        wrap(globalThis, 'setTimeout', 'setTimeout');
        wrap(globalThis, 'setInterval', 'setInterval');
        wrap(globalThis, 'requestAnimationFrame', 'requestAnimationFrame');
        const cookie = Object.getOwnPropertyDescriptor(Document.prototype, 'cookie');
        if (cookie?.get && cookie.configurable !== false) {
          Object.defineProperty(document, 'cookie', {
            configurable: true,
            get: () => cookie.get!.call(document),
            set: rejectWrite('document.cookie'),
          });
          state.restores.push(() => { delete (document as unknown as Record<string, unknown>).cookie; });
        }
        (globalThis as unknown as Record<string, unknown>)[key] = state;
      }, guardKey);
      const context = page.context();
      let cdp: CDPSession | undefined;
      const onWebSocketCreated = (event: { url: string }): void => {
        writeRequest = { method: 'WebSocket', url: event.url };
      };
      if (context) {
        await context.route('**/*', route);
        context.on('page', onPopup);
        cdp = await context.newCDPSession(page);
        cdp.on('Network.webSocketCreated', onWebSocketCreated);
        await cdp.send('Network.enable');
        await cdp.send('Network.setBlockedURLs', { urls: ['*'] });
      } else {
        await page.route('**/*', route);
        page.on('popup', onPopup);
      }
      page.on('download', onDownload);
      page.on('websocket', onWebSocket);
      let clientWrites: string[] = [];
      let guardsRestored = false;
      // ⚠️ 2026-11-15 真机取证修正（ruoyi「新增」弹窗，**点击实际成功却被判 blocked**）：
      //   旧实现把 `page.evaluate` 的**任何异常**都归化成一条「写入痕迹」
      //   （`['浏览器上下文已变化，无法确认客户端写入守卫恢复']`）⇒ 该数组非空
      //   ⇒ 上层 `clientWrites.length > 0` ⇒ 返回 `status:'blocked'` +
      //   reason「已阻断客户端写入: …」⇒ **把成功的只读点击误判成写操作被拦截**。
      //   真机后果（ruoyi 角色管理页「新增」）：弹窗已打开、表单字段（角色名称/权限字符/
      //   显示顺序/状态）**已采到**，但整条证据被判 needs_review（38 个 create/update 功能点）。
      //   根因：iframe 承载型系统里点击会引发**同源 iframe 内的文档切换** ⇒ 主 frame 的
      //   execution context 被销毁 ⇒ `page.evaluate` 抛「Execution context was destroyed」。
      //   ⛔ 这**不是**写入痕迹：守卫 state 随旧 context 一起消失，说明**旧 context 内没有发生写入**。
      //   正解：**区分「确认到写入」与「无法确认」** ——
      //     · evaluate 正常返回 ⇒ 返回的数组就是真实写入痕迹（守卫生效，语义不变）；
      //     · evaluate 抛错   ⇒ 返回**空数组**（无写入痕迹）并把「无法确认」记入独立的
      //       `guardRestoreUnconfirmed` 标记（供上层做诚实披露，**不**冒充写入）。
      //   ⚠ 安全边界不变：写请求拦截（route 层）、下载/弹窗拦截、以及**本次点击窗口内**
      //     旧 context 内的 fetch/XHR/Storage 守卫全部照常生效；守卫无法恢复时我们
      //     **不声称写入已发生**，只是不声称「已确认无写入」。
      let guardRestoreUnconfirmed = false;
      const restoreClientGuards = async (): Promise<string[]> => page.evaluate((key) => {
        const state = (globalThis as unknown as Record<string, {
          writes?: string[];
          restores?: Array<() => void>;
          storage?: { local?: Record<string, string>; session?: Record<string, string> };
        }>)[key];
        if (!state) return [];
        const current = (storage: Storage): Record<string, string> => Object.fromEntries(Array.from(
          { length: storage.length },
          (_, index) => {
            const itemKey = storage.key(index) ?? '';
            return [itemKey, storage.getItem(itemKey) ?? ''];
          },
        ).filter(([itemKey]) => itemKey));
        const localChanged = state.storage?.local !== undefined && JSON.stringify(current(localStorage)) !== JSON.stringify(state.storage.local);
        const sessionChanged = state.storage?.session !== undefined && JSON.stringify(current(sessionStorage)) !== JSON.stringify(state.storage.session);
        if (localChanged) state.writes?.push('localStorage snapshot changed');
        if (sessionChanged) state.writes?.push('sessionStorage snapshot changed');
        for (const restore of state.restores ?? []) restore();
        const restoreStorage = (storage: Storage, values: Record<string, string>): void => {
          storage.clear();
          for (const [itemKey, value] of Object.entries(values)) storage.setItem(itemKey, value);
        };
        if (state.storage?.local !== undefined) restoreStorage(localStorage, state.storage.local);
        if (state.storage?.session !== undefined) restoreStorage(sessionStorage, state.storage.session);
        delete (globalThis as unknown as Record<string, unknown>)[key];
        return state.writes ?? [];
      }, guardKey).catch((error: unknown) => {
        // ⚠️ 2026-11-15：**执行上下文被销毁 ≠ 检测到写入**（详见上方注释）。
        //   旧实现在这里返回一条「假写入痕迹」⇒ 成功的只读点击被误判成 blocked。
        //   正解：返回**空数组**（无写入痕迹）+ 置 `guardRestoreUnconfirmed` 标记。
        //   ⚠ 守卫生效期间（点击窗口内）的 fetch/XHR/Storage 拦截**不受影响** ——
        //   那是靠安装时的 wrap 实现的，与事后能否恢复无关。
        guardRestoreUnconfirmed = true;
        console.warn('[engine][readonly] 客户端写入守卫未能恢复（执行上下文已变化），按「无写入痕迹」处理:',
          error instanceof Error ? error.message : String(error));
        return [] as string[];
      });
      try {
        // ⛔ 2026-11-15 真机取证修正（ruoyi 弹窗型入口「新增」，点击恒超时）：
        //   Playwright 的 click 会等「元素稳定 + 可接收事件 + 无遮挡」；
        //   真实后台常有 CSS 动画 / 布局抖动 / 弹窗遮罩 ⇒ 常常 8 秒内不返回
        //   ⇒ 外层 withTimeout 掐断 ⇒ 「只读点击超时」⇒ 入口永远点不开
        //   （真机：create 功能点 100% 死在这条）。
        //   正解：**短超时 + el.click() 回退**（直接派发 DOM click，不等稳定性）。
        //   ⚠ 元素可见性已在上面的语义判定里校验过（getBoundingClientRect + 文本非空）；
        //     写请求拦截 / 客户端写入守卫 / 下载与弹窗拦截照常生效 ⇒ 安全边界不变。
        //   ⚠ 与 mcp-adapter 的「点击超时后回退到 evaluate 直接 el.click()」同源。
        const clickTimeoutMs = Math.min(5_000, Math.max(1_500, Math.floor((this.config.timeoutMs ?? 30_000) / 4)));
        let clickError: unknown;
        try {
          await locator.click({ timeout: clickTimeoutMs, noWaitAfter: true });
        } catch (err: unknown) {
          clickError = err;
          await locator.evaluate((el: Element) => { (el as HTMLElement).click(); }).catch(() => {
            throw clickError;
          });
        }
        await page.waitForTimeout(250);
        clientWrites = await restoreClientGuards();
        guardsRestored = true;
        if (!writeRequest && !downloaded && clientWrites.length === 0 && !popupDetected && allowedDocumentUrl) {
          await cdp?.send('Network.setBlockedURLs', { urls: [] });
          allowExpectedNavigation = true;
          let navigationError: unknown;
          await page.goto(allowedDocumentUrl, { waitUntil: 'domcontentloaded', timeout: this.config.timeoutMs ?? 30_000 }).catch((error: unknown) => {
            navigationError = error;
          });
          await page.waitForTimeout(100);
          if (navigationError && !downloaded) throw navigationError;
        }
      } finally {
        page.off('download', onDownload);
        page.off('websocket', onWebSocket);
        if (context) {
          context.off('page', onPopup);
          await context.unroute('**/*', route);
        } else {
          page.off('popup', onPopup);
          await page.unroute('**/*', route);
        }
        if (cdp) {
          cdp.off('Network.webSocketCreated', onWebSocketCreated);
          await cdp.send('Network.setBlockedURLs', { urls: [] }).catch(() => {});
          await cdp.detach().catch(() => {});
        }
        await Promise.all([...popups].map((popup) => popup.close().catch(() => {})));
        if (!guardsRestored) clientWrites = await restoreClientGuards();
      }
      const afterUrl = page.url();
      if (writeRequest || downloaded || clientWrites.length > 0 || popupDetected) {
        if (createdSandbox) await this.discardReadOnlySandbox();
        return { status: 'blocked', beforeUrl, afterUrl, reason: clientWrites.length > 0 ? `已阻断客户端写入: ${clientWrites.join(', ')}` : writeRequest ? `已在发送前拦截未授权 ${writeRequest.method} 请求` : downloaded ? '检测到下载并删除本地下载文件' : '检测到新弹窗，已关闭并停止采集', writeRequest, download: downloaded };
      }
      // ⚠️ 2026-11-15：守卫未能恢复（执行上下文已变化）时**不阻断**点击 ——
      //   旧实现把它伪装成「写入痕迹」⇒ 成功的只读点击被误判 blocked ⇒
      //   create/update 功能点结构性 needs_review（真机 ruoyi 38 个）。
      //   正解：**如实披露**（写进 reason，不冒充写入），由上层决定是否需要复核。
      //   ⚠ 安全边界不变：写请求拦截（route 层）与点击窗口内的守卫拦截均照常生效。
      return {
        status: 'performed',
        beforeUrl,
        afterUrl,
        ...(guardRestoreUnconfirmed ? { reason: '只读点击已完成（客户端写入守卫因执行上下文变化未能恢复，未据此判断写入）' } : {}),
      };
    } catch (error) {
      const afterUrl = (() => { try { return page.url(); } catch { return undefined; } })();
      if (createdSandbox) await this.discardReadOnlySandbox();
      return { status: 'blocked', beforeUrl, afterUrl, reason: error instanceof Error ? error.message : String(error) };
    }
  }

  private inferAction(tag: string, node: SemanticNode): 'click' | 'fill' | 'select' | 'navigate' {
    if (!node.interactive) return 'navigate';
    if (tag === 'button') return 'click';
    if (tag === 'a') return 'navigate';
    if (tag === 'select') return 'select';
    if (tag === 'input' || tag === 'textarea' || tag === 'form') return 'fill';
    return 'click';
  }

  /** 语义节点 → 模块树：容器=module，可交互叶子=action/page */
  private domToModules(nodes: SemanticNode[], parentId: string | null, depth: number, subsystemId: string): ModuleNode[] {
    const out: ModuleNode[] = [];
    // 降级路径 url 兜底：单页 DOM 摊开的节点多无 href，若全部无 url 则 featurePaths 恒空、
    // 用例阶段拿不到任何定位 → 静默模板直出。故叶子无 href 时补当前页 URL，
    // 保证至少能定位到系统首页（配合用例阶段按功能点名称兜底）。
    const currentUrl = this.currentPage().url();
    for (const n of nodes) {
      const id = randomUUID();
      // 边界（2026-09-20 用户裁定）：第一次探索只到「菜单子目录/功能页」粒度，
      // 不产出 type:'action' 的动作级功能点（动作级探索归用例阶段）。
      // 降级 DOM 路径原先把可交互节点标成 action → 会污染功能点表；此处改为 page 并保持 needs_review 语义，
      // 由 markTreeNeedsReview 统一标注「降级来源，需人工确认」。
      const type: ModuleNode['type'] = n.children.length ? 'module' : 'page';
      const rawLabel = n.text || n.name || n.tag;
      const label = this.cleanLabel(rawLabel);
      const isLeaf = n.children.length === 0;
      out.push({
        id,
        label,
        parentId,
        subsystemId,
        type,
        status: 'covered',
        children: this.domToModules(n.children, id, depth + 1, subsystemId),
        // 无 href 的叶子补当前页 URL（若 href 为 javascript:; / # 等无效值也忽略，仅用真实地址）
        url: n.href && !/^(javascript:|#|void)/i.test(n.href) ? n.href : isLeaf && currentUrl ? currentUrl : undefined,
        depth,
        evidenceId: 'ev_dom',
      });
    }
    return out;
  }

  private cleanLabel(label: string): string {
    if (!label) return '未知模块';
    // Remove excessive whitespace and normalize
    let cleaned = label.replace(/\s+/g, ' ').trim();
    // Remove common noise patterns
    cleaned = cleaned.replace(/⌘.*?K/g, ''); // Remove keyboard shortcuts
    cleaned = cleaned.replace(/Ctrl/g, '');
    // Remove URLs and paths
    cleaned = cleaned.replace(/https?:\/\/\S+/g, '');
    // Remove duplicate words (consecutive identical words)
    cleaned = cleaned.replace(/\b(\w+)\s+\1\b/gi, '$1');
    // Truncate to reasonable length
    if (cleaned.length > 50) {
      cleaned = cleaned.slice(0, 47).trim() + '...';
    }
    // Remove leading/trailing punctuation
    cleaned = cleaned.replace(/^[\s\-_:|>]+|[\s\-_:|<]+$/g, '');
    // If after cleaning it's empty, use tag name
    if (!cleaned.trim()) return '未知模块';
    return cleaned.trim();
  }

  async runStep(cmd: BrowserCommand): Promise<ExecutionStepResult> {
    const page = this.currentPage();
    if (this.config.readOnly && (cmd.kind === 'fill' || cmd.kind === 'select' || cmd.kind === 'press')) {
      return { step: cmd.kind, operation: JSON.stringify(cmd), expected: '', actual: '只读模式禁止写操作', result: 'skipped' };
    }
    try {
      switch (cmd.kind) {
        case 'navigate':
          await this.navigate(cmd.url);
          break;
        case 'click':
          await page.click(cmd.selector, { timeout: this.config.timeoutMs ?? 30000 });
          break;
        case 'fill':
          await page.fill(cmd.selector, cmd.value);
          break;
        case 'select':
          await page.selectOption(cmd.selector, cmd.value);
          break;
        case 'press':
          await page.press(cmd.selector, cmd.key);
          break;
        case 'wait':
          await page.waitForSelector(cmd.selector, { timeout: this.config.timeoutMs ?? 30000 });
          break;
        case 'screenshot':
          await page.screenshot({ path: cmd.path });
          break;
        case 'dom':
          await this.extractSemanticDom(cmd.selector);
          break;
      }
      return { step: cmd.kind, operation: JSON.stringify(cmd), expected: '', actual: 'ok', result: 'passed' };
    } catch (e) {
      return { step: cmd.kind, operation: JSON.stringify(cmd), expected: '', actual: String(e).slice(0, 200), result: 'failed' };
    }
  }

  /**
   * 解析用例操作文本为浏览器命令序列
   * 支持的操作模式：
   *   - "点击【XXX】" / "选择XXX" → click
   *   - "在XXX输入框录入'YYY'" / "录入YYY" → fill
   *   - "访问XXX" / "跳转到XXX" → navigate
   *   - "等待XXX" → wait
   *   - "按下Enter" / "按Enter键" → press
   *   - 多步操作用 "→" 或 "；" 分隔
   */
  static parseOperation(row: CaseRow): BrowserCommand[] {
    const op = (row.operation || '').trim();
    if (!op) return [];

    const segments = op.split(/[→；;\n]/).map((s) => s.trim()).filter(Boolean);
    const commands: BrowserCommand[] = [];

    for (const seg of segments) {
      const cmd = this.parseSegment(seg, row);
      if (cmd) commands.push(cmd);
    }

    return commands;
  }

  private static parseSegment(segment: string, _row: CaseRow): BrowserCommand | null {
    const s = segment.trim();

    // navigate: "访问URL" / "跳转URL" / "打开URL"
    const navMatch = s.match(/(?:访问|跳转|打开|进入)\s*([^\s]+)/);
    if (navMatch) {
      return { kind: 'navigate', url: navMatch[1] };
    }

    // fill: "在XXX输入YYY" / "录入YYY" / "输入YYY" / "填写YYY"
    // 策略：先定位动作动词的位置，再提取目标和值
    const actionVerbs = ['录入', '输入', '填写', '填入'];
    let actionIndex = -1;
    let matchedVerb = '';
    for (const verb of actionVerbs) {
      const idx = s.lastIndexOf(verb);
      if (idx > actionIndex) {
        actionIndex = idx;
        matchedVerb = verb;
      }
    }

    if (actionIndex >= 0) {
      const before = s.slice(0, actionIndex).trim();
      const after = s.slice(actionIndex + matchedVerb.length).trim();

      // 提取目标（"在【目标】" 或 "在目标"）
      let target = '';
      const targetMatch = before.match(/在[【[]?(\S+?)[】\]]?$/);
      if (targetMatch) {
        target = targetMatch[1];
      }

      // 提取值（引号包裹或直接值）
      const valueMatch = after.match(/^['"「『]?([^'""」』\s]+)/);
      const value = valueMatch ? valueMatch[1] : after;

      if (target) {
        return {
          kind: 'fill',
          selector: `input[name="${target}"], input[placeholder*="${target}"]`,
          value,
        };
      }
      return { kind: 'fill', selector: 'input, textarea', value };
    }

    // press: "按下XXX" / "按XXX键"
    const pressMatch = s.match(/(?:按下|按)\s*(Enter|Tab|Escape|Backspace|Delete|ArrowUp|ArrowDown|ArrowLeft|ArrowRight|Home|End)/i);
    if (pressMatch) {
      return { kind: 'press', selector: 'input, textarea', key: pressMatch[1] };
    }

    // wait: "等待XXX" / "等XXX加载"
    const waitMatch = s.match(/(?:等待|等)\s*(\S+)/);
    if (waitMatch) {
      return { kind: 'wait', selector: waitMatch[1] };
    }

    // click: "点击【XXX】" / "选择XXX" — 去掉包装括号
    const clickMatch = s.match(/(?:点击|选择|单击)\s*[【[]?(\S+?)[】\]]?(?:\s|$)/) || s.match(/(?:点击|选择|单击)\s*(\S+)/);
    if (clickMatch) {
      return { kind: 'click', selector: `text=${clickMatch[1]}` };
    }

    // 关键词隐式 click
    const keywordActions = ['新增', '保存', '删除', '提交', '查询', '搜索', '确定', '取消', '编辑', '修改', '导出', '导入', '打印'];
    for (const kw of keywordActions) {
      if (s.includes(kw)) {
        return { kind: 'click', selector: `text=${kw}` };
      }
    }

    // 默认：返回跳过命令（不抛错，标记为 skipped）
    return { kind: 'click', selector: `text=${s}` };
  }

  async runCase(row: CaseRow): Promise<ExecutionStepResult[]> {
    const commands = PlaywrightEngine.parseOperation(row);
    if (commands.length === 0) {
      return [{ step: row.step, operation: row.operation || row.content, expected: row.expected, actual: '无操作指令', result: 'skipped' }];
    }

    const results: ExecutionStepResult[] = [];
    const dom = await this.extractSemanticDom().catch(() => null);
    const flat = dom ? this.flatten(dom) : [];

    for (const cmd of commands) {
      const resolvedCmd = this.resolveSelector(cmd, flat);
      results.push(await this.runStep(resolvedCmd));
    }

    return results;
  }

  /** 将操作指令中的语义 selector 解析为实际 DOM selector */
  private resolveSelector(cmd: BrowserCommand, flat: SemanticNode[]): BrowserCommand {
    if (!('selector' in cmd)) return cmd;

    const sel = cmd.selector!;

    // text=XXX 模式：在语义树中查找匹配文本的节点
    if (sel.startsWith('text=')) {
      const targetText = sel.slice(5).toLowerCase();
      const match = flat.find((n) =>
        n.text && n.text.toLowerCase().includes(targetText) && (n.interactive || n.isDataControl)
      );
      if (match) {
        return { ...cmd, selector: match.selector };
      }
      // 兜底：查找所有匹配文本的节点
      const anyMatch = flat.find((n) => n.text && n.text.toLowerCase().includes(targetText));
      if (anyMatch) {
        return { ...cmd, selector: anyMatch.selector };
      }
    }

    return cmd;
  }

  private flatten(nodes: SemanticNode[]): SemanticNode[] {
    const out: SemanticNode[] = [];
    for (const n of nodes) {
      out.push(n);
      out.push(...this.flatten(n.children));
    }
    return out;
  }

  async screenshot(path: string): Promise<ScreenshotRef> {
    const page = this.currentPage();
    await page.screenshot({ path, fullPage: true });
    return { id: randomUUID(), fileName: basename(path), path };
  }

  async waitForTimeout(ms: number): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, ms));
  }

  /** 提取当前会话 Cookie（name=value 形式），供登录后捕获与跨子系统复用 */
  async getSessionCookies(): Promise<string[]> {
    const page = this.currentPage();
    const cookies = await page.context().cookies();
    return cookies.map((c) => `${c.name}=${c.value}`);
  }

  /** 提取当前会话请求头（扫描文档内鉴权 meta 头，供复用） */
  async getSessionHeaders(): Promise<Record<string, string>> {
    const page = this.currentPage();
    return page.evaluate(() => {
      // engine-mcp 为 Node 包（tsconfig 不含 dom lib），浏览器全局经 globalThis 访问并显式收窄类型
      const g = globalThis as unknown as {
        document: { querySelector(sel: string): { content?: string } | null };
      };
      const out: Record<string, string> = {};
      for (const key of ['Authorization', 'X-Token', 'X-Auth-Token', 'X-CSRF-Token']) {
        const meta = g.document.querySelector(`meta[name="${key}"]`);
        if (meta?.content) out[key] = meta.content;
      }
      return out;
    });
  }

  /** 提取当前会话 Token（localStorage/sessionStorage），供复用 */
  async getSessionTokens(): Promise<string[]> {
    const page = this.currentPage();
    return page.evaluate(() => {
      const g = globalThis as unknown as {
        localStorage: { getItem(k: string): string | null };
        sessionStorage: { getItem(k: string): string | null };
      };
      const out: string[] = [];
      for (const key of ['token', 'accessToken', 'authToken', 'Authorization']) {
        const v = g.localStorage.getItem(key) || g.sessionStorage.getItem(key);
        if (v) out.push(`${key}=${v}`);
      }
      return out;
    });
  }

  /** 注入复用会话：将门户会话的 cookies/tokens 应用到当前上下文，实现跨子系统复用 */
  async applySession(state: { cookies: string[]; headers?: Record<string, string>; tokens?: string[] }): Promise<void> {
    const page = this.currentPage();
    const currentUrl = page.url();
    // Playwright addCookies 要求合法 http(s) 页面上下文；about:blank 注入会抛异常
    if (!/^https?:\/\//i.test(currentUrl)) {
      throw new Error(`applySession 需先导航到 http(s) 页面（当前: ${currentUrl || 'about:blank'}）`);
    }
    const cookies = state.cookies.map((c) => {
      const idx = c.indexOf('=');
      const name = idx >= 0 ? c.slice(0, idx) : c;
      const value = idx >= 0 ? c.slice(idx + 1) : '';
      return { name, value, url: currentUrl };
    });
    if (cookies.length) await page.context().addCookies(cookies);
    if (state.tokens?.length) {
      const tokens = state.tokens;
      await page.evaluate((tkns: string[]) => {
        const g = globalThis as unknown as {
          localStorage: { setItem(k: string, v: string): void };
        };
        for (const t of tkns) {
          const idx = t.indexOf('=');
          const k = idx >= 0 ? t.slice(0, idx) : t;
          const v = idx >= 0 ? t.slice(idx + 1) : '';
          try {
            g.localStorage.setItem(k, v);
          } catch {
            // 忽略无 localStorage 的场景（如 about:blank）
          }
        }
      }, tokens);
    }
  }

  /** 获取当前页面 URL（实现 CaptureEngine 接口）：返回最新活动页（新标签页优先） */
  async getCurrentUrl(): Promise<string> {
    return this.currentPage().url();
  }

  /** 获取当前页面标题（实现 CaptureEngine 接口） */
  async getCurrentTitle(): Promise<string> {
    return this.currentPage().title();
  }

  /** 在页面上下文执行表达式（人工补录录制等场景使用） */
  async evaluate<T = any>(fn: string | ((...args: any[]) => T), ...args: any[]): Promise<T> {
    // ⛔ 必须走「序列化边界净化」，不能把函数直接交给 Playwright。
    //   原因：Playwright 内部会 `fn.toString()` 后在页面里执行 →
    //   esbuild/vite 的 `keepNames` 注入的 helper（`__name(fn,"x")`，
    //   压缩后改名为 `_name`）**在浏览器端不存在** →
    //   `page.evaluate ReferenceError: _name is not defined`（真实事故：
    //   生产构建下「登录复用检查」永远失败 → 会话恢复路径断裂）。
    //   正解：用共享工具在**序列化边界**把 helper 包装化解（动态识别实际出现的名字），
    //   并用 Proxy 兜底任何未定义的下划线标识符 ⇒ 不放大真实错误。
    const expr = toSafeBrowserExpression(fn, args as any[]);
    return this.currentPage().evaluate(expr as any) as Promise<T>;
  }

  /**
   * 在**每个 frame**（主 frame + 全部子 iframe）里执行同一段表达式。
   *
   * 用途（人工探索「按钮级对齐」2026-10-26）：跨 frame 的 DOM 事件**不冒泡到父 document**
   * → 只注入主 frame 的话，iframe 型系统里人工点 iframe 内的按钮根本录不到。
   * 逐 frame 注入 + 逐 frame 采集是唯一正解。
   *
   * 跨域 / 已卸载 frame → `result` 为 `undefined`，**不抛错**（调用方自行容错）。
   */
  async evaluateInFrames<T = any>(
    fn: string | ((...args: any[]) => T),
    ...args: any[]
  ): Promise<Array<{ url: string; isMain: boolean; result: T | undefined }>> {
    const page = this.currentPage();
    const mainFrame = page.mainFrame();
    const out: Array<{ url: string; isMain: boolean; result: T | undefined }> = [];
    for (const f of page.frames()) {
      let url = '';
      try {
        url = typeof f.url === 'function' ? f.url() : '';
      } catch {
        url = '';
      }
      try {
        const result = (await f.evaluate(fn as any, ...args)) as T;
        out.push({ url, isMain: f === mainFrame, result });
      } catch {
        // 跨域 / 已卸载 frame → 记 undefined，不中断整轮
        out.push({ url, isMain: f === mainFrame, result: undefined });
      }
    }
    return out;
  }

  /** 检查当前页面是否有登录表单（判断是否需要登录） */
  async hasLoginForm(): Promise<boolean> {
    const page = this.currentPage();
    return page.evaluate(() => {
      const g = globalThis as unknown as {
        document: Document;
      };
      // ⚠ 必须判**可见性**（2026-10-23 实测修复）：
      //   登录成功后，SPA 会把登录页的 DOM 节点**留在页面上只隐藏**（不销毁），
      //   于是 querySelector 仍能命中 `form[action*="login"]` / `.pass-form` / `[class*="login"]`
      //   → 误判「有登录表单」→ ensureSession 判 anonymous → 明明已登录却拒绝探索。
      //   实测 OA bpms：登录后仍停在 /bpms/index（未跳 login），却被判 loggedIn=false。
      //   可见性判据是通用几何规则（display/visibility/opacity/尺寸），不含任何系统特征。
      const isVisible = (el: Element): boolean => {
        const s = g.document.defaultView?.getComputedStyle(el);
        if (!s) return false;
        if (s.display === 'none' || s.visibility === 'hidden' || s.opacity === '0') return false;
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      };
      const selectors = [
        'input[type="password"]',
        '.login-form',
        '.login-container',
        '[class*="login"]',
        '[class*="Login"]',
        '#login-form',
        'form[action*="login"]',
      ];
      for (const sel of selectors) {
        try {
          for (const el of Array.from(g.document.querySelectorAll(sel))) {
            if (isVisible(el)) return true;
          }
        } catch {
          // 忽略无效选择器
        }
      }
      // 检查是否有**可见的**用户名/密码输入框
      const inputs = Array.from(g.document.querySelectorAll('input'));
      let hasUserField = false;
      let hasPasswordField = false;
      for (const input of inputs) {
        if (!isVisible(input)) continue;
        const type = input.type.toLowerCase();
        const name = (input.name || '').toLowerCase();
        const placeholder = (input.placeholder || '').toLowerCase();
        if (type === 'password') hasPasswordField = true;
        if (type === 'text' && (name.includes('user') || name.includes('account') || placeholder.includes('用户') || placeholder.includes('账号') || placeholder.includes('user'))) {
          hasUserField = true;
        }
      }
      return hasPasswordField || (hasUserField && hasPasswordField);
    });
  }

  /** 导航到 URL 并确保会话有效：先检查已登录，再应用保存的会话 */
  async ensureSession(
    url: string,
    sessionState?: { cookies?: string[]; headers?: Record<string, string>; tokens?: string[] }
  ): Promise<{ loggedIn: boolean; method: 'reuse' | 'applied' | 'anonymous' }> {
    console.log(`[engine] ensureSession: 导航到 ${url}`);
    // ⛔ 2026-11-09 真机取证修正：**每一步都必须有独立超时**。
    //   真实事故：二次探索里 `ensureSession` 之后 **414 秒无任何输出** ⇒ 整段预算被吃光
    //   ⇒ 138 个功能点全部零证据。挂起点是「导航等 load 事件」与「browser_snapshot 检测登录表单」
    //   （目标系统有挂起请求：心跳/统计/慢外域 ⇒ load 永不触发；MCP 快照调用可能挂到 SDK 的 90s）。
    //   正解：导航 30s、登录态检测 20s；超时按「未登录」处理并继续（不吞掉整段流程）。
    const withTimeout = <T,>(p: Promise<T>, ms: number, label: string): Promise<T | null> => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      return Promise.race([
        p,
        new Promise<T | null>((resolve) => {
          timer = setTimeout(() => {
            console.warn(`[engine] ${label} 超时（${ms}ms），按未完成处理`);
            resolve(null);
          }, ms);
        }),
      ]).finally(() => { if (timer) clearTimeout(timer); });
    };

    await withTimeout(this.navigate(url).catch((e) => {
      console.warn('[engine] ensureSession 导航异常:', e instanceof Error ? e.message : e);
    }), 30_000, 'ensureSession 导航');

    // 1. 首先检查是否已经登录（页面没有登录表单 = 已登录）
    const formResult = await withTimeout(this.hasLoginForm(), 20_000, '登录表单检测');
    const hasForm = formResult === null ? true : formResult;
    if (!hasForm) {
      console.log('[engine] 会话复用成功：页面无登录表单，用户已登录');
      return { loggedIn: true, method: 'reuse' };
    }

    // 2. 页面有登录表单，尝试应用保存的会话
    if (sessionState?.cookies?.length || sessionState?.tokens?.length) {
      console.log(`[engine] 检测到登录表单，尝试应用保存的会话（${sessionState.cookies?.length ?? 0} cookies）`);
      try {
        await withTimeout(this.applySession({
          cookies: sessionState.cookies || [],
          headers: sessionState.headers || {},
          tokens: sessionState.tokens || [],
        }).catch(() => {}), 20_000, '会话应用');
        // 应用会话后重新导航以刷新页面状态
        await withTimeout(this.navigate(url).catch((e) => {
          console.warn('[engine] 应用会话后导航异常:', e instanceof Error ? e.message : e);
        }), 30_000, '应用会话后导航');
        const stillFormResult = await withTimeout(this.hasLoginForm(), 20_000, '登录表单复检');
        const stillHasForm = stillFormResult === null ? true : stillFormResult;
        if (!stillHasForm) {
          console.log('[engine] 会话应用成功：已应用保存的登录状态');
          return { loggedIn: true, method: 'applied' };
        }
        console.warn('[engine] 会话应用后仍显示登录表单，会话可能已过期');
      } catch (e) {
        console.warn('[engine] 会话应用失败:', e);
      }
    }

    // 3. 无法自动登录，需要人工介入
    console.warn('[engine] 无有效会话，用户需要手动登录');
    return { loggedIn: false, method: 'anonymous' };
  }

  /** 获取导航路径（实现 CaptureEngine 接口） */
  async getNavigationPath(): Promise<string[]> {
    return [...this.navigationPath];
  }

  async close(): Promise<void> {
    await this.discardReadOnlySandbox();
    await this.context?.close();
    this.context = null;
    await this.browser?.close();
    this.browser = null;
    this.page = null;
    this.pages = [];
    this.activePage = null;
  }

  /** 获取当前浏览器上下文的 Storage State（用于会话复用） */
  async getStorageState(): Promise<PlaywrightStorageState> {
    if (!this.context) {
      return { cookies: [], origins: [] };
    }
    return await this.context.storageState() as PlaywrightStorageState;
  }

  /** 抓取当前页面全部 localStorage + sessionStorage（任意 key），供跨重载会话保持 */
  async getAllStorageTokens(): Promise<Array<{ storage: 'local' | 'session'; name: string; value: string }>> {
    const page = this.currentPage();
    return page.evaluate(() => {
      const out: Array<{ storage: 'local' | 'session'; name: string; value: string }> = [];
      const ls = window.localStorage;
      for (let i = 0; i < ls.length; i++) {
        const k = ls.key(i);
        if (k != null) out.push({ storage: 'local', name: k, value: ls.getItem(k) ?? '' });
      }
      const ss = window.sessionStorage;
      for (let i = 0; i < ss.length; i++) {
        const k = ss.key(i);
        if (k != null) out.push({ storage: 'session', name: k, value: ss.getItem(k) ?? '' });
      }
      return out;
    });
  }

  /**
   * 注册页面初始化脚本：在每次页面导航前注入，用于跨重载保持会话（含 sessionStorage 恢复）。
   * 注册于 context 级，对后续所有页面/重载生效；脚本在页面自身脚本之前运行。
   */
  async addInitScript(fn: (arg?: unknown) => void, arg?: unknown): Promise<void> {
    if (!this.context) throw new Error('engine not launched');
    await this.context.addInitScript(fn as any, arg as any);
  }

  /**
   * 注册**字符串**形式的初始化脚本（每次导航 / 每个 frame 加载前注入）。
   *
   * 用 Playwright 的 `{ content }` 形式 —— 纯字符串不经 esbuild 序列化 →
   * 免疫 keepNames 的 `__name(...)` 注入（浏览器内无该 helper → ReferenceError）。
   *
   * 用途（人工探索「按钮级对齐」）：录制器必须**每个 frame 每次加载都注入**，
   * 否则 tab-iframe 系统点菜单导致 iframe 重载后，iframe 内的人工点击录不到。
   */
  async addInitScriptString(src: string): Promise<void> {
    if (!this.context) throw new Error('engine not launched');
    await this.context.addInitScript({ content: src } as any);
  }
}
