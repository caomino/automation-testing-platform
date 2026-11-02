/**
 * @file menu-explorer.ts
 * @description 交互式菜单遍历探索器（结构化 + AI 兜底）：
 *   1) 一次性抽取导航层级（hover 展开子菜单，不靠「逐一点击堆叠」）→ 重建父子关系；
 *   2) 逐叶子进页采集功能点（查询/列表/新增/修改/删除/导出…）→ 挂为 action 子节点；
 *   3) 点完一个顶层分支回到起点再点下一个兄弟 → 根除「兄弟互嵌」与漏覆盖；
 *   4) 全局去重；结构化为空且注入 ai 时走 AI 兜底（zod 校验，失败回退结构化+needs_review）。
 * @contract 输出 @test-platform/contracts ModuleNode[]（含 type:'system' 根，parentId/depth/subsystemId 正确）
 * @frozen 对外仅导出 exploreViaMenus / MenuExploreLimits
 */

import { toSafeBrowserExpression } from './eval-expr.js';
import type { Dialog, Frame, Page } from 'playwright';
import type { ModuleNode } from '@test-platform/contracts';
import {
  buildNavHierarchy,
  toModuleNodes,
  dedupModuleTree,
  mergeRollupModules,
  normalizeModuleTree,
  type RawNavItem,
} from './nav-tree.js';
import {
  getActionExtractScript,
  getContentFingerprintScript,
  rawActionsToSpecs,
  type ActionSpec,
  type RawAction,
} from './page-probe.js';

/** 探索上限配置 */
export interface MenuExploreLimits {
  /** 最多点击的叶子页面数（默认 60，按菜单量自适配） */
  maxLeafClicks: number;
  /** 点击后等待渲染时长 ms（默认 900） */
  settleMs: number;
  /** 子菜单递归深度上限（默认 4） */
  maxDepth: number;
  /** AI 兜底前的结构化兜底最大尝试 */
  aiMinStructuredCount: number;
}

const DEFAULT_LIMITS: MenuExploreLimits = {
  maxLeafClicks: 60,
  settleMs: 900,
  maxDepth: 4,
  aiMinStructuredCount: 1,
};

/**
 * 危险词黑名单（**唯一真源**，浏览器侧通过参数注入，禁止再写第二份）。
 *
 * 收敛依据（P-A#3）：原黑名单含「删除/禁用/停用」，把用户明确要求的业务功能页
 * （如"删除记录管理""禁用用户列表"）整条丢掉，直接损失核心颗粒度。
 * 现只拦截**真正破坏性/会终止会话**的入口：
 *  - 会话终止：退出/注销/登出/logout/sign out/切换账号
 *  - 不可逆且常为即时动作：清空/重置/修改密码/解绑
 * 「删除/禁用/停用」放开——菜单层的这类文本绝大多数是功能页标题；
 * 且进页后只做只读控件识别（COLLECT_CONTROLS_FN 不点击任何按钮），不会真删数据。
 */
const DANGEROUS_SOURCE = '退出|注销|登出|logout|sign\\s?out|切换账号|清空|重置|修改密码|密码修改|解绑|锁屏|锁定';
const DANGEROUS_TEXT = new RegExp(DANGEROUS_SOURCE, 'i');

/**
 * 导航项候选 —— **纯结构性判据，与框架/系统无关**。
 *
 * ⛔ 依据 AGENTS.md HARD RULE #0：**禁止**在此加入任何系统/框架专属的 class 名、ID 或裸标签。
 *    历史违规已清除：`nav`（裸标签）、`[class*="sidebar"]`、`[class*="menu"]`、`.el-menu-item`、
 *    `.ant-menu-item`、`.n-menu-item`、`li[class*="menu-item"]`、`[class*="tree"]` 等。
 *
 * 原理：菜单项的本质是「**可导航的项**」——带 `href` 的链接，或带导航语义 role 的元素。
 * 这层语义在任何 UI 框架下都成立，无需知道它长什么 class。
 */
/**
 * ⚠ **2026-10-27 扩充**：加 `li` —— 真实 OA（数字化工项目管理平台）的**顶级导航栏**
 * 一级菜单是 `<li onclick>`（**没有 href、也没有 role**），
 * 旧的选择器完全匹配不到 ⇒ 顶级导航栏一级菜单**被整体漏采**。
 *
 * `li` 是**结构语义**（列表项），不是框架指纹；配套的「容器过滤」在浏览器脚本里做：
 * 只保留「自身有文字、且不含更深导航项」的 li（否则 li 是容器不是项）。
 */
/**
 * **菜单列表结构**选择器（单一真源，零类名）。
 *
 * ⛔ **裸 `nav` 不在其中**：nav 是**导航外壳容器**，其内散落的部件控件
 *   （侧栏折叠开关 / 铃铛 / 锁屏 / 头像）不是菜单项。
 *   真机取证（2026-10-29，OA + ruoyi 两侧真实 DOM）：
 *     · OA 折叠开关 a[href="#"]（文案「导航切换」）→ 只在 nav 内、不在任何列表内 ⇒ 剔除 ✓
 *     · ruoyi 折叠开关 a[href="javascript:;"]（title「收起菜单」）→ 同上 ⇒ 剔除 ✓
 *     · OA 一级菜单在 ul#topMenu 内 ⇒ 保留 ✓
 *     · ruoyi 侧栏菜单在 ul 内 ⇒ 保留 ✓
 */
export const MENU_LIST_SEL =
  'ul, li, [role="menu"], [role="tree"], [role="tablist"], [role="group"], [role="menubar"]';

const NAV_ITEM_SEL = 'a[href], [role="menuitem"], [role="treeitem"], [role="tab"], [role="link"], li';

/**
 * 子菜单容器判据 —— 结构语义（列表容器 / 菜单·树·分组语义容器）。
 * 覆盖主流两种结构：① 子菜单嵌在锚点内部（`<a>…<ul>`）；② 子菜单是 `li` 的兄弟（`li>a` + `li>ul`）。
 */
const SUBMENU_SEL = 'ul, ol, [role="menu"], [role="group"], [role="tree"]';

/**
 * 分区几何阈值（**比例判据，与系统无关**）：
 * - 侧栏：**贴左/贴右** + 竖向窄条（宽 ≤ 视口 45%，高 ≥ 视口 20%）
 * - 顶栏：**贴顶** + 横向矮条（高 ≤ 视口 15%，宽 ≥ 视口 35%）
 *
 * 「贴边」是必需的：实测 AntD Pro 的内容区表格（left=320px，572×195）与页脚条
 * （y=1991，1296×17）都满足"窄条/矮条"，但都不贴边 —— 只靠宽高比会把它们当导航区。
 * 反过来，内容主区天然三者皆不满足，因此可零类名地区分「导航区 / 内容区」。
 */
const SIDEBAR_MAX_W_RATIO = 0.45;
/**
 * 侧栏最小高度占视口比。**不能设太高**：实测 OA(AdminLTE) 的侧栏是「每个一级菜单一个
 * `ul.tab-pane` 组，按需显示」，短组（如「项目管理」只有 2 项，高约 80px ≈ 9%vh）同样合法。
 * 设为 0.2 会把短组整组判掉 → 该一级菜单被判「无子菜单」→ 误当 UI 控件剔除。
 * 因为有「贴边 + 宽度 ≤45%vw」双重约束兜底，这里放宽到 0.08 不会引入内容区误判。
 */
const SIDEBAR_MIN_H_RATIO = 0.08;
/** 贴边容忍度：容器边缘落在视口边缘 12% 以内视为贴边 */
const EDGE_RATIO = 0.12;
const TOPBAR_MAX_H_RATIO = 0.15;
const TOPBAR_MIN_W_RATIO = 0.35;
/** 候选容器至少需含这么多个导航项，才可能是导航区（孤立链接是内容/卡片，不是菜单） */
const MIN_ITEMS_PER_CONTAINER = 3;

/** 浏览器内收集导航项（含层级 parentSelector）；跨 frame 收集 */
/**
 * 浏览器内导航项收集函数（collectNavFn）。
 *
 * ⚠ 序列化约束与 keepNames 免疫（关键，2026-10-16 修正）：
 * 本函数经 `collectNavAll` 序列化后交给 `page.evaluate` 在浏览器执行。
 * esbuild 在 tsx/dev 模式下开启 `keepNames`，会为**每一个具名函数（箭头或函数声明都算）**
 * 注入 `__name(x, "x");` 辅助语句（实测：函数声明也不例外）。浏览器内无 `__name` 定义
 * → ReferenceError → 被 collectNavAll 的 catch 静默吞掉 → 空树降级。
 * 故「改成函数声明」并不能免疫——真正可靠的做法是「字符串求值」：
 *   collectNavAll 在序列化边界对 `collectNavFn.toString()` 剥除 `__name(...)` 语句，
 *   再以 IIFE 把参数内联进字符串传给 `page.evaluate`（esbuild 绝不处理字符串字面量内部，彻底免疫）。
 * 这与 pageActionExplorer.getActionExtractScript 的「字符串求值」是同一思路。
 * 注：内部辅助函数保留为函数声明，是为让 `__name(x,"x");` 呈「语句」形态，
 * 从而正则 `__name\s*\([^)]*\)\s*;?` 能一次剥净；若改回箭头，keepNames 会注入
 * 「包裹」形态 `__name((el)=>{…},"x")`，该正则会截坏（故勿改）。
 */
/**
 * @internal 仅供单测直接调用（浏览器侧 DOM 判据的可执行验证）。
 * 生产路径请走 `collectNavAll`（它负责序列化边界净化）。
 */
