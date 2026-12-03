/**
 * @file semantic-elements.ts
 * @description SemanticNode[] → ExploredElement[] 的共享转换（direct 引擎与 mcp 适配器共用，
 *              保证两条引擎链路的元素语义完全一致）
 */
import type { SemanticNode, ExploredElement } from './types.js';

function inferAction(tag: string, node: SemanticNode): 'click' | 'fill' | 'select' | 'navigate' {
  if (!node.interactive) return 'navigate';
  if (tag === 'button') return 'click';
  if (tag === 'a') return 'navigate';
  if (tag === 'select') return 'select';
  if (tag === 'input' || tag === 'textarea' || tag === 'form') return 'fill';
  return 'click';
}

export function isFormNodeSafe(node: SemanticNode): boolean {
  return ['INPUT', 'SELECT', 'TEXTAREA', 'FORM'].includes(node.tag);
}

export function toExploredElement(node: SemanticNode): ExploredElement {
  const tag = node.tag.toLowerCase();
  const isFormControl = ['input', 'select', 'textarea', 'form'].includes(tag) && !node.isSelectionControl;
  const suggestedAction = inferAction(tag, node);
  // 标签优先级链（2026-10-27 批次 B）：
  //   语义优先级 = 可读标签（aria-label / label[for] / aria-labelledby / 包裹 label）
  //                > placeholder > DOM name
  //
  // ⚠ 与改动前（ariaLabel > placeholder > labelFor > name）的差异说明：
  //   原链把 placeholder 排在「包裹式 label」之前 ⇒ 表单里
  //   `<label>* 姓名</label><input placeholder="姓名">` 取到的是 placeholder「姓名」，
  //   **丢掉了 label 上的「*」与完整文案**；而 placeholder 是**填写提示**、不是字段名。
  //   批次 B 把「显式关联标签（label[for] / aria-labelledby）」与包裹式 label 视为同一档
  //   （可读标签），放在 placeholder 之前 —— 这是**修正既有取名缺陷**，不是引入新行为。
  //   ⛔ 只增不改原则下仍需保证：aria-label 最高优先级不变；DOM name 仍是最后兜底。
  //   ⭐ 2026-11-23：表格布局后台表单（<td>标签</td><td><input></td>）没有 label[for]，
  //   标签只在前一个兄弟单元格 ⇒ labelByCell 补在包裹式 label 之后、placeholder 之前。
  //   ⚠ 只增不改：原有优先级顺序与逐字取值完全不动，仅在原链为空时补这一项。
  const label = node.ariaLabel || node.labelByFor || node.labelByAria || node.labelFor
    || node.labelByCell || node.placeholder || node.name;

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
  // 批次 B：div 自绘表格（无 table 标签）也要能产出 tableInfo —— 否则列名采到了也用不上。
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

/** DOM_WALK 产出的语义树 → 扁平可消费元素列表（与 direct 引擎 extractPageElements 完全一致） */
export function semanticNodesToElements(nodes: SemanticNode[]): ExploredElement[] {
  const elements: ExploredElement[] = [];
  const walk = (list: SemanticNode[]): void => {
    for (const node of list) {
      const tag = node.tag.toLowerCase();
      if (node.interactive || isFormNodeSafe(node) || tag === 'table' || node.isVirtualList
        || (node.columns && node.columns.length > 0) || node.containers?.length || node.uncovered?.length) {
        elements.push(toExploredElement(node));
      }
      if (node.children.length > 0) walk(node.children);
    }
  };
  walk(nodes);
  return elements;
}
