/**
 * @file flowPermissionEvidence.ts
 * @description 从**已采集证据**里发现流程 / 权限维度的结构线索（单一真源）。
 *
 * ## 为什么需要这个模块
 * PRD §4.7 / FR-08 要求 `process` / `permission` 逐类给出覆盖决策。旧实现把两维
 * 恒判 `not_applicable`（金标准 0 覆盖），但真库证据里已经存在可审核的结构线索：
 * 筛选容器里的多选项组、跨表格共享同一词根的列名集合。本模块只把这些**已观测事实**
 * 转成可消费的 clue，⛔ 不伪造角色、不伪造状态、不伪造按钮。
 *
 * ## HARD RULE #0
 * 判据只依赖结构性质：
 * - 容器的 **label 结构**（`字段: 选项1 选项2 …`）与表头列的**精确匹配**；
 * - 列名的**共享词根**与**出现位置**（前缀 / 后缀）、以及是否来自不同表格；
 * ⛔ 不含任何系统名 / 页面名 / 控件名 / 中文业务词表。
 * 产出的实体名全部来自证据原文，只做展示形态归一。
 */
import type { FeatureEvidence } from '@test-platform/contracts';
import {
  hasReadableEntityName,
  isRecordLikeColumnLabel,
  normalizeDisplayEntityName,
  normalizeDisplayWhitespace,
  stripTrailingPunctuation,
} from './companyStyle';

/** 由容器选项组 + 表头列匹配得到的流程线索。 */
export interface FlowOptionGroupClue {
  /** 选项组绑定的字段名（来自容器 label，且与可信表头列精确匹配） */
  fieldName: string;
  /** 真实可见选项（来自容器 label，最多保留有限个，保序） */
  options: string[];
  /** 与该字段共享词根的其它列名（同一证据包内） */
  relatedColumns: string[];
}

/** 由跨表格列名共享词根得到的角色 / 权限线索。 */
export interface RoleAxisClue {
  /** 跨表格共享的词根（证据原文子串） */
  token: string;
  /** 持有该词根的列（展示名，保序） */
  columns: string[];
}

/** 流程 / 权限证据线索集合。 */
export interface FlowPermissionClues {
  optionGroups: FlowOptionGroupClue[];
  roleAxes: RoleAxisClue[];
}