export function collectNavFn(args: {
  itemSel: string;
  submenuSel: string;
  dangerousSource: string;
  /**
   * **菜单列表结构**选择器（由 Node 侧注入）。
   *
   * ⛔⛔ **必须走 args 注入，禁止在函数体内引用模块级常量**：
   * 本函数经 `collectNavAll` → `toSafeBrowserExpression` → `fn.toString()`
   * **注入到浏览器上下文执行**。`toSafeBrowserExpression` 只序列化
   * 「函数源码 + 参数」，**不会注入任何模块级变量** ⇒
   * 函数体内若写 `el.closest(MENU_LIST_SEL)`（模块级 `export const`），
   * 浏览器端会抛 `ReferenceError: MENU_LIST_SEL is not defined`，
   * 且该异常被同函数内的 `catch { return false; }` **静默吞掉**
   * ⇒ 每个候选都判 false ⇒ **菜单采集整块失效、零报错**。
   * ⛔ 真实事故：2026-10-29 为写单测把选择器提到模块级常量，
   *    导致 OA/ruoyi 第一次探索产出「13 个顶层节点、零子节点、耗时 5.7 秒」。
   * ⇒ 判定：凡是被 `toString()` 注入的函数，其依赖**一律经 args 传入**。
   */
  menuListSel: string;
  sidebarMaxWRatio: number;
  sidebarMinHRatio: number;
  edgeRatio: number;
  topbarMaxHRatio: number;
  topbarMinWRatio: number;
  minItemsPerContainer: number;
  /**
   * **主 frame 的视口尺寸**（几何判据的基准）。
   * ⚠ 不可用 iframe 内的 window.innerWidth —— iframe 的局部视口很小，
   *   其内元素几乎都「贴边」→ 被误判为侧栏容器 → **正文里的链接被当成菜单采集**
   *   （实测真实 ruoyi：tab-iframe 系统，首页正文在 iframe 内，
   *     结果「ruoyi 官网 / QQ 群号 / 若依介绍」等正文链接被采成「RuoYi」的子菜单）。
   */
  hostVw: number;
  hostVh: number;
}): RawNavItem[] {
  const {
    itemSel,
    submenuSel,
    dangerousSource,
    menuListSel,
    sidebarMaxWRatio,
    sidebarMinHRatio,
    edgeRatio,
    topbarMaxHRatio,
    topbarMinWRatio,
    minItemsPerContainer,
  } = args;
  // 危险词由 Node 侧注入（DANGEROUS_SOURCE），避免浏览器侧维护第二份正则导致改一处等于没改。
  // 注意：危险词是**通用语义**（退出/注销/删除…与具体系统无关），仅用于「禁止点击」，不参与菜单识别。
  const dangerous = new RegExp(dangerousSource, 'i');

  function cssPath(el: Element): string {
    let cur: Element | null = el;
    if (cur.id) return `#${cur.id}`;
    for (const a of ['data-testid', 'data-id', 'data-key', 'data-menu-id']) {
      if (cur.getAttribute(a)) return `${cur.tagName.toLowerCase()}[${a}="${cur.getAttribute(a)}"]`;
    }
    const parts: string[] = [];
    while (cur && cur !== document.body && parts.length < 12) {
      let seg = cur.tagName.toLowerCase();
      if (cur.id) {
        parts.unshift(`${seg}#${cur.id}`);
        break;
      }
      // 过滤状态类（open/active/selected/collapsed 等），保证展开前后 selector 稳定，避免同一菜单项被当成两个
      const stateCls = /open|active|selected|collapsed|expanded|show|hidden|disabled|checked|hover/i;
      const cls = Array.from(cur.classList)
        .filter((c) => !stateCls.test(c))
        .slice(0, 2)
        .map((c) => `.${c}`)
        .join('');
      const parent: Element | null = cur.parentElement;
      if (parent) {
        const sameTag = Array.from(parent.children).filter((c) => c.tagName === cur!.tagName);
        if (sameTag.length > 1) seg += `:nth-of-type(${sameTag.indexOf(cur) + 1})`;
      }
      parts.unshift(seg + cls);
      cur = cur.parentElement;
    }
    return parts.join('>');
  };

  // ==================== 导航区识别：几何 + 结构（零类名依赖） ====================
  // ⛔ 依据 AGENTS.md HARD RULE #0：此处**不允许**出现任何系统/框架专属的 class/ID/裸标签。
  //    判据只有三类：① 几何（宽高占视口比）② 结构（同构候选项数量）③ 行为（Node 侧点击验证）。
  //
  // 为什么不能用「命中 nav/sidebar/menu 等类名就收」：OA 顶栏 `<nav class="navbar …">` 装的是
  // **一级菜单**（要收），ruoyi 顶栏 `<nav class="navbar navbar-static-top">` 装的是**部件**
  // （文档/锁屏/全屏/消息，要排）——结构同构、语义相反，任何类名清单必错其一。
  // 几何基准 = **主 frame 视口**（宿主尺寸），而非 iframe 内的局部视口
  const vw = args.hostVw || window.innerWidth || document.documentElement.clientWidth || 1;
  const vh = args.hostVh || window.innerHeight || document.documentElement.clientHeight || 1;

  /**
   * 无布局引擎的环境（jsdom 单测里 rect 恒为 0）→ 几何判据整体不可用，
   * 自动退化为**纯结构判据**（样式可见性 + 结构计数），避免测试环境全灭。
   * 真实浏览器一定有布局，此分支不影响线上行为。
   */
  const layoutAvailable = (() => {
    try {
      const r = document.body.getBoundingClientRect();
      return r.width > 0 || r.height > 0;
    } catch {
      return false;
    }
  })();

  function isVisibleEl(el: Element): boolean {
    const s = window.getComputedStyle(el as HTMLElement);
    if (s.display === 'none' || s.visibility === 'hidden') return false;
    if (!layoutAvailable) return true; // 无布局信息：仅凭样式判断
    const r = (el as HTMLElement).getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };

  /** 导航区形态：侧栏=贴边竖向窄条；顶栏=贴顶横向矮条。内容主区/内容区表格/页脚天然皆不满足。 */
  function navZoneShape(el: Element): 'sidebar' | 'topbar' | null {
    const r = (el as HTMLElement).getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return null;
    const huggingSide = r.left <= vw * edgeRatio || r.right >= vw * (1 - edgeRatio);
    if (huggingSide && r.width <= vw * sidebarMaxWRatio && r.height >= vh * sidebarMinHRatio) {
      // ⚠ **侧栏必须「贯穿」**（2026-10-23 真实 ruoyi 实测修复）：
      //   仅「贴边 + 窄 + 高」会把**内容区里的窄卡片列**误判成侧栏 ——
      //   ruoyi 首页的「系统介绍」是并排的窄列（col-sm-*）：贴左、窄、高 → 全中 →
      //   其内的正文链接（ruoyi 官网 / QQ 群号 / 若依介绍）被当成**侧栏菜单**采集，
      //   最终挂成「RuoYi」的子菜单（功能点表里出现无关外链）。
      //   真实侧栏是**贯穿的竖条**：贴着边、从顶部或底部一直延伸下去。
      //   判据（通用几何）：容器上沿贴近顶部，或下沿贴近底部。
      const fromTop = r.top <= vh * edgeRatio;
      const toBottom = r.bottom >= vh * (1 - edgeRatio);
      if (fromTop || toBottom) {
        // ⚠ **但顶栏里的窄条不是侧栏**（2026-10-29 真实 ruoyi 取证修复）：
        //   ruoyi 顶栏右侧的部件区（ul.navbar-top-links，实测 rect=[861,0,418,50]，
        //   视口 1265×569）本身也满足「贴右 + 窄 + 贴顶」⇒ 被判成 sidebar ⇒
        //   与真侧栏**同形态** ⇒ 跨容器挂父子的「方向约束」（禁止侧栏→顶栏）失效
        //   ⇒ 顶栏部件（消息铃铛 / 头像）被挂成侧栏菜单的子级（实测挂在「AI对话」下）。
        //   区分（通用结构判据，零类名）：**它位于一个 topbar 形态的祖先内**
        //   ⇒ 它是顶栏的一部分，不是侧栏。
        if (isInsideTopbar(el)) return 'topbar';
        return 'sidebar';
      }
    }
    const huggingTop = r.top <= vh * edgeRatio;
    if (huggingTop && r.height <= vh * topbarMaxHRatio && r.width >= vw * topbarMinWRatio) {
      return 'topbar';
    }
    return null;
  };

  /**
   * 元素是否位于某个 **topbar 形态的祖先**内（通用结构判据，零类名）。
   *
   * 背景（2026-10-29 真实 ruoyi 取证）：顶栏里的窄条容器（右侧部件区）
   * 自身几何不满足 topbar 的宽度要求，只能靠「祖先是顶栏」才能被正确识别。
   */
  function isInsideTopbar(el: Element): boolean {
    let p: Element | null = el.parentElement;
    for (let d = 0; p && p !== document.body && d < 8; d++) {
      const pr = (p as HTMLElement).getBoundingClientRect();
      if (pr.width > 0 && pr.height > 0) {
        const huggingTop = pr.top <= vh * edgeRatio;
        if (
          huggingTop &&
          pr.height <= vh * topbarMaxHRatio &&
          pr.width >= vw * topbarMinWRatio
        ) {
          return true;
        }
      }
      p = p.parentElement;
    }
    return false;
  }

  /**
   * 浮层排除（通用结构判据）：菜单项位于文档流内；下拉/弹层/气泡面板是 `position:absolute` 的浮层。
   * 实测：ruoyi 顶栏「消息」的下拉面板项（通知/公告/全部已读）会被误当子菜单。
   * 只判 `absolute`，**不判 `fixed`** —— 固定侧栏常用 `fixed`，判它会误杀真菜单。
   */
  function inOverlay(el: Element): boolean {
    let p: Element | null = el;
    for (let d = 0; p && p !== document.body && d < 6; d++) {
      const cs = window.getComputedStyle(p as HTMLElement);
      if (cs.position === 'absolute') return true;
      p = p.parentElement;
    }
    return false;
  };

  // 1) 收集全部可见导航项候选，向上累计每个祖先的候选数（一次 O(n·depth)，避免 O(n²)）
  //
  // ⚠ **容器过滤**（2026-10-27 真实 OA 形态）：
  //   itemSel 含 li（顶级导航栏一级菜单常是 li + onclick，无 href/role），
  //   但**容器 li**（含子列表的 li）也匹配 ⇒ 会让候选数虚高、容器识别错乱。
  //   过滤规则（结构语义，零类名）：
  //     · 该元素**自身有可读文字**（文字全来自后代 ⇒ 它是容器不是项）；
  //     · 它**不含更深的导航项**（否则是容器）。
  const ownLabel = (el: Element): string => {
    let s = '';
    for (const cn of Array.from(el.childNodes)) {
      if (cn.nodeType === 3) s += cn.textContent || '';
    }
    s = s.replace(/\s+/g, ' ').trim();
    if (!s) {
      const t = el.getAttribute('title') || el.getAttribute('aria-label') || '';
      s = t.replace(/\s+/g, ' ').trim();
    }
    return s;
  };
  // ⛔ 结构判据：候选必须在**菜单树结构内**，或拥有**真实导航目标**。
  //   真实事故（2026-10-29 OA 取证）：顶栏的侧栏折叠开关（`a.sidebar-toggle`，文案「导航切换」）
  //   因为它是 `a[href]`（href="#"）而被 `itemSel` 命中 ⇒ 被当成**顶层菜单项**收进树里
  //   ⇒ 功能点表里多出一个「导航切换」噪声功能点。
  //   判据（通用、零系统指纹）：
  //   ① 在菜单树结构内（`ul/li/nav/role=menu|tree|tablist|group`）⇒ 收（真菜单项）；
  //   ② 或拥有**真实导航目标**（href 为 http(s)/相对路径，不是 `#` / `javascript:`）⇒ 收；
  //   ③ 否则剔除（容器控件，不是菜单项）。
  //   ⚠ 不能用「词表」判定菜单项（HARD RULE #0）——这里全是结构/导航目标判据。
  // ⚠ 序列化约束：collectNavFn 会被**转译后**注入浏览器执行（tsc/tsx 都会去掉类型标注），
  //   所以这里写 TS 标注是安全的；但**不能写运行时才有的语法**（如 `with`，严格模式下非法）。
  const inMenuStructure = (el: Element): boolean => {
    try {
      // ⛔ **只认「列表结构」，不认裸 nav**（2026-10-29 真实系统取证）：
      //   nav 是**导航外壳**（容器），不是菜单列表。把它当菜单结构 ⇒ 外壳里
      //   **散落的部件控件**会被当成菜单项采集：
      //     · OA 顶栏折叠开关（a[href="#"]，文案「导航切换」）→ 被当顶层菜单项；
      //     · ruoyi 顶栏折叠开关（a[href="javascript:;"]，title「收起菜单」）→ 同上。
      //   真机取证（两侧真实 DOM）：
      //     · OA 一级菜单在 ul#topMenu（列表结构内）⇒ 保留 ✓
      //     · ruoyi 侧栏菜单在 ul（列表结构内）⇒ 保留 ✓
      //     · 两侧的折叠开关都**只在 nav 外壳内、不在任何列表结构内** ⇒ 剔除 ✓
      //   ⇒ 裸 nav 不再作为菜单结构（它仍是几何上的导航区容器，见 navZoneShape）。
      //
      // ⚠⚠ **而且该列表结构必须是「成组」的**（2026-10-30 真实 OA 取证修复）：
      //   OA 的折叠开关位于 `nav.navbar-static-top > ul.navbar-nav` 内 ——
      //   这个 ul **确实在 menuListSel 里**，但它**只含 1 个可点项**（不成组）
      //   ⇒ 「只要祖先里有 ul 就算菜单结构」这条判据失效 ⇒ 折叠开关被采集
      //   ⇒ 探索时**真的点了它** ⇒ **侧栏被折叠** ⇒ 后续菜单全点不到
      //   （实测：折叠开关成了树顶节点，「我的流程」被挂到它名下）。
      //   ⇒ 判据升级为：**最近的列表结构祖先必须成组**（可点项数 ≥ minItemsPerContainer）
      //     ——「成组的列表」才是菜单结构；「导航外壳里的零散 ul」不是。
      // ⚠ 阈值取 2（不是 minItemsPerContainer=3）：
      //   真实系统里「只有一个一级菜单」的列表是合法的，
      //   而「导航外壳里的零散 ul」（OA 的 ul.navbar-nav 只含折叠开关 1 项）
      //   靠「不成组」区分 ⇒ 阈值 2 既能排除 1 项的外壳 ul，又能容纳 2 项的真菜单。
      //
      // ⚠ 「在列表结构内」= **最近的列表结构祖先存在**（不再要求「成组」）。
      //   曾经要求「成组」是想把 OA 顶栏外壳里的 `ul.navbar-nav`（只含折叠开关 1 项）
      //   排除掉；但那会**误伤真菜单**（`querySelectorAll` 不含自身 ⇒ 项自己的 `li`
      //   里只有 1 项 ⇒ 判成不成组 ⇒ 真菜单被丢）。
      //   ⇒ 改用**更直接、零歧义**的两条判据排除部件（见下方 allItems 过滤）：
      //     ① **纯锚点 href**（`#` / `#xxx`）：OA 折叠开关 href="#" ⇒ 排除；
      //     ② **纯图标 + 无导航目标**：铃铛/头像一类 ⇒ 排除。
      return !!el.closest(menuListSel);
    } catch {
      return false;
    }
  };
  const hasRealNavTarget = (el: Element): boolean => {
    try {
      const href = el.getAttribute('href');
      if (!href) return false;
      const h = href.trim();
      if (!h) return false;
      // ⛔ **锚点 href（`#` / `#xxx`）没有导航目标**（2026-10-30 真实 OA 取证）：
      //   OA 顶栏折叠开关是 `a[href="#sidebar-toggle"]` ⇒ 之前只挡了 `href === '#'`
      //   ⇒ 它被当成「有真实导航目标」⇒ **被采集 ⇒ 探索时真的点了它**
      //   ⇒ **侧栏被折叠** ⇒ 后续所有侧栏项都点不到
      //   （实测：点击失败 17 次，按钮只采到 1 个页面）。
      //   ⚠ 但 `#/xxx` 是 **hash 路由**（vue-router 等 SPA）⇒ 那是真导航目标 ⇒ 必须保留。
      if (h === '#' || (h.startsWith('#') && !h.startsWith('#/'))) return false;
      if (/^javascript:/i.test(h)) return false;
      return true;
    } catch {
      return false;
    }
  };
  /** 元素自身（含后代）的**可见文本**是否为空 —— 用于识别纯图标控件。 */
  const hasOwnVisibleText = (el: Element): boolean => {
    try {
      const t = (el.textContent || '').replace(/\s+/g, '');
      if (t) return true;
      // 无文本节点时，看 title / aria-label（可访问名）也算“有标识”
      const label = el.getAttribute('title') || el.getAttribute('aria-label') || '';
      return !!(label || '').trim();
    } catch {
      return false;
    }
  };
  const allItems = Array.from(document.querySelectorAll(itemSel))
    .filter(isVisibleEl)
    .filter((el) => {
      // 非 li 的候选（a[href] / role=…）：需满足上述结构判据
      if (el.tagName !== 'LI') {
        // ⚠⚠ **「href 是锚点」不能作为排除依据**（2026-10-30 真实 ruoyi 取证）：
        //   ruoyi 的**真菜单**「系统管理」「系统监控」href 就是 `"#"`
        //   （点击后由 JS 展开子菜单）⇒ 「锚点 ⇒ 无导航目标 ⇒ 排除」会**误杀真菜单**
        //   ⇒ 违反 HARD RULE #0（判据一旦可能误杀真菜单，必须先撤掉）。
        //   ⇒ 锚点 href **只影响「有没有真实导航目标」这一条**（用于落地判定/剔除兜底），
        //     **不用于采集阶段的排除**。
        //     部件（OA 折叠开关等）改由**行为判定**剔除：点击后不落地、不换组 ⇒ UI 部件。
        if (!inMenuStructure(el) && !hasRealNavTarget(el)) return false;
        // ⛔⛔ **纯图标控件不是菜单项**（2026-10-30 真实 OA 取证修复）：
        //   OA 的顶栏折叠开关（`a.sidebar-toggle`，**无文本、无导航目标**）在真实页面里
        //   **落在了导航外壳内的 ul 里** ⇒ 「不在列表结构内」这条判据失效 ⇒ 它被采集
        //   ⇒ 探索时**真的点了它** ⇒ **侧栏被折叠** ⇒ 后续所有侧栏项都点不到
        //   （实测：点击失败 17 次，按钮只采到 1 个页面）。
        //   ⇒ 通用判据：**既没有可见文本/可访问名，又没有真实导航目标** ⇒ 是图标按钮
        //     （折叠开关、铃铛、头像…），不是菜单项 ⇒ 采集阶段就排除，**永不点击**。
        //   ⚠ 真菜单项几乎总有文字（OA「我的办公」/ ruoyi「用户管理」）⇒ 不受影响。
        if (!hasRealNavTarget(el) && !hasOwnVisibleText(el)) return false;
        return true;
      }
      // li：必须是「项」而不是「容器」
      if (el.querySelectorAll(itemSel).length > 0) return false;
      return !!ownLabel(el);
    });
  const itemCount = new Map<Element, number>();
  const MAX_UP = 10;
  for (const it of allItems) {
    let p: Element | null = it.parentElement;
    for (let d = 0; p && p !== document.body && d < MAX_UP; d++) {
      itemCount.set(p, (itemCount.get(p) ?? 0) + 1);
      p = p.parentElement;
    }
  }
  // 2) 候选导航区 = 候选数达阈值（成组出现）+ 形态为侧栏/顶栏（内容区在此被几何排除；
  //    无布局引擎时 layoutAvailable=false，几何判据自动跳过，退化为结构判据）
  //    同时记录容器形态（sidebar/topbar）——供下游「跨容器挂父子」按形态区分
  //    「侧栏二三级菜单」与「顶栏部件条」，避免把顶栏部件误挂成侧栏菜单的子级。
  const hostCandidates: Array<{ el: Element; zone: 'sidebar' | 'topbar' | null }> = [];
  for (const [el, n] of itemCount) {
    if (n < minItemsPerContainer) continue;
    if (el === document.body || el.tagName === 'HTML') continue;
    const zone = layoutAvailable ? navZoneShape(el) : null;
    if (layoutAvailable && !zone) continue;
    hostCandidates.push({ el, zone });
  }
  // 3) 祖孙去重：同一批项被祖孙两级同时框住时，保留结构更具体（更深）的那个
  const containers = hostCandidates.filter(
    (h) =>
      !hostCandidates.some(
        (o) => o.el !== h.el && h.el.contains(o.el) && itemCount.get(o.el) === itemCount.get(h.el),
      ),
  );
  const out: RawNavItem[] = [];
  const seen = new Set<string>();

  for (const { el: container, zone } of containers) {
    const allEls = Array.from(container.querySelectorAll(itemSel));
    // 容器标识：跨容器「点击因果」归属用（顶部一级菜单点击后，侧栏另一容器的二三级菜单出现）
    const cid = container.id ? `#${container.id}` : '';
    const ccls =
      typeof container.className === 'string'
        ? container.className.trim().split(/\s+/).filter(Boolean).slice(0, 2).map((c) => `.${c}`).join('')
        : '';
    // 形态前缀（几何判据，非类名）：sidebar/topbar。跨容器挂父子时用它区分
    // 「侧栏菜单树」与「顶栏部件条」——两者结构同构但语义相反，必须靠几何区分而非类名。
    const containerKey = `${zone ?? 'zone'}|${container.tagName.toLowerCase()}${cid}${ccls}`;

    // ⚠️ 这里**故意不做**「顶栏 = 部件条」的静态剔除（2026-10-20 踩坑后回退）：
    //
    // 曾用「顶栏形态 + 横排 + 无层级」静态判定「部件条」并跳过整个容器。该判据
    // **会误杀 OA AdminLTE 的顶栏一级菜单**，因为：
    //   · ruoyi 顶栏 <nav class="navbar navbar-static-top">：装的是部件（文档/锁屏/全屏/消息）；
    //   · OA   顶栏 <nav class="navbar">：装的是**一级菜单**（我的办公/项目管理/行政管理…）；
    //   两者**都是横排**，且 OA 顶栏项的子菜单**不在自己的 DOM 子树里**（在左侧侧栏），
    //   故 anyLevel 恒为 false → 两者被当成同一种东西 → OA 一级菜单被整体剔除。
    //   实测 OA 形态 fixture：顶栏一级菜单 6 个 → 采到 0 个。
    //
    // ⛔ 结论（AGENTS.md HARD RULE #0 的真正含义）：**静态结构无法区分
    //    「部件条」与「一级菜单栏」——它们 DOM 同构，区别只在点击后的行为。**
    //    正确做法：两者都照常采集为候选菜单项，由 Node 侧**点击行为判定**收口
    //    （点后带出子菜单或发生导航 → 真菜单；点了什么都不发生 → UI 部件，剔入 deadSelectors）。
    //    见 exploreNavTree 的「自我验证」段。
    //
    // containerKey 的形态前缀仍保留：它只用于**跨容器挂父子**的方向性判断，
    // 不影响「是否采集」，故对 OA 无副作用。

    // 第一阶段：去嵌套过滤——跳过「内部含命中项、自身非链接、非子菜单容器」的纯容器（li 与其内部 a 不重复成父子）
    const keptEls: Element[] = [];
    for (const el of allEls) {
      const html = el as HTMLElement;
      const hasNestedItem = allEls.some((c) => c !== el && el.contains(c));
      if (hasNestedItem && !html.getAttribute('href') && !html.querySelector('ul, ol, [role="menu"]')) {
        continue;
      }
      // 说明（HARD RULE #0）：此处**不再有**「噪声区 / 内容区」类名黑名单。
      // 噪声与内容区已在容器层用几何（侧栏/顶栏形态）+ 结构（成组出现）排除；
      // 顶栏部件（全屏/锁屏/消息/头像…）等残留由 Node 侧的点击行为验证收口（见 exploreNavTree 的 deadSelectors）。
      // 表格区过滤（通用）：表头/数据行/行内操作链（编辑/删除/详情…）是页面内容，不是导航菜单项。
      // 依据：OA（AdminLTE 表格行内链）与 ruoyi（表格操作列）实测都会混入，且各框架同构。
      if (el.closest('table, thead, tbody, tr')) continue;
      // 浮层过滤（通用）：下拉/弹层面板项不是菜单项（见 inOverlay 说明）
      if (inOverlay(el)) continue;
      // 品牌/Logo 位过滤（**通用，两种形态，零类名**）：
      //  ① 含 <img> 且文本短 —— 各后台最常见的「图标 logo」；
      //  ② 位于视口**左上角**（贴左且贴顶 6% 内）且文本较长 —— 「文字 logo / 站点名 / 标语」。
      //     菜单项文本短且**成组排列**，不会同时满足「左上角 + 长文本」。
      // 实测来源：OA 顶栏 logo `<a>JFT 数字化项目管理平台…</a>` 曾被当顶层菜单项，
      // 并抢先把「我的办公」那一组侧栏项采成自己的子级，导致真实一级菜单丢失。
      const brandText = (html.textContent || '').replace(/\s+/g, ' ').trim();
      if (html.querySelector('img') && brandText.length <= 12) continue;
      {
        const rb = html.getBoundingClientRect();
        if (rb.left <= vw * 0.06 && rb.top <= vh * 0.06 && brandText.length > 12) continue;
      }
      keptEls.push(el);
    }
    // 第二阶段：先算文本（去重用）
    function textOf(el: Element): string {
      const html = el as HTMLElement;
      let t = '';
      for (const c of Array.from(html.childNodes)) {
        if (c.nodeType === 3) t += (c.textContent || '');
      }
      t = t.replace(/\s+/g, ' ').trim();
      if (!t) {
        // 兜底取文本（**结构判据，零类名**）：菜单项文本通常落在最内层的叶子元素上。
        //
        // ⚠ 必须只排除「**本菜单项自己的**子菜单容器」内的叶子（2026-10-23 真实 Element-UI 系统实测修复）：
        //   树形菜单的标准结构是 `<li><div>标题</div><ul>子项…</ul></li>`
        //   —— 标题在**非文本节点的子元素**里，而「最内层叶子」会命中**子项**，
        //   于是父菜单的 text 变成子项的拼接文本（实测：父「按钮权限」被写成
        //   「按钮权限路由返回按钮权限登录接口返回按钮权限」）→ 父子重名/文本污染。
        //
        // ⚠⚠ 判据必须是「**直接子级**的 ul/ol」而不是「任意祖先链上的 ul」（踩过两次）：
        //   ① 若按「任意 ul 内」判定：Element-UI 的标题 span 也在外层 ul 里 → 全被跳过
        //      → 回退到 textContent → 仍然拼接；
        //   ② 正确口径：只有**本菜单项的直接子元素**里的 ul/ol/[role=menu] 才是「它的子菜单」，
        //      更深层的 ul 属于子项，与本项标题无关。
        const ownSubmenus = new Set<Element>();
        for (const c of Array.from(html.children)) {
          if (/^(UL|OL)$/i.test(c.tagName)) {
            ownSubmenus.add(c);
          } else {
            const role = c.getAttribute('role');
            if (role && /^(menu|group|tree|listbox)$/i.test(role)) ownSubmenus.add(c);
          }
        }
        const inOwnSubmenu = (e: Element): boolean => {
          let c: Element | null = e.parentElement;
          while (c && c !== html) {
            if (ownSubmenus.has(c)) return true;
            c = c.parentElement;
          }
          return false;
        };
        const leaf = Array.from(html.querySelectorAll('*')).find(
          (e) => e.children.length === 0 && (e.textContent || '').trim().length > 0 && !inOwnSubmenu(e),
        );
        t = (leaf?.textContent || '').replace(/\s+/g, ' ').trim();
      }
      if (!t) t = (html.textContent || '').replace(/\s+/g, ' ').trim().replace(/\s*\d+\s*$/, '').trim();
      return t;
    }
    const textCache = new Map<Element, string>();
    for (const el of keptEls) textCache.set(el, textOf(el));

    // 关键修复（T1.5 真机验证）：把「被更深同文本后代合并的浅层祖先」**真正移出**保留集合。
    // ruoyi 等：a[href] 直接包裹 li.el-menu-item（同文本）时，a 与 li 都命中 itemSel。
    // 若 a 仍留在集合里，li 的 parentSelector 会指向 a 而非父菜单 li.el-submenu，
    // 导致层级匹配失败（只匹配到不被 a 包裹的项）。此处把 a 移除，li 继承其 href。
    const keptFinal = keptEls.filter(
      (el) =>
        !keptEls.some((c) => c !== el && el.contains(c) && textCache.get(c) === textCache.get(el)),
    );

    // 第三阶段：对最终保留项计算 text/selector/expandable/parentSelector（父级只在最终保留项中找）
    for (const el of keptFinal) {
      const html = el as HTMLElement;
      const text = textCache.get(el) || '';
      if (!text || text.length < 2 || text.length > 30) continue;
      // 纯数字/纯符号且**极短（≤2 字符）**者视为角标/页码（"10"、"›"），不是菜单项。
      // ⚠ 必须限制长度：异常页菜单的标签就是 "403"/"404"/"500"（3 位），一刀切会误删真实菜单项。
      if (text.length <= 2 && /^[\d\s.,:;%‹›«»<>×xX+\-/|]+$/.test(text)) continue;
      if (dangerous.test(text)) continue;
      const style = window.getComputedStyle(html);
      if (style.display === 'none' || style.visibility === 'hidden') continue;
      const rect = html.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) continue;
      const selector = cssPath(html);
      // 可展开判定（**结构语义，零类名**）：
      //   ① 子菜单嵌在自身内部（`<a>…<ul>`，AdminLTE 形态）；
      //   ② 子菜单是同一 `li` 的兄弟（`li>a` + `li>ul`，Element-UI / AntD / ruoyi 形态）；
      //   ③ role 语义（role=menu/group/tree）。
      // 说明：不再用 `class*=submenu/children` 之类类名判据（HARD RULE #0）。
      const submenuInSelf = html.querySelector(submenuSel) !== null;
      const parentLi = html.closest('li');
      const submenuInParentLi =
        !!parentLi && Array.from(parentLi.children).some((c) => c !== html && !!c.matches?.(submenuSel));
      const expandable = submenuInSelf || submenuInParentLi;
      // href：自身 → 内部 a → 祖先 a（a 包裹 li 的场景）
      let href: string | undefined = html.getAttribute('href') || undefined;
      if (!href && !expandable) {
        href = html.querySelector('a[href]')?.getAttribute('href') ?? undefined;
      }
      if (!href) {
        let p: Element | null = html.parentElement;
        while (p && p !== document.body) {
          const ah = (p as HTMLElement).getAttribute?.('href');
          if (ah) {
            href = ah;
            break;
          }
          p = p.parentElement;
        }
      }
      // 父级：最近的「也在最终保留集合里」的祖先菜单项（避免指向被跳过的 li 或 ul 容器）
      // 通用补充（AdminLTE / Element-UI / AntD 同构）：子菜单常与父菜单项是**兄弟**关系 ——
      //   `<li class="treeview"><a>工时管理</a><ul class="treeview-menu"><li><a>工时填报</a>…</ul></li>`
      // 此时叶子 <a> 的 DOM 祖先里没有父菜单项，只按祖先找会得到 null → 层级塌缩/错挂。
      // 规则：向上遇到子菜单容器（ul/ol/[class*=menu]）时，取其父 li 的**前置同级 <a>** 作为父菜单项。
      let parentEl: Element | null = html.parentElement;
      let parentSelector: string | null = null;
      while (parentEl && parentEl !== document.body) {
        if (keptFinal.includes(parentEl)) {
          parentSelector = cssPath(parentEl);
          break;
        }
        if (/^(UL|OL)$/i.test(parentEl.tagName)) {
          const li = parentEl.parentElement;
          // ⚠ 父菜单项的标题元素**不一定是 <a>**（2026-10-23 真实 Element-UI 系统实测修复）：
          //   树形菜单两种主流结构：
          //     ① `<li><a>标题</a><ul>子项</ul></li>`  → 标题是 li 的子 a
          //     ② `<li role=menuitem><div>标题</div><ul>子项</ul></li>` → 标题是 li 的子 div
          //        （Element-UI 系：el-sub-menu 的标题是 div.el-sub-menu__title）
          //   原实现只认 ①，遇到 ② 找不到父 → 子项 parentSelector=null → 层级塌缩。
          // 修法（**通用结构判据，零类名**）：
          //   a) 先看 **li 自身**是否就是被采集的导航项（结构 ② 的 li 常带 role=menuitem）
          //      → 它就是父菜单项；
          //   b) 否则取 li 的**首个被采集的子元素**（不限标签，兼容结构 ① 与其它变体）。
          if (li && keptFinal.includes(li)) {
            parentSelector = cssPath(li);
            break;
          }
          const anchor = li
            ? Array.from(li.children).find((c) => keptFinal.includes(c))
            : null;
          if (anchor) {
            parentSelector = cssPath(anchor);
            break;
          }
        }
        parentEl = parentEl.parentElement;
      }
      const key = selector;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ selector, text, href: href ?? undefined, expandable, parentSelector, containerKey });
    }
  }
  return out;
};

