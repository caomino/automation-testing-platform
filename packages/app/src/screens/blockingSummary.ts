/**
 * @file blockingSummary.ts
 * @description 失败明细的归类与聚合（纯函数，可离线单测）
 *
 * ⛔ 2026-11-06 真机事故：屏④ 首屏被 90 条 needs_review 失败明细**红字平铺**占据，
 *   真正的用例表格被挤到屏幕下方 ⇒ 用户以为「生成出来的东西很烂」。
 *   本模块把 N 条明细归类为 M 个原因族（通常 2~5 个），首屏只展示 M 行 + 计数，
 *   展开才看逐条明细。
 *
 * 归类判据必须是**文案的结构性质**（前缀/标签），**不得含任何系统名或功能点 ID**（HARD RULE #0）。
 */

/** 归类后的一个原因族 */
export interface BlockingReasonGroup {
  /** 稳定的原因键（用于 React key 与折叠态记忆） */
  key: string;
  /** 展示用的标题（已剔除逐条变化的动态部分） */
  title: string;
  /** 该族包含的明细条数 */
  count: number;
  /** 该族的全部原始明细（展开时逐条展示） */
  items: string[];
}

/**
 * 归类规则表。
 *
 * 每条规则 = 「前缀匹配」→ 归为一个族。规则按顺序匹配，命中即止。
 * ⛔ 这些前缀都是**平台自己产生的结构化前缀**，不含任何系统名 / 页面名 / 功能点名，
 *    因此对任意系统都成立（符合 HARD RULE #0）。
 */
const REASON_RULES: Array<{ key: string; title: string; match: (message: string) => boolean }> = [
  {
    // ⚠ 2026-11-06：这条必须排在最前 —— 「未生成用例：…」是平台自己加的结构化前缀，
    //   其后半段的原因（未定位到入口 / 会话失效 …）需要归到**更具体**的族才有诊断价值。
    //   ⇒ 这里只匹配「未生成用例：」这一段前缀本身作为一个独立族（用户视角：没生成用例是首要事实）。
    key: 'not_generated',
    title: '未生成用例（二次探索未采到该功能点的证据）',
    match: (m) => /^\S+\s+未生成用例：/.test(m),
  },
  {
    key: 'no_entry',
    title: '未定位到功能点入口（页面或按钮不可见）',
    match: (m) => m.includes('未定位到功能点入口') || m.includes('entry_not_found'),
  },
  {
    key: 'login_expired',
    title: '会话失效，停在登录页',
    match: (m) => m.includes('未登录') || m.includes('登录会话失效') || m.includes('登录等待超时'),
  },
  {
    key: 'browser_unavailable',
    title: '浏览器实例不可用（窗口被关闭或 profile 被占）',
    match: (m) => m.includes('浏览器实例不可用') || m.includes('浏览器实例不可用') || m.includes('connection closed') || m.includes('browser has been closed'),
  },
  {
    key: 'evidence_missing',
    title: '证据缺少可生成场景的字段 / 入口 / 表格 / 设计信息',
    match: (m) => m.includes('证据缺少可生成场景'),
  },
  {
    key: 'no_scenario',
    title: '无可生成的覆盖场景',
    match: (m) => m.includes('无可生成的覆盖场景'),
  },
  {
    key: 'action_state_missing',
    title: '证据缺少写操作的动作状态（未观察到安全样例）',
    match: (m) => m.includes('动作状态') || m.includes('未观察到') || m.includes('no_safe_sample'),
  },
  {
    key: 'coverage_missing',
    title: '缺少已观测覆盖',
    match: (m) => m.includes('缺少已观测覆盖'),
  },
  {
    key: 'empty_fields',
    title: '存在空白的八列用例字段',
    match: (m) => m.includes('空白的八列用例字段'),
  },
  {
    key: 'read_only_blocked',
    title: '只读点击被拦截（selector 未精确匹配单个 DOM 节点）',
    match: (m) => m.includes('只读点击要求 selector') || m.includes('blocked:'),
  },
  {
    key: 'missing_identifier',
    title: '缺少功能点标识 / 场景标识 / 覆盖键',
    match: (m) => m.includes('缺少功能点标识') || m.includes('缺少场景标识') || m.includes('缺少覆盖键'),
  },
];

/** 兜底族：不属于任何已知类别的原因 */
const OTHER_KEY = 'other';
const OTHER_TITLE = '其他待复核原因';

/**
 * 把逐条失败明细归类聚合。
 *
 * @param messages 原始明细（可重复）
 * @returns 原因族列表，按 **条数降序** 排序（同数按首次出现顺序稳定）
 */
export function aggregateBlockingReasons(messages: string[]): BlockingReasonGroup[] {
  const buckets = new Map<string, { title: string; items: string[] }>();
  const order: string[] = [];

  for (const raw of messages) {
    const message = String(raw ?? '').trim();
    if (!message) continue;
    const rule = REASON_RULES.find((r) => r.match(message));
    const key = rule?.key ?? OTHER_KEY;
    const title = rule?.title ?? OTHER_TITLE;
    if (!buckets.has(key)) {
      buckets.set(key, { title, items: [] });
      order.push(key);
    }
    buckets.get(key)!.items.push(message);
  }

  return order
    .map((key) => {
      const bucket = buckets.get(key)!;
      return { key, title: bucket.title, count: bucket.items.length, items: bucket.items };
    })
    .sort((a, b) => (b.count - a.count) || (order.indexOf(a.key) - order.indexOf(b.key)));
}

/**
 * 首屏摘要文案：一行说清「多少条失败、归为几类」。
 * 例：`90 个功能点未生成用例，归为 3 类原因`
 */
export function summarizeBlockingReasons(groups: BlockingReasonGroup[]): string {
  const total = groups.reduce((sum, g) => sum + g.count, 0);
  if (total === 0) return '';
  const kindCount = groups.length;
  return `${total} 个功能点未生成用例，归为 ${kindCount} 类原因`;
}
