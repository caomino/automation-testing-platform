/**
 * @file pageActionExplorer.ts
 * @description 页面内「具体功能点（添加/修改/列表/删除/导出/导入…）」抽取器。
 *
 * 设计对齐参考项目（C:\Users\caomi\Downloads\untitled (1)）的 UniversalDOMExtractor.extractButtonsFromDOM：
 *   - 不依赖引擎菜单遍历是否降级，直接用 engine.evaluate 在浏览器内抽取「页面内真实按钮」；
 *   - 用完整动作词表把按钮文字归类为 create/update/delete/query/export/import/detail/batch_delete/auth；
 *   - 转为 ModuleNode(type:'action') 挂在对应 page 节点下，实现「精确到具体功能」；
 *   - DOM 实采为空时诚实留空（2026-09-17 用户裁定：不再按标题推断 CRUD 假功能点），
 *     由颗粒度闸门标 needs_review；inferActionsFromTitle 保留仅供显式调用方/单测使用。
 *
 * ## ⚠ 单一真源（2026-10-26）
 * 按钮抽取脚本与动作词表**唯一实现**在 `@test-platform/engine-mcp`（`page-probe.ts`），
 * 本文件**只做引用 + 转 ModuleNode**，不再自带第二份脚本/词表。
 * 原因（真实事故）：历史上两份实现漂移 ——
 *   · stage-explore 版**没有** `excludeGlobalNav` 开关 → iframe 场景用主 frame 视口做几何剔除
 *     → iframe 内元素几乎都「贴边」→ 内容区整块被误判成侧栏 → **按钮全灭**；
 *   · 两份词表各自演化 → 同一按钮在两侧被归成不同 actionKind。
 * 依赖方向 engine-mcp ← stage-explore（stage-explore 已依赖 engine-mcp）→ 无循环依赖。
 *
 * 红线：不 import engine-mcp 内部；只用 engine 公共方法（evaluate/navigate）；不改 contracts。
 */
import type { McpEngine } from '@test-platform/engine-mcp';
import {
  getActionExtractScript as engineGetActionExtractScript,
  classifyActionType as engineClassifyActionType,
} from '@test-platform/engine-mcp';
import type { ModuleNode } from '@test-platform/contracts';
import type { ActionKind } from '@test-platform/contracts';

/**
 * 单一动作分类来源 = contracts.ACTION_KINDS。
 * 此处保留局部 ACTION_DICTIONARY 用于「关键词→动作」识别，但其产出统一映射到 contracts.ActionKind，
 * 不再各自维护互不兼容的枚举（消除三处动作词典分歧）。
 * 局部 'auth' 直接对齐 contracts 'auth'；'toggle'/'submit' 等是 UI 控件而非业务动作，不进入 ActionKind。
 */
export type LocalActionKind = ActionKind;

interface RawAction {
  text: string;
  selector: string;
  tag: string;
  href: string;
}

/**
 * 浏览器内执行的功能点抽取脚本（**转发到 engine-mcp 单一真源**）。
 *
 * @param opts.excludeGlobalNav
 *   · `true`（默认，主 frame 直达页面）：排除全局导航区（侧栏 + 顶栏），只采内容区控件。
 *   · `false`（子 iframe 内）：iframe 内**就是内容区**，绝不能用主 frame 视口做几何剔除
 *     （iframe 局部视口极小，其内元素几乎都「贴边」→ 内容区被误判成侧栏 → 按钮全灭），
 *     此时改用 ARIA 导航语义做保守排除。
 */
export function getActionExtractScript(opts: { excludeGlobalNav?: boolean } = {}): string {
  return engineGetActionExtractScript(opts);
}

/**
 * 把按钮/链接文字归类为 contracts.ActionKind（**转发到 engine-mcp 单一真源**）。
 * 无匹配按「查看」兜底（与历史行为一致）。
 */
export function classifyActionType(text: string): { kind: ActionKind; label: string } {
  return engineClassifyActionType(text);
}


/** CRUD 模块名词——标题命中其一且无 DOM 实采时，按标题推断一组功能点（标 needs_review） */
const CRUD_NOUNS = [
  '用户', '角色', '部门', '菜单', '字典', '岗位', '订单', '商品', '文章',
  '分类', '权限', '组织', '客户', '供应商', '库存', '日志', '配置', '数据',
];

