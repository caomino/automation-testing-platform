/**
 * 屏②「模块树」的契约 ↔ 视图映射（**读写同口径**）。
 *
 * ⛔ 2026-11-14 真机事故（ruoyi 人工补录）：
 *   加载时用 `treeToViews`（只带 id/label/type/status/children），
 *   写回时用 `moduleTreeToContract`（带 url/actionKind/actionSelector/…）。
 *   两者**不对称** ⇒ 前端内存树丢了探索采到的 URL 与动作证据
 *   ⇒ 用户在屏②做任何人工补录（删除/新增/编辑）时，
 *      `saveModuleTreeToBackend` 用内存树整体覆盖写库
 *      ⇒ **28 个节点的 url 被一次性清空**（ruoyi 实测：删除 10 个噪声节点后，
 *         库里 18 个节点全部 url 为空）
 *   ⇒ 功能点表 26 行里 22 行没有 path ⇒ 屏④ 全量 needs_review。
 *
 * 正解：**加载与写回共用同一个映射**（本模块），
 *   保证「读进来的字段」一个不少地「写回去」。
 *
 * 判据：字段是否被保留（结构层），零系统名、零中文清单。
 */

/** 契约 ModuleNode → 前端 ModuleNodeView（**必须保留全部证据字段**）。 */
export function toModuleViewTree(nodes: any[]): any[] {
  return (nodes || []).map((n) => ({
    id: String(n.id),
    // ⚠ action 节点显示「按钮原文」（actionText），不是词表归一化后的类别名。
    //   历史落库树 label 仍是类别名、actionText 保存原文 ⇒ 无需重新探索即可纠正显示。
    name: String(n.type === 'action' ? (n.actionText || n.label || n.name || '') : (n.label || n.name || '')),
    actionText: n.actionText ? String(n.actionText) : undefined,
    type: n.type,
    status: n.status === 'covered' ? '已覆盖' : n.status === 'needs_review' ? 'needs_review' : '未探索',
    // ⛔ 2026-11-14 真机取证修正：以下字段**必须**带过来 ——
    //   丢了 url ⇒ 人工补录后全树无页面入口 ⇒ 功能点表无 path ⇒ 屏④ 全量 needs_review；
    //   丢了 actionKind/actionSelector ⇒ 动作入口无从点 ⇒ 表单态采不到 ⇒ 取消/放弃分支派生不出来。
    url: n.url,
    pageTitle: n.pageTitle,
    actionKind: n.actionKind,
    actionSelector: n.actionSelector,
    children: toModuleViewTree(n.children || []),
  }));
}
