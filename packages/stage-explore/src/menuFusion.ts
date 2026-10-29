/**
 * @file menuFusion.ts
 * @description 探索降级融合管线（P1→P7）。
 *
 * 核心思想（无权限方案）：以「前端产物」为主源、逐级降级补强，每一级都记录「为什么降级」。
 * 全程不写死任何系统拓扑 —— 适配任意管理系统（路由/DOM 实时抽取，而非硬编码系统库），
 * 单一权威树来自路由 path（确定性建层级），DOM 仅作中文标题富化，杜绝重复/层级混乱。
 *   P1a 运行时 SPA 路由内存探测（Vue/React）—— 无权限、置信度最高
 *   P1b 静态逆向 JS 分包 —— P1a 失败兜底，仍是前端产物（不受 RBAC 裁剪）
 *   P2  DOM 菜单树（engine.exploreModules）—— 补中文标题、捕获非 SPA 菜单页
 *   P3/P4 只读实导航 + 功能点采集 —— 对仅路由发现的页做 best-effort 验证（封顶、全 try/catch）
 *   P5  后端 API 嗅探 —— 显式跳过（见 degrade 原因）
 *   P6  AI 自愈 —— 仅 AI 模式（在 aiExplore 中单独触发，不在此处）
 *   P7  去重 + 格式化
 *
 * 红线：不 import contracts 之外的运行时类型；只用 engine 的公共方法；不触碰 engine-mcp 内部。
 */
import type { McpEngine } from '@test-platform/engine-mcp';
import type { ModuleNode } from '@test-platform/contracts';
import {
  extractRoutesFromChunks,
  extractRoutesRuntime,
  routesToModuleNodes,
  type DegradationNote,
  type RawRoute,
} from './routeTreeExplorer.js';
import { extractPageActions } from './pageActionExplorer.js';

/** 安全取当前 URL（兼容 stub：取不到返回空） */
async function safeGetCurrentUrl(engine: McpEngine): Promise<string> {
  try {
    return (await engine.getCurrentUrl()) || '';
  } catch {
    return '';
  }
}

/** 由 URL 推导 origin（正则实现，避免依赖 DOM/Node 全局 URL 类型） */
function deriveOrigin(url: string): string {
  const m = url.match(/^https?:\/\/[^/]+/i);
  return m ? m[0] : '';
}

/**
 * 归一化 URL 为「路由 path」——**hash 路由感知**。
 *
 * ## 为什么必须 hash 感知（2026-10-26 真机实测缺陷）
 * 后台 SPA 绝大多数用 **hash 路由**（`https://host/#/system/user`）。
 * 路由树侧的 path 来自 router.getRoutes() → **不带 hash**（`/system/user`），
 * 而 DOM 菜单树侧的真实 URL **带 hash**。
 * 若按 pathname 归一化，DOM 侧 `https://host/#/system/user` → `/`，
 * 与路由侧 `/system/user` **匹配不上** → 后果有二：
 *   ① DOM 侧就地采到的按钮搬不到路由节点上（按钮丢失）；
 *   ② 菜单可达页被误判成「路由独有页」→ 走 URL 直达 → 导航到**丢了 hash** 的地址
 *      → 服务器返回 404 页 → **采到的是 404 页的链接**（真机实测：按钮全是 Netlify 404 的链接）。
 * 故：hash 以 '/' 开头时，**以 hash 路径为准**（hash 路由的真实路由地址就在 hash 里）。
 */
