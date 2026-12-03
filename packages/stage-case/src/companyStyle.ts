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
 * **尾随装饰性标点**类（Unicode General_Category 判据 —— **不是**「具体标点清单」）。
 *
 * ## 为什么必须定义成「类」
 *   金标准实测：字段名一律**不带尾随标点**（`【院区/科室】` / `【名称】`）。
 *   采集侧却常把页面 label 原文照抄进证据（`流程名称:` / `项目名称：`）
 *   ⇒ 渲染出的「在【流程名称:】页面…」像一句语法错误。
 *   若按「本系统出现过的标点」列清单，换个系统（英文 / 德语 / 法语 label）立刻失效
 *   ⇒ 必须是**跨语言通用**的判据。
 *
 * ## 类的定义（Unicode 通用类别，标准自带、不含任何系统信息）
 *   · `Po`（Other Punctuation，其他标点）：`:` `：` `,` `，` `、` `;` `；` `。` `.` `!` `！` `?` `？` `/` `…`
 *   · `Pd`（Dash Punctuation，连接标点）：`-` `—` `–`
 *   任何语言、任何系统的 label 只要以「标点类」收尾都会被覆盖 ⇒ 对任意系统成立（HARD RULE #0）。
 *
 * ## 刻意排除（去掉会改语义）
 *   · `Pe` / `Ps`（闭合 / 开启括号）：`名称（旧）`、`字段[0]` 里的括号是**名字本体**，去掉就变了名字；
 *   · `Pc`（连接符，如 `_`）：同属名字本体；
 *   · 名称**中间**的标点：只处理**尾随**一段 —— `院区/科室` 的 `/` 是语义分隔符，必须保留。
 */
const TRAILING_DECORATIVE_PUNCTUATION = /[\p{Po}\p{Pd}]+$/u;

/**
 * **UI 通用输入提示前缀**（placeholder 惯例，跨系统 / 跨语言）。
 *
 * ⚠ 这与本文件既有的「必填 / 必选」标记**同源**：都是 UI 控件层的通用约定，
 *   不是某个系统 / 页面 / 厂商的文案清单（HARD RULE #0）。
 *   真机证据：采集侧取不到 label 时会把 placeholder 抄成字段名
 *   （`请选择时间` / `请输入名称` / `Please select date`），
 *   写进用例就成了「在【请选择时间】查询条件中录入…」这种不可执行的假字段。
 *
 * ⚠ 只剥**前缀**、不删内容：剥完剩下的是名词实体（`时间` / `名称` / `date`），
 *   保留查询能力，不会因「不指名」而丢掉变体场景。
 *   R63 已锁的「带日期格式串的 placeholder 整条丢弃」判据仍在其后生效，不受影响。
 */
const UI_PROMPT_PREFIX = /^(?:请(?:选择|输入|填写|录入)|please\s+(?:select|enter|input|choose)|select\s+|enter\s+|choose\s+)/iu;

/**
 * 去掉**尾随**装饰性标点（展示用）。
 *
 * ⚠ 只处理**尾随**一段；名称中间的标点原样保留（`院区/科室` 不变）。
 * ⚠ **至少保留一个字符**：纯标点的名字（如 `:`）不会被清空 ——
 *   清空 = 名字消失 = 产出「没法执行」的假内容（与批7 的占位符口径一致）。
 * ⚠ 本函数只用于**展示**：覆盖键（`query.field.<名>`）的拼装与证据匹配仍须用**原始名**，
 *   否则键与证据对不上（键本身就是拿原始名拼的）。
 *
 * @param name 原始名（可为空）
 * @returns 去掉尾随装饰标点后的展示名
 */
export function stripTrailingPunctuation(name: string): string {
  const trimmed = String(name ?? '').trim();
  if (!trimmed) return '';
  const stripped = trimmed.replace(TRAILING_DECORATIVE_PUNCTUATION, '').trim();
  return stripped.length > 0 ? stripped : trimmed;
}

/**
 * 归一**内部空白**（展示用）：把换行、制表符、连续空格压成**单个半角空格**。
 *
 * ⚠ 2026-11-13 真机事故：字段名里带**换行** ⇒ 用例正文出现断行乱码。
 *   实测 OA 产物 **8/79 行** operation 含 `\n`，样例：
 *     `在【项目总览】页面，随机在【全部日期\n   项目日期\n   合同归档日期】下拉框选择一条数据`
 *   根因：`<select>` 等控件的可见文本把**所有选项**拼在一起（选项之间是换行），
 *   采集侧把它当成了字段名 ⇒ 展示层原样带出换行。
 *
 * ⚠ 为什么归一而不是丢弃：
 *   换行/多空格**不可能**是标签的有意表达（标签是要给人读的短文本）⇒ 压成单空格是保真的。
 *   ⚠ 但**不删内容**（选项文案本身仍可能是有用信息）—— 只把排版空白压平。
 *
 * ⚠ 只用于**展示**：覆盖键拼装与证据匹配仍用**原始名**（键是拿原始名拼的，改了对不上）。
 */
export function normalizeDisplayWhitespace(name: string): string {
  return String(name ?? '').replace(/\s+/g, ' ').trim();
}

