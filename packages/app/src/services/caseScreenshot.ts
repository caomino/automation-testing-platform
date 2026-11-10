/**
 * @file caseScreenshot.ts
 * @description 用例「软件截图」占位约定 —— 单一真源
 *
 * 背景（2026-11-10 真机取证）：
 *   后端 `stage-case/merge.ts` 已按金标准**按块**写入 `CaseSheet.screenshotRef`
 *   （contracts 里本就是 @frozen 的可选字段，不需要改契约）；
 *   但前端**从不读**它 ⇒ 库里 4 个 sheet 各存了一份截图占位，界面只显示 1 行硬编码占位。
 *   导出件同样只追加 1 次到文件末尾。
 *
 * 本模块只负责「占位文案与解析」，不负责渲染与 IO：
 *   - 界面按块渲染（screens/Case.tsx）
 *   - 导出按块写入（services/caseXlsExport.ts）
 * 两端共用同一份文案 ⇒ 呈现与导出天然对齐。
 */

/**
 * 金标准每个用例块末尾的「软件截图」占位两行。
 *
 * ⚠ 这是**交付格式约定**（测试人员在此贴图），不是系统指纹：
 *   文案取自公司金标准模板，与具体系统/项目/人名无关。
 */
export const SCREENSHOT_PLACEHOLDER_ROWS: readonly string[] = [
  '软件截图',
  '[请在此处粘贴截图]',
];

/** 占位文案的单行拼接形态（与后端 `SCREENSHOT_PLACEHOLDER` 一致，便于跨端比对）。 */
export const SCREENSHOT_PLACEHOLDER = SCREENSHOT_PLACEHOLDER_ROWS.join('\n');

/**
 * 把某个块（sheet）的截图引用解析成「占位行数组」。
 *
 * 规则：
 *   - 引用缺省/为空 ⇒ 返回金标准默认两行；
 *   - 引用为单行 ⇒ 该行作为标题行，第二行仍用默认占位文案；
 *   - 引用为多行 ⇒ 取前两行（后端写入的形态即 `软件截图\n[请在此处粘贴截图]`）。
 *
 * @param screenshotRef 块级截图引用（后端 `CaseSheet.screenshotRef`）
 * @returns 渲染/导出用的占位行（长度恒为 2）
 */
export function resolveScreenshotRows(screenshotRef?: string | null): string[] {
  const lines = String(screenshotRef ?? '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.length === 0) return [...SCREENSHOT_PLACEHOLDER_ROWS];
  if (lines.length === 1) return [lines[0], SCREENSHOT_PLACEHOLDER_ROWS[1]];
  return [lines[0], lines[1]];
}