/**
 * 浏览器内「未展开子菜单」采集函数（2026-10-23 真实 OA bpms 实测引入）。
 *
 * ⚠ 序列化约束同 collectNavFn：必须**纯 JS**（无 TS 类型标注），且经
 *   `fn.toString().replace(/__name\s*\([^)]*\)\s*;?/g, '')` 序列化后在浏览器执行。
 *   内部辅助函数保留为**函数声明**（箭头会被 keepNames 包成 `__name((el)=>{…},"x")` 而被正则截坏）。
 *
 * 参数 visibleSelectors：上一步 collectNavFn 采到的**可见项** selector 集合。
 *   用它判断「owner 是否是可见菜单项」——只认真正可见的父项，
 *   避免把「无主隐藏副本」误当子菜单。
 */
function collectHiddenFn(args: {
  itemSel: string;
  submenuSel: string;
  visibleSelectors: string[];
  sidebarMaxWRatio: number;
  sidebarMinHRatio: number;
  edgeRatio: number;
  topbarMaxHRatio: number;
  topbarMinWRatio: number;
  /** 主 frame 视口尺寸（几何判据基准，同 collectNavFn：不能用 iframe 局部视口） */
  hostVw: number;
  hostVh: number;
}) {
  const { itemSel, visibleSelectors } = args;
  // 几何基准 = **主 frame 视口**（同 collectNavFn：iframe 局部视口会让其内元素几乎都「贴边」）
  const vw = args.hostVw || window.innerWidth || document.documentElement.clientWidth;
  const vh = args.hostVh || window.innerHeight || document.documentElement.clientHeight;
  const visibleSet = new Set(visibleSelectors);
  const out: RawNavItem[] = [];
  const seen = new Set<string>();

  function cssPath(el: Element): string {
    // ⚠ 必须与 collectNavFn 里的 cssPath **逐字一致**（否则 visibleSelectors 匹配不上，
    //   visibleEls 恒为空 → hidden 池恒空）。改动时两处必须同步。
    let cur: Element | null = el;
    if (cur.id) return `#${cur.id}`;
    for (const a of ['data-testid', 'data-id', 'data-key', 'data-menu-id']) {
      if (cur.getAttribute(a)) return `${cur.tagName.toLowerCase()}[${a}="${cur.getAttribute(a)}"]`;
    }
    const parts: string[] = [];
    while (cur && cur !== document.body && parts.length < 12) {
      let seg = cur.tagName.toLowerCase();
      if (cur.id) {
        parts.unshift(`${seg}#${cur.id}`);
        break;
      }
      const stateCls = /open|active|selected|collapsed|expanded|show|hidden|disabled|checked|hover/i;
      const cls = Array.from(cur.classList)
        .filter((c) => !stateCls.test(c))
        .slice(0, 2)
        .map((c) => `.${c}`)
        .join('');
      const parent: Element | null = cur.parentElement;
      if (parent) {
        const sameTag = Array.from(parent.children).filter((c) => c.tagName === cur!.tagName);
        if (sameTag.length > 1) seg += `:nth-of-type(${sameTag.indexOf(cur) + 1})`;
      }
      parts.unshift(seg + cls);
      cur = cur.parentElement;
    }
    return parts.join('>');
  }

  function isVisibleEl(el: Element): boolean {
    const s = window.getComputedStyle(el as HTMLElement);
    if (s.display === 'none' || s.visibility === 'hidden') return false;
    const r = (el as HTMLElement).getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  }

  /** 导航区形态：侧栏=贴边竖向窄条；顶栏=贴顶横向矮条 */
  function navZoneShape(el: Element): 'sidebar' | 'topbar' | null {
    const r = (el as HTMLElement).getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return null;
    const huggingSide = r.left <= vw * args.edgeRatio || r.right >= vw * (1 - args.edgeRatio);
    if (huggingSide && r.width <= vw * args.sidebarMaxWRatio && r.height >= vh * args.sidebarMinHRatio) {
      // ⚠ **侧栏必须「贯穿」**（2026-10-23 真实 ruoyi 实测修复）：
      //   仅「贴边 + 窄 + 高」会把**内容区里的窄卡片列**误判成侧栏 ——
      //   ruoyi 首页的「系统介绍」是并排的窄列（col-sm-*）：贴左、窄、高 → 全中 →
      //   其内的正文链接（ruoyi 官网 / QQ 群号 / 若依介绍）被当成**侧栏菜单**采集，
      //   最终挂成「RuoYi」的子菜单（功能点表里出现无关外链）。
      //   真实侧栏是**贯穿的竖条**：贴着边、从顶部或底部一直延伸下去。
      //   判据（通用几何）：容器上沿贴近顶部，或下沿贴近底部。
      const fromTop = r.top <= vh * args.edgeRatio;
      const toBottom = r.bottom >= vh * (1 - args.edgeRatio);
      if (fromTop || toBottom) return 'sidebar';
    }
    const huggingTop = r.top <= vh * args.edgeRatio;
    if (huggingTop && r.height <= vh * args.topbarMaxHRatio && r.width >= vw * args.topbarMinWRatio) {
      return 'topbar';
    }
    return null;
  }

  /**
   * 元素所在导航容器的形态（向上找最近的满足形态的祖先）。
   *
   * ⚠ 带**记忆**（页面内 WeakMap，跨调用持久）：
   *   几何判据依赖容器**当前可见**（贴边 + 尺寸）。但菜单容器会折叠：
   *   OA 打开 tab 后侧栏自动收起 → `section.sidebar` 尺寸为 0 → navZoneShape 失效
   *   → 容器内所有项的 zone 变成 null → 侧栏的三级菜单全被误排除（实测层级塌缩）。
   *   而「这个容器是侧栏」是**已经确定过的事实**，不该因折叠而丢失。
   *   故：判定出形态时记入 memo（含其所有后代路径上的祖先），折叠后再查 memo 即可。
   */
  const zoneMemo: WeakMap<Element, 'sidebar' | 'topbar'> =
    ((globalThis as any).__navZoneMemo = (globalThis as any).__navZoneMemo || new WeakMap());
  function zoneOf(el: Element): 'sidebar' | 'topbar' | null {
    const cached = zoneMemo.get(el);
    if (cached) return cached;
    let c: Element | null = el;
    for (let d = 0; c && c !== document.body && d < 10; d++) {
      const s = navZoneShape(c);
      if (s) {
        // 记住这个祖先的形态，并把它传播给路径上的所有元素
        let m: Element | null = el;
        while (m && m !== document.body && d >= 0) {
          if (!zoneMemo.has(m)) zoneMemo.set(m, s);
          if (m === c) break;
          m = m.parentElement;
        }
        return s;
      }
      c = c.parentElement;
    }
    return null;
  }

  /** 可见项的 selector 集合 → 元素集合（用于找 owner） */
  const visibleEls = new Set<Element>();
  for (const el of Array.from(document.querySelectorAll(itemSel))) {
    if (!isVisibleEl(el)) continue;
    if (!visibleSet.has(cssPath(el))) continue;
    visibleEls.add(el);
  }
  if (visibleEls.size === 0) return out;

  for (const el of Array.from(document.querySelectorAll(itemSel))) {
    if (visibleEls.has(el)) continue; // 可见项跳过
    if (isVisibleEl(el)) continue; // 可见 → 不是「未展开的子菜单」
    const html = el as HTMLElement;
    // ⚠ 不检查「自身 display/visibility」：被父级折叠隐藏的项，其**自身** display 仍是
    //   inline/block（折叠是父级 ul 的 display:none 造成的），只有**尺寸**为 0。
    //   早前写成 `if (st.display !== 'none' && st.visibility !== 'hidden') continue`
    //   会把所有真子菜单 continue 掉 → hidden 池恒空（实测踩过）。
    //   真正的可见性判定已由上面的 isVisibleEl（尺寸口径）完成。
    const text = (html.textContent || '').replace(/\s+/g, ' ').trim();
    if (!text || text.length < 2 || text.length > 30) continue;

    // 找 owner：**最近的祖先 `li` 的前置同级 `a`**（子菜单的标准结构：li>a + li>ul）。
    //
    // ⛔ owner **不要求当前可见**（2026-10-23 真实 OA 实测修正）：
    //   OA 打开 tab 后侧栏会**自动收起** → 二级菜单项（工时管理…）此时不可见，
    //   若要求 owner 可见 → 采不到任何三级项 → 层级塌缩成 2 层。
    //   而「子菜单属于谁」是**纯 DOM 结构事实**（li>a 与 li>ul 同属一个 li），
    //   与它此刻是否可见无关 —— 归属由结构定，可见性只影响「能不能点到」。
    let p: Element | null = html.parentElement;
    let owner: Element | null = null;
    let d = 0;
    while (p && p !== document.body && d < 8) {
      if (visibleEls.has(p)) {
        owner = p;
        break;
      }
      if (/^(UL|OL)$/i.test(p.tagName)) {
        const li = p.parentElement;
        // ⚠ 取该 li 的**第一个 <a>**（不要求它在 visibleEls 里）——
        //   它就是父菜单项。owner 是否「当前可见」不影响归属判定。
        const anchor = li
          ? Array.from(li.children).find((c) => c.tagName === 'A')
          : null;
        if (anchor) {
          owner = anchor;
          break;
        }
      }
      p = p.parentElement;
      d++;
    }
    if (!owner) continue; // 无可见父项 → 隐藏副本，丢弃
    // 容器形态一致性：owner 与自身必须同在**侧栏**容器内
    // （排除顶栏 dropdown 里的重复副本，见 collectHiddenSubmenus 的注释）
    if (zoneOf(owner) !== 'sidebar' || zoneOf(el) !== 'sidebar') continue;

    const selector = cssPath(html);
    if (seen.has(selector)) continue;
    seen.add(selector);
    out.push({
      selector,
      text,
      href: html.getAttribute('href') || undefined,
      expandable: false,
      parentSelector: cssPath(owner),
      hiddenUntilParent: true,
    });
  }
  return out;
}

// 说明（AGENTS.md HARD RULE #0）：原 `COLLECT_CONTROLS_FN`（页面按钮级控件采集）已**删除**，原因：
//   ① 边界：第一次探索只到「菜单子页」粒度，不采页面按钮（动作级归用例阶段）；
//   ② 它内部依赖大量系统/框架专属类名（`.el-tabs__item`、`.ant-list-item`、`.small-box`、
//      `.topbar`、`.tags-view`、`[class*="pagination"]` …）属写死，且已无任何调用者（死代码）。
//   页面按钮级采集由「用例阶段」的 `stage-case` / `pageActionExplorer` 承担。

/**
 * 跨 frame 收集导航项（keepNames 免疫见下方 IIFE 字符串序列化）
 *
 * 返回两部分（2026-10-23 引入）：
 *   · `visible`：**当前可见**的导航项 → 参与遍历（可点击、可验证）
 *   · `hidden`：**未展开的子菜单**候选（DOM 里存在但被父级折叠，hiddenUntilParent=true）
 *     → 不参与遍历（点不到，遍历只会误判成 UI 控件），只作为「父项展开后转正」的候选池。
 */
async function collectNavAll(page: Page): Promise<{ visible: RawNavItem[]; hidden: RawNavItem[] }> {
  const out: RawNavItem[] = [];
  const frames = page.frames();
  // 几何判据基准 = **主 frame 视口**（主 frame 才是「用户看到的窗口」）。
  // ⚠ 若用各 frame 自己的 window.innerWidth：iframe 局部视口很小 → 其内元素几乎都「贴边」
  //   → 被误判为侧栏容器 → **正文链接被当成菜单采集**（实测真实 ruoyi：tab-iframe 系统，
  //   首页正文在 iframe 内，「ruoyi 官网 / QQ 群号 / 若依介绍」被采成「RuoYi」的子菜单）。
  const hostVp = await page
    .mainFrame()
    .evaluate(() => ({
      w: window.innerWidth || document.documentElement.clientWidth || 1,
      h: window.innerHeight || document.documentElement.clientHeight || 1,
    }))
    .catch(() => null);
  const args = {
    itemSel: NAV_ITEM_SEL,
    submenuSel: SUBMENU_SEL,
    dangerousSource: DANGEROUS_SOURCE,
    // ⚠ 菜单列表结构选择器**经参数注入**（浏览器端函数不能引用模块级常量，
    //   否则 ReferenceError 被内层 catch 吞掉 ⇒ 菜单采集整块静默失效）。
    menuListSel: MENU_LIST_SEL,
    sidebarMaxWRatio: SIDEBAR_MAX_W_RATIO,
    sidebarMinHRatio: SIDEBAR_MIN_H_RATIO,
    edgeRatio: EDGE_RATIO,
    topbarMaxHRatio: TOPBAR_MAX_H_RATIO,
    topbarMinWRatio: TOPBAR_MIN_W_RATIO,
    minItemsPerContainer: MIN_ITEMS_PER_CONTAINER,
    hostVw: hostVp?.w ?? 0,
    hostVh: hostVp?.h ?? 0,
  };
  // ⛔ 走共享的「序列化边界净化」：旧的 `.replace(/__name.../)` **剥不掉压缩后的 `_name`**
  //   ⇒ 页面端 `ReferenceError: _name is not defined`（真实事故：菜单采集整块失效）。
  const browserSrc = toSafeBrowserExpression(collectNavFn, args);
  for (let i = 0; i < frames.length; i++) {
    try {
      const items = (await frames[i].evaluate(browserSrc)) as RawNavItem[];
      out.push(...items);
    } catch {
      // 跨域 frame 或已卸载：跳过
    }
  }
  // 「未展开的子菜单」候选：独立采集（Node 侧实现，见 collectHiddenSubmenus 的注释）
  const hidden = await collectHiddenSubmenus(page, out);
  return { visible: out, hidden };
}

/**
 * 采集「未展开的子菜单项」（2026-10-23 真实 OA bpms 实测引入，Node 侧独立实现）。
 *
 * ## 为什么需要
 * 有些后台的侧栏是「多级折叠菜单」：三级项在 DOM 里**预先存在**（`<ul>` 子菜单，display:none），
 * 只有父项被点击才展开显示。若采集只收「可见项」→ 三级项永远采不到
 * → 层级塌缩成 2 层、URL 采集率仅 44%（AGENTS.md 验收矩阵 #1 要求 URL 100%）。
 * 但无差别收所有隐藏项又会混入「隐藏副本」（同一菜单的重复渲染）→ 树里出重影。
 *
 * ## 判据（结构 + 几何，零类名）
 * 一个隐藏项，若同时满足：
 *   ① 它的 DOM 祖先链上存在**可见的菜单项**且该可见项是它的（直接或经 ul/li 的）DOM 父级
 *      → 它是「某个可见菜单的未展开子菜单」（真子菜单）；
 *   ② owner 与它自身**同在侧栏形态容器内**（贴边竖向窄条）
 *      → 排除顶栏 dropdown 里的**重复副本**（OA「更多模块」汇总下拉含全部菜单副本，53 项）。
 * 实测真实 OA 分布：sidebar→sidebar 9 项（真三级）、
 *   topbar→topbar 33 + topbar→none 24（全是汇总下拉副本）→ 判据把两类完全分开。
 *
 * ## 返回
 * 标记 `hiddenUntilParent: true` 的项：它们**不参与遍历**（点不到，遍历只会误判成 UI 控件），
 * 只作为「父项展开后转正」的候选池（见 expandAndCollect 的 2b 分支）。
 */
async function collectHiddenSubmenus(page: Page, visibleItems: RawNavItem[]): Promise<RawNavItem[]> {
  const out: RawNavItem[] = [];
  if (visibleItems.length === 0) return out;
  // 可见项的 selector 集合（用于判定「owner 是否可见」）
  const visibleSelectors = new Set(visibleItems.map((v) => v.selector));
  if (visibleSelectors.size === 0) return out;

  // 几何判据基准 = **主 frame 视口**（同 collectNavAll：iframe 局部视口会让其内元素几乎都「贴边」）
  const hostVp = await page
    .mainFrame()
    .evaluate(() => ({
      w: window.innerWidth || document.documentElement.clientWidth || 1,
      h: window.innerHeight || document.documentElement.clientHeight || 1,
    }))
    .catch(() => null);

  const args = {
    itemSel: NAV_ITEM_SEL,
    submenuSel: SUBMENU_SEL,
    visibleSelectors: Array.from(visibleSelectors),
    sidebarMaxWRatio: SIDEBAR_MAX_W_RATIO,
    sidebarMinHRatio: SIDEBAR_MIN_H_RATIO,
    edgeRatio: EDGE_RATIO,
    topbarMaxHRatio: TOPBAR_MAX_H_RATIO,
    topbarMinWRatio: TOPBAR_MIN_W_RATIO,
    hostVw: hostVp?.w ?? 0,
    hostVh: hostVp?.h ?? 0,
  };
  // ⛔ 同上：改用共享净化工具（旧的正则剥不掉压缩后的 `_name`）。
  const browserSrc = toSafeBrowserExpression(collectHiddenFn, args);
  // ⚠ **只在主 frame 采集**（2026-10-23 回归修复）：
  //   导航菜单不会出现在 iframe 里；而 iframe 的**局部视口很小**，其内元素几乎都「贴边」
  //   → 被几何判据误判为侧栏 → 内容页元素被当成「未展开的子菜单」收进来。
  const mainFrame = page.mainFrame();
  try {
    const items = (await mainFrame.evaluate(browserSrc)) as RawNavItem[];
    out.push(...items);
  } catch {
    // 主 frame 不可用（跳转中/跨域）：跳过
  }
  return out;
}

/**
 * 取某个父菜单项的「未展开子菜单」候选（2026-10-23 真实 OA 实测引入）。
 *
 * 为什么要它：折叠子菜单的归属是**纯 DOM 结构事实**（`li>a` 与 `li>ul` 同属一个 li），
 * 与「此刻可见否 / 点得开否」无关。真实 OA 打开 tab 后侧栏会收起 → 点二级项展不开子菜单
 * → 「点击后变可见」认领不到 → 三级项全丢 → 层级塌缩。
 * 故在遍历时**直接按结构认领**，不依赖点击行为。
 */
async function collectHiddenKids(page: Page, item: RawNavItem): Promise<RawNavItem[]> {
  if (!item.expandable) return [];
  try {
    const collected = await collectNavAll(page);
    return collected.hidden.filter((c) => c.parentSelector === item.selector);
  } catch {
    return [];
  }
}

