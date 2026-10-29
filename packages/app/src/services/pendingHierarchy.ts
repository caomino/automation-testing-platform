/**
 * @file pendingHierarchy.ts
 * @description 录制点击 → 待入树条目的**层级推导**（纯函数，可单测）
 *
 * 背景（用户反馈"列表层级与实际系统不符"）：
 *   早期实现用"点击顺序即层级"（后一条挂前一条下），结果用户依次点顶栏几个**同级 tab**
 *   （首页/用户管理/角色管理/菜单管理）时，被串成 7 层深链 —— 与真实结构完全不符。
 *
 * 现在的判定（只用**真实结构信号**，不依赖点击顺序，也不依赖任何系统特征）：
 *   ① **DOM 层级更深**：录制器记录的 `domLevel`（所在列表容器嵌套层数）严格更大 ⇒ 子级
 *   ② **URL 子路径**：本条 URL 是上一条的严格前缀延续 ⇒ 子级
 *   ③ 两者都不成立 ⇒ **同级**（宁缺勿造，绝不编造层级）
 *   页面按钮/功能（kind='action'）例外：它在**语义上归属**最近点过的菜单，故挂到该菜单下。
 */

export interface ClickStepInput {
  text?: string;
  selector?: string;
  url?: string;
  timestamp?: number;
  kind?: "menu" | "action";
  parentMenu?: string;
  actionKind?: string;
  actionSelector?: string;
  actionText?: string;
  pageTitle?: string;
  /** 录制器给出的结构信号：元素所在列表容器的嵌套层数 */
  domLevel?: number;
  /**
   * **DOM 祖先菜单链**（v2 权威层级信号）：该菜单项在真实 ul/li 嵌套里的祖先菜单标题，
   * 如 ['实例演示','表单']。与点击顺序无关 —— 用户跳跃点击、来回切换都不会影响层级。
   * 空数组 = 已知顶层；undefined = 旧录制数据（退回 domLevel/URL 启发式）。
   */
  menuPath?: string[];
  /**
   * **点击因果**信号（v1.3）：本次点击后**哪个导航容器的项被整体替换**。
   *
   * 用于推导「顶级导航栏 ↔ 二三级菜单」的父子关系 ——
   * 两者在 DOM 上是**平级容器**，`menuPath` 拿不到，只能靠行为。
   */
  navChange?: {
    group: 'top' | 'side' | 'right' | 'other';
    items: string[];
  };
  /**
   * **本项自己所属的导航容器方位**（与 navChange.group 配对）。
   */
  navGroup?: 'top' | 'side' | 'right' | 'other';
  /**
   * **合成补采**标记（v1.4）：不是用户点出来的，而是录制器识别到
   * 「当前激活的导航项」后补录的 —— 默认激活的一级菜单用户不需要点，
   * 否则它在模块树里**永远缺失**（用户实测：二次进入也缺失）。
   */
  synthetic?: boolean;
  /**
   * 是否**真的落地到新页面**（录制器判定）。
   *
   * ⚠ `false` ⇒ 该次点击只是点了 UI 部件（如顶栏「全屏」「消息」），**不是菜单**
   *   → 不产菜单节点、不产按钮（用户拍板 Q6）。`undefined` = 旧录制数据 → 按菜单处理（兼容）。
   */
  landed?: boolean;
  /**
   * 该菜单落地页**就地采集**到的页面内按钮快照（detect-only，录制器绝不点击按钮）。
   *
   * 用途：人工只需点一次菜单，就能把该页真实按钮全量收下 —— 与自动探索的按钮级颗粒度对齐。
   */
  pageActions?: Array<{
    text: string;
    selector: string;
    url?: string;
    actionKind?: string;
    actionLabel?: string;
  }>;
}

export interface PendingHierarchyItem {
  seq: number;
  label: string;
  module: string;
  kind: "menu" | "action";
  parentSeq: number | null;
  depth: number;
  url?: string;
  pageTitle?: string;
  actionKind?: string;
  actionSelector?: string;
  /** ≡ ModuleNode.actionText（动作原文，如「添加」「导出」） */
  actionText?: string;
  parentMenu?: string;
  /**
   * **父节点的名字**（父菜单的 label）。
   *
   * 用途：去重口径「同父 + 同名」（用户拍板 Q2）—— 判断某条目是否已存在，
   * 必须在**它自己所属的父节点作用域内**比对同名，而不是全树按名字找
   * （全树找会把「A 页新增」和「B 页新增」误判成重复 → 第二条被静默吞掉）。
   *
   * 与 `parentMenu` 的区别：`parentMenu` 是录制器记的「归属菜单名」，
   * `parentLabel` 是**层级推导**出来的直接父节点名（更准确：多层菜单链的上一层）。
   */
  parentLabel?: string;
  /**
   * 来源标记：**由「页面按钮快照」自动采到**（非人工亲手点击）。
   *
   * 用途：同父同名去重时**人工点过的优先**（人工验证过的真实交互，证据更强）。
   */
  fromSnapshot?: boolean;
}

