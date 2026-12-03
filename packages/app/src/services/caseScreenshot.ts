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
 * 金标准每个用例块末尾的「软件截图」占位行 —— 新件默认 **1 行**。
 *
 * ⭐ 2026-11-14 用 xlrd 只读实解析 `区域影像测试用例.xls` 校准：
 *   58 个块里 **57 个只有 1 行**「软件截图」，仅 Sheet1 首块是 2 行
 *   （「软件截图」+「[请在此处粘贴截图]」）。
 *   ⇒ 新导出件统一 1 行；**旧库里已经写好的 2 行 / 人工填的多行原样保留**，不截断、不补齐。
 *
 * ⚠ 这是**交付格式约定**（测试人员在此贴图），不是系统指纹：
 *   文案取自公司金标准模板，与具体系统/项目/人名无关。
 */
export const SCREENSHOT_PLACEHOLDER_ROWS: readonly string[] = ['软件截图'];

/** 占位文案的单行拼接形态（与后端 `SCREENSHOT_PLACEHOLDER` 一致，便于跨端比对）。 */
export const SCREENSHOT_PLACEHOLDER = SCREENSHOT_PLACEHOLDER_ROWS.join('\n');

/**
 * 把某个块（sheet）的截图引用解析成「占位行数组」。
 *
 * 规则：
 *   - 引用缺省/为空 ⇒ 返回新件默认的 1 行「软件截图」；
 *   - 引用有内容 ⇒ **逐行原样返回**（1 行就是 1 行，2 行就是 2 行，3 行也不丢）。
 *
 * ⛔ 旧实现会「单行补第二行、多行截前两行」，把原本合法的 1 行强行撑成 2 行，
 *    与原件 57/58 块的形态不符，也让界面与导出件对不上。
 *
 * @param screenshotRef 块级截图引用（后端 `CaseSheet.screenshotRef`）
 * @returns 渲染/导出用的占位行
 */
export function resolveScreenshotRows(screenshotRef?: string | null): string[] {
  const lines = String(screenshotRef ?? '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  return lines.length > 0 ? lines : [...SCREENSHOT_PLACEHOLDER_ROWS];
}