// 说明（AGENTS.md HARD RULE #0）：原 `collectControls()`（逐 frame 采集页面按钮控件）已删除 ——
// 它是死代码（无调用者），且其采集规则依赖系统专属类名，违反通用性铁律。

async function waitSettled(page: Page, settleMs: number): Promise<void> {
  await page.waitForTimeout(settleMs);
  await page.waitForLoadState('load', { timeout: 3000 }).catch(() => {});
}

/**
 * 等待页面主内容区出现「内容已加载」标记（table / button / toolbar 等）。
 * T1.7：ruoyi 等系统在点击菜单后会有短暂 loading，立即 collectControls 可能拿到空列表。
 * 增强（真机验证）：SPA 路由切换有延迟，点击菜单后旧页面内容可能短暂残留；
 * 先等主内容区文本**稳定变化**（连续采样一致且非空），再等 marker，避免串页。
 */
/** T1.8：判断 href 是否为当前系统外部链接 */
function isExternalHref(href: string, startUrl: string): boolean {
  if (!href) return false;
  if (!/^https?:\/\//i.test(href)) return false;
  try {
    return new URL(href).origin !== new URL(startUrl).origin;
  } catch {
    return true;
  }
}

// 说明：原 `waitForContentLoaded(page)`（iframe 感知的内容稳定采样 + marker 等待，约 50 行）
// 已删除 —— 全仓库零调用（死代码，触发 @typescript-eslint/no-unused-vars）。
// 其「等待内容加载」的职责现由在役的 `waitSettled(page, settleMs)`（固定时长 + load 事件）承担。
// 若日后确实需要「等内容真正稳定再采集」的更强语义，应重新设计并接入调用方，而非留一份未接线的实现。

/** 点击结果：区分「点击派发失败」与「点击成功但页面没落地」两种情况 */
export interface ClickOutcome {
  /** 点击动作本身是否成功派发 */
  clicked: boolean;
  /** 点击后是否确实落地到新视图（URL 或主内容区发生变化） */
  landed: boolean;
  /** 落地页真实地址：主 frame URL 变化值，或新增/变化的 tab iframe src；未捕获则为空 */
  landedUrl?: string;
  /**
   * 点击**前**的主 frame URL。
   * 用途：区分「真的跳到了新页面」与「只是在当前页做了局部副作用」。
   * 实测真实 ruoyi：点顶栏「全屏」→ 进入全屏模式（**导航区 DOM 变了 → 指纹变 → 判 landed**），
   *   但**主 URL 没变** → 它是 UI 部件不是菜单，靠「URL 是否变」才能区分。
   */
  urlBefore?: string;
  /** 点击**后**的主 frame URL */
  urlAfter?: string;
  /**
   * 点击**前**的 frame 快照（主 frame URL + 子 frame URL 列表）。
   * 用途：点击落地后据此判断「内容承载在哪个 frame」——
   * 主 frame URL 变了 → 内容在主 frame（纯 SPA）；
   * 出现新子 frame → 内容在那个 tab iframe 里（AdminLTE 型）。
   * 「就地采集按钮」必须据此选对 frame，否则会采到空内容或采错页。
   */
  frameSnapshot?: { mainUrlBefore: string; childUrlsBefore: string[] };
}

/**
 * 采集页面「落地指纹」：URL + 主内容区元素数 + 文本摘要。
 * SPA 菜单点击常不改变 URL（同路由内切视图），单看 URL 会误判未落地，故加内容维度。
 */
/** 安全读 frame URL：伪 frame / 已卸载 frame 可能没有 url() 或读取抛错 */
function frameUrlOf(f: { url?: () => string }): string {
  try {
    return typeof f.url === 'function' ? f.url() : '';
  } catch {
    return '';
  }
}

export async function pageFingerprint(page: Page): Promise<string> {
  // iframe 感知：主 frame 不变但 tab iframe 内容变化的「落地」必须能被识别，
  // 否则 AdminLTE 类系统（功能页在 iframe）会被误判未落地而跳过采集。
  //
  // ⚠ 三个**通用**稳定性要求（缺一则落地判定失效）：
  //  ① **数字骨架化**：把连续数字替换为 `#`。后台首页普遍含动态数字（当前时间、未读计数、
  //     待办条数），否则同一页面每次采样都不同 → 所有点击都被判「有落地」→
  //     顶栏部件（全屏/便签/更多模块/导航切换）无法被剔除。
  //  ② **不含「元素总数」**：元素数同样随动态内容/轮播浮动，是假变化的另一来源。
  //  ③ **聚焦内容区、排除全局导航区**（2026-10-26 真机实测缺陷修复）：
  //     旧实现取 `body.innerText` 的**前 300 字符** —— 后台首页的导航区文本（侧栏菜单 +
  //     顶栏部件）几乎总是排在 body 最前，前 300 字符全是导航文本 →
  //     **内容区的变化落在窗口之外 → 指纹恒不变 → landed=false → 真菜单被判死**
  //     （实测真实 ruoyi：探索只产出 2 个污染节点）。
  //     新实现：主 frame 先识别并**排除全局导航区**（几何+结构），对**剩余全部可见文本**做散列；
  //     子 frame（tab 型系统的功能页）内部即内容区，不做排除。
  //     散列在浏览器内完成（只回传短 hash），避免把整页文本搬回 Node。
  const parts: string[] = [page.url()];
  const mainFrame = page.mainFrame();
  for (const f of page.frames()) {
    const isMain = f === mainFrame;
    // 字符串求值（与 collectNavAll 同思路）：esbuild(keepNames) 不处理字符串字面量内部 → 免疫 __name 注入
    const src = `(${getContentFingerprintScript()})(${isMain ? 'true' : 'false'})`;
    const body = await f.evaluate(src).catch(() => '');
    parts.push(`${isMain ? 'main' : 'sub'}:${frameUrlOf(f)}::${body}`);
  }
  return parts.join('||');
}

/** 子 frame（tab iframe）URL 快照：用于点击后捕获「落地 URL」（仅 http/https） */
/**
 * 统计页面上「可见的浮层面板」数量（**通用几何判据，零类名**）。
 *
 * 浮层 = `position` 为 absolute/fixed **且** 脱离文档流定位（不是普通流内元素）
 * 的可见容器。用于识别「点击后弹出了下拉面板」——
 * 顶栏的用户名/头像/铃铛点击后弹下拉，此时侧栏**不变**，
 * 若不排除，整棵侧栏菜单会被误挂到该部件名下（2026-10-29 真实 ruoyi 事故）。
 *
 * 判据（只依赖**计算样式**，任何系统都成立）：
 *   · `position` ∈ {absolute, fixed}
 *   · 有可见尺寸
 *   · `z-index` 明显高于普通流内容（≥ 10）—— 弹层几乎必然带高层级
 */
async function countVisibleOverlays(page: Page): Promise<number> {
  try {
    return await page.evaluate(() => {
      const els = Array.from(document.querySelectorAll('body *'));
      let n = 0;
      for (const el of els) {
        const cs = window.getComputedStyle(el as HTMLElement);
        if (cs.position !== 'absolute' && cs.position !== 'fixed') continue;
        if (cs.display === 'none' || cs.visibility === 'hidden') continue;
        const z = Number(cs.zIndex);
        if (!Number.isFinite(z) || z < 10) continue;
        const r = (el as HTMLElement).getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) continue;
        n++;
      }
      return n;
    });
  } catch {
    return 0;
  }
}

/**
 * 点击后是否新出现了浮层面板（相对点击前的快照）。
 * 判据：可见浮层数量增加 ⇒ 弹出了下拉/面板 ⇒ 该项是 UI 部件而非目录。
 */
async function popupPanelAppeared(page: Page, before: number): Promise<boolean> {
  const after = await countVisibleOverlays(page);
  return after > before;
}

/**
 * 按「**新增的可见项**」认领新菜单组（**不依赖容器 key**）。
 *
 * ## 为什么需要（2026-11-02 真实 OA 取证）
 *   OA 切组时侧栏是「每个一级菜单一个 `ul.tab-pane`」⇒ **容器 key 也变了**
 *   （`leftMenu-bpm` → `leftMenu-cus`）⇒ 按容器 key 比对可能判不出换组
 *   ⇒ 认领为空 ⇒ 真一级菜单（「客户管理」）被「未落地未换组」剔除。
 *   ⇒ 兜底口径：**文本差集**（新出现的可见项）+ **导航区形态**约束（排除内容区）
 *     ⇒ 取其中**同容器项最多**的一组作为新菜单组。
 *
 * ⚠ 收紧条件（防误认）：① 必须是**新出现**的文本；② 必须落在**导航区形态**容器；
 *   ③ 已被遍历过的项不重复认领。
 */
function claimFreshNavGroup(
  before: RawNavItem[],
  after: RawNavItem[],
  selfSelector: string,
  visited: Set<string>,
): RawNavItem[] {
  const beforeTexts = new Set(before.map((c) => c.text));
  const fresh = after.filter(
    (c) =>
      !beforeTexts.has(c.text) &&
      c.selector !== selfSelector &&
      isNavZoneContainer(c.containerKey),
  );
  if (fresh.length === 0) return [];
  const byContainer = new Map<string, RawNavItem[]>();
  for (const c of fresh) {
    const k = c.containerKey ?? '';
    const arr = byContainer.get(k);
    if (arr) arr.push(c);
    else byContainer.set(k, [c]);
  }
  let best: RawNavItem[] = [];
  for (const arr of byContainer.values()) {
    if (arr.length > best.length) best = arr;
  }
  return best.filter((c) => !visited.has(c.selector));
}

/**
 * 该容器是否属于**导航区形态**（侧栏 / 顶栏）。
 * ⚠ 只看**形态前缀**（几何判据给出的 sidebar/topbar），不看具体容器描述 ⇒ 通用、零类名。
 */
function isNavZoneContainer(containerKey: string | undefined): boolean {
  const k = containerKey ?? '';
  return k.startsWith('sidebar|') || k.startsWith('topbar|');
}

/**
 * 统计**导航区**（侧栏 / 顶栏形态容器）里的可见项数量。
 */
function countNavZoneItems(items: RawNavItem[]): number {
  return items.filter((c) => isNavZoneContainer(c.containerKey)).length;
}

/**
 * 「点击后导航区可见项**骤减**」⇒ 该项把导航区**折叠**了 ⇒ 是折叠开关（UI 部件）。
 *
 * ## 为什么用行为判据（2026-10-30 真实 OA 取证）
 *   OA 顶栏折叠开关（`a.sidebar-toggle`）与 ruoyi 的真菜单（「系统管理」href=`#`）**结构同构**：
 *   都有文字、都可能 href="#" ⇒ **静态判据无法区分**（且按 href 排除会误杀 ruoyi 真菜单）。
 *   真正的区别只在**点击后的行为**：
 *   · 折叠开关 ⇒ 侧栏被折起来 ⇒ **导航区可见项骤减**
 *   · 真菜单   ⇒ 带出新的导航项 / 落地新页 ⇒ 导航区可见项不骤减
 *
 * @returns true = 判定为折叠开关（应剔除并恢复折叠）
 */
function looksLikeCollapseToggle(before: RawNavItem[], after: RawNavItem[]): boolean {
  const b = countNavZoneItems(before);
  const a = countNavZoneItems(after);
  if (b < 3) return false; // 导航项太少 ⇒ 统计噪声大，不判
  return a < b * 0.5; // 骤减（至少一半消失）
}

/**
 * 合并两组功能点（**按「归一化标签 + 控件文本」去重**，不按 selector —— selector 会变）。
 * 同一页面被多次采集（DOM 重建 / 重试）时避免重复灌水。
 */
function mergeActionSpecs(a: ActionSpec[], b: ActionSpec[]): ActionSpec[] {
  const seen = new Set(a.map((x) => `${x.label}\u0000${x.text ?? ''}`));
  const out = [...a];
  for (const x of b) {
    const k = `${x.label}\u0000${x.text ?? ''}`;
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(x);
  }
  return out;
}

/**
 * 项的「**容器形态** + 文本」身份（用于剔除时按稳定维度标记，规避 selector 会变的问题）。
 *
 * ⚠ 只取**形态**（topbar / sidebar / 其它）而非完整 containerKey：
 *   完整 containerKey 里含元素描述（`topbar|UL#topMenu` / `topbar|nav.navbar-static-top`），
 *   同一项在不同帧/不同轮次可能被描述成不同容器 ⇒ 身份对不上 ⇒ 又漏掉。
 *   形态（几何判据）是稳定的，而同名 + 同形态基本就是同一个东西。
 */
function itemIdentity(it: RawNavItem): string {
  const key = it.containerKey ?? '';
  const shape = key.startsWith('topbar|')
    ? 'topbar'
    : key.startsWith('sidebar|')
      ? 'sidebar'
      : 'other';
  return `${shape}||${it.text}`;
}

/**
 * 该 selector 对应的元素**当前是否仍可见**（用于点击前判活）。
 *
 * ⛔ 为什么需要（2026-10-30 真实 OA 取证）：
 *   Vue 类应用在切换侧栏组时会**重建 DOM** ⇒ 采集时拿到的 selector 指向**旧节点**
 *   ⇒ 旧节点不可见（所属组被隐藏）⇒ 点击必然失败。
 *
 * 判据（通用）：Playwright 的 `isVisible()`（可见且有尺寸）；
 * 查不到元素时也返回 false（selector 已失效）。
 */
async function elementStillVisible(page: Page, selector: string): Promise<boolean> {
  try {
    const loc = page.locator(selector).first();
    // ⚠ **只阻断「明确不可见」**：查不到 / API 不可用 ⇒ 视为可见（保持原行为）。
    //   否则一旦判定失效就会把所有点击都跳过 ⇒ 探索全灭（实测单测 18 条全挂）。
    if (typeof loc.isVisible !== 'function') return true;
    if ((await loc.count()) === 0) return true;
    return await loc.isVisible();
  } catch {
    return true;
  }
}

/**
 * 主 URL 的变化是否构成**真实导航**（`#` 锚点变化不算）。
 *
 * ⛔ **必须忽略 `#` 锚点**（2026-10-30 真实 OA 取证）：
 *   顶栏部件「全屏显示」href="#" ⇒ 点击后主 URL 从 `/bpms/index` 变成
 *   `/bpms/index#` ⇒ 字符串不等 ⇒ 被判成「落地」⇒ **部件被当成真菜单保留**
 *   （实测顶层多出「全屏显示」「曹敏」两个部件）。
 *   `#` 锚点不改变页面 ⇒ 不构成落地信号。
 */
export function isRealNavigationChange(before: string, after: string): boolean {
  const strip = (u: string): string => u.split('#')[0];
  return strip(before) !== strip(after);
}

/**
 * 侧栏容器（几何形态判据：sidebar）可见项的**组指纹**（文本集合，排序后拼接）。
 * 用于比较「点击前后侧栏显示的是不是同一组」。
 */
function sideGroupFingerprint(items: RawNavItem[]): string {
  return items
    .filter((c) => (c.containerKey ?? '').startsWith('sidebar|'))
    .map((c) => c.text)
    .sort()
    .join('');
}

async function childFrameUrls(page: Page): Promise<string[]> {
  const urls: string[] = [];
  for (const f of page.frames()) {
    if (f === page.mainFrame()) continue;
    const u = frameUrlOf(f);
    if (u && /^https?:/i.test(u)) urls.push(u);
  }
  return urls;
}

/**
 * 当前「可见」iframe 的 src（tab 复用场景兜底）：
 * 点击一个已在其它 tab 打开过的菜单时，应用只切换激活 tab，不新建 iframe、主 URL 也不变，
 * 此时「新增 frame」为空 → 改取可见 iframe 的 src 才是该页面的真实地址。
 */
async function visibleIframeUrls(page: Page): Promise<string[]> {
  try {
    return (await page.mainFrame().evaluate(() =>
      Array.from(document.querySelectorAll('iframe'))
        .filter((f) => {
          const r = (f as HTMLElement).getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        })
        .map((f) => (f as HTMLIFrameElement).src)
        .filter((s) => !!s && /^https?:/i.test(s)),
    )) as string[];
  } catch {
    return [];
  }
}

/**
 * 找到「承载当前内容」的 frame —— 就地采集按钮的目标。
 *
 * ## 为什么要区分 frame
 * - **纯 SPA**（ruoyi / fantastic-admin / vue-pure-admin）：内容渲染在**主 frame**，
 *   侧栏与顶栏也在主 frame → 采集时必须**排除全局导航区**。
 * - **tab-iframe 型**（OA/AdminLTE、ruoyi tab 页）：点击菜单会**新建/激活一个 iframe**，
 *   功能页在**子 frame** 内 → 必须在**那个子 frame** 内采集；
 *   且此时**绝不能用主 frame 视口**做几何剔除（iframe 局部视口极小 → 其内元素几乎都「贴边」
 *   → 内容区整块被误判成侧栏 → 按钮全灭，此坑已踩过）。
 *
 * ## 判据（全部与系统无关）
 * 1. 主 frame URL 变了 → 主 frame（SPA 路由切换）；
 * 2. 出现了**新的子 frame** → 该子 frame（tab iframe 新建）；
 * 3. 主 frame 都没变 → 仍取主 frame（保守：内容多半在主 frame 内就地切换）。
 */
async function resolveContentFrame(
  page: Page,
  mainUrlBefore: string,
  childUrlsBefore: string[],
): Promise<{ frame: Frame; isMain: boolean }> {
  const mainFrame = page.mainFrame();
  // ① 主 frame URL 变了 → SPA 路由切换，内容在主 frame
  if (page.url() !== mainUrlBefore) {
    return { frame: mainFrame, isMain: true };
  }
  // ② 新出现的子 frame → tab iframe 新建，功能页在其内部
  const childUrlsNow = await childFrameUrls(page);
  const fresh = childUrlsNow.filter((u) => !childUrlsBefore.includes(u));
  if (fresh.length > 0) {
    for (const f of page.frames()) {
      if (f === mainFrame) continue;
      if (fresh.includes(frameUrlOf(f))) return { frame: f, isMain: false };
    }
  }
  // ③ 都没变 → 主 frame（内容就地切换）
  return { frame: mainFrame, isMain: true };
}

/**
 * **就地采集**页面内按钮（2026-10-26 新增）。
 *
 * ## 与旧路径的区别（这是本次改造的核心）
 * 旧路径在 `stage-explore/pageActionExplorer.extractPageActions` 里对每个页面
 * `engine.navigate(page.url)` **再打开一遍** → 浏览器可见地连续跳页（用户明确反馈的问题），
 * 且同一批页面被打开两次（menu-explorer 已点过一次，这里又 navigate 一次）。
 *
 * 本函数在**点击落地的当下**采集 —— 页面已经在浏览器里打开着，直接读 DOM 即可，
 * **零额外跳转**。
 *
 * @param frame   承载内容的 frame（主 frame 或 tab iframe）
 * @param isMain  该 frame 是否为主 frame（决定是否排除全局导航区）
 * @param pageUrl 该页真实落地 URL（写进 action 节点，供用例阶段按路径导航）
 */
async function collectActionsInPlace(
  frame: Frame,
  isMain: boolean,
  pageUrl: string | undefined,
): Promise<ActionSpec[]> {
  try {
    const raw = (await frame.evaluate(
      getActionExtractScript({ excludeGlobalNav: isMain }),
    )) as RawAction[];
    if (!Array.isArray(raw)) return [];
    return rawActionsToSpecs(raw, pageUrl);
  } catch {
    // 采集失败（跨域 frame / 页面正在跳转）→ 交由上层降级处理，不抛
    return [];
  }
}

/**
 * 点击菜单叶子并校验是否真正落地。
 *
 * 为什么必须校验落地（P-A#2）：
 *  - SPA 里 selector 过期 / 元素被遮挡时，click 可能"成功"但视图没换；
 *  - 此时若照旧采集控件，会把**上一个页面**的按钮挂到本叶子下 → 功能点表串页污染；
 *  - 反之若一律 return false，则大量叶子无 action 子节点 → 触发单页 DOM 兜底（老 bug 现场）。
 * 因此返回 clicked / landed 两个维度，由调用方分别处置。
 *
 * T1.6 增强：selector 失效时，用 text / href 重新定位。ruoyi 等动态侧边栏在父菜单展开后
 * 会重新渲染子菜单 DOM，原先记录的 `:nth-of-type(N)` selector 会失效，但菜单文本稳定。
 */
