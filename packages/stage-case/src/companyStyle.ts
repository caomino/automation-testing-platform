/**
 * @file companyStyle.ts
 * @description 公司《区域影像测试用例.xls》风格强制规则（spec §4）：
 *              - 操作说明四要素：页面/弹窗 + 真实字段/数据 + 真实按钮/控件 + 明确动作；
 *              - 页面/字段/按钮使用中文方括号；
 *              - 空泛表达（点击相关按钮、功能正常…）零容忍；
 *              - 预期结果必须可观察、可判断。
 */

/** 空泛表达（spec §4.2 明令禁止） */
export const VAGUE_PHRASES = [
  '点击相关按钮',
  '输入相关信息',
  '功能正常',
  '结果正确',
  '页面展示正常',
  '按系统要求填写',
  '使用合法数据进行操作',
  '相关操作',
  '系统正常',
  '按系统要求',
  '填写相关信息',
];

export function isVagueText(text: string): boolean {
  if (!text) return true;
  return VAGUE_PHRASES.some((p) => text.includes(p));
}

/**
 * 句末句号（金标准口径：887 条实测 0 条带句末句号）。
 *
 * ⚠ 判据只依赖**文本形态**（通用），不含任何系统名/控件名（HARD RULE #0）。
 * ⚠ 只看**句末**；句中标点原样保留（不误伤）。
 */
export function hasTrailingPeriod(text: string): boolean {
  return /[。.]\s*$/.test(text);
}

/**
 * 机械序号前缀（如 `1.` / `2、`）—— 金标准口径：887 条实测 0 条带序号前缀。
 *
 * ⚠ 只匹配**行首**序号（中段出现的数字不算，如「含 3 个字段」）。
 */
export function hasMechanicalNumberPrefix(text: string): boolean {
  return /^\s*\d+[.、]/.test(text);
}

/**
 * 平台自己的「**未知值**」记号（封闭清单）。
 *
 * ⚠ 这不是「UI 控件中文文案清单」，而是**平台渲染层在拿不到事实时写下的记号** ——
 *   它由本仓库的渲染代码产生，与任何具体系统无关（HARD RULE #0）。
 * ⚠ 命中即视为「占位符残留」：交付文案里出现它 ⇒ 这一步没法执行。
 */
export const UNKNOWN_VALUE_MARKERS = ['未采集'] as const;

/**
 * 平台自己的「**未知实体**」记号（封闭清单）。
 *
 * ⚠ 只认**被方括号包住**的形态（`【页面字段】` / `[页面字段]`）——
 *   正常文案里出现同名词（如「页面字段是否可读」）**不算**残留，避免误杀。
 */
export const UNKNOWN_ENTITY_TOKENS = ['页面字段'] as const;

/**
 * 占位符残留：未替换的模板记号或空实体括号（`【】` / `[]` / `{{…}}` / `${…}`），
 * 以及平台自己的**未知值 / 未知实体**记号。
 *
 * ⚠ 全部是**结构性**记号或平台自有记号，不含系统指纹 —— 对任意系统成立（HARD RULE #0）。
 *
 * ## 为什么必须拦住（真实事故）
 *   实库 1677 行里 **384 行（22.9%）** 含 `[]` / `【页面字段】` / `未采集` 等占位符 ——
 *   这样的用例**没法执行**，但此前一路进了交付文案。
 */
export function hasPlaceholderResidue(text: string): boolean {
  if (!text) return false;
  // ① 空实体括号 / 模板记号（结构形态）
  if (/(?:【\s*】|\[\s*\]|\{\{[^}]*\}\}|\$\{[^}]*\})/.test(text)) return true;
  // ② 平台自己的未知值记号
  if (UNKNOWN_VALUE_MARKERS.some((marker) => text.includes(marker))) return true;
  // ③ 平台自己的未知实体记号（只认被方括号包住的形态）
  return UNKNOWN_ENTITY_TOKENS.some((token) =>
    new RegExp(`[【\\[\\s]*${token}\\s*[】\\]]`).test(text));
}

/**
 * 英文 `Step` 字样（金标准口径：887 条实测 0 条含 Step）。
 *
 * ⚠ 判据只依赖**文本形态**（大小写不敏感），不含任何系统名（HARD RULE #0）。
 */
export function containsStepWord(text: string): boolean {
  return /step/i.test(text);
}

/**
 * 多行文本（金标准口径：887 条实测 0 条为多行；操作说明必须是连贯单句）。
 *
 * ⚠ 同时覆盖 \r\n / \r / \n 三种换行。
 */
export function isMultiline(text: string): boolean {
  return /[\r\n]/.test(text);
}

/**
 * 文本长度区间（**通用阈值**，对任意系统成立 —— HARD RULE #0 零系统指纹）。
 *
 * ⚠ **刻意不照抄实测均值当硬阈值**：均值是**分布中心**，不是**合法边界** ——
 *   把均值当阈值会把「写得比平均短一点 / 长一点」的正常文案误杀。
 * ⚠ 取**宽松区间**（两端都远离实测分布）：
 *   · 下限 10 —— 低于任何实测最小值（金标准 887 条实测 operation 均值 30.24 字、expected 均值 23.72 字；
 *     本仓确定性路径实测 operation 25–69 字、expected 11–40 字）
 *     ⇒ 只拦「空泛到没有信息量」的短句（如 expected 只写「成功」）；
 *   · 上限 200 —— 远高于任何实测最大值 ⇒ 只拦「搬运整段原文 / 失控输出」这类形态异常。
 * ⚠ operation 与 expected 使用**同一区间** ⇒ 不做按字段、按系统的差异化调参。
 */
export const OPERATION_TEXT_MIN = 10;
export const OPERATION_TEXT_MAX = 200;
export const EXPECTED_TEXT_MIN = 10;
export const EXPECTED_TEXT_MAX = 200;

/** 文本长度是否落在允许区间内（按去首尾空白后的字符数计） */
export function isTextLengthInRange(text: string, min: number, max: number): boolean {
  const length = (text ?? '').trim().length;
  return length >= min && length <= max;
}

export interface CompanyStyleIssue {
  field: 'operation' | 'expected';
  message: string;
}

/** 校验单条 Step 是否符合公司风格；返回问题列表（空表示通过） */
export function assertCompanyStyle(operation: string, expected: string): CompanyStyleIssue[] {
  const issues: CompanyStyleIssue[] = [];
  if (!operation?.trim()) issues.push({ field: 'operation', message: '操作说明为空' });
  if (!expected?.trim()) issues.push({ field: 'expected', message: '预期结果为空' });
  if (isVagueText(operation)) issues.push({ field: 'operation', message: '操作说明含空泛表达' });
  if (isVagueText(expected)) issues.push({ field: 'expected', message: '预期结果含空泛表达' });
  // Accept the current full-width company brackets and legacy ASCII brackets.
  if (operation && !/(?:【[^】]+】|\[[^\]]+\])/.test(operation)) {
    issues.push({ field: 'operation', message: '操作说明未使用方括号引用页面/字段/按钮' });
  }
  // 预期结果必须是可观察判断，禁止"功能正常/结果正确"类空泛
  if (expected && /(正常|正确|成功)$/.test(expected.trim()) && !/[。：，]/.test(expected) && !/展示|显示|提示|返回|关闭|保留|列出|校验|不一致|不存在|可读取|可见/.test(expected)) {
    issues.push({ field: 'expected', message: '预期结果过于空泛，缺少可观察判断' });
  }
  return issues;
}