/** 归一化 URL 用于前缀比较：保留 hash（SPA hash 路由的层级在 # 之后），去掉 query 与末尾斜杠 */
export function normUrlForHierarchy(u?: string): string {
  return (u || "").split("?")[0].replace(/\/+$/, "");
}

/**
 * 推导待入树条目的父子与层级。
 *
 * **层级来源分两代**：
 *  · **v2（权威）**：录制器为每个菜单项提取 **DOM 祖先菜单链** `menuPath`
 *    （如 ['实例演示','表单']，来自真实 ul/li 嵌套结构）—— 层级与点击顺序**完全无关**，
 *    用户跳跃点击、来回切换都不会再串链或拍平。缺失的祖先自动补全为合成条目，
 *    重复点击同一菜单天然复用同一条目（不产生重复）。
 *  · **v1（兼容）**：旧录制数据没有 `menuPath` 字段时，退回 domLevel/URL 前缀启发式。
 *
 * @param steps 录制得到的点击序列
 * @param baseSeq 现有列表的最大 seq（新条目从 baseSeq+1 起）
 * @param fallbackModule 录制所属系统名（模块列兜底）
 */
export function derivePendingHierarchy(
  steps: ClickStepInput[],
  baseSeq: number,
  fallbackModule: string,
): PendingHierarchyItem[] {
  const out: PendingHierarchyItem[] = [];
  // 统一 seq 分配：合成祖先与用户点击条目共用计数器
  let nextSeq = baseSeq;
  const next = () => ++nextSeq;

  // menuPath 权威模式：祖先链 key（'∕' 连接，防同名拼接歧义）→ 已建条目
  const byPath = new Map<string, { seq: number; depth: number }>();

  /**
   * **点击因果**映射：导航项文本 → 其父菜单条目的 seq。
   *
   * ## 用途（2026-10-27 真实 OA 形态）
   *   顶级导航栏（顶栏一级）与二级/三级菜单（侧栏）在 DOM 上是**两个平级容器**，
   *   `menuPath` 拿不到父子关系 —— 但有**行为因果**：
   *   点「我的办公」后侧栏换成「我的流程/已办任务/待办任务」
   *   ⇒ 这三个项就归属「我的办公」。
   *   键用 **group + 文本**（避免不同容器里的同名项混淆）。
   */
  const byNavCausal = new Map<string, { seq: number; depth: number }>();
  /** seq → label（用于给「点击因果」派生的子节点填 parentLabel） */
  const bySeqLabel = new Map<number, string>();

  // v1 启发式状态（仅当 menu 项没有 menuPath 字段时使用）
  let lastMenuSeq: number | null = null;
  let lastMenuDepth = 0;
  let lastMenuUrl = "";
  let lastMenuLevel: number | null = null;
  /** 最近一次菜单条目的 label（作为其下按钮的 parentLabel） */
  let lastMenuLabel: string | undefined;

  steps.forEach((s, i) => {
    const label = (s.text || s.selector || "").trim() || `步骤 ${i + 1}`;
    const kind: "menu" | "action" = s.kind ?? "menu";

    // ⚠ **未落地的菜单点击不产节点**（用户拍板 Q6：真落地才算菜单）。
    //   `landed === false` ⇒ 点了 UI 部件（顶栏「全屏」「消息」之类），
    //   没有跳到新页面 → 既不产菜单节点，也不产该页按钮。
    //   `landed === undefined` ⇒ 旧录制数据没有这个字段 → 按菜单处理（向后兼容）。
    if (kind === "menu" && s.landed === false) {
      return;
    }

    // ===== v2 权威模式：录制器给出了 DOM 祖先链（含空数组 = 已知顶层）=====
    if (kind === "menu" && Array.isArray(s.menuPath)) {
      // ⚠⚠ **点击因果优先于 DOM 祖先链**（2026-10-27 真实 OA 形态）：
      //   顶级导航栏（顶栏一级）与二级/三级菜单（侧栏）在 DOM 上是**两个平级容器**
      //   ⇒ menuPath 两者都是空数组（都成根级），父子关系丢失。
      //   但若本项是「上次换组后出现的那一组里的项」⇒ 它**归属**那次点击的菜单。
      //   判据：本项的 navGroup == 换组容器的 group，且本项文本在换组清单内。
      let causalParent: { seq: number; depth: number } | undefined;
      if (s.navGroup) {
        causalParent = byNavCausal.get(`${s.navGroup}\u0000${label}`);
      }
      if (causalParent) {
        // 本项归属那个菜单 ⇒ 直接挂在它下面（depth = 父 + 1）
        const cSeq = next();
        out.push({
          seq: cSeq,
          label,
          module: fallbackModule,
          kind: "menu",
          parentSeq: causalParent.seq,
          depth: causalParent.depth + 1,
          parentLabel: bySeqLabel.get(causalParent.seq),
          url: s.url,
          pageTitle: s.pageTitle,
          actionSelector: s.selector,
        });
        bySeqLabel.set(cSeq, label);
        lastMenuSeq = cSeq;
        lastMenuDepth = causalParent.depth + 1;
        lastMenuUrl = s.url || "";
        lastMenuLevel = typeof s.domLevel === "number" ? s.domLevel : null;
        appendPageActions(out, s, cSeq, causalParent.depth + 1, fallbackModule, next, label);
        return;
      }
      const chain = [...s.menuPath, label];
      let parentSeq: number | null = null;
      let node = { seq: 0, depth: -1 };
      for (let d = 0; d < chain.length; d++) {
        const key = chain.slice(0, d + 1).join(" ∕ ");
        const known = byPath.get(key);
        if (known) {
          node = known;
          parentSeq = known.seq;
          continue;
        }
        const isLeaf = d === chain.length - 1;
        node = { seq: next(), depth: d };
        byPath.set(key, node);
        out.push({
          seq: node.seq,
          label: chain[d],
          module: fallbackModule,
          kind: "menu",
          parentSeq,
          depth: d,
          // 父节点名（去重「同父+同名」用）：d>0 时父是链上的上一层
          parentLabel: d > 0 ? chain[d - 1] : undefined,
          // 用户真点过的叶子带落地 URL/选择器；合成的祖先没有独立落地地址
          url: isLeaf ? s.url : undefined,
          pageTitle: isLeaf ? s.pageTitle : undefined,
          actionSelector: isLeaf ? s.selector : undefined,
        });
        parentSeq = node.seq;
        bySeqLabel.set(node.seq, chain[d]);
      }
      // 供后续 action 归属到本菜单叶子
      lastMenuSeq = node.seq;
      lastMenuDepth = node.depth;
      lastMenuUrl = s.url || "";
      lastMenuLevel = typeof s.domLevel === "number" ? s.domLevel : null;

      // ⚠ **记录「点击因果」**：本次点击导致某个导航容器整体换组
      //   ⇒ 该组里的项**归属本菜单**（顶级导航栏 ↔ 二三级菜单的父子关系来源）。
      //   例：点「我的办公」→ 侧栏换成「我的流程/已办任务/待办任务」
      //      → 这三项之后被点到时，挂在「我的办公」下面。
      if (s.navChange && Array.isArray(s.navChange.items) && s.navChange.items.length) {
        for (const navItem of s.navChange.items) {
          const k = `${s.navChange.group}\u0000${navItem}`;
          if (!byNavCausal.has(k)) {
            byNavCausal.set(k, { seq: node.seq, depth: node.depth });
          }
        }
      }
      // **该菜单落地页就地采集到的全量按钮** → 挂为该菜单下的 action 条目
      // （与自动探索的按钮级颗粒度对齐：人工点一次菜单即收下该页真实按钮）
      appendPageActions(out, s, node.seq, node.depth, fallbackModule, next, label);
      return;
    }

    // ===== v1 兼容：旧录制数据（无 menuPath）或 action =====
    const seq = next();
    let parentSeq: number | null = null;
    let depth = 0;
    let module = fallbackModule;

    let parentLabel: string | undefined;
    if (kind === "menu") {
      const deeper =
        lastMenuLevel !== null && typeof s.domLevel === "number" && s.domLevel > lastMenuLevel;
      const u = normUrlForHierarchy(s.url);
      const pu = normUrlForHierarchy(lastMenuUrl);
      const urlChild = !!pu && !!u && u !== pu && (u.startsWith(pu + "/") || u.startsWith(pu + "#"));
      const isChild = lastMenuSeq !== null && (deeper || urlChild);
      parentSeq = isChild ? lastMenuSeq : null; // 结构信号不成立 ⇒ 同级
      depth = isChild ? lastMenuDepth + 1 : 0;
      lastMenuSeq = seq;
      lastMenuDepth = depth;
      lastMenuUrl = s.url || "";
      lastMenuLevel = typeof s.domLevel === "number" ? s.domLevel : null;
      parentLabel = isChild ? lastMenuLabel : undefined;
      lastMenuLabel = label;
    } else {
      // 按钮/功能：语义归属最近点过的菜单（不是层级推断）
      parentSeq = lastMenuSeq;
      depth = lastMenuSeq === null ? 0 : lastMenuDepth + 1;
      module = s.parentMenu || fallbackModule;
      parentLabel = lastMenuLabel;
    }

    out.push({
      seq,
      label,
      module: module || fallbackModule,
      kind,
      parentSeq,
      depth,
      parentLabel,
      url: s.url,
      pageTitle: s.pageTitle,
      actionKind: s.actionKind,
      actionSelector: s.actionSelector ?? s.selector,
      actionText: s.actionText ?? s.text,
      parentMenu: s.parentMenu,
    });

    // v1 路径（无 menuPath 的菜单）同样要把「自动采到的按钮」挂到该菜单下
    if (kind === "menu") {
      appendPageActions(out, s, seq, depth, fallbackModule, next, label);
    }
  });

  // v1 路径也要把「自动采到的按钮」挂到菜单下（该路径无 menuPath，但可能有 pageActions）
  return dedupeByParentAndName(out);
}