/**
 * 点击「第一个可见且可交互」的匹配元素。
 * 为什么必须逐个尝试（OA bpms 实证）：同一菜单项常同时存在于顶栏下拉与侧栏（DOM 两份），
 * Playwright `page.click(sel)` 默认严格模式遇多匹配直接报错，`.first()` 又可能命中隐藏那份而超时
 * → 42/42 叶子点击失败、URL 与功能点全部采不到。此处逐个过滤可见性后点击，与系统无关。
 *
 * 兼容两种 locator 调用面：真实 Playwright Locator（count/nth/isVisible）与精简桩对象（直接 click / first()）。
 */
async function clickLocatorOnce(raw: unknown): Promise<boolean> {
  let loc = raw as {
    click?: (o?: unknown) => Promise<void>;
    first?: () => unknown;
    count?: () => Promise<number>;
    nth?: (i: number) => unknown;
  };
  if (!loc || typeof loc.click !== 'function') {
    // 精简桩可能只提供 first()（getByText 风格）
    if (typeof loc?.first === 'function') loc = loc.first() as typeof loc;
  }
  if (!loc || typeof loc.click !== 'function') return false;
  if (typeof loc.count !== 'function' || typeof loc.nth !== 'function') {
    try {
      await loc.click({ timeout: 2000 });
      return true;
    } catch {
      return false;
    }
  }
  let n = 0;
  try {
    n = await loc.count();
  } catch {
    return false;
  }
  for (let i = 0; i < n; i++) {
    const el = loc.nth(i) as {
      isVisible?: () => Promise<boolean>;
      scrollIntoViewIfNeeded?: (o?: unknown) => Promise<void>;
      click: (o?: unknown) => Promise<void>;
    };
    try {
      if (typeof el.isVisible === 'function' && !(await el.isVisible())) continue;
      if (typeof el.scrollIntoViewIfNeeded === 'function') {
        await el.scrollIntoViewIfNeeded({ timeout: 1000 }).catch(() => {});
      }
      await el.click({ timeout: 2000 });
      return true;
    } catch {
      // 该元素不可点（被遮挡/已卸载/不可见）→ 尝试下一个
    }
  }
  return false;
}

async function safeClick(
  page: Page,
  selector: string,
  settleMs: number,
  text?: string,
  href?: string,
): Promise<ClickOutcome> {
  // ⚠ **纵深防御：危险操作一律不点**（2026-10-23 引入）。
  //   遍历层（exploreNavTree）已按 DANGEROUS_TEXT 拦过一次，这里再拦一道，
  //   防止未来新增的点击路径（逐节点验证 / 人工补录 / 其它阶段）绕过遍历层。
  //   后果不可逆且会毁掉整轮验收：实测点「锁屏」→ 系统进锁屏页、会话冻结 →
  //   后续所有请求跳登录页（且锁屏通常不保活会话，解锁后仍需重新登录）。
  if (text && DANGEROUS_TEXT.test(text)) {
    console.log(`[explore] 拒绝点击危险操作项: ${text}`);
    return { clicked: false, landed: false };
  }
  const before = await pageFingerprint(page);
  const mainBefore = page.url();
  const framesBefore = await childFrameUrls(page);
  // 点击前的 frame 快照 —— 供「就地采集」定位承载内容的 frame（主 frame vs 新建的 tab iframe）
  const frameSnapshot = { mainUrlBefore: mainBefore, childUrlsBefore: framesBefore };

  const tryClick = async (sel: string): Promise<boolean> => {
    const anyPage = page as unknown as { locator?: (s: string) => unknown };
    if (typeof anyPage.locator === 'function') {
      if (await clickLocatorOnce(anyPage.locator(sel))) return true;
      for (const f of page.frames()) {
        const anyFrame = f as unknown as { locator?: (s: string) => unknown };
        if (typeof anyFrame.locator === 'function' && (await clickLocatorOnce(anyFrame.locator(sel)))) return true;
      }
      return false;
    }
    // 精简桩：退回基础 click
    try {
      await page.click(sel);
      return true;
    } catch {
      for (const f of page.frames()) {
        try {
          await f.click(sel, { timeout: 2000 });
          return true;
        } catch {
          // try next
        }
      }
      return false;
    }
  };

  const tryFallback = async (): Promise<boolean> => {
    // fallback 1: href 精确匹配（同样只点可见元素）
    if (href) {
      const anyPage = page as unknown as { locator?: (s: string) => unknown };
      if (typeof anyPage.locator === 'function' && (await clickLocatorOnce(anyPage.locator(`a[href="${href}"]`)))) {
        return true;
      }
    }
    // fallback 2: 文本匹配：先精确再包含，逐个可见元素尝试
    if (text && text.length >= 2) {
      const anyPage = page as unknown as { getByText?: (t: string, o?: unknown) => unknown };
      if (typeof anyPage.getByText === 'function') {
        for (const exact of [true, false]) {
          if (await clickLocatorOnce(anyPage.getByText(text, { exact }))) return true;
        }
      }
    }
    return false;
  };

  let clicked = await tryClick(selector);
  if (!clicked && (text || href)) {
    clicked = await tryFallback();
    if (clicked) {
      console.log(`[explore] selector 失效，已按文本/href 重新定位点击: text="${text}" href="${href}"`);
    }
  }

  if (!clicked) {
    console.log(`[explore] 菜单点击失败（selector 可能已过期或被遮挡）: ${selector}`);
    return { clicked: false, landed: false };
  }

  await waitSettled(page, settleMs);

  // 落地校验：SPA 路由渲染有延迟，轮询到指纹变化即判定落地（首次立即检查，正常路径零额外开销）
  // 窗口 3s：兼容慢加载（iframe 首帧较晚）场景，避免真实菜单被误判未落地而剔除。
  // 行为信号（HARD RULE #0 最高权重）：点击导致任一 frame 发生导航（主 URL 变化 /
  // 子 frame src 集合变化）即判定落地 —— 内容指纹要等 XHR 渲染完才变，而 frame 导航
  // 是点击后的即时因果信号，AdminLTE 类 tab-iframe 系统全靠它。
  const deadline = Date.now() + 3000;
  let landed = false;
  // ⛔ **比较主 URL 时必须忽略 `#` 锚点**（2026-10-30 真实 OA 取证修复）：
  //   顶栏部件「全屏显示」href="#" ⇒ 点击后主 URL 从 `/bpms/index` 变成
  //   `/bpms/index#` ⇒ 字符串不等 ⇒ 被判成「落地」⇒ **部件被当成真菜单保留**
  //   （实测顶层多出「全屏显示」「曹敏」两个部件）。
  //   `#` 锚点不改变页面 ⇒ 不构成落地信号。
  for (;;) {
    if (isRealNavigationChange(mainBefore, page.url())) { landed = true; break; }
    const framesNow = await childFrameUrls(page);
    if (framesNow.some((u) => !framesBefore.includes(u))) { landed = true; break; }
    if ((await pageFingerprint(page)) !== before) {
      landed = true;
      break;
    }
    if (Date.now() >= deadline) break;
    await page.waitForTimeout(150);
  }

  if (!landed) {
    console.log(`[explore] 点击后页面未变化，跳过该叶子控件采集以防串页污染: ${selector}`);
    return { clicked: true, landed, urlBefore: mainBefore, urlAfter: page.url(), frameSnapshot };
  }

  // 落地 URL 捕获（修「URL 丢失」）：主 frame URL 变化优先；
  // 否则取新增/变化的 tab iframe src —— AdminLTE 类系统功能页真实地址在 iframe 上，
  // 菜单 href 本身多为 javascript: 伪协议，不捕获 iframe 就永远拿不到 URL。
  let landedUrl: string | undefined;
  const mainAfter = page.url();
  if (mainAfter && isRealNavigationChange(mainBefore, mainAfter)) {
    landedUrl = mainAfter;
  } else {
    const framesAfter = await childFrameUrls(page);
    const fresh = framesAfter.find((u) => !framesBefore.includes(u));
    if (fresh) {
      landedUrl = fresh;
    } else {
      // 兜底：tab 复用（不新建 iframe、URL 未变）→ 取当前可见 iframe src
      // ⚠ 用 Array.isArray 兜底（不是 `?? []`）：visibleIframeUrls 内部是**类型断言**
      //   `as string[]`，运行时若宿主返回非数组（部分环境的 evaluate mock），
      //   `?? []` 挡不住（对象不是 null）⇒ `.find` 直接抛错。
      const rawVisible = await visibleIframeUrls(page);
      const visible = Array.isArray(rawVisible) ? rawVisible : [];
      landedUrl = visible.find((u) => !framesBefore.includes(u)) ?? visible[0];
    }
  }
  return { clicked: true, landed, landedUrl, urlBefore: mainBefore, urlAfter: mainAfter, frameSnapshot };
}

/**
 * 点击后**就地采集**该页面的按钮（零额外跳转）。
 *
 * ## 调用时机
 * 在 `exploreNavTree` 的叶子分支里，**点击落地判定通过之后**立即调用 ——
 * 此时页面已经在浏览器里打开着（主 frame 或新建的 tab iframe），
 * 直接读 DOM 即可，**不需要再 `navigate(url)` 把页面打开第二遍**。
 *
 * ## 为什么能省掉那一遍
 * 旧路径（stage-explore/pageActionExplorer.extractPageActions）对每个页面
 * `engine.navigate(page.url)` **再打开一遍** → 浏览器可见地连续跳页，
 * 且同一批页面被打开两次（menu-explorer 点过一次，这里又开一次）。
 * 改为「点完就地采」后，同一批页面只打开一次。
 *
 * @returns 该页面的功能点（action 子节点数据）；采集不到返回空数组（诚实，不造假）
 */
async function collectActionsAfterClick(
  page: Page,
  mainUrlBefore: string,
  childUrlsBefore: string[],
  landedUrl: string | undefined,
): Promise<ActionSpec[]> {
  const { frame, isMain } = await resolveContentFrame(page, mainUrlBefore, childUrlsBefore);
  const specs = await collectActionsInPlace(frame, isMain, landedUrl);
  if (specs.length > 0) {
    console.log(`[explore] 就地采到 ${specs.length} 个功能点（${isMain ? '主 frame' : '子 iframe'}）: ${landedUrl ?? ''}`);
  }
  return specs;
}

export interface ExploreViaMenusOptions {
  subsystemId: string;
  systemId?: string;
  limits?: Partial<MenuExploreLimits>;
}

/**
 * 展开父菜单并收集其下子项（递归 DFS 用）。
 * 点击优先用「文本」定位：ruoyi 等动态侧边栏的 cssPath 选择器在展开前后不稳定
 * （诊断证实：getByText 点击成功，cssPath click 静默失败），故文本优先、cssPath 回退。
 */
async function expandAndCollect(
  page: Page,
  item: RawNavItem,
  cfg: MenuExploreLimits,
  depth = 0,
): Promise<RawNavItem[]> {
  // 点击前快照：支撑「点击因果」发现。AdminLTE 等系统点击一级菜单后，二三级菜单在
  // 另一容器（如侧栏）刷新出现，与点击项无 DOM 祖先关系，parentSelector 永远匹配不上；
  // 只能靠「点击后新出现的导航项」建立因果父子（运行时改写 parentSelector，下游不感知）。
  //
  // ⚠ 「新增」判定改用**容器级换组**（findSwitchedContainer），不再用「text 是新的」。
  //   原因见下方 causalNew 处的说明（2026-10-29 真实 ruoyi 取证：text 判据过宽，
  //   会把整个侧栏菜单误挂到顶栏部件名下 ⇒ 真一级菜单丢失）。
  const before = (await collectNavAll(page)).visible;

  const collectChildren = async (): Promise<RawNavItem[]> => {
    const collected = await collectNavAll(page);
    const after = collected.visible;
    // 1) 常规：DOM 祖先关系（Element-UI / AntD 等子菜单在点击项子树内）
    const byParent = after.filter((c) => c.parentSelector === item.selector);
    if (byParent.length > 0) return byParent;
    // 2) 因果：**换组**容器里的项 → 挂为点击项子级
    //    ⚠⛔ **必须是「换组」（整组替换）**，不是「text 是新的」（2026-10-29 真实 ruoyi 取证）：
    //      「text 是新的」太宽 —— 点击顶栏部件（如用户名下拉）会让**整页重渲染**，
    //      侧栏项的 selector/text 快照一旦没采到，就会把**整个侧栏菜单**
    //      当成「点击产生的新项」挂到该部件名下（实测 ruoyi：「系统管理/系统监控/
    //      系统工具/首页」全被挂到顶栏用户名「若依」下 ⇒ 真一级菜单丢失）。
    //      真正的因果信号是「**另一导航容器整组换了**」（OA 一级菜单形态）。
    //    ⛔ 方向约束：禁止「侧栏 → 顶栏」反向挂载（顶栏是全站级部件区）。
    const switchedContainer = findSwitchedContainer(before, after, item.containerKey);
    const causalNew = switchedContainer
      ? after.filter(
          (c) =>
            c.containerKey === switchedContainer &&
            c.selector !== item.selector &&
            // ⚠ 禁止「侧栏 → 顶栏」反向挂载（顶栏是全站级部件区，不是侧栏菜单的子级）
            !(
              (item.containerKey ?? '').startsWith('sidebar|') &&
              (c.containerKey ?? '').startsWith('topbar|')
            ),
        )
      : [];
    if (causalNew.length > 0) {
      for (const c of causalNew) {
        // 只补空、不覆盖：保留同批新项之间 DOM 已确定的分组父子关系
        const domParent = c.parentSelector;
        const parentAvailable = !!domParent && causalNew.some((x) => x.selector === domParent);
        if (!parentAvailable) c.parentSelector = item.selector;
      }
      return causalNew;
    }
    // 2b) **预采集的未展开子菜单**（2026-10-23 真实 OA 实测引入）：
    //   有些系统的子菜单点击后仍不可见（如 OA 三级项在 `<ul>` 里、靠父级折叠态控制显示），
    //   此时「可见项」口径下认领不到，但 DOM 里已预采集（hiddenUntilParent）。
    //   用它们兜底：父级 = 该候选的 parentSelector 指向当前点击项的那些。
    //   ⚠ 只在**该父项确实可展开**时用（否则会把同级兄弟误挂进来）。
    if (item.expandable) {
      const hiddenKids = collected.hidden.filter((c) => c.parentSelector === item.selector);
      if (hiddenKids.length > 0) return hiddenKids;
    }
    // 3) 容器回退（仅顶层）：DOM 节点复用（selector 未变）时，另一菜单容器的可见项即子级
    //
    // ⚠ 方向性约束（几何判据，HARD RULE #0）：只认领「顶栏 → 侧栏」方向，
    //    **禁止**认领「侧栏 → 顶栏」方向。
    //    理由（结构同构、语义相反，靠几何而非类名区分）：
    //      · 顶栏贴顶横向矮条 → 点击后侧栏出现二三级菜单（OA AdminLTE 形态）→ 合法父子；
    //      · 侧栏贴边竖向窄条 → 点击后只在**自己容器内**展开子菜单；
    //        顶栏那组是全站级部件条（文档/锁屏/全屏/消息/头像），**永远不是**侧栏菜单的子级。
    //    实测 ruoyi：旧实现无方向约束，「AI对话」被挂上 文档/全屏/消息（顶栏部件混入菜单树）。
    if (depth === 0) {
      const crossContainer = after.filter(
        (c) =>
          c.selector !== item.selector &&
          !!c.containerKey &&
          !!item.containerKey &&
          c.containerKey !== item.containerKey &&
          // ⚠ 落实上方注释的方向约束：**禁止「侧栏 → 顶栏」**。
          //   （此前注释写了但代码没实现 → 顶栏部件被挂成侧栏菜单的子级，
          //    实测 ruoyi 出现「AI对话 → 文档/消息」反向挂载。）
          !(item.containerKey.startsWith('sidebar|') && c.containerKey.startsWith('topbar|')),
      );
      for (const c of crossContainer) c.parentSelector = item.selector;
      return crossContainer;
    }
    return [];
  };

  /**
   * 采集子项；**一次为空则加长等待重采**（通用容错，不是针对某系统）。
   * 依据（OA AdminLTE 实测）：点击一级菜单后是「切换另一个 `ul.tab-pane` 组的可见性」，
   * 项少的短组（如「项目管理」仅 2 项）需要约 1s 才完成切换/渲染；400ms 就采集会拿到空集，
   * 该一级菜单随即被误判「无子菜单」当作 UI 控件剔除 → **真实菜单缺失**。
   * 正常路径不受影响（第一次采集非空就不再等）。
   */
  const collectChildrenWithRetry = async (): Promise<RawNavItem[]> => {
    let children = await collectChildren();
    if (children.length === 0) {
      await page.waitForTimeout(900);
      children = await collectChildren();
    }
    return children;
  };

  // 1) cssPath 精确 selector 优先（**顺序很关键**）：同名文本在页面常有多份
  //    （顶栏一级菜单「项目管理」与侧栏组内首项同名），先按文本点会点到另一份 → 导航到错页面 → 子菜单采空。
  try {
    await page.click(item.selector, { timeout: 3000 });
    await page.waitForTimeout(Math.min(cfg.settleMs, 400));
    const children = await collectChildrenWithRetry();
    if (children.length > 0) return children;
  } catch {
    // selector 失效，继续尝试文本定位
  }

  // 2) 文本定位点击展开（Element-UI / Ant Design 侧边栏常见；仅作 selector 失效时的兜底）
  try {
    await page.getByText(item.text, { exact: true }).first().click({ timeout: 3000 });
    await page.waitForTimeout(Math.min(cfg.settleMs, 400));
    const children = await collectChildrenWithRetry();
    if (children.length > 0) return children;
  } catch {
    // 无法展开
  }

  // 3) hover 展开（水平顶部菜单常见）
  try {
    await page.hover(item.selector, { timeout: 2000 });
    await page.waitForTimeout(Math.min(cfg.settleMs, 400));
    const children = await collectChildrenWithRetry();
    if (children.length > 0) return children;
  } catch {
    // 无法展开
  }

  return [];
}

