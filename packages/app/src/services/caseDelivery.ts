/**
 * @file caseDelivery.ts
 * @description 屏④「交付态」约定 —— 判定规则与交付三列的占位/回写规则（单一真源）
 *
 * 什么是「交付态」：
 *   金标准用例表最后三列（初次测试结果 / 回归测试结果 / 测试结论）在**交付件**里
 *   一律填单反斜杠 `\`（实测 887/887、887/887、884/887），
 *   **不得留空、不得填「通过」「Pass」「Y」「√」** —— 由测试人员在交付件上手工填写。
 *   配套的「测试结论判定规则」说明这三列怎么判。
 *
 * ⛔ 本模块只放**格式约定**，不含任何系统/人名/单位名/日期等系统指纹。
 */

/**
 * 默认的测试结论判定规则（屏④ meta 头「测试结论判定规则」展示的默认文案）。
 *
 * 与屏④展示、导出件写入**共用同一份常量** ⇒ 屏幕与导出件不会各说各话。
 */
export const DEFAULT_CONCLUSION_RULE =
  '初次测试结果与预期结果一致，结论为通过，否则不通过\n回归测试结果与预期结果一致，结论为复测通过，否则不通过';

/**
 * 交付态三列（八列表里的最后三列）。
 *
 * ⛔ 交付件（金标准 .xls）里这三列**一律填单反斜杠 `\`**；
 *   前端**不得**把它们回写成空串、也不得写「通过」「Pass」「Y」「√」等结论词。
 */
export const DELIVERY_FIELDS = ['firstResult', 'regressionResult', 'conclusion'] as const;

/** 交付态三列的字段名。 */
export type DeliveryField = (typeof DELIVERY_FIELDS)[number];

/** 交付态三列的占位值：单反斜杠。 */
export const DELIVERY_PLACEHOLDER = '\\';

/**
 * 「用户显式编辑过哪些交付列」的标记。
 *
 * 用途：区分两种**看起来一样**的空值 ——
 *   ① 未编辑的默认占位 `\`（金标准要求的交付态形态）；
 *   ② 用户主动清空（表达「这一项不适用/还没测」）。
 * 只有 ① 才允许在回写时补回占位；② 必须原样保留用户的显式意图。
 */
export type DeliveryEditedFlags = Partial<Record<DeliveryField, boolean>>;

/**
 * 读取路径：把交付三列的空值统一回落为占位 `\`。
 *
 * 金标准要求这三列不得留空 ⇒ 界面与工作簿里都不该出现空白格。
 * 注意：这是**读取**侧的归一，用户显式编辑的值（非空）原样保留。
 */
export function normalizeDeliveryValue(raw: string | undefined | null): string {
  const text = raw ?? '';
  return text.trim() ? text : DELIVERY_PLACEHOLDER;
}

/**
 * 回写路径：决定写回契约时该写什么。
 *
 * 规则（保守方向）：
 *   - 用户**显式编辑过**该列 ⇒ 原样保留用户的值（哪怕是空串，那是用户的显式意图）；
 *   - 未编辑 ⇒ 空值补回占位 `\`（宁可显示占位，也别把交付约定丢掉）。
 *
 * ⛔ 绝不出现「把 `\` 写成空串」——那是 D-28 缺陷本身。
 */
export function resolveDeliveryValue(raw: string | undefined | null, edited: boolean | undefined): string {
  if (edited) return raw ?? '';
  return normalizeDeliveryValue(raw);
}

/**
 * 从一次步骤补丁里提取「用户显式编辑过的交付列」。
 *
 * 补丁里出现了某个交付列的键 ⇒ 用户动过它 ⇒ 标记为已编辑。
 *
 * @param previous 之前已有的标记
 * @param patch 本次补丁（键名 = 字段名）
 */
export function mergeDeliveryEdited(
  previous: DeliveryEditedFlags | undefined,
  patch: Record<string, unknown> | undefined,
): DeliveryEditedFlags {
  const next: DeliveryEditedFlags = { ...(previous ?? {}) };
  if (!patch) return next;
  for (const field of DELIVERY_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(patch, field)) next[field] = true;
  }
  return next;
}