function normalizeUrlToPath(url: string): string {
  if (!url) return '';
  const hashIdx = url.indexOf('#');
  if (hashIdx >= 0) {
    const hash = url.slice(hashIdx + 1);
    if (hash.startsWith('/')) return hash.split('?')[0].replace(/\/+$/, '') || '/';
  }
  const m = url.match(/^https?:\/\/[^/]+(\/[^?#]*)/i);
  if (m) return m[1].replace(/\/+$/, '');
  return url.split('?')[0].split('#')[0].replace(/\/+$/, '');
}

/**
 * 判断该系统是否为 **hash 路由**（依据 DOM 菜单树里真实 URL 是否带 `#/...`）。
 *
 * 用途：hash 路由系统的路由树 URL（`origin + path`）**不是真实可导航地址**，
 * 直接导航会落到 404 页 → 必须改写成 `origin + '/#' + path` 才能采到真实页面按钮。
 * 判据来自**应用自身结构**（URL 形态），不是系统名/域名 → 满足通用性红线。
 */
function detectHashRouter(domTree: ModuleNode[]): boolean {
  let found = false;
  const walk = (nodes: ModuleNode[]): void => {
    for (const n of nodes) {
      if (found) return;
      const u = n.url ?? '';
      const idx = u.indexOf('#');
      if (idx >= 0 && u.slice(idx + 1).startsWith('/')) {
        found = true;
        return;
      }
      if (n.children.length) walk(n.children);
    }
  };
  walk(domTree);
  return found;
}

/** 仅用 DOM 节点富化路由树的「中文标题」（按 path 或 label 匹配），不新建节点，
 *  避免把 DOM 树并行为第二棵树而导致重复节点 / 层级混乱。
 *
 *  2026-10-26 扩展：**同时把 DOM 侧「就地采集」到的按钮富化到路由节点**。
 *  背景：DOM 菜单树由 engine.exploreModules() 产出，engine 层已在**点击落地的当下**
 *  就地采到了该页的按钮（挂成 DOM 树的 action 子节点）；而本管线的**基线是路由树**
 *  （path 确定性建层级）→ DOM 树的 action 子节点原本会被整个丢弃，
 *  导致「就地采集」在路由树基线下等于白做（按钮永远进不了最终树）。
 *  故此处把已采到的按钮**搬**到对应的路由节点下（id/parentId/depth 重算，去重按 类型:标签）。
 *
 * @returns 被 DOM 命中的路由节点 id 集合 —— 这些页是**菜单可达页**，
 *          其按钮已在点击现场采到，**不再需要** URL 直达重开一遍。
 */
function enrichLabelsFromDom(
  tree: ModuleNode[],
  domByPath: Map<string, ModuleNode>,
  domByLabel: Map<string, ModuleNode>,
): Set<string> {
  const matchedIds = new Set<string>();
  let actionSeq = 0;
  const walk = (nodes: ModuleNode[]): void => {
    for (const n of nodes) {
      if (n.type === 'action') {
        if (n.children.length) walk(n.children);
        continue;
      }
      const path = n.url ? normalizeUrlToPath(n.url) : '';
      const domHit =
        (path && domByPath.get(path)) || (n.label && domByLabel.get(n.label)) || null;
      if (domHit) {
        matchedIds.add(n.id);
        if (domHit.label) {
          const lastSeg = path.split('/').filter(Boolean).pop() ?? '';
          // 路由标签若是空 / 无中文 / 等于原始 path 段 → 用 DOM 提供的更可读标题
          const looksLikeSegment = !n.label || !/[一-龥]/.test(n.label) || n.label === lastSeg;
          if (looksLikeSegment) n.label = domHit.label;
        }
        // 搬运 DOM 侧就地采到的按钮（同一页同标签只保留一个，与既有 mergeActions 口径一致）
        const seen = new Set(n.children.map((c) => `${c.type}:${c.label}`));
        for (const a of domHit.children) {
          if (a.type !== 'action') continue;
          const key = `${a.type}:${a.label}`;
          if (seen.has(key)) continue;
          seen.add(key);
          actionSeq += 1;
          n.children.push({
            ...a,
            id: `act_${n.id}_${actionSeq}_${a.label}`,
            parentId: n.id,
            depth: n.depth + 1,
            children: [],
          });
        }
      }
      if (n.children.length) walk(n.children);
    }
  };
  walk(tree);
  return matchedIds;
}

/** 合并 action 子节点（按 label 去重，避免重复功能点；修正 parentId 与归属父节点一致） */
function mergeActions(page: ModuleNode, actions: ModuleNode[]): void {
  const seen = new Set(page.children.map((c) => `${c.type}:${c.label}`));
  for (const a of actions) {
    const key = `${a.type}:${a.label}`;
    if (!seen.has(key)) {
      a.parentId = page.id;
      page.children.push(a);
      seen.add(key);
    }
  }
}

/**
 * P3/P4 按钮级采集：**只对「路由独有页」**做 URL 直达采集。
 *
 * ## 为什么收窄到路由独有页（2026-10-26 改造核心）
 * 旧实现对**每个**可导航页面都 `engine.navigate(url)` 再采一遍按钮 →
 *   ① 同一批页面被打开**两次**（menu-explorer 点菜单时已落地过一次）；
 *   ② 浏览器可见地连续跳页 —— 用户明确反馈的问题：「探索一直会跳转打开具体的页面」。
 * 现改为：
 *   · **菜单可达页**（engine 层点击落地时已就地采到按钮）→ **跳过**，零额外跳转；
 *   · **路由独有页**（菜单里没有入口，如 /user/add、/system/user/edit/:id）
 *     → 仍需按 URL 直达采集（这些页**没有可点的菜单入口**，物理上无法「点菜单进入」）。
 *
 * @param alreadyCollectedIds 已在点击现场采到按钮的节点 id 集合（菜单可达页）→ 跳过 URL 直达
 * @param domBaseTree         基线是否为 DOM 菜单树（DOM 基线下所有页都是菜单可达页 → 全跳过）
 */
async function collectPageActionsIntoTree(
  engine: McpEngine,
  tree: ModuleNode[],
  subsystemId: string,
  startUrl?: string,
  alreadyCollectedIds: Set<string> = new Set(),
): Promise<void> {
  const navigable = (u?: string): boolean => {
    const v = (u ?? '').trim();
    if (!v) return false;
    return /^https?:\/\//i.test(v) || v.startsWith('/');
  };
  const targets: ModuleNode[] = [];
  const walk = (nodes: ModuleNode[]): void => {
    for (const n of nodes) {
      // 跳过动态参数路由（路径段含 '/:'，如 /user/edit/:id 不可实导航）；
      // 注意不能用 n.url.includes(':') —— https:// 协议本身含 ':'，会误杀所有正常页。
      // 已在点击现场采到按钮的页（菜单可达页）→ 跳过，不重开浏览器。
      if (
        n.type !== 'action' &&
        n.url &&
        navigable(n.url) &&
        !n.url.includes('/:') &&
        !alreadyCollectedIds.has(n.id)
      ) {
        targets.push(n);
      }
      if (n.children.length) walk(n.children);
    }
  };
  walk(tree);
  if (targets.length === 0) {
    console.log('[explore] 无需 URL 直达采集：所有可导航页均为菜单可达页（按钮已在点击落地时就地采到）');
    return;
  }
  console.log(
    `[explore] URL 直达采集（仅路由独有页，菜单无入口）: ${targets.length} 页 → ${targets
      .map((t) => t.url)
      .join(', ')}`,
  );
  for (const page of targets) {
    try {
      const actions = await extractPageActions(engine, page, subsystemId);
      if (actions.length > 0) mergeActions(page, actions);
    } catch {
      // 单页抽取失败（导航/脚本异常）：跳过该页，保留页面级节点，由用例阶段补充
    }
  }

  // 采集完毕后**回到探索起点**（2026-10-20 用户裁定）：
  // 逐页进页采按钮会把浏览器留在最后采过的那张功能页上（如 OA 的「我的流程」/「请假申请列表」），
  // 用户看到的现象是「探索跑完浏览器停在某个具体功能页」，像是第一次探索的产物是那个页面。
  // 实际上第一次探索的产物是菜单树，浏览器只是没归位。采完必须还原起点，否则：
  //   ① 交付时用户打开系统看到的不是入口页；
  //   ② 后续阶段（功能点/用例）拿到的 initialUrl 会是某个功能页，路径基准错位。
  // best-effort：还原失败不抛，避免因收尾动作让整个探索失败。
  if (startUrl) {
    try {
      await engine.navigate(startUrl);
    } catch {
      // 归位失败（会话失效/页面不可达）时忽略：功能点已采到，不影响树本身
    }
  }
}

/** 将降级链格式化为单行日志，便于运行时直接看到「为什么降级」 */
export function formatDegradationSummary(degradations: DegradationNote[]): string {
  if (degradations.length === 0) return '未触发降级（P1a 运行时路由探测即命中）';
  return degradations
    .map((d) => `[${d.level}] ${d.from} → ${d.to}：${d.reason}`)
    .join(' ｜ ');
}

export interface FusionOptions {
  subsystemId: string;
  systemId?: string;
  startUrl?: string;
}

export interface FusionResult {
  tree: ModuleNode[];
  degradations: DegradationNote[];
}

/**
 * 无权限多级降级融合主流程。
 * @returns 模块树（含子目录 page 节点 + 操作级 action 功能点）与降级记录。
 *  失败时（所有来源都没产出）返回至少 1 个 needs_review 占位根，保证管线「永远产出」不崩。
 */
export async function buildModuleTreeViaDegradation(
  engine: McpEngine,
  opts: FusionOptions,
): Promise<FusionResult> {
  const degradations: DegradationNote[] = [];
  const subsystemId = opts.subsystemId;

  const baseUrl = opts.startUrl || (await safeGetCurrentUrl(engine));
  const origin = deriveOrigin(baseUrl);

  // —— 通用策略：不写死任何系统；以「路由 path」为唯一权威建单树 —— //
  // 路由树（按 path 段确定性建层级，天然不重复不混乱）为首选基线；
  // 路由为空时回退到 DOM 菜单树（同样是一棵单树，非 merge 两棵树）。
  // DOM 仅作为「中文标题富化」来源，绝不并行为第二棵树（那会造成重复/层级乱）。

  // —— P1a 运行时路由内存探测（无权限、置信度最高） —— //
  const runtime = await extractRoutesRuntime(engine);
  let routes: RawRoute[] = runtime.ok ? runtime.routes : [];
  if (routes.length === 0) {
    degradations.push({
      level: 'P1a→P1b',
      from: '运行时 SPA 路由内存探测',
      to: '静态逆向 JS 分包',
      reason:
        '运行时探针无结果：生产构建常剥离 __vue_app__ / __remixRouter / __VUE_DEVTOOLS 等全局变量，' +
        '或当前并非 Vue/React 类 SPA；改用静态逆向打包产物（仍是前端产物，不受 RBAC 裁剪）兜底',
    });
    // —— P1b 静态逆向 JS 分包 —— //
    const st = await extractRoutesFromChunks(engine, origin);
    if (st.routes.length > 0) {
      routes = st.routes;
    } else {
      degradations.push({
        level: 'P1b→P2',
        from: '静态逆向 JS 分包',
        to: 'DOM 菜单树',
        reason:
          st.scanned === 0
            ? '页面未加载可抓取的外部脚本（或无跨域抓取权限），静态逆向无产出'
            : '未能从 JS 分包中正则命中路由定义（打包混淆 / 路由以函数式注册 / 低代码 schema），静态逆向无产出',
      });
    }
  }

  // —— 路由树（P1 产出） —— //
  const routeNodes: ModuleNode[] = routes.length
    ? routesToModuleNodes(routes, subsystemId, origin)
    : [];

  // —— P2 DOM 菜单树（exploreModules） —— //
  let domTree: ModuleNode[] = [];
  try {
    domTree = await engine.exploreModules();
  } catch {
    degradations.push({
      level: 'P2',
      from: 'DOM 菜单树（engine.exploreModules）',
      to: '仅路由来源',
      reason: 'engine.exploreModules 调用失败，放弃 DOM 补充，仅以路由逆向结果为准',
    });
  }

  // —— 基线策略（单树，绝不把两棵树 merge） —— //
  // 1) 路由树优先（path 确定性建层级，完整且无重复）；
  // 2) 路由为空 → 用 DOM 菜单树作单树（非 SPA / 传统多页系统）；
  // 3) 都空 → 空树（后续 P0-1 占位兜底）。
  // DOM 菜单仅用于「富化路由节点的中文标题 + 就地采到的按钮」，不新建节点，从而杜绝重复 / 层级混乱。
  const domByPath = new Map<string, ModuleNode>();
  const domByLabel = new Map<string, ModuleNode>();
  const indexDom = (nodes: ModuleNode[]): void => {
    for (const n of nodes) {
      if (n.type !== 'action') {
        if (n.url) domByPath.set(normalizeUrlToPath(n.url), n);
        if (n.label) domByLabel.set(n.label, n);
      }
      if (n.children.length) indexDom(n.children);
    }
  };
  indexDom(domTree);

  // ⚠ **hash 路由系统的路由树 URL 修正**（2026-10-26 真机实测）：
  //   路由树 URL = origin + path（如 `https://host/error/403`），但 hash 路由应用的真实地址是
  //   `https://host/#/error/403` —— 少了 hash 的地址**服务器会返回 404 页**，
  //   真机实测采到的按钮全是 Netlify 404 页里的链接（垃圾数据）。
  //   判据来自 DOM 菜单树的真实 URL 形态（是否带 `#/...`）→ 应用自身结构，非系统指纹。
  const hashRouter = detectHashRouter(domTree);
  if (hashRouter && origin) {
    const fixHashUrls = (nodes: ModuleNode[]): void => {
      for (const n of nodes) {
        if (n.url && n.url.startsWith(origin) && !n.url.includes('#')) {
          n.url = `${origin}/#${n.url.slice(origin.length) || '/'}`;
        }
        if (n.children.length) fixHashUrls(n.children);
      }
    };
    fixHashUrls(routeNodes);
  }

  let tree: ModuleNode[];
  /** 已在点击现场（engine 层就地采集）采到按钮的节点 id → 这些页不再 URL 直达重开 */
  const alreadyCollectedIds = new Set<string>();
  if (routeNodes.length > 0) {
    tree = routeNodes;
    // 富化：把 DOM 侧的中文标题**与就地采到的按钮**搬到路由节点上
    for (const id of enrichLabelsFromDom(tree, domByPath, domByLabel)) alreadyCollectedIds.add(id);
  } else if (domTree.length > 0) {
    // DOM 基线：DOM 树本身就是 engine 层点菜单采出来的 → 按钮已在其 action 子节点里，
    // 且**所有**页都是菜单可达页 → 全部跳过 URL 直达（零多余跳转）。
    tree = domTree;
    const markDomPages = (nodes: ModuleNode[]): void => {
      for (const n of nodes) {
        if (n.type !== 'action') alreadyCollectedIds.add(n.id);
        if (n.children.length) markDomPages(n.children);
      }
    };
    markDomPages(domTree);
  } else {
    tree = [];
  }

  // —— P3/P4 动作级功能点采集：第一次探索即含按钮级（边界更新 2026-10-16，反转 2026-09-18） —— //
  // 旧边界（2026-09-18）把按钮级探索移交用例阶段；现按用户裁定反转：第一次探索即把
  // 「页面内真实按钮」抽为 type:'action' 子节点挂到 page 下，颗粒度下钻到按钮。
  // 但**只探测、不点击**（进页读按钮、绝不触发写操作）；写操作证据由用例阶段 featureEvidenceExplorer 负责。
  degradations.push({
    level: 'P3/P4',
    from: '仅页面级 URL 采集',
    to: '页面级 URL + 按钮级 action 子节点',
    reason:
      '边界更新（2026-10-16，反转 2026-09-18）：第一次探索即采集页面内真实按钮为 action 子节点（只探测不点击）；' +
      '深层写操作证据仍由用例阶段 featureEvidenceExplorer 按功能点只读点击负责',
  });

  // 恢复起点（避免把浏览器留在末页）
  if (baseUrl) {
    try {
      await engine.navigate(baseUrl);
    } catch {
      /* ignore */
    }
  }

  // —— P5 后端 API 嗅探：显式跳过并记录原因 —— //
  degradations.push({
    level: 'P5',
    from: '后端 API 嗅探（补全增删改查端点）',
    to: '仅前端源（路由 / DOM / 分包）',
    reason:
      '当前引擎未暴露网络请求事件（无 page.on(response) 接口），无法被动嗅探端点；且主动嗅探写操作会违反' +
      '「只读探索、只增新数据」铁律。故不以 RBAC 后端菜单为权威源（后端菜单恰是「有权限才看得到」的来源），' +
      '仅用前端产物（不受权限裁剪）作为无权限主源',
  });

  // —— P7 去重：合并同 path 兄弟（理论上已按 path 唯一，这里兜底去重 ID 冲突） —— //
  const seenIds = new Set<string>();
  const dedupe = (nodes: ModuleNode[]): ModuleNode[] =>
    nodes
      .filter((n) => {
        if (seenIds.has(n.id)) return false;
        seenIds.add(n.id);
        return true;
      })
      .map((n) => ({ ...n, children: dedupe(n.children) }));
  tree = dedupe(tree);

  // —— P3/P4 实采集：**仅对路由独有页**按 URL 直达抽真实按钮（只探测不点击）——
  // 菜单可达页的按钮已在 engine 层点击落地的当下就地采到（零额外跳转），
  // 这里只补「菜单里没有入口」的路由页（如 /user/add、/edit/:id）—— 那些页物理上无法「点菜单进入」。
  try {
    await collectPageActionsIntoTree(engine, tree, subsystemId, baseUrl, alreadyCollectedIds);
  } catch {
    degradations.push({
      level: 'P3/P4',
      from: '逐页面采集动作级功能点',
      to: '保留页面级 URL',
      reason: '按钮抽取主流程异常，降级为仅页面级，按钮由用例阶段补充',
    });
  }

  return { tree, degradations };
}

/**
 * P0-1 兜底：当所有来源都无产出时，返回至少 1 个 needs_review 占位根，
 * 保证「管线永远产出」、不抛 EXPLORE_FAILED。降级原因汇总到 reviewReason，可追溯。
 * 调用方（nonAi/ai）在融合结果为空时按需调用。
 */
export function emptyPlaceholderNode(
  subsystemId: string,
  degradations: DegradationNote[],
): ModuleNode {
  return {
    id: `rt_empty_${subsystemId}`,
    label: '未探测到任何前端路由/菜单',
    parentId: null,
    subsystemId,
    type: 'system',
    status: 'needs_review',
    children: [],
    depth: 0,
    reviewReason: degradations.map((d) => `[${d.level}] ${d.reason}`).join(' | '),
  };
}

/**
 * 将 AI 模式额外深入发现的页面（page 节点 + action 子节点）合并进融合基线树。
 * - 与基线同名 path 的页面：吸收其 action、复用更可读的中文标题。
 * - 基线没有的页面：保持原节点（id/label/children）按 path 挂到对应 module 链下。
 * 供 aiExplore 在「P1-P7 降级基线」之上叠加「P6 AI 自愈」使用。
 */
export function mergeExternalPages(
  base: ModuleNode[],
  pages: ModuleNode[],
  subsystemId: string,
): ModuleNode[] {
  const pathMap = new Map<string, ModuleNode>();
  const indexTree = (nodes: ModuleNode[]): void => {
    for (const n of nodes) {
      if (n.type !== 'action' && n.url) pathMap.set(normalizeUrlToPath(n.url), n);
      if (n.children.length) indexTree(n.children);
    }
  };
  indexTree(base);

  for (const p of pages) {
    const path = normalizeUrlToPath(p.url || '');
    if (!path) continue;
    const existing = pathMap.get(path);
    if (existing) {
      mergeActions(existing, p.children);
      if (!existing.label || existing.label === path) existing.label = p.label;
    } else {
      const segs = path.split('/').filter(Boolean);
      let parent: ModuleNode | null = null;
      let parentPath = '';
      for (let i = 0; i < segs.length - 1; i++) {
        const cp = parentPath + '/' + segs[i];
        let m = pathMap.get(cp);
        if (!m) {
          m = {
            id: `mf_${subsystemId}_${cp}`,
            label: segs[i],
            parentId: parent ? parent.id : null,
            subsystemId,
            type: 'module',
            status: 'covered',
            children: [],
            depth: i,
          };
          if (parent) parent.children.push(m);
          else base.push(m);
          pathMap.set(cp, m);
        }
        parentPath = cp;
        parent = m;
      }
      p.parentId = parent ? parent.id : null;
      p.depth = segs.length - 1;
      if (parent) parent.children.push(p);
      else base.push(p);
      pathMap.set(path, p);
    }
  }
  return base;
}