interface ExploreState {
  clicked: number;
  /** 菜单项 selector → 落地页面 URL（供用例阶段按路径精准导航） */
  urlByKey: Map<string, string>;
  /**
   * 菜单项 selector → 该页**就地采集**到的功能点（action 子节点数据）。
   *
   * 2026-10-26 新增：按钮改为「点击落地当下就地采集」，采集结果由此通道回填到树。
   * 空数组表示该页采不到按钮（诚实留空，由颗粒度闸门标 needs_review，不按标题推断）。
   */
  actionsByKey: Map<string, ActionSpec[]>;
  /**
   * 功能点的**稳定身份**通道（2026-10-30 真实 OA 取证修复）：
   *   · `actionsByUrl`  落地 URL → 功能点（URL 是功能的真实地址，**不随 DOM 重建变**）
   *   · `actionsByText` 页面文本 → 功能点（兜底）
   *   ⛔ selector 通道会失效：Vue 类应用切组时**重建 DOM** ⇒ 采集时的 selector 指向旧节点，
   *   而最终组装的节点 key 来自另一轮采集 ⇒ 按钮挂不上（实测「就地采到 N」但 action=0）。
   */
  actionsByUrl: Map<string, ActionSpec[]>;
  actionsByText: Map<string, ActionSpec[]>;
  /**
   * **顶层遍历序列**里的项 selector（= 第一层可见导航项）。
   * ⛔ 未验证的项**不是一律剔除**（用户裁定：误杀真菜单的代价 > 留一个可疑项）——
   *   但**深层采集噪声**（如顶栏折叠开关「导航切换」「全屏显示」：它们在某个
   *   ul 深处被采集进 allItems，**却不在顶层遍历序列里** ⇒ 从未被点击、从未被验证）
   *   必须剔除 ⇒ 否则部件会进树（2026-11-02 真实 OA：日志里它们一行都没有，树里却有）。
   */
  topLevelSelectors: Set<string>;
  visitedSelectors: Set<string>;
  allItems: Map<string, RawNavItem>;
  /** 自我验证判定为 UI 控件（点击无落地且无子菜单）的项，组装前剔除 */
  deadSelectors: Set<string>;
  /**
   * 被剔除项的「**容器 + 文本**」身份（组装阶段过滤用）。
   *
   * ⛔ 为什么不能只靠 selector（2026-10-30 真实 OA 取证）：
   *   `collectNavAll` 会在**多次采集**中反复拿到同一项，而 cssPath 含
   *   `nth-of-type` 等结构信息 ⇒ **DOM 重渲染后 selector 会变**
   *   ⇒ 同一个「全屏显示」在 allItems 里可能有**两个 selector** 的条目
   *   ⇒ 按 selector 剔除只杀掉其中一个 ⇒ 另一个照样进树
   *   （实测：日志明确记录「判定为 UI 部件并剔除: 全屏显示」，但树里仍有它）。
   *   ⇒ 剔除身份改用「容器形态 + 文本」这一**稳定维度**
   *     （同一容器里的同名项是同一个东西；不同容器的同名项互不影响）。
   */
  deadIdentities: Set<string>;
  /**
   * 已被**行为验证**确认为真菜单的项（点击后落地，或点击后带出子菜单）。
   *
   * 用途（2026-10-20 引入，修复「顶栏部件混入」且不误伤 OA 顶栏一级菜单）：
   * 初次 collectNavAll 会把**所有**看起来像导航的元素塞进 allItems（含顶栏部件
   * 文档/锁屏/全屏/消息，以及站外链接）。这些项若从未被行为验证过就不该出现在树里——
   * 否则「形态猜���」（顶栏=部件 / 顶栏=一级菜单）必然在两个系统间二选一地错：
   *   · ruoyi 顶栏装部件、OA 顶栏装一级菜单，两者 DOM 结构完全同构（都是横排 <a>），
   *     静态判据区分不了；真正的区别只在**点击后的行为**。
   * 故最终组装时只保留「行为验证通过」的项 + 明确应保留的顶层项。
   */
  verifiedSelectors: Set<string>;
  /** 外链 / 危险词等**明确不该进树**的项（与 verifiedSelectors 互斥） */
  rejectedSelectors: Set<string>;
  /**
   * 顶层顶栏项 → 点击后**侧栏组指纹**（侧栏可见项文本集合，排序后拼接）。
   *
   * 用途（2026-10-30 真实 OA 取证）：识别「**当前激活的一级菜单**」。
   * 点**非激活**的一级菜单 ⇒ 侧栏换组 ⇒ 换组认领生效；
   * 点**已激活**的那一个 ⇒ 侧栏**不变**（本来就显示着它的那一组）
   * ⇒ 换组信号为假 ⇒ 认领不到 ⇒ 该组侧栏项**平铺成顶层** ⇒ 「一级目录」缺失
   * （实测 OA：侧栏 7 项全平铺，顶栏「我的办公」成了没有子节点的兄弟节点）。
   */
  topbarSideGroupFp: Map<string, string>;
  /** 顶层顶栏项本体（selector → 项），供激活组收尾时重新点击 */
  topbarItems: Map<string, RawNavItem>;
  /** 初始侧栏组指纹（第一遍点击前的侧栏可见项文本集合） */
  initialSideGroupFp: string | null;
  /** 初始侧栏组的项（激活组收尾时需清掉它们的 visited 标记） */
  initialSideGroupItems: RawNavItem[];
}

/**
 * 找出「点击后整体换组了」的**其它**导航容器（返回该容器的 containerKey，没换组则 undefined）。
 *
 * ## 语义（★ 行为维度）
 * 一级菜单点击后，**另一个容器**（通常是侧栏）的内容**整体换成另一组** ⇒ 那组就是它的子级。
 * 部件点击（全屏/锁屏/消息）时，各容器内容不变 ⇒ 无容器换组。
 *
 * ## 为什么用「容器级集合比对」而不是「逐项 text 是否新增」
 * 真实 OA 取证（2026-10-29）：一级菜单换组后**新旧侧栏项的 text 会重叠**
 * （如「我的流程」在相邻两组里都有）⇒ 逐项按「text 全 new」过滤会**整组都认领不到**
 * ⇒ 真一级菜单既被误判为 UI 部件、其子菜单也采不到。集合比对与 text 新颖性无关 ⇒ 稳定。
 *
 * @param selfKey 本次点击项所属容器（该容器自身的变化不算「换组」）
 */
