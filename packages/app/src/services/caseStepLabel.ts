/**
 * @file caseStepLabel.ts
 * @description 用例「步骤」标签的唯一归一真源。
 *
 * ⛔ 2026-11-14 真机未闭环 #3：历史库里的产物写的是 `Step 1`（带空格），
 *    屏④ 原样显示，而导出层归一为 `Step1` ⇒ 同一份数据两屏对不上。
 *    正解：读取侧（pipeline.toCaseView）与导出侧（caseXlsExport）共用本函数，
 *    不各写一份正则，也不修改用户自定义的步骤文案。
 */
/** 步骤标签形态：`Step`/`步骤` + 数字（允许空格/下划线/连字符）。 */
export const STEP_LABEL_PATTERN = /^(?:step|步骤)[\s_-]*(\d+)$/i;

/**
 * 归一化步骤标签：统一为 **`Step` + 数字、无空格**。
 *
 * - 空 ⇒ 用位置序号补 `Step{n}`；
 * - 形如 `Step 1` / `Step_1` / `步骤1` ⇒ 归一为 `Step1`；
 * - 其余（用户自定义文案）⇒ 原样保留，不臆造。
 *
 * @param raw 原始步骤文本
 * @param index 该步骤在用例组内的序号（从 0 起）
 */
export function normalizeStepLabel(raw: string | undefined, index: number): string {
  const text = String(raw ?? '').trim();
  if (!text) return `Step${index + 1}`;
  const matched = STEP_LABEL_PATTERN.exec(text);
  if (matched) return `Step${matched[1]}`;
  return text;
}