/**
 * 把「菜单落地页就地采集到的按钮快照」转成待入树条目，挂在该菜单条目下。
 *
 * ## 去重（用户拍板 Q2：同父 + 同名）
 * 同一菜单下同名按钮只保留一条。最终去重在 `dedupeByParentAndName` 里统一做
 * （因为**人工亲手点过的按钮**是后续步骤才处理的，必须等全部条目产出后才能比较），
 * 规则：**人工点过的优先于自动快照**（前者是人工验证过的真实交互，保留其点击证据）。
 *
 * @param out     输出数组（就地追加）
 * @param step    该菜单的录制步骤（含 pageActions 快照）
 * @param menuSeq 该菜单条目的 seq（按钮的父）
 * @param menuDepth 该菜单条目的 depth（按钮的 depth = menuDepth + 1）
 * @param fallbackModule 归属模块兜底
 * @param next    seq 分配器
 */
function appendPageActions(
  out: PendingHierarchyItem[],
  step: ClickStepInput,
  menuSeq: number,
  menuDepth: number,
  fallbackModule: string,
  next: () => number,
  menuLabel?: string,
): void {
  const snapshot = step.pageActions;
  if (!Array.isArray(snapshot) || snapshot.length === 0) return;

  for (const pa of snapshot) {
    const label = (pa.actionLabel || pa.text || "").trim();
    if (!label) continue;
    out.push({
      seq: next(),
      label,
      module: fallbackModule,
      kind: "action",
      parentSeq: menuSeq,
      depth: menuDepth + 1,
      parentLabel: menuLabel,
      url: pa.url || step.url,
      actionKind: pa.actionKind,
      actionSelector: pa.selector,
      actionText: pa.text,
      parentMenu: step.text,
      // 来源标记：**自动快照采到的**（非人工亲手点）→ 去重时让位给人工点过的
      fromSnapshot: true,
    });
  }
}