function findSwitchedContainer(
  before: RawNavItem[],
  after: RawNavItem[],
  selfKey: string | undefined,
): string | undefined {
  const textsByContainer = (items: RawNavItem[]): Map<string, Set<string>> => {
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
  const b = textsByContainer(before);
  const a = textsByContainer(after);
  // ⚠⛔ **必须同时看「before 有、after 没有」的容器**（2026-10-30 真实 OA 取证）：
  //   换组后**新组还没渲染出来**时，`after` 里侧栏容器**整体消失**
  //   （一个项都没有）⇒ 只遍历 after 的容器就**看不到换组信号**
  //   ⇒ 真一级菜单（「客户管理」）认领不到任何项 ⇒ 被「未落地未换组」剔除 ⇒ **丢失**。
  //   ⇒ 容器从「有」变成「无」也是换组（旧组被清空、新组待渲染）。
  for (const [k, prev] of b) {
    if (k === selfKey) continue;
    const now = a.get(k);
    if (!now && prev.size > 0) return k; // 容器整体消失 ⇒ 换组（旧组被清空）
  }
  for (const [k, set] of a) {
    if (k === selfKey) continue; // 自身容器（顶栏）自身重渲染不算换组
    const prev = b.get(k);
    if (!prev) {
      if (set.size > 0) return k; // 点击后新出现的容器 ⇒ 换组
      continue;
    }
    // ⚠⛔ **「换组」= 替换，不是扩展**（2026-10-29 真实 ruoyi 取证修复）：
    //   两者都会让「集合不同」，但语义完全相反：
    //     · **替换**（OA 一级菜单）：旧的一组菜单消失、换成新的一组
    //       ⇒ removed ≈ added（两组大小相同时恒等）
    //       ⇒ 这是「一级菜单带出子菜单组」的信号 ⇒ 认领该容器全部项。
    //     · **扩展**（ruoyi 侧栏重渲染 + 子菜单展开 / 顶栏部件点击后整页重渲染）：
    //       旧项**一个都没消失**，只是多了子项
    //       ⇒ removed = 0
    //       ⇒ 若误判为换组，顶栏部件（如用户名下拉）会把**整个侧栏菜单**
    //         认领到自己名下（实测 ruoyi：「系统管理/系统监控/系统工具/首页」
    //         全被挂到顶栏用户名「若依」下 ⇒ 真菜单丢失）。
    const added = Array.from(set).filter((t) => !prev.has(t)).length;
    const removed = Array.from(prev).filter((t) => !set.has(t)).length;
    // ⚠⚠ **「换组」必须是「替换」：既有新增又有移除**（2026-11-02 真实 OA 取证修复）：
    //   只看 removed 会把「**折叠**」也当成换组 —— 顶栏折叠开关点击后侧栏被收起
    //   ⇒ 可见项 removed=7、added=0（**没有新增**）⇒ 被判成「换组」
    //   ⇒ 于是「容器回退」把整个侧栏挂到折叠开关名下 ⇒ **部件进了树**。
    //   ⇒ 真换组：一组换成另一组 ⇒ **必有新增**（added ≥ 1）。
    if (added >= 1 && removed >= 1 && removed >= added) return k;
  }
  return undefined;
}

/**
 * 该项是否位于**顶栏容器**（几何形态判据，非类名）。
 *
 * containerKey 的形态前缀由浏览器侧 `navZoneShape` 给出（sidebar / topbar），
 * 用于区分「侧栏菜单树」与「顶栏部件区」—— 两者 DOM 同构但语义相反。
 */
function isTopbarContainer(item: RawNavItem): boolean {
  return (item.containerKey ?? '').startsWith('topbar|');
}

/**
 * 点击前后**其它导航容器**的可见项集合是否发生变化（★ 行为维度的「换组」信号）。
 *
 * ## 为什么需要它（2026-10-29 真实 OA 日志实证）
 * 顶栏一级菜单与顶栏部件**结构同构**（都是顶栏条带里的可点项）⇒ 静态判据无法区分
 * （AGENTS.md HARD RULE #0 明确记载过这个坑：OA 顶栏装一级菜单、ruoyi 顶栏装部件，
 *   两者 DOM 同构、语义相反）。
 * 真正的区别只在**点击后的行为**：
 *   · 一级菜单点击 → **侧栏换组**（另一容器的内容整体换了）；
 *   · 部件点击（全屏/锁屏/消息/便签）→ 各容器内容不变（只弹面板 / 切显示态）。
 *
 * ## 为什么不能用「认领到几个新项」
 * 认领依赖「点击前 text 快照」判定新增，而 OA 换组后**新旧侧栏项 text 会重叠**
 * （如「我的流程」在相邻两组里都有）⇒ 认领数可能只有 0~1 ⇒ 旧阈值
 * `crossContainerCount < 2` 会把**真一级菜单**误判为 UI 部件剔除（真实事故：
 * 「我的办公」「项目管理」「客户管理」全被误杀）。
 * 集合比对**与 text 新颖性无关** ⇒ 稳定。
 *
 * @param before 点击前的可见导航项
 * @param after  点击后的可见导航项
 * @param selfKey 本次点击项所属容器（该容器自身的变化不算「换组」）
 */
function containersChanged(
  before: RawNavItem[],
  after: RawNavItem[],
  selfKey: string | undefined,
): boolean {
  return findSwitchedContainer(before, after, selfKey) !== undefined;
}

/**
 * 递归 DFS 菜单遍历：expandable 节点先展开再递归；叶子节点点击进入页面（仅记录落地 URL）。
 * 关键修复（T1.5）：ruoyi 等 Element-UI 侧边栏在父菜单展开后会重新渲染子菜单 DOM，
 * 一次性全量收集的 selector 会失效。改为「边展开、边收集、边点击」，保证 selector 新鲜。
 * 粒度边界（用户裁定 2026-09-18）：只到菜单子目录/功能页，不采集页面内按钮级功能点。
 */
async function exploreNavTree(
  page: Page,
  items: RawNavItem[],
  cfg: MenuExploreLimits,
  ctx: { subsystemId: string; systemId: string },
  state: ExploreState,
  depth: number,
  startUrl: string,
): Promise<void> {
  if (depth > cfg.maxDepth) return;

  for (const item of items) {
    if (DANGEROUS_TEXT.test(item.text)) {
      // 危险词（退出/锁屏/删除…）：明确不该进树（否则会被当成菜单节点）
      state.rejectedSelectors.add(item.selector);
      continue;
    }
    if (state.visitedSelectors.has(item.selector)) continue;

    // T1.8：外链不深入，避免跳出目标系统
    //
    // ⚠ 外链**保留在树里**（2026-10-21 用户裁定，与单测 T1.8 断言一致）：
    //   外链是系统真实存在的可见菜单入口（如顶栏「文档」、侧栏「若依官网」），
    //   用户需要看到它；只是探索时**不点进去**（会跳出目标系统）、
    //   也不作为「跨容器挂父子」的来源（否则会把另一容器的项误挂到它下面）。
    //   故此处只标记 visited（不再点击），**不进 rejectedSelectors**。
    if (item.href && isExternalHref(item.href, startUrl)) {
      console.log(`[explore] 外链/外部菜单跳过，避免跳出目标系统: ${item.text} -> ${item.href}`);
      state.visitedSelectors.add(item.selector);
      continue;
    }

    if (item.expandable) {
      // 点击前的导航快照（供「可展开项是否只是弹面板」的判定使用）
      const navBeforeExpand = (await collectNavAll(page)).visible;
      // ⚠ **落地信号必须含「iframe 地址变化」**（2026-10-29 真实 ruoyi 取证）：
      //   tab-iframe 形态（ruoyi / OA）里，点击菜单后**主 frame URL 永远不变**
      //   （始终是 /index），真正的落地体现在**子 iframe 的 src 变了**。
      //   只看主 URL 会把「AI对话」（实测已切到 /ai/chat）误判成「没落地」⇒ 被误杀。
      const framesBeforeExpand = await childFrameUrls(page);
      // 若当前 items 里已经包含该父菜单的子项，说明已展开，直接递归
      const visibleChildren = items.filter((c) => c.parentSelector === item.selector);
      let children: RawNavItem[];
      let clickedToExpand = false;
      if (visibleChildren.length > 0) {
        children = visibleChildren;
      } else {
        // ⚠ **顺序很重要：先点击，展不开才用结构兜底**（2026-10-23 实测两次才对）：
        //   ① 先 `expandAndCollect`（点击）：能展开时拿到的是**展开后的真实子项**，
        //      文本干净、且能点进每个子项拿到**落地 URL** —— 质量最高。
        //   ② 点击认领不到（真实 OA 侧栏会收起/切 pane → 子菜单展不开）时，
        //      才用 `collectHiddenKids`（按 DOM 结构认领）兜底，
        //      保证「点不开的三级菜单」不丢 → 层级不塌缩。
        //   ⚠ 反过来做会退化：结构认领拿到的是**折叠态**的拼接文本 + 无 URL，
        //      实测 pure-admin 层级从 3 掉到 1、「未展开父项」从 0 涨到 7（回归）。
        children = await expandAndCollect(page, item, cfg, depth);
        clickedToExpand = true;
        if (children.length === 0) {
          // 记录父菜单已展开，避免后续重复点击导致折叠
          state.visitedSelectors.add(item.selector);
          children = await collectHiddenKids(page, item);
        }
        for (const c of children) state.allItems.set(c.selector, c);
      }
      // ⚠ **可展开项点击后无落地且无换组 ⇒ 判定为 UI 部件并剔除**
      //   （2026-10-29 真实 ruoyi 取证修复）
      //
      //   背景：顶栏的「消息铃铛」「用户名」等**也是可展开项**（点击弹出下拉面板），
      //   走的是本分支 ⇒ **从不经过叶子分支的行为剔除判定** ⇒ 被原样留在树里
      //   （实测 ruoyi：顶层多出「消息」「若依」两个部件；且「若依」的下拉触发
      //   侧栏重渲染，被跨容器认领 ⇒ **整个侧栏菜单错挂到「若依」名下**）。
      //
      //   判据（行为维度，通用、零类名）：
      //     · **顶层**项（depth===0）且点击后**没有落地**（页面没变）
      //     · 且**其它导航容器内容未变**（不是「换组」）
      //   ⇒ 只是弹了个面板 ⇒ UI 部件，剔除。
      //   ⚠ **换组必须豁免**：OA 一级菜单点击后正是「换侧栏组」（URL 不变、内容变）
      //     ⇒ 它是真一级菜单，不能剔。
      if (depth === 0 && clickedToExpand && isTopbarContainer(item)) {
        // ⚠⚠ **只对「顶层 + 顶栏容器」生效**（2026-10-29 真实 ruoyi 取证，两次踩坑后收敛）：
        //   背景：顶栏的「消息铃铛」「用户名」等**也是可展开项**（点击弹出下拉面板），
        //   走本分支 ⇒ **从不经过叶子分支的行为剔除判定** ⇒ 被原样留在树里
        //   （实测 ruoyi：顶层多出「消息」「若依」两个部件；且「若依」的下拉触发侧栏重渲染，
        //   被跨容器认领 ⇒ **整个侧栏菜单错挂到「若依」名下**）。
        //
        //   ⛔ **为什么限定「顶栏容器」**：
        //     侧栏的可展开项（ruoyi「系统管理」）点击后是**同容器展开**——
        //     主 URL 不变、iframe 不变、**可见项集合也不变**（子菜单折叠时不可见）
        //     ⇒ 用任何「落地/换组」信号判定都会**误杀真一级菜单**
        //     （实测曾把「系统管理/系统监控/系统工具」全杀光）。
        //     而顶栏部件（消息/头像/全屏）**无论怎么点都不会产生导航** ⇒ 可安全剔除。
        //   ⛔ **换组必须豁免**：OA 一级菜单就在顶栏容器里，点击后正是「换侧栏组」
        //     （URL 不变、侧栏项集合整体变）⇒ 它是真一级菜单，不能剔。
        const navAfterExpand = (await collectNavAll(page)).visible;
        const framesAfterExpand = await childFrameUrls(page);
        const switched = findSwitchedContainer(navBeforeExpand, navAfterExpand, item.containerKey);
        const urlChanged = page.url() !== startUrl;
        const iframeChanged =
          framesBeforeExpand.length !== framesAfterExpand.length ||
          framesBeforeExpand.some((u, i) => u !== framesAfterExpand[i]);
        if (!urlChanged && !iframeChanged && !switched) {
          console.log(
            `[explore] 顶栏可展开项点击后未落地且未换组（仅弹出面板），判定为 UI 部件并剔除: ${item.text}`,
          );
          state.deadSelectors.add(item.selector);
        state.deadIdentities.add(itemIdentity(item));
          // ⚠⛔ **不连带剔除它展开出来的子项**（2026-10-29 真实 ruoyi 实测教训）：
          //   「消息铃铛」的下拉里可能包含**真菜单**（如「全部消息」→ 功能页），
          //   连带剔除会一并杀掉（实测 ruoyi：侧栏一级菜单「系统管理/系统监控/
          //   系统工具/首页」被连带剔除 ⇒ 真一级菜单全部丢失）。
          //   ⇒ 只剔除「部件本身」；它展开出的子项由各自的判定决定去留。
          //   （宁可留一点噪声，也不杀真菜单 —— AGENTS.md HARD RULE #0）
          continue;
        }
      }
      if (children.length > 0) {
        await exploreNavTree(page, children, cfg, ctx, state, depth + 1, startUrl);
      }
    } else {
      // 叶子：点击进入页面
      if (state.clicked >= cfg.maxLeafClicks) return;
      // 点击前导航快照：支撑叶子级「点击因果」子菜单发现（expandable 判定依赖 DOM 子树，
      // AdminLTE 类系统子菜单在别处刷新，DOM 上不可展开但点击后会出现新导航项）
      const navBefore = (await collectNavAll(page)).visible;
      const navBeforeKeys = new Set(navBefore.map((c) => c.selector));
      // ⚠ 同时按 **text** 记「已存在」（2026-10-23 真实 ruoyi 实测修复）：
      //   只按 selector 判「新增」会把**重渲染产物**误当新项 ——
      //   ruoyi 点顶栏「消息」→ 打开下拉 → 侧栏 DOM 重渲染 → 侧栏项 **selector 变了**
      //   （cssPath 含 nth-of-type，DOM 顺序变则 selector 变）但 **text 相同** →
      //   被跨容器认领 → **整个侧栏菜单树被挂到「消息」下面**（实测 17 项）。
      //   真正的「换组」（OA 一级菜单）带来的是**文本全新**的项，text 判定能正确识别。
      //   （与 expandAndCollect 的 causalNew 口径统一：那边本来就用 text。）
      const navBeforeTexts = new Set(navBefore.map((c) => c.text));
      // 点击前的浮层面板快照（用于区分「一级菜单」与「弹出下拉的 UI 部件」）
      const popupCountBefore = await countVisibleOverlays(page);
      // ⛔⛔ **点击前必须确认元素仍然可见**（2026-10-30 真实 OA 取证修复）：
      //   OA 是 Vue 应用：点顶栏一级菜单会**重建侧栏 DOM**
      //   （旧的 `a[data-id]` 元素被替换成新节点）⇒ 采集时拿到的 selector **已失效**
      //   ⇒ 点击必然失败（实测「菜单点击失败」28 次 ⇒ 按钮只采到 1 个页面）。
      //   ⚠ 失效元素**不可见**（旧组被隐藏）⇒ 用可见性判据识别。
      //   ⇒ 不可见就**跳过**（且**不标记 visited**）——
      //     它属于别的侧栏组，等那个组被「换组认领」激活时会**重新采到并遍历**。
      let clickSelector = item.selector;
      if (!(await elementStillVisible(page, item.selector))) {
        // ⚠⚠ **不可见 ≠ 要放弃**：Vue 类应用切组时会**重建 DOM** ⇒ 采集时拿到的
        //   selector 指向**旧节点**（旧节点不可见，但**同名的新节点存在且可见**）。
        //   ⇒ 直接跳过会**丢掉整批菜单**（实测一轮跳过 54 项 ⇒ 覆盖率 0/1 模块）。
        //   ⇒ 正确做法：**按文本在「当前可见项」里重新定位**（collectNavAll 只返回可见项）
        //     ⇒ 找到就照常点（落地判定/就地采按钮都照常进行）。
        //   ⇒ 只有「当前可见项里也没有同名项」⇒ 真的点不到 ⇒ 才跳过。
        const fresh = (await collectNavAll(page)).visible;
        const hit = fresh.find((c) => c.text === item.text && c.selector !== item.selector);
        if (!hit) {
          console.log(
            `[explore] 元素已不可见且当前可见项中无同名项，跳过本轮点击: ${item.text}`,
          );
          continue;
        }
        console.log(`[explore] 元素已不可见（DOM 重建），按文本重定位到当前可见项后点击: ${item.text}`);
        clickSelector = hit.selector;
      }
      const outcome = await safeClick(page, clickSelector, cfg.settleMs, item.text, item.href);
      if (!outcome.clicked) continue;
      state.clicked += 1;
      state.visitedSelectors.add(item.selector);

      // 因果子菜单发现（先于落地判定）：AdminLTE 一级菜单点击只「换侧栏组」，
      // 内容区不变（未 landed）但侧栏出现新项，必须据此建立父子并继续下探。
      // 两级策略：
      //  ① 新出现项优先（侧栏刷新/DOM 重建，selector 变化）；
      //  ② 容器回退（仅顶层）：点击项与候选项分属不同菜单容器（顶部一级菜单 → 侧栏二三级菜单），
      //     DOM 节点被复用时（selector 未变、仅显隐变化）「另一容器的可见项」即本项子级。
      const navAfter = (await collectNavAll(page)).visible;
      // 记录顶层顶栏项点击后的**侧栏组指纹**（用于识别「当前激活的一级菜单」）
      // ⚠ 初始侧栏组指纹**必须���采集时**记录（见 exploreViaMenus 开头），
      //   **不能**在「第一次点击时」记录 —— 那一次点击的项未必是激活组
      //   （实测：第一次点是「我的办公」但当时激活组是「行政管理」⇒ 指纹记错
      //     ⇒ 激活组识别失败 ⇒ 「我的办公」组 7 项全部被跳过）。
      if (depth === 0 && (item.containerKey ?? '').startsWith('topbar|')) {
        state.topbarItems.set(item.selector, item);
        state.topbarSideGroupFp.set(item.selector, sideGroupFingerprint(navAfter));
      }
      // ✅ **换组认领（优先于「逐项新增」认领）**（2026-10-29 真实 OA 取证修复）：
      //   「逐项新增」认领要求 `!navBeforeTexts.has(c.text)`（text 必须全新），
      //   但 OA 一级菜单换组时**新旧侧栏项的 text 会重叠**
      //   （如「我的流程」在相邻两组里都有）⇒ 逐项过滤后只能认领到**部分**项
      //   （text 全新的那几条）⇒ 换组后的侧栏菜单**残缺**，且真一级菜单
      //   在「跨容器认领数 < 2」阈值下被误判为 UI 部件剔除（真实事故：
      //   「我的办公」「项目管理」「客户管理」全被误杀）。
      //
      //   正解：识别「**另一个容器整体换组了**」⇒ 该容器**当前的全部项**就是本项的子级。
      //   判据（容器级集合比对，与 text 新颖性无关）：
      //     · 该容器在点击前后的可见项集合**不同**（换组）；
      //     · 该容器 ≠ 本项容器（跨容器）；
      //     · 方向只允许「顶栏 → 侧栏」（顶栏是全站级部件区，永远不是侧栏的子级）。
      //   ⚠ **必须排在「逐项新增」认领之前**：换组是**整体**信号、更精确；
      //     若先用逐项认领（只拿到 text 全新的部分），换组信号就被掩盖了。
      let causal: RawNavItem[] = [];
      if (depth === 0) {
        const switchedContainer = findSwitchedContainer(
          navBefore,
          navAfter,
          item.containerKey,
        );
        if (switchedContainer) {
          causal = navAfter.filter(
            (c) =>
              c.containerKey === switchedContainer &&
              c.selector !== item.selector &&
              !state.visitedSelectors.has(c.selector),
          );
          // ⚠ **换组后新组可能还没渲染出来**（2026-10-30 真实 OA 取证）：
          //   点最后一个一级菜单时，侧栏组切换了，但新组的项**尚未出现在 DOM**
          //   ⇒ 认领到空 ⇒ 落进「未落地未换组」判据 ⇒ **真一级菜单被剔除**
          //   （实测「客户管理」丢失）。⇒ 等一下重采一次再认领。
          if (causal.length === 0) {
            // ⚠ 新组可能是**懒渲染**（真实 OA 侧栏组切换后要几百 ms~秒级才进 DOM）
            //   ⇒ 单次 700ms 重采不够（实测「财务管理/客户管理」换组后认领为空 ⇒ 被剔）
            //   ⇒ 改为**多次递增等待**重采（累计 ~3s）。
            for (const waitMs of [400, 800, 1600]) {
              await page.waitForTimeout(waitMs);
              const navAfterRetry = (await collectNavAll(page)).visible;
              const switchedRetry = findSwitchedContainer(
                navBefore,
                navAfterRetry,
                item.containerKey,
              );
              const container = switchedRetry ?? switchedContainer;
              const retryItems = navAfterRetry.filter(
                (c) =>
                  c.containerKey === container &&
                  c.selector !== item.selector &&
                  !state.visitedSelectors.has(c.selector),
              );
              if (retryItems.length > 0) {
                causal = retryItems;
                console.log(
                  `[explore] 换组后重采捕获到子菜单（${causal.length} 项，${waitMs}ms）: ${item.text}`,
                );
                break;
              }
              // ⛔ **容器口径兜底**（2026-10-30 真实 OA 取证修复）：
              //   「客户管理」这类**最后一个**一级菜单，切组后新组是**懒渲染**的，
              //   且**容器 key 也变了**（`leftMenu-bpm` → `leftMenu-cus`）⇒
              //   按容器 key 过滤会**认领不到** ⇒ 真一级菜单被「未落地未换组」剔除。
              //   ⇒ 兜底口径：**新增的可见项**（文本差集）且位于**导航区形态**容器内
              //     ⇒ 取其中**同容器项最多**的一组作为新菜单组。
              //   ⚠ 收紧条件（防误认）：① 必须是**新出现**的文本；
              //     ② 必须落在**导航区形态**容器（sidebar/topbar）⇒ 排除内容区；
              //     ③ 同组项数 ≥ 1。
              const freshRetry = claimFreshNavGroup(
                navBefore,
                navAfterRetry,
                item.selector,
                state.visitedSelectors,
              );
              if (freshRetry.length > 0) {
                causal = freshRetry;
                console.log(
                  `[explore] 换组后按「新增可见项」兜底认领新菜单组（${causal.length} 项，${waitMs}ms）: ${item.text}`,
                );
                break;
              }
            }
          }
          if (causal.length > 0) {
            console.log(
              `[explore] 检测到导航容器换组，认领该容器全部项为子菜单（${causal.length} 项）: ${item.text}`,
            );
          }
        } else {
          // ⚠ **兜底：按「新增可见项」认领新菜单组**（2026-11-02 真实 OA 取证修复）：
          //   切组时**容器 key 也变了** ⇒ findSwitchedContainer 判不出换组
          //   ⇒ 认领为空 ⇒ 真一级菜单（「客户管理」）被「未落地未换组」剔除。
          const freshGroup = claimFreshNavGroup(
            navBefore,
            navAfter,
            item.selector,
            state.visitedSelectors,
          );
          if (freshGroup.length > 0) {
            causal = freshGroup;
            console.log(
              `[explore] 按「新增可见项」认领新菜单组（${causal.length} 项）: ${item.text}`,
            );
          }
          // ⛔⛔ **激活组认领**（2026-10-30 真实 OA 取证修复）：
          //   「换组认领」只覆盖「点击了**非激活**的一级菜单」——
          //   点**当前已激活**的一级菜单时，侧栏组**不变**（本来就显示着它的那一组）
          //   ⇒ 换组信号为假 ⇒ 认领不到 ⇒ **该组的侧栏项平铺成顶层**
          //   ⇒ 「一级目录」缺失（主模块列拿不到目录名），实测 OA：
          //     侧栏 7 项（我的流程/已办任务/待办任务/…）全部平铺，顶栏一级菜单
          //     「我的办公」反而成了没有子节点的兄弟节点。
          //
          //   补充判据（行为维度，通用、零类名）：
          //     · 本项是**顶层**且在**顶栏容器**（几何形态判据）；
          //     · 点击后**没有出现新的浮层面板**（弹下拉的是 UI 部件，不是目录）；
          //     · 本项**无 javascript: 伪协议**（那是纯控件，如「全屏/消息」）；
          //     · 存在**侧栏容器**（几何形态判据：sidebar）且其可见项非空。
          //   ⇒ 侧栏当前显示的这一组就是本项的子级。
          //
          //   ⚠ 排除「浮层面板」是关键：顶栏的用户名/头像/铃铛点击后弹下拉，
          //     侧栏同样不变 —— 若不排除，整个侧栏菜单会被挂到该部件名下
          //     （2026-10-29 真实 ruoyi 事故：「系统管理/系统监控/系统工具/首页」
          //     全被挂到顶栏用户名「若依」下 ⇒ 真一级菜单丢失）。
          const isTopbarTop = (item.containerKey ?? '').startsWith('topbar|');
          const hrefRaw = (item.href ?? '').trim();
          const hasPseudoHref = /^javascript:/i.test(hrefRaw);
          const popupAppeared = await popupPanelAppeared(page, popupCountBefore);
          if (causal.length === 0 && isTopbarTop && !hasPseudoHref && !popupAppeared) {
            const sidebarItems = navAfter.filter(
              (c) =>
                (c.containerKey ?? '').startsWith('sidebar|') &&
                c.selector !== item.selector &&
                !state.visitedSelectors.has(c.selector),
            );
            if (sidebarItems.length > 0) {
              causal = sidebarItems;
              console.log(
                `[explore] 顶层顶栏项点击后侧栏组未换组（当前激活组），认领侧栏可见项为子菜单（${causal.length} 项）: ${item.text}`,
              );
            }
          }
        }
      }
      if (causal.length === 0) {
        causal = navAfter.filter(
          (c) =>
            !navBeforeKeys.has(c.selector) &&
            !navBeforeTexts.has(c.text) &&
            c.selector !== item.selector &&
            !state.visitedSelectors.has(c.selector) &&
            // ⚠ **必须跨容器**（2026-10-23 真实 ruoyi 实测修复）：
            //   本分支的语义是「点击 A 后，**另一个容器**里出现了新项 → 它们是 A 的子菜单」
            //   （OA 形态：顶栏一级菜单点击后侧栏换组）。
            //   漏掉这条约束会导致：点击顶栏**部件**（全屏/消息）→ 顶栏 DOM 重渲染 →
            //   同容器的兄弟项 selector 变化 → 被误判成「新增项」→ **顶栏部件被挂成
            //   侧栏菜单的子级**（实测 ruoyi：AI对话 下挂了 文档/全屏/消息/首页）。
            //   同容器的项本就有 DOM 父子关系，不需要靠因果路径建立。
            !!c.containerKey &&
            !!item.containerKey &&
            c.containerKey !== item.containerKey &&
            // ⚠ **方向约束**：只允许「顶栏 → 侧栏」（OA 形态：顶栏一级菜单点击后侧栏换组），
            //   **禁止「侧栏 → 顶栏」** —— 顶栏是**全站级部件区**（文档/全屏/消息/头像），
            //   永远不是侧栏菜单的子级。
            //   实测 ruoyi：点侧栏「AI对话」→ 顶栏重渲染 → 顶栏兄弟项被认领成它的子级
            //   （树里出现「AI对话 → 文档/消息」反向挂载）。
            //   为什么现在加是安全的（2026-10-21 加过同样约束却误杀 5 个真菜单）：
            //     当时误杀机制是「认领不到 → causal 空 → 落入『UI 控件剔除』被剔除」，
            //     根因是**落地判定不稳**导致 landed=false；
            //     如今落地判定已能识别 ruoyi 的「iframe 新增 /ai/chat」（实测 landed=true）
            //     → 不判死 → 加方向约束只消除反向挂载，不会误杀真菜单。
            !(item.containerKey.startsWith('sidebar|') && c.containerKey.startsWith('topbar|')),
        );
      }
      // ⛔⛔ **折叠开关判定（行为特征）**（2026-10-30 真实 OA 取证修复）：
      //   点击后**导航区可见项骤减** ⇒ 该项把导航区折起来了 ⇒ 它是 UI 部件
      //   （OA 顶栏折叠开关「导航切换」）。⚠ **必须当场恢复**（再点一次展开），
      //   否则侧栏保持折叠 ⇒ **后续所有菜单项都点不到**（实测点击失败 28 次）。
      //   ⛔ 不能用 href/文案判据：OA 折叠开关与 ruoyi 真菜单结构同构（href 都能是 "#"）。
      if (looksLikeCollapseToggle(navBefore, navAfter)) {
        console.log(
          `[explore] 点击后导航区可见项骤减（折叠开关特征），判定为 UI 部件并恢复折叠: ${item.text}`,
        );
        try {
          await safeClick(page, clickSelector, cfg.settleMs, item.text, item.href);
          await page.waitForTimeout(400);
        } catch {
          /* 恢复失败不阻断：该项仍被剔除 */
        }
        state.deadSelectors.add(item.selector);
        state.deadIdentities.add(itemIdentity(item));
        continue;
      }

      // ✅ **换组认领**（2026-10-29 真实 OA 取证修复）：
      //   上面的「新增项」认领要求 `!navBeforeTexts.has(c.text)`（text 必须是全新的），
      //   但 OA 一级菜单换组时**新旧侧栏项的 text 会重叠**
      //   （如「我的流程」在相邻两组里都有）⇒ 逐项过滤后**整组都认领不到**
      //   ⇒ 真一级菜单既被误判为 UI 部件、其子菜单也采不到（双重损失）。
      //
      //   正解：识别「**另一个容器整体换组了**」⇒ 该容器**当前的全部项**就是本项的子级。
      //   判据（容器级集合比对，与 text 新颖性无关）：
      //     · 该容器在点击前后的可见项集合**不同**（换组）；
      //     · 该容器 ≠ 本项容器（跨容器）；
      //     · 方向只允许「顶栏 → 侧栏」（顶栏是全站级部件区，永远不是侧栏的子级）。
      //
      // ✅ **换组认领已在「逐项新增」认领之前**执行（见上）—— 换组是比「逐项新增」更精确的
      //   整体信号；先用逐项认领（只拿到 text 全新的部分）会把换组信号盖掉。
      if (causal.length === 0 && depth === 0 && !outcome.landed) {
        // 容器回退仅在「点击未落地」时启用（关键收敛）：
        // AdminLTE 一级菜单 href=javascript: 点击只换侧栏组（不落地）→ 需要回退认领侧栏项；
        // 而 ruoyi「AI对话」这类真实链接点击后会落地到自己的页面，此时再认领「另一容器」的
        // 顶栏部件项就是误挂（实测：AI对话 被挂上 文档/全屏）→ 落地成功则不回退。
        //
        // ⚠⚠ **必须有「换组证据」才回退**（2026-11-02 真实 OA 取证修复）：
        //   原实现「只要另一个容器有项就全认领」⇒ 顶栏**折叠开关**（点击不落地）
        //   会把**整个侧栏**挂到自己名下 ⇒ 部件进树 + 侧栏层级错乱
        //   （实测「导航切换」成了树顶节点，侧栏项挂它名下）。
        //   ⇒ 收紧为：**另一个容器确实换组了**（集合变化 ⇒ findSwitchedContainer 有结果）。
        const switchedContainer = findSwitchedContainer(navBefore, navAfter, item.containerKey);
        if (switchedContainer) {
          causal = navAfter.filter(
            (c) =>
              c.containerKey === switchedContainer &&
              c.selector !== item.selector &&
              !state.visitedSelectors.has(c.selector),
          );
        }
      }
      // ⚠ **认领项必须同属一个容器**（2026-10-23 真实 ruoyi 实测修复）。
      //
      // 「跨容器挂父子」的语义是：点击 A 后，**另一个容器**里**整组**出现了新菜单
      // （OA 形态：顶栏一级菜单点击 → 侧栏换组 → 侧栏那一组是 A 的子级）。
      // 若认领到的项**混着多个容器**，说明它们不是「一组菜单」，而是
      // 「点击引发的零散变化」（如下拉面板展开、重渲染产物）→ 不可认领为子级。
      // 实测 ruoyi：点顶栏「消息」→ 铃铛下拉展开 + 侧栏重渲染 →
      //   认领到**下拉里的项（topbar 容器）**与**侧栏项（sidebar 容器）**混在一起
      //   → 整个侧栏菜单树被挂到「消息」下面（16 项）。
      if (causal.length > 0) {
        const containers = new Set(causal.map((c) => c.containerKey ?? ''));
        if (containers.size > 1) {
          console.log(
            `[explore] 认领项混着多个容器（${containers.size} 个），不作为子菜单: ${item.text}`,
          );
          causal = [];
        }
      }

      // ✅ **换组认领**已在**容器回退之前**执行（见上）—— 换组是比「兜底回退」更精确的信号，
      //   先用兜底会把换组信号盖掉（真实 OA：真一级菜单既被误判为 UI 部件、子菜单也采不到）。

      // ⚠ **顶栏部件判定（优先于因果认领）**（2026-10-23 真实 ruoyi 实测修复）。
      //
      // 判据（**通用行为维度，与本文件「一级菜单」口径自洽**）：
      //   **顶栏形态容器**里的项，若点击后 ① 主 URL 没变（没跳到新页面）
      //   且 ② **没有带出成组的跨容器菜单**（跨容器认领数 < 2）→ 它是 UI 部件，剔除。
      //
      // 为什么必须放在「因果认领」**之前**：
      //   顶栏项点击后常因重渲染而认领到零星几项 → 若先走因果分支，
      //   部件就被当成「有子菜单的菜单」留下（实测 ruoyi：全屏/消息 混入顶层）。
      //
      // ⛔ **但「认领数 < 2」这个阈值会误杀真一级菜单**（2026-10-29 真实 OA 日志实证）：
      //   「我的办公」「项目管理」「客户管理」被误判为 UI 部件剔除 ⇒ 真实一级菜单全丢。
      //   根因：认领用「点击前 text 快照」过滤新增项，而 OA 换组后**新旧侧栏项 text 重叠**
      //   （如「我的流程」两组都有）⇒ 认领到的项 < 2 ⇒ 被误杀。
      //
      // ✅ **正解：判生死看「点击后是否有别的导航容器换了内容」，而不是「认领到几个新项」**。
      //   集合比对与 text 新颖性无关：
      //     · OA 一级菜单：点后侧栏换组（侧栏容器项集合变化）⇒ 真菜单 ✓
      //     · 部件（全屏/锁屏/消息/便签）：点后各容器集合不变 ⇒ 剔除 ✓
      //   注：折叠开关类部件（导航切换/收起菜单）在**采集阶段**已被剔除
      //     （不在菜单列表结构内）⇒ 根本不会被点击，不会污染此判据。
      const isTopbarItem = (item.containerKey ?? '').startsWith('topbar|');
      const urlUnchanged =
        !!outcome.urlBefore && !!outcome.urlAfter && outcome.urlBefore === outcome.urlAfter;
      const crossContainerCount = causal.filter(
        (c) => !!c.containerKey && c.containerKey !== item.containerKey,
      ).length;
      // 点击前后**其它导航容器**的可见项集合是否变化（换组信号）
      const otherContainerChanged = containersChanged(navBefore, navAfter, item.containerKey);
      if (isTopbarItem && urlUnchanged && crossContainerCount < 2 && !otherContainerChanged) {
        console.log(
          `[explore] 顶栏项点击后 URL 未变、其它导航容器内容未变、也未带出成组菜单，判定为 UI 部件并剔除: ${item.text}`,
        );
        state.deadSelectors.add(item.selector);
        state.deadIdentities.add(itemIdentity(item));
        continue;
      }

      // ⚠ **认领到的项必须「成组」才算真菜单**（2026-10-29 真实 ruoyi 取证修复）：
      //   「认领到零星几项」就保留 ⇒ **顶栏部件被留下**。
      //   实测：顶栏「全屏」（#fullScreen）点击后页面不变（未落地），
      //   但顶栏重渲染导致认领到零星同容器项 ⇒ 走了「causal.length > 0」分支 ⇒
      //   被当成「有子菜单的菜单」保留 ⇒ 顶层多出一个「全屏」节点。
      //   真一级菜单（OA 形态）的特征是**换组**（另一容器内容整体换了）——
      //   「换组认领」已优先识别它（见上）；此处只兜住「零星认领 + 未落地」的部件。
      const isGroupSwitch =
        depth === 0 &&
        findSwitchedContainer(navBefore, navAfter, item.containerKey) !== undefined;
      // ⛔ **有真实导航目标 ⇒ 不按部件剔除**（2026-10-29 真实 ruoyi 取证修复）：
      //   「未落地 + 未换组」这一信号**无法区分**下列两类：
      //     · 真菜单项：href="/system/main"（首页）—— 点击后**本来就无需变化**
      //       （已在该页），落地判定看不到差异 ⇒ 被误杀（实测「首页」丢失）；
      //     · 顶栏部件：href="javascript:;"（全屏）—— 点击后什么都不发生。
      //   区分点是**导航目标本身**：`#` / `javascript:` 开头 ⇒ 无导航目标（部件）；
      //   其它真实路径 ⇒ 是真菜单（哪怕这次点击没有视觉变化）。
      //   ⚠ 该判据只用于「**不剔除**」的兜底，绝不用来「认定菜单」——
      //     否则部件也能靠 href 混进来。
      const hasRealTarget = (() => {
        if (!item.href) return false;
        const h = item.href.trim();
        // ⚠ 口径必须与浏览器端 `hasRealNavTarget` **完全一致**（2026-10-30 真实 OA 取证）：
        //   锚点 href（`#` / `#xxx`）没有导航目标；但 `#/xxx` 是 **hash 路由**（SPA）⇒ 保留。
        if (!h) return false;
        if (h === '#' || (h.startsWith('#') && !h.startsWith('#/'))) return false;
        if (/^javascript:/i.test(h)) return false;
        return true;
      })();
      if (causal.length > 0 && !outcome.landed && !isGroupSwitch && !hasRealTarget) {
        // 未落地 + 没有换组 + 无真实导航目标 ⇒ 只是重渲染产生的零星变化 ⇒ UI 部件，剔除
        console.log(
          `[explore] 点击未落地且未换组（仅零星重渲染变化），判定为 UI 部件并剔除: ${item.text}`,
        );
        state.deadSelectors.add(item.selector);
        state.deadIdentities.add(itemIdentity(item));
        continue;
      }

      if (causal.length > 0) {
        // 行为验证通过：点击后带出了新导航项 → 真菜单（OA 顶栏一级菜单即此形态：
        // href="#" 点击不落地，但侧栏带出二三级菜单）
        state.verifiedSelectors.add(item.selector);
        for (const c of causal) {
          // 只补空、不覆盖（关键）：同批新项之间若 DOM 已确定父子（如 工时管理>工时填报、
          // 绩效管理>绩效查询），必须保留 —— 否则分组层级被抹平成兄弟（OA 实测问题）。
          // 仅当无 DOM 父、或 DOM 父不在「本批新项 / 已收集项」中时，才挂到本次点击项下。
          const domParent = c.parentSelector;
          const parentAvailable =
            !!domParent &&
            (state.allItems.has(domParent) || causal.some((x) => x.selector === domParent));
          if (!parentAvailable) c.parentSelector = item.selector;
          state.allItems.set(c.selector, c);
        }
        await exploreNavTree(page, causal, cfg, ctx, state, depth + 1, startUrl);
        continue;
      }

      if (!outcome.landed) {
        // 自我验证：真菜单点击必然改变视图或揭示子菜单；两者皆无 → UI 控件（全屏/便签/头像等），
        // 从最终树中剔除（不写死具体控件名，靠行为判定）
        //
        // ⚠ **有真实导航目标 ⇒ 不按部件剔除**（2026-10-29 真实 ruoyi 取证修复）：
        //   「首页」(href="/system/main") 点击后**页面本来就不变**（已在该页）⇒
        //   落地判定看不到差异 ⇒ 被误杀（实测「首页」从树里消失）。
        //   部件（全屏/便签/头像）的 href 是 `javascript:;` / `#` ⇒ **无导航目标**。
        //   ⇒ 用「有无真实导航目标」区分这两类，通用且零类名。
        //   ⚠ 只作为「不剔除」的兜底，绝不用来「认定菜单」。
        const hrefRaw = item.href ? item.href.trim() : '';
        const hasRealTarget =
          !!hrefRaw && hrefRaw !== '#' && !/^javascript:/i.test(hrefRaw);
        if (hasRealTarget) {
          // 有真实导航目标 ⇒ 真菜单（哪怕本次点击没有视觉变化）
          console.log(
            `[explore] 点击无落地但有真实导航目标（${hrefRaw}），判定为真菜单并保留: ${item.text}`,
          );
          state.verifiedSelectors.add(item.selector);
          // 相对 href 按**探索起点页**解析为绝对 URL（与落地成功时同一口径）
          try {
            state.urlByKey.set(item.selector, new URL(hrefRaw, startUrl).toString());
          } catch {
            state.urlByKey.set(item.selector, hrefRaw);
          }
          continue;
        }
        console.log(`[explore] 点击无落地且无子菜单，判定为 UI 控件并剔除: ${item.text}`);
        state.deadSelectors.add(item.selector);
        state.deadIdentities.add(itemIdentity(item));
        continue;
      }

      // 行为验证通过：点击后确实落地到新页面 → 真菜单
      state.verifiedSelectors.add(item.selector);

      // 不再等待/采集页面内控件：边界裁定后，探索只负责「菜单子目录/功能页」粒度的落地 URL。
      const currentUrl = page.url();
      // URL 捕获优先级：safeClick 的落地 URL（主 URL 变化 / tab iframe src）
      //               > 主 frame URL 变化 > click: 占位（仅标记已点击，非真实地址）
      if (outcome.landedUrl) {
        state.urlByKey.set(item.selector, outcome.landedUrl);
      } else if (currentUrl && currentUrl !== startUrl) {
        state.urlByKey.set(item.selector, currentUrl);
      } else {
        state.urlByKey.set(item.selector, `click:${item.selector}`);
      }

      // 边界说明（2026-10-16 已反转 2026-09-18）：第一次探索要下钻到**按钮级**。
      //        2026-10-26 改造：按钮改为**点击落地的当下就地采集**（本页已打开 → 直接读 DOM），
      //        不再由上层 menuFusion.collectPageActionsIntoTree 逐页 `navigate(url)` 重开一遍。
      //        这样做消除了「同一批页面被打开两次」与浏览器可见的连续跳页。
      //        保留点击菜单项本身：它是导航（AdminLTE 靠点击换侧栏组/开 tab），且真实页面 URL
      //        只能通过点击后捕获（菜单 href 多为 javascript: 伪协议）。

      // —— 就地采集页面内按钮（只探测，不点击任何按钮）——
      // 采到即写入 actionsByKey，由 toModuleNodes 的 actionsByKey 通道挂成 action 子节点。
      const snapshot = outcome.frameSnapshot;
      if (snapshot) {
        const specs = await collectActionsAfterClick(
          page,
          snapshot.mainUrlBefore,
          snapshot.childUrlsBefore,
          outcome.landedUrl,
        );
        if (specs.length > 0) {
          state.actionsByKey.set(item.selector, specs);
          // ⚠ 同时按**稳定身份**登记（2026-10-30 真实 OA 取证修复）：
          //   落地 URL = 该页真实功能地址（不随 DOM 重建变）⇒ 组装时按 URL 挂得上。
          const landedKey = outcome.landedUrl ?? state.urlByKey.get(item.selector);
          if (landedKey && landedKey.startsWith('http')) {
            const prev = state.actionsByUrl.get(landedKey);
            state.actionsByUrl.set(landedKey, prev ? mergeActionSpecs(prev, specs) : specs);
          }
          // 页面文本兜底（同名页面在树里可能有多个节点 ⇒ 合并而不是覆盖）
          const prevText = state.actionsByText.get(item.text);
          state.actionsByText.set(item.text, prevText ? mergeActionSpecs(prevText, specs) : specs);
        }
      }
    }
  }

  // ═══════════════════════════════════════════════════════════════════════
  // 激活组收尾（2026-10-30 真实 OA 取证修复）
  //
  // 问题：「换组认领」只覆盖「点击了**非激活**的一级菜单」——
  //   点**当前已激活**的那一个时，侧栏组**不变**（本来就显示着它的那一组）
  //   ⇒ 换组信号为假 ⇒ 认领不到 ⇒ 该组侧栏项**平铺成顶层**
  //   ⇒ 「一级目录」缺失（主模块列拿不到目录名），实测 OA：
  //     侧栏 7 项（我的流程/已办任务/待办任务/…）全平铺，顶栏一级菜单
  //     「我的办公」反而成了没有子节点的兄弟节点，且被「未落地未换组」误剔除。
  //
  // 识别「激活组」的判据（**行为维度、通用、零类名**）：
  //   遍历所有顶层顶栏项，记录每个点击后的**侧栏组指纹**；
  //   其中**恰好一个**项的指纹 == **初始**侧栏组指纹 ⇒ 它就是当前激活的一级菜单。
  //   · OA：点「我的办公」⇒ 侧栏仍是初始组（它是激活组）；点其它一级菜单 ⇒ 侧栏换组
  //     ⇒ 唯一命中 ⇒ 识别成功。
  //   · ruoyi：顶栏全是部件，点谁侧栏都不变 ⇒ **多个**项命中初始指纹
  //     ⇒ 不唯一 ⇒ **不识别、不认领** ⇒ 侧栏菜单保持 DOM 原生层级（不会错挂）。
  //
  // 收尾动作：**再点它一次** —— 此时侧栏显示的是别的组，它会**换组**
  //   ⇒ 复用的就是已经验证过的「换组认领」路径（零新增认领逻辑）。
  //   同时要：① 从 deadSelectors 移除（它被误剔了）；② 清掉该组侧栏项的 visited
  //   （第一遍它们作为顶层项被遍历过，否则认领时会被 visited 过滤掉）。
  // ═══════════════════════════════════════════════════════════════════════
  if (depth === 0 && state.initialSideGroupFp !== null && state.initialSideGroupItems.length > 0) {
    const candidates = [...state.topbarSideGroupFp.entries()].filter(
      ([, fp]) => fp === state.initialSideGroupFp,
    );
    if (candidates.length === 1) {
      const actSel = candidates[0][0];
      const actItem = state.topbarItems.get(actSel);
      if (actItem) {
        console.log(
          `[explore] 识别到当前激活的一级菜单（唯一侧栏组未变项）: ${actItem.text}，直接建立父子关系`,
        );
        // ① 它被「未落地未换组」误剔了 ⇒ 恢复
        state.deadSelectors.delete(actSel);
        state.rejectedSelectors.delete(actSel);
        // 同理要恢复「容器形态 + 文本」身份（它刚被误剔并登记了身份）
        state.deadIdentities.delete(itemIdentity(actItem));
        // ② 该组侧栏项在第一遍是作为顶层项被遍历的 ⇒ 清 visited，否则认领时会被过滤
        for (const c of state.initialSideGroupItems) {
          state.visitedSelectors.delete(c.selector);
        }
        // ③ **直接用「初始侧栏组」建立父子关系**（不再重新点击）：
        //   ⛔ 重新点击**无效** —— 已激活的一级菜单点下去，侧栏切回**它自己**那一组
        //     （组没变 ⇒ 仍无换组信号 ⇒ 依然认领不到）。真实 OA 亦如此。
        //   ⇒ 激活组的侧栏项**本来就属于它**（点它时侧栏显示的正是它的那一组）
        //     ⇒ 直接挂上即可。
        const claimed = state.initialSideGroupItems.filter(
          (c) => c.selector !== actItem.selector,
        );
        if (claimed.length > 0) {
          console.log(
            `[explore] 激活组侧栏项归入该一级菜单（${claimed.length} 项）: ${actItem.text}`,
          );
          for (const c of claimed) {
            c.parentSelector = actItem.selector;
            state.allItems.set(c.selector, c);
          }
          state.verifiedSelectors.add(actItem.selector);
          // ⛔ **不再递归遍历**（2026-10-30 真实 OA 取证）：
          //   这些项在第一遍已作为顶层项被遍历过（按钮也已在「就地采集」时采到），
          //   而此时侧栏已切到别的组 ⇒ 再点一次**必然失败**（实测 28 次「菜单点击失败」）。
          //   这里只需要**改父子关系**（parentSelector），内容与按钮保持第一遍的结果。
        }
      }
    }
  }
}

/**
 * 结构化菜单遍历主入口。
 * 关键改进（T1.5）：递归 DFS 边展开边点击；selector 失效 fallback（T1.6）；
 * 页面内容加载等待（T1.7）；外链处理（T1.8）。
 */
export async function exploreViaMenus(
  page: Page,
  opts: ExploreViaMenusOptions,
): Promise<ModuleNode[]> {
  const cfg = { ...DEFAULT_LIMITS, ...opts.limits };
  const startUrl = page.url();

  // ⚠⚠ **探索前把视口拉到足够宽**（2026-10-30 真实 OA 取证修复）：
  //   后台系统普遍用**响应式布局**（侧栏在窄视口下折叠成图标、菜单文字隐藏）。
  //   实测：侧车浏览器默认视口 **929px** ⇒ OA 的侧栏 `ul.tab-pane` 组被折叠、
  //   菜单项高度变 0 ⇒ **采集到折叠态菜单项 → 点击全部失败**
  //   （实测「菜单点击失败」28 次、按钮只采到 1 个页面）。
  //   ⇒ 探索前统一设一个宽视口，让布局展开、菜单项真实可见可点。
  //   ⚠ 只在「当前视口更窄」时放大（不缩小用户已有的大视口）；失败不阻断。
  try {
    const vp = page.viewportSize();
    if (!vp || vp.width < 1600) {
      await page.setViewportSize({
        width: 1600,
        height: vp && vp.height > 950 ? vp.height : 950,
      });
    }
  } catch {
    /* 宿主不允许改视口时按原视口继续 */
  }

  const ctx = {
    subsystemId: opts.subsystemId,
    systemId: opts.systemId ?? opts.subsystemId,
    // 相对 href 的解析基准＝当前所在页面 URL（探索起点即登录后入口页），
    // 使 `/system/user` 这类相对菜单地址变成绝对 URL，供用例阶段直接导航。
    baseUrl: startUrl,
  };

  const onDialog = (d: Dialog): void => {
    void d.dismiss().catch(() => {});
  };
  const onPopup = (p: Page): void => {
    void p.close().catch(() => {});
  };
  page.on('dialog', onDialog);
  page.on('popup', onPopup);

  try {
    const state: ExploreState = {
      clicked: 0,
      urlByKey: new Map(),
      actionsByKey: new Map(),
      actionsByUrl: new Map(),
      actionsByText: new Map(),
      topLevelSelectors: new Set(),
      visitedSelectors: new Set(),
      allItems: new Map(),
      deadSelectors: new Set(),
      deadIdentities: new Set(),
      verifiedSelectors: new Set(),
      rejectedSelectors: new Set(),
      topbarSideGroupFp: new Map(),
      topbarItems: new Map(),
      initialSideGroupFp: null,
      initialSideGroupItems: [],
    };

    // 只把**可见项**放进遍历队列；未展开的子菜单候选（hidden）不参与遍历
    //（点不到，遍历只会把它误判成 UI 控件），由 expandAndCollect 在父项展开后取用。
    const topItems = (await collectNavAll(page)).visible;
    for (const it of topItems) {
      state.allItems.set(it.selector, it);
      state.topLevelSelectors.add(it.selector);
    }

    // ⚠ **初始侧栏组在「采集时」记录**（2026-10-30 真实 OA 取证修复）：
    //   它代表「页面当前激活的那个侧栏组」⇒ 它属于**当前激活的一级菜单**
    //   ⇒ 遍历结束时用「唯一指纹」识别出那个一级菜单，把这组项挂到它名下。
    //   ⛔ 不能在「第一次点击时」记录：那一次点击的项未必是激活组。
    {
      const sideItems = topItems.filter((c) => (c.containerKey ?? '').startsWith('sidebar|'));
      if (sideItems.length > 0) {
        state.initialSideGroupFp = sideGroupFingerprint(topItems);
        state.initialSideGroupItems = sideItems;
      }
    }

    await exploreNavTree(page, topItems, cfg, ctx, state, 0, startUrl);

    if (state.allItems.size === 0) return [];

    // 用所有收集到的导航项重建完整层级（含动态展开发现的子项）
    //
    // 剔除规则（2026-10-20）：**靠行为，不靠形态**。
    //   剔除：① deadSelectors（点了无落地又无子菜单 → UI 部件）
    //        ② rejectedSelectors（外链 / 危险词）
    //   保留：其余全部 —— 包括「点击失败」的项。点不到 ≠ 不是菜单（javascript: 伪协议的
    //        真实功能页就属于此类），误杀代价（丢失真菜单）大于留一个可疑项。
    //   ⛔ 不做「顶栏 = 部件」的形态剔除：ruoyi 顶栏装部件、OA 顶栏装一级菜单，
    //      两者 DOM 同构，静态判据必然在其中一个上出错（实测会把 OA 一级菜单全部抹掉）。
    const aliveItems = Array.from(state.allItems.values()).filter((it) => {
      if (state.deadSelectors.has(it.selector)) return false;
      if (state.rejectedSelectors.has(it.selector)) return false;
      // ⚠ 还要按「容器形态 + 文本」身份过滤（2026-10-30 真实 OA 取证）：
      //   DOM 重渲染会让同一项的 selector 变化 ⇒ allItems 里可能有多个
      //   同名条目 ⇒ 只按 selector 剔除会漏掉其中一个（实测「全屏显示」
      //   日志已记录剔除，树里却仍在）。
      if (state.deadIdentities.has(itemIdentity(it))) return false;
      // ⚠⚠ **剔除「未验证的深层采集噪声」**（2026-11-02 真实 OA 取证修复）：
      //   采集阶段会把**所有**看起来像导航的元素塞进 allItems（含顶栏部件
      //   「导航切换」「全屏显示」）。这些项**不在顶层遍历序列里**（它们在某个
      //   ul 深处被采集到）⇒ **从未被点击、从未被行为验证** ⇒ 却因为「没被剔除」
      //   而进了树（实测：日志里它们一行都没有，树里却有）。
      //   ⇒ 剔除口径（**只针对深层项**，顶层项一律保留）：
      //     ① 行为验证通过（落地 / 带出子菜单）⇒ 保留
      //     ② 挂在已验证项下（是它的子菜单）⇒ 保留
      //     ③ 有**真实落地地址**（页面级功能点）⇒ 保留
      //     ④ **在顶层遍历序列里** ⇒ 保留（⚠ 宁可留噪声，也不误杀真菜单）
      //     ⑤ 其余（**深层且未验证**）⇒ 采集噪声 ⇒ 剔除。
      if (state.verifiedSelectors.has(it.selector)) return true;
      const parent = it.parentSelector;
      if (parent && state.verifiedSelectors.has(parent)) return true;
      const u = state.urlByKey.get(it.selector);
      if (u && /^https?:\/\//i.test(u)) return true;
      return state.topLevelSelectors.has(it.selector);
    });
    if (aliveItems.length === 0) return [];
    const nav = buildNavHierarchy(aliveItems);

    // 回到起点页（清理浏览器状态）
    if (startUrl) {
      await page.goto(startUrl, { waitUntil: 'load' }).catch(() => {});
    }

    // 组装 + 去重 + 合并汇总型菜单（如「更多模块」下重复的顶层模块）+ 归一化 type/depth
    //
    // ⚠ **必须传 `state.actionsByKey`**（2026-10-26 修复）：
    //   就地采集（`collectActionsAfterClick`）已把每个叶子页采到的按钮写进
    //   `state.actionsByKey`，但此前这里传的是 `undefined` → **采到的按钮从未回填进树**，
    //   「就地采按钮」等于白做（树里仍然只有菜单层级）。
    //   `nav-tree.toModuleNodes` 的 `actionsByKey` 通道会把它们挂成 `type='action'` 子节点
    //   （与 stage-explore 的 `pageActionExplorer` 产出的节点同构）。
    const tree = toModuleNodes(
      nav,
      ctx,
      state.actionsByKey,
      state.urlByKey,
      state.actionsByUrl,
      state.actionsByText,
    );
    return normalizeModuleTree(mergeRollupModules(dedupModuleTree(tree)));
  } finally {
    page.off('dialog', onDialog);
    page.off('popup', onPopup);
  }
}