/**
 * 抽取单个页面的「具体功能点」：
 *   1) 导航到页面 → engine.evaluate 抽 in-page 按钮 → 按动作词表分类成 action 节点；
 *   2) 实采为空时返回空数组（默认不生成推断型功能点，由调用方按 needs_review 标注）。
 * 失败（导航/脚本异常）时返回空数组，由调用方决定兜底。
 */
export async function extractPageActions(
  engine: McpEngine,
  page: { id: string; url?: string; label: string; depth: number; children: ModuleNode[] },
  subsystemId: string,
): Promise<ModuleNode[]> {
  // 2026-09-17 用户裁定：默认不再按标题推断 CRUD 功能点（污染树）。
  // 实采不到就诚实留空，由颗粒度闸门标 needs_review；inferActionsFromTitle 仅保留给显式调用方。
  if (!page.url) return [];
  try {
    await engine.navigate(page.url);
    await engine.waitForTimeout?.(500);
  } catch {
    return [];
  }

  let raw: RawAction[] = [];
  try {
    // `excludeGlobalNav: true` —— 本函数是 **URL 直达主 frame**（`engine.navigate(page.url)`），
    // 页面里若还有全局导航区（侧栏/顶栏）必须排除，否则会把导航项当按钮采进来。
    // ⚠ 与 engine-mcp 的「就地采集」口径一致：那里按所在 frame 决定（子 frame 传 false）。
    raw = (await engine.evaluate(getActionExtractScript({ excludeGlobalNav: true }))) as RawAction[];
  } catch {
    raw = [];
  }
  if (!Array.isArray(raw)) raw = [];

  const actions: ModuleNode[] = [];
  const seen = new Set<string>();
  for (const r of raw) {
    const { kind, label } = classifyActionType(r.text);
    // 去重键用「selector + 原文」：同页同名按钮（如两张表的「删除」）因 selector 不同应各自保留，
    // 不再按「动作类型:归一化标签」塌缩（旧逻辑会把同名按钮合并成一条）。
    const key = `${r.selector}|${r.text}`;
    if (seen.has(key)) continue;
    seen.add(key);
    actions.push({
      id: `pa_${page.id}_${actions.length}`,
      label,
      parentId: page.id,
      subsystemId,
      type: 'action',
      status: 'covered',
      children: [],
      url: r.href || page.url,
      depth: page.depth + 1,
      // @T2 透传动作语义，避免下游重新猜测（根因#1）
      actionKind: kind,
      actionSelector: r.selector,
      actionText: r.text,
      reviewReason: `页面内实采按钮「${r.text}」→ ${label}`,
    });
  }

  if (actions.length > 0) return actions;
  // 实采为空：默认不生成推断型功能点（诚实留空，颗粒度闸门会标 needs_review）
  return [];
}

/**
 * 标题推断兜底：仅当标题含 CRUD 名词、且无任何实采功能点时调用。
 * 生成「查询/新增/修改/删除/导出/导入」并标 needs_review，诚实标注未从 DOM 实采。
 */
export function inferActionsFromTitle(
  page: { id: string; label: string; depth: number; children: ModuleNode[] },
  subsystemId: string,
): ModuleNode[] {
  const hasReal = page.children.some((c) => c.type === 'action');
  if (hasReal) return [];
  const title = page.label || '';
  if (!CRUD_NOUNS.some((n) => title.includes(n))) return [];

  const defs: Array<{ kind: ActionKind; label: string }> = [
    { kind: 'query', label: '查询' },
    { kind: 'create', label: '新增' },
    { kind: 'update', label: '修改' },
    { kind: 'delete', label: '删除' },
    { kind: 'export', label: '导出' },
    { kind: 'import', label: '导入' },
  ];
  return defs.map((d, i) => ({
    id: `infer_${page.id}_${i}`,
    label: d.label,
    parentId: page.id,
    subsystemId,
    type: 'action' as const,
    status: 'needs_review' as const,
    children: [],
    depth: page.depth + 1,
    // @T2 透传动作语义（推断型，仍标 needs_review）
    actionKind: d.kind,
    reviewReason: `标题「${title}」推断的 CRUD 功能点，未从页面 DOM 实采，需确认`,
  }));
}