/** 结构噪声：脚本片段、模板变量、DOM 属性路径不会是人读的实体名。 */
const STRUCTURAL_NOISE_RE = /[{};$<>]|\bfunction\b|\$\(/iu;

function unique(values: readonly string[]): string[] {
  return [...new Set(values)];
}

/** 只做展示归一；不改动证据原文里的匹配身份。 */
function display(raw: string | undefined): string {
  const text = normalizeDisplayWhitespace(stripTrailingPunctuation(String(raw ?? '')));
  return normalizeDisplayEntityName(text);
}

/** 一个候选实体名是否可读、像表头而不是记录值、且不含结构噪声。 */
function isCleanEntity(raw: string | undefined, maxLength: number): boolean {
  const text = normalizeDisplayWhitespace(String(raw ?? ''));
  if (!text || text.length > maxLength) return false;
  if (STRUCTURAL_NOISE_RE.test(text)) return false;
  if (isRecordLikeColumnLabel(text)) return false;
  return hasReadableEntityName(text);
}

/** 可信表头集合 + 每列出现在哪些表格（表格身份用序号，不用名字 / 系统指纹）。 */
function collectTrustedColumns(evidence: FeatureEvidence | undefined): {
  names: string[];
  tableIndexByName: Map<string, Set<number>>;
} {
  const names: string[] = [];
  const tableIndexByName = new Map<string, Set<number>>();
  (evidence?.tables ?? []).forEach((table, tableIndex) => {
    const declared = unique([
      ...(table.columns ?? []),
      ...(table.sortableColumns ?? []),
      ...(table.filterFields ?? []),
    ]);
    // 与确定性生成侧同口径：整张表只要出现记录值形态的列，就整体不采信。
    if (declared.length > 0 && declared.some((column) => isRecordLikeColumnLabel(String(column ?? '')))) return;
    for (const raw of declared) {
      const name = display(String(raw ?? ''));
      if (!isCleanEntity(name, 16)) continue;
      if (!tableIndexByName.has(name)) {
        tableIndexByName.set(name, new Set());
        names.push(name);
      }
      tableIndexByName.get(name)!.add(tableIndex);
    }
  });
  return { names, tableIndexByName };
}

/**
 * 取两个名字里**位置相反**的共享词根（一端前缀、一端后缀）。
 *
 * 位置相反说明两个列名不是同一命名模板的复制，而是从不同角度指向同一维度；
 * 这是跨语言的结构事实，不依赖任何具体词表。
 */
function crossPositionToken(left: string, right: string): string {
  const maxLength = Math.min(4, left.length, right.length);
  for (let length = maxLength; length >= 2; length -= 1) {
    const head = left.slice(0, length);
    const tail = left.slice(left.length - length);
    if (right.endsWith(head) && head !== right) return head;
    if (right.startsWith(tail) && tail !== right) return tail;
  }
  return '';
}

/**
 * 流程字段的兄弟列是否共享「语义轴」词根。
 *
 * ⚠ 不接受双方都是后缀的共享（`流程名称` / `角色名称` 的「名称」）——
 *   这类通用后缀会把不同语义的列绑在一起，还会把角色列误排除出权限线索。
 *   只接受前缀↔前缀或前缀↔后缀（`流程名称` / `流程状态` 的「流程」）。
 */
function sharesAxisToken(left: string, right: string): boolean {
  if (left === right) return false;
  const maxLength = Math.min(4, left.length, right.length);
  for (let length = maxLength; length >= 2; length -= 1) {
    const head = left.slice(0, length);
    const tail = left.slice(left.length - length);
    if (right.startsWith(head) && head !== right) return true;
    if (right.startsWith(tail) && tail !== right) return true;
  }
  return false;
}

/** 从容器 label 里读出 `字段: 选项1 选项2 …`；不是这个结构就返回空。 */
function parseOptionGroup(label: string | undefined): { fieldName: string; options: string[] } | undefined {
  const flat = normalizeDisplayWhitespace(String(label ?? ''));
  if (!flat) return undefined;
  const separator = flat.search(/[:：]/u);
  if (separator <= 0) return undefined;
  const fieldName = display(flat.slice(0, separator));
  if (!isCleanEntity(fieldName, 16)) return undefined;
  const rawOptions = flat.slice(separator + 1)
    .split(/\s+/u)
    .map((token) => display(token))
    .filter((token) => isCleanEntity(token, 12));
  const options = unique(rawOptions).slice(0, 8);
  if (options.length < 2) return undefined;
  return { fieldName, options };
}

/**
 * 汇总当前证据里的流程 / 权限结构线索。
 *
 * ⚠ 结果按输入顺序确定性产出；调用方不得把它们当成「实测权限行为」——
 *   option group 是实测界面事实，role axis 是结构推导。
 */
export function collectFlowPermissionClues(evidence: FeatureEvidence | undefined): FlowPermissionClues {
  const { names: columns, tableIndexByName } = collectTrustedColumns(evidence);
  if (columns.length === 0) return { optionGroups: [], roleAxes: [] };

  const optionGroups: FlowOptionGroupClue[] = [];
  for (const container of evidence?.containers ?? []) {
    const parsed = parseOptionGroup(container.label);
    if (!parsed || !tableIndexByName.has(parsed.fieldName)) continue;
    const relatedColumns = columns
      .filter((column) => sharesAxisToken(parsed.fieldName, column))
      .slice(0, 6);
    if (relatedColumns.length === 0) continue;
    optionGroups.push({ ...parsed, relatedColumns });
  }

  const processNames = new Set<string>();
  for (const group of optionGroups) {
    processNames.add(group.fieldName);
    for (const column of group.relatedColumns) processNames.add(column);
  }

  const roleAxes: RoleAxisClue[] = [];
  const seenTokens = new Set<string>();
  for (let leftIndex = 0; leftIndex < columns.length; leftIndex += 1) {
    const left = columns[leftIndex];
    if (processNames.has(left)) continue;
    const leftTables = tableIndexByName.get(left)!;
    for (let rightIndex = leftIndex + 1; rightIndex < columns.length; rightIndex += 1) {
      const right = columns[rightIndex];
      if (processNames.has(right)) continue;
      const rightTables = tableIndexByName.get(right)!;
      // 同一张表内的列共享词根太常见（金额 / 日期 / 状态），不足以证明角色维度。
      // 跨表格出现才说明该词根是贯穿页面多个区域的结构轴。
      let disjoint = true;
      for (const tableIndex of leftTables) {
        if (rightTables.has(tableIndex)) { disjoint = false; break; }
      }
      if (!disjoint) continue;
      const token = crossPositionToken(left, right);
      if (!token || seenTokens.has(token)) continue;
      seenTokens.add(token);
      roleAxes.push({ token, columns: [left, right] });
      if (roleAxes.length >= 2) break;
    }
    if (roleAxes.length >= 2) break;
  }

  return { optionGroups: optionGroups.slice(0, 2), roleAxes };
}

/** 是否有任何结构线索可支撑 process / permission 维度。 */
export function hasFlowPermissionClues(evidence: FeatureEvidence | undefined): boolean {
  const clues = collectFlowPermissionClues(evidence);
  return clues.optionGroups.length > 0 || clues.roleAxes.length > 0;
}