/**
 * **展示实体名**归一（字段名 / 列名 / 控件名进文案前的最后一道形态清洗）。
 *
 * R62 真机事故（OA 已办任务 / 客户信息）：采集侧把 label 原文照抄，
 * 用例写出「在【*撤回原因： 必填】查询条件中…」「保持【必填】为空」
 * 「保持【cust.custNature】为空」——这些都不是给人看的字段名。
 *
 * ✅ 判据**只认格式/结构**，零系统名、零页面名、零控件中文清单：
 *   · 首尾装饰标点（必填星号、冒号等）与内部空白；
 *   · 紧贴的通用必填标记（与采集侧 required 推断用的是同一套 UI 通用约定）；
 *   · DOM 路径型标识符（`a.b` / `a[0].b`）——它是属性路径，不是可读字段名。
 *
 * ⚠ 只用于**展示**：覆盖键拼装 / 键与证据匹配仍用原始名（键本身就是拿原始名拼的）。
 * @returns 归一后的名字；纯标记或 DOM 路径 ⇒ 空串（调用方据此丢弃，不写假内容）。
 */
export function normalizeDisplayEntityName(raw: string | undefined): string {
  let name = normalizeDisplayWhitespace(String(raw ?? ''));
  if (!name) return '';
  // 首尾装饰标点（`*撤回原因：` → `撤回原因`）
  name = name.replace(/^[*＊※•·:：,，、。.．\-—_\s]+/u, '')
    .replace(/[*＊※•·:：,，、。.．\-—_\s]+$/u, '').trim();
  // 紧贴的通用必填标记（UI 通用约定，不是某个系统的文案）
  name = name.replace(/^(?:必填|必选)\s*/u, '').replace(/\s*(?:必填|必选)$/u, '').trim();
  name = name.replace(/[*＊※•·:：,，、。.．\-—_\s]+$/u, '').trim();
  // ⭐ R65：UI 通用输入提示前缀（placeholder 惯例）只在展示名层剥离。
  //   剥离后再清一次尾随装饰标点（`请选择 时间,` → `时间`）。
  name = name.replace(UI_PROMPT_PREFIX, '').trim()
    .replace(/[*＊※•·:：,，、。.．\-—_\s]+$/u, '').trim();
  if (!name) return '';
  // DOM 属性路径标识符（cust.custNature / form[0].name）不是可读字段名
  if (/^[A-Za-z_][A-Za-z0-9_]*(?:\[\d+\])?(?:[.][A-Za-z_][A-Za-z0-9_]*(?:\[\d+\])?)+$/u.test(name)) return '';
  // ⭐ R63 真机（7 行脏文案）：控件 placeholder 常带输入格式示例
  //   （yyyy-MM-dd / dd/MM/yyyy / HH:mm:ss /「请选择时间,格式：yyyy-MM-dd HH:mm:ss」）。
  //   真实字段名不会携带 ASCII 日期/时间格式模式串 ⇒ 整条判为「输入提示」而非实体名。
  //   结构判据：≥2 组「1~4 个重复的格式字母」被 ASCII 分隔符连接。
  //   零系统名 / 零中文控件词表 / 对任何语言 UI 成立（HARD RULE #0）。
  //   ⚠ 整条丢弃而不是截断：截断后剩下的「请选择时间」仍是 placeholder，写进用例照样失真。
  if (/(?:[yMdHmsYMD]{1,4}[-/:.\s]){1,}[yMdHmsYMD]{1,4}/u.test(name)) return '';
  return name;
}

/**
 * 名字是否是**可读实体名**（归一后非空）。
 *
 * ⭐ R65：字段级覆盖键的派生必须只认可读实体名。真库 `OA_WDBG_BZJSQ_02` 等 3 个点
 *   唯一 required 字段的名字是纯标记「必填」⇒ 旧实现派生出 `create.required.必填`，
 *   族内没有可用实体名 ⇒ 渲染成「保持页面带必填约束的字段为空」这种泛化占位文案。
 *   ⇒ 生成侧与覆盖清单侧**共用本判据**，在派生层就不产这类键（诚实降级，不臆造字段）。
 *
 * ⚠ 判据只依赖形态归一，零系统名 / 零页面名 / 零字段名清单（HARD RULE #0）。
 */
export function hasReadableEntityName(raw: string | undefined): boolean {
  return normalizeDisplayEntityName(raw).length > 0;
}

/**
 * **记录值列名**判据：真库 `OA_WDBG_YBRW_01.tables[2].columns` 实际是一条数据行
 * （`1 / 童琳 / 2026-11-16 10:13:24 / 4小时21分29秒362毫秒`），
 * 被 div 网格结构兜底当成表头 ⇒ 用例 expected 把整表数据当列名贴出来。
 *
 * ⚠ 只看**数字/日期/时长格式**与长度，零系统名、零中文列名清单（HARD RULE #0），
 *   对任何语言的 UI 都成立。
 */
export function isRecordLikeColumnLabel(raw: string): boolean {
  const text = normalizeDisplayWhitespace(String(raw ?? ''));
  if (!text) return true;
  if (text.length > 24) return true;
  // 纯数字 / 占位符（1 / - / 2026-11-16 / 12:30）
  if (/^[\d\s\-./:%]+$/u.test(text)) return true;
  // 日期 / 时间戳 / 时长片段
  if (/\d{4}[-/]\d{1,2}[-/]\d{1,2}/u.test(text)) return true;
  if (/\d{1,2}:\d{2}(?::\d{2})?/u.test(text)) return true;
  // 多段数字混合（4小时21分29秒362毫秒 / 单号-123-456）：标签名不含 ≥3 段数字
  if ((text.match(/\d+/gu) ?? []).length >= 3) return true;
  return false;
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