/**
 * 去重：**同父 + 同名** 只保留一条（用户拍板 Q2）。
 *
 * - 跨父同名**必须各自保留**（A 页「新增」与 B 页「新增」是两个不同的功能点）；
 * - 同父同名 → 保留**人工亲手点过**的那条（`fromSnapshot !== true`），
 *   人工点的没有则保留先出现的那条。
 */
export function dedupeByParentAndName(items: PendingHierarchyItem[]): PendingHierarchyItem[] {
  const seen = new Map<string, PendingHierarchyItem>();
  const out: PendingHierarchyItem[] = [];
  for (const item of items) {
    // 顶层条目（无父）按「顶层同名」去重
    const key = `${item.parentSeq ?? 'root'}∕${item.label}`;
    const prev = seen.get(key);
    if (!prev) {
      seen.set(key, item);
      out.push(item);
      continue;
    }
    // 已存在同名同父：人工点过的优先（把自动快照那条移除，保留人工那条）
    if (prev.fromSnapshot === true && item.fromSnapshot !== true) {
      const idx = out.indexOf(prev);
      if (idx >= 0) out[idx] = item;
      seen.set(key, item);
    }
    // 否则保留先出现的那条（prev）
  }
  return out;
}

/**
 * 「全部入树」的处理顺序：**父必须先于子入树**。
 *
 * 原因：入树是逐条走后端合并的，子条目要挂到**父条目的真实节点 id** 下，
 * 而父条目的 id 只有它自己入树之后才存在。若乱序处理，子条目找不到父 id，
 * 就会被平铺到选中行下 ⇒ 层级丢失。
 *
 * 规则：按 depth 升序（父的 depth 必然小于子），同 depth 保持原有 seq 顺序（稳定，
 * 保证用户看到的列表顺序不被额外打乱）。缺失 depth 视为 0。不修改入参。
 */
export function orderForPromote<T extends { seq: number; depth?: number | null }>(items: T[]): T[] {
  return [...items].sort((a, b) => {
    const da = a.depth ?? 0;
    const db = b.depth ?? 0;
    if (da !== db) return da - db;
    return a.seq - b.seq;
  });
}
