
/**
 * @file featureEvidenceExplorer.ts
 * @description T4：按 featureId 隔离的只读页面证据采集器。
 *
 * 根因（问题②）：orchestrator 旧实现把所有功能点的 ExploredElement[] 扁平合并成一个数组，
 * 丢失了「元素属于哪个功能点」的归属，导致 stage-case 跨功能点串用元素。
 * 本模块改为「逐功能点独立采集 → 产出隔离的 FeatureEvidence」，从根上解决串用。
 *
 * 三重保护（只读红线）：
 *   1) 仅进入页面：导航 URL 或点击 SPA 定位符（click:）打开目标页；绝不 fill/submit/delete/import/export 等写操作；
 *   2) 危险操作拦截：clickSelector 命中写操作文本（提交/保存/删除…）直接跳过点击，不得伪装点击成功；
 *   3) 契约兜底：产出的 FeatureEvidence 经 FeatureEvidenceSchema 校验，失败一律置 needsReview（不得伪装覆盖）。
 */
import type { McpEngine, ReadOnlyClickResult } from '@test-platform/engine-mcp';
import { classifyActionLabel } from '@test-platform/stage-feature';
import type {
  ActionKind,
  ExploredElement,
  FeatureEvidence,
  FeatureProfile,
  FeatureRow,
  FieldSemantic,
  TableSemantic,
  UncoveredItem,
} from '@test-platform/contracts';
import { DEFAULT_FEATURE_COLUMNS, FeatureEvidenceSchema } from '@test-platform/contracts';

/**
 * 判断字段标签是否疑似 DOM name/id token 泄漏（如 theSelect、btSelectItem、userName）。
 *
 * 两种**形态**都视为泄漏（形态判据，对任意系统成立，无任何具体串硬编码）：
 *   ① 纯英文/数字标识符：theSelect / btSelectItem / userName（无中文字符、长度适中）；
 *   ② **合成序号 token**：短字母前缀 +（可选分隔符）+ 纯数字后缀 —— fi3 / user2 / col1 / fi-3。
 *      这类是采集器按序号生成的临时名（如 iframe 内表单控件的 ref = 'fi' + 序号），
 *      同样不可读，一旦回退成字段名就会把 token 写进用例（如 query.field.fi3）。
 *
 * 仅当控件完全没有可读中文标签（aria-label/placeholder/关联 label 均缺失）时才命中，
 * 避免误伤带中文 placeholder 的正常字段。
 */
export function isLeakedToken(label: string | undefined): boolean {
  if (!label) return false;
  const text = String(label).trim();
  if (!text || text.length > 40) return false;
  if (/[\u4e00-\u9fff]/.test(text)) return false; // 含中文 ⇒ 可读标签，不算泄漏
  // 形态①：纯英文/数字标识符（theSelect / btSelectItem / userName）
  if (/^[A-Za-z][A-Za-z0-9_]*$/.test(text)) return true;
  // 形态②：合成序号 token —— 短字母前缀 +（可选分隔符）+ 纯数字后缀（fi3 / user2 / col1 / fi-3）
  return /^[A-Za-z]{1,8}[-_]?\d{1,6}$/.test(text);
}

/**
 * ⭐ R62（2026-11-23 真机，OA 借款表单）：**页面已进入动作表单态**的结构判据。
 *
 * 背景：部分功能点的入口 URL 本身就是表单页（`/fina/load`、`/fina/cashOut`）。
 * 二次探索打开后 `#loadNo / #loadDate / ... / 提交 / 关闭` 全在页面上，
 * 但「新建借款」按钮已不在当前视图 ⇒ `findCurrentElement` 返回 undefined
 * ⇒ `observed=false` ⇒ `states` 不含 create/update
 * ⇒ `deriveCoverageKeys` 的 `create.ready / *.required / *.length / *.pattern / *.enum`
 *   整族不派生 ⇒ 用例只剩列表展示与「查不存在值」，用户反馈「测试场景一点不齐全」。
 *
 * ✅ 行为 > 结构：页面**已经处于表单态**这一行为事实优先于「入口按钮仍在 DOM」。
 * ⛔ 误杀防线（宁可留噪声）：
 *   · 入口节点存在 ⇒ 一律返回 false，走原有 observed 通道，行为不变；
 *   · 只数**可见、可录入**控件（排除 form 容器 / hidden / 按钮型 input / 禁用控件）；
 *   · 阈值 3 个：列表页筛选区通常 1~2 个输入框，表单页通常 ≥3 个 ⇒ 不会把列表页误判。
 * ⛔ 曾加过「页面有数据表格就判列表页」的额外防线，已撤回：真机 OA 借款表单
 *   本身就是 `<table>` 布局（有 th 标签、多行），该防线会**误杀真实表单态**。
 *   按 AGENTS.md「判据一旦可能误杀真证据就先撤掉，宁可留噪声」执行。
 *   真正区分列表页的关键判据是**入口节点仍存在**（列表页工具栏按钮一般在 DOM 中），
 *   而表单态到达恰恰是「入口按钮已不在当前视图」。
 * 判据零系统名 / 零页面名 / 零中文控件文案清单，对任意系统与语言 UI 成立。
 */
export function hasArrivedAtFormState(
  actionNode: ExploredElement | undefined,
  elements: readonly ExploredElement[],
): boolean {
  if (actionNode) return false;
  let editable = 0;
  for (const element of elements) {
    if (!element?.isFormControl || !element.interactive || element.disabled) continue;
    const tag = String(element.tag ?? '').toLowerCase();
    if (tag === 'form') continue;
    const inputType = String(element.inputType ?? '').toLowerCase();
    if (/^(hidden|submit|button|reset|image|checkbox|radio|file)$/.test(inputType)) continue;
    editable += 1;
    if (editable >= 3) return true;
  }
  return false;
}

/**
 * 字段的**可读**名字：优先可读标签；标签缺失时回退 DOM ref，
 * 但 **ref 是合成 token 形态时不用**（否则会把 'fi3' 这类临时名写成字段名）。
 * 两者都拿不到 ⇒ 返回空串，调用方据此**不派生**字段级覆盖键（诚实降级，不伪装覆盖）。
 */
function readableFieldName(field: FieldSemantic): string {
  // ⭐ R82：所有字段级覆盖键统一走「可读实体名」判据（单一真源）。
  //   旧实现直接返回 field.name ⇒ placeholder / 多行选项文本 / CSS 选择器被写成字段名
  //   ⇒ 用例 operation 出现「请选择时间,格式：yyyy-MM-dd HH:mm:ss」「span > ul > li > input」。
  const name = readableCoverageEntity(String(field.name ?? ''));
  if (name) return name;
  const ref = String(field.ref ?? '').trim();
  return isLeakedToken(ref) ? '' : readableCoverageEntity(ref);
}

/**
 * 构建「页面可见文本集合」—— 快照里所有元素的**可见文本**（归一化后的小写）。
 *
 * ⭐ 用途：区分「**人写的可读标签**」与「**DOM 机器标识符**」。
 *   采集器的 label 优先级链是 `aria-label ‖ label[for] ‖ aria-labelledby ‖ placeholder ‖ DOM name`
 *   （见 engine-mcp/src/semantic-elements.ts `toExploredElement`），
 *   **最后兜底是 DOM `name` 属性** —— 那是机器标识符（如 `cost-form` / `worked-form`），
 *   页面上**并不可见**，却被当成了字段名 ⇒ 直接写进用例（真机 43/79 行含此类英文 token）。
 *
 * ⚠ 为什么不能只加「kebab-case 黑名单」：
 *   真实英文 UI 的可读标签**也可能是** kebab-case（`start-date`）⇒ 无条件黑名单会误杀
 *   合法标签（`docs/二次探索与用例生成-全系统适配规范.md` §1 明确把「用纯英文判脏」列为禁止项）。
 *
 * ✅ 本判据 = 规范要求的「**有无可读标签**」：
 *   标签在**页面可见文本集合**里 ⇒ 它是人写给人看的 ⇒ **保留**；
 *   不在 ⇒ 它是不可见的 DOM 标识符 ⇒ **丢弃**（诚实降级，不伪装覆盖）。
 *   ⇒ 只依赖「页面上看不看得见」这一**行为/结构事实**，对任意系统成立，零系统指纹。
 */
function buildVisibleTextSet(elements: readonly ExploredElement[]): Set<string> {
  const set = new Set<string>();
  for (const el of elements) {
    const t = String(el.text ?? '').replace(/\s+/g, ' ').trim();
    if (t) set.add(t.toLowerCase());
  }
  return set;
}

/**
 * 判断一个候选字段名是不是「**不可见的 DOM 标识符**」。
 *
 * 判定顺序（任一命中即**保留**，都不命中才判为标识符）：
 *   ① 含中文 ⇒ 人写的标签；
 *   ② 形态上本就不是标识符（`isLeakedToken` 判 false）⇒ 不归本函数管；
 *   ③ 在**页面可见文本集合**里 ⇒ 页面上看得见 ⇒ 人写的标签。
 *
 * ⚠ 只拦**带分隔符的 ASCII 标识符**（kebab-case / snake_case 形态）：
 *   这类是 DOM `name`/`id` 的典型形态；而**纯英文单词**（`userName`/`theSelect`）
 *   由 `isLeakedToken` 形态①处理，不在本函数范围。
 */
function isInvisibleDomIdentifier(label: string, visibleTexts: ReadonlySet<string>): boolean {
  const text = String(label ?? '').replace(/\s+/g, ' ').trim();
  if (!text) return false;
  if (/[\u4e00-\u9fff]/.test(text)) return false;      // 含中文 ⇒ 可读
  if (!/^[A-Za-z][A-Za-z0-9]*(?:[-_][A-Za-z0-9]+)+$/.test(text)) return false; // 非分隔符形态 ⇒ 不归本函数
  if (visibleTexts.has(text.toLowerCase())) return false; // 页面上看得见 ⇒ 可读标签
  return true;
}

/**
 * 页面**能力集**（结构判据，零文案指纹）。
 *
 * ## 为什么是「能力集」而不是互斥分类
 * 旧实现按「有表格 ⇒ list，否则有表单 ⇒ query」**二选一**判页面身份 ⇒
 * 一个**既带数据表格、又带筛选表单**的页面会被判成纯 list，**查询维度整段丢失**
 * （用户诉求③：列表里应该包含查询）。
 * 事实是：这类页面**同时**具备「列表展示」与「筛选查询」两种能力 ⇒ 用集合表达。
 *
 * ## 判据（只用 DOM 结构事实，**不看任何按钮文案**）
 * - 「列表展示」能力 = 页面快照里存在**带列的数据表格**；
 * - 「筛选查询」能力 = 同一页面快照里存在**表格容器之外的具名表单控件**（筛选表单）。
 *
 * ⛔ 判据里**不出现**「查询/重置/搜索/筛选」等中文文案：那是**文案指纹**，
 *   换个系统或换种措辞就失效，违反 HARD RULE #0。
 *   控件的**可读名**只用于**文案生成**（告诉人"哪个字段"），不参与能力判定。
 *
 * ## 为什么不做「行为探针」（执行控件后看表格是否变化）
 * 行为判据理论上最强，但二次探索是**只读红线**下的采集：为了判定"这是不是筛选控件"
 * 而去点未知控件，会把写操作（提交/删除类按钮）误触，且要为每个功能点付一次点击 +
 * 表格重采的代价与超时风险。结构性共存判据在只读采集里**零副作用**，
 * 代价是可能漏掉"筛选控件无可读名"的页面（此时诚实降级为「无筛选能力」，不臆造）。
 */
export interface PageCapabilities {
  /** 存在数据表格 ⇒ 具备「列表展示」能力 */
  hasList: boolean;
  /** 存在表格容器之外的具名筛选控件 ⇒ 具备「筛选查询」能力 */
  hasQuery: boolean;
  /** 页面级筛选字段名（保序去重），供下游派生查询族键与生成文案 */
  filterFields: string[];
}

/** 表格容器的结构标签（判定控件是否位于表格内，纯 DOM 事实） */
const TABLE_SCOPE_TAGS = new Set(['td', 'th', 'tr', 'tbody', 'thead', 'tfoot']);

/**
 * 元素的可读名（与字段采集同口径：label 优先、其次可见文本；token 一律丢弃）。
 *
 * ⚠ 可读名只用于**文案生成**（"哪个字段"），**不参与能力判定**（判据只看结构）。
 */
function readableElementName(element: ExploredElement): string {
  const label = String(element.label ?? element.text ?? '').trim();
  if (!label) return '';
  return isLeakedToken(label) ? '' : label;
}

/**
 * 控件是否位于表格容器内（按采集器给出的祖先标签链判定）。
 *
 * 采集器的稳定选择器在元素无 id / data-* / name 属性时形如
 * `tbody > tr > td > input`（祖先标签链）；若带 id 则只剩 `#id`（无祖先信息），
 * 此时返回 false（**无法证明**在表内 ⇒ 保守按"可能在表外"处理，
 * 再由 `tableInfo.filterFields` 名单兜底排除）。
 */
function isInsideTableScope(element: ExploredElement): boolean {
  const selector = String(element.selector ?? '').trim();
  if (!selector.includes('>')) return false;
  return selector
    .split('>')
    .some((part) => TABLE_SCOPE_TAGS.has(part.trim().toLowerCase()));
}

/**
 * 表格**自带**筛选区的字段名（表格头部/列内的筛选控件）。
 *
 * ⚠ 这类控件属于 `list.search` 族（表格自带筛选），**不是**页面级查询能力 ⇒
 *   页面级筛选字段集合必须排除它们，否则同一个控件会被重复计入两个维度。
 *   数据来源是采集器给出的结构化字段（`tableInfo.filterFields`），非文案匹配。
 */
function tableOwnFilterFieldNames(elements: readonly ExploredElement[]): Set<string> {
  const names = new Set<string>();
  for (const element of elements) {
    for (const name of element.tableInfo?.filterFields ?? []) {
      const trimmed = String(name ?? '').trim();
      if (trimmed) names.add(trimmed);
    }
  }
  return names;
}

/**
 * 判定页面的**能力集**（结构判据，见 {@link PageCapabilities}）。
 *
 * @param elements 同一页面快照的元素列表（探索侧一次采集的 base 快照）
 */
export function detectPageCapabilities(elements: readonly ExploredElement[]): PageCapabilities {
  const hasList = elements.some((e) => e.tableInfo && (e.tableInfo.columns?.length ?? 0) > 0);
  const tableFilterNames = tableOwnFilterFieldNames(elements);
  const filterFields: string[] = [];
  for (const element of elements) {
    if (!element.isFormControl) continue;
    // form 容器本身不是筛选字段（它的可读名会是整段表单文本）。
    if (String(element.tag ?? '').toLowerCase() === 'form') continue;
    const name = readableElementName(element);
    if (!name) continue;
    // 表格自带筛选字段归 `list.search`，不重复计入页面级查询能力。
    if (tableFilterNames.has(name)) continue;
    // 表格行内控件不是页面级筛选控件。
    if (isInsideTableScope(element)) continue;
    if (!filterFields.includes(name)) filterFields.push(name);
  }
  return { hasList, hasQuery: filterFields.length > 0, filterFields };
}

/** 日志器（结构类型，避免与具体 Logger 实现耦合；缺省静默） */
export interface EvidenceLogger {
  info: (channel: string, message: string) => void;
  warn: (channel: string, message: string) => void;
}

export interface FeatureEvidenceMapOptions {
  featurePaths: Record<string, string> | undefined;
  featureTable: FeatureRow[][];
  featureProfiles?: FeatureProfile[];
  selectedModuleIds?: string[];
  scope: 'all' | 'selected_modules';
  baseUrl?: string;
  /** 可选日志器（缺省静默） */
  logger?: EvidenceLogger;
  /** 单功能点探索超时（ms），透传给单点采集 */
  timeoutMs?: number;
  /** 采集预算，测试可注入较小值 */
  budget?: Partial<FeatureEvidenceBudget>;
  /**
   * R30-4：单功能点整体硬超时（ms），用于兜住 `exploreFeatureEvidence` 内部未被
   * `timed()` 包住的裸 await。缺省 150s（真机慢页面实测 27~60s）。测试可注入小值。
   */
  perFeatureHardTimeoutMs?: number;
  /** 仅对证据门未通过的功能点补采。 */
  featureIds?: Set<string>;
  /** 任务级身份，写入每个证据包，避免跨系统复用 */
  systemId?: string;
  featureRevision?: string;
  /** 跨路径页面导航策略：allow=直接导航到目标 URL（默认，保持兼容）；entry_only=仅同文档 hash 路由可导航，跨路径改由名称兜底从入口进入（复用登录会话、避免直接打开 URL 落在登录页） */
  crossPathNavigation?: 'entry_only' | 'allow';
  /**
   * R11（2026-11-14 真机事故）：**逐点回写**。
   * 旧实现是「整批 await 完才返回 evidence」⇒ 总预算（1820s）在 42/85 处超时
   * ⇒ `withTimeout` 拒绝、**整批已采证据被丢弃** ⇒ `unresolved=85`、库里证据仍全空。
   * 正解：每采完一个功能点立刻回调一次 ⇒ 已采部分在超时后依然可落库，下一轮只补剩余。
   */
  onEvidence?: (featureId: string, evidence: FeatureEvidence) => void;
  /**
   * R11：总预算耗尽后停止逐点循环，避免后台继续占用浏览器。
   * 返回 true ⇒ 立即结束本轮（已采证据照常返回）。
   */
  isCancelled?: () => boolean;
}

/**
 * 危险写操作文本（命中则禁止点击，避免只读探索误触提交/删除/导入等写操作）。
 *
 * **分层原则（本项目最重要的安全语义）**：
 *   - 「**提交类**」= 真正会写入数据：提交/保存/删除/导入/导出/发布/审核/…
 *     → 任何情况下都不得点击（红线，由引擎层写请求拦截兜底）。
 *   - 「打开类」= 只打开一个界面，不产生写入：新增 / 添加 / 创建 / 详情 / 查看 / 修改 / 编辑
 *     → 允许点击（打开表单不等于提交表单），这正是二次探索要采的证据。
 *
 * 真实事故（用户症状：个别菜单里「新增/修改」按钮始终没被点过）：
 *   旧实现在 DANGEROUS_CLICK 与遍历层 writeWords 里都把「修改|编辑」列为危险词，
 *   导致修改按钮**双重不可达** —— 遍历候选阶段就被过滤掉；即便进来，
 *   isSafeCurrentNode 的 openerIntent 也不含「修改」而被拒。结果是修改表单的
 *   字段（编辑态比新增态多出「不可编辑字段」这类关键覆盖点）永远采不到。
 *   反过来，若把「新增」也当危险词，则新增表单同样采不到（与注释自相矛盾）。
 */
const DANGEROUS_CLICK = /提交|保存|删除|清空|重置|导入|导出|发布|上架|下架|审核|send|publish|submit|delete|import|export|reset/i;
const UNSAFE_CLICK = /checkbox|radio|switch|toggle|icon(?:-only)?|row[-_ ]?action|inline[-_ ]?action/i;
const SAFE_READ_ONLY_OPENER = /aria-haspopup\s*=\s*['"]?dialog|data-(?:readonly|safe)-opener|role=link|(?:^|[\s>])a(?:[.#[:]|$)|#(?:open|detail|view|menu)[\w-]*$/i;
const DANGEROUS_URL_TOKENS = ['delete', 'remove', 'destroy', 'submit', 'approve', 'reject', 'publish', 'import', 'export', 'reset', 'clear', 'logout', 'signout'];
const SAFE_SAMPLE = /data-(?:safe|readonly)-sample/i;

/**
 * 「打开只读界面」的动作语义（通用动作词，非系统指纹）：进入后只多出一个表单/详情界面，
 * 不写数据。用于放开遍历候选与 openerIntent 校验。含修改/编辑 —— 它们与新增同性质。
 */
const OPEN_FORM_INTENT = /新增|添加|创建|新建|录入|登记|修改|编辑|变更|详情|查看|明细|预览|查阅|打开|create|add|new|edit|update|modify|detail|view|open/i;
/**
 * update 类的「样例行入口」语义：**只读打开**表单的行内动作（修改/编辑/变更/详情/查看…）。
 *
 * ⛔ 2026-11-15 真机取证修正（ruoyi 角色管理页）：
 *   旧实现只认 `data-safe-sample` 显式属性（SAFE_SAMPLE）⇒ 真实系统里**永远没有**该属性
 *   ⇒ 每个 update 类功能点必然 `no_safe_sample` ⇒ 采不到编辑态字段 ⇒ 功能点 needs_review。
 *   而真实系统里进入编辑态的入口是**行内的「编辑/修改」链接**（只 GET 表单，不写数据），
 *   它与「新增」同性质（打开表单 ≠ 提交），平台的写请求拦截仍兜底。
 *   判据只用**通用动作语义**（零系统名、零控件清单）：
 *   ① 文本命中「只读打开」意图；② 不命中硬危险词（删除/导出/提交/保存…）；③ 元素本身可交互、非表单控件。
 */
const UPDATE_SAMPLE_INTENT = /修改|编辑|变更|详情|查看|明细|预览|modify|edit|update|detail|view/i;

/**
 * 「只读打开语义」的动作入口是否可作为**样例行**（进入编辑态的那次点击）。
 * 判据：① 文本命中只读打开意图；② 不命中硬危险词（删除/导出/提交/保存…）；③ 元素本身通过动作级安全门。
 */
function isSafeOpenOnlySampleNode(element: ElementReadOnlySemantics | undefined): boolean {
  if (!element) return false;
  const text = `${element.text ?? ''} ${element.label ?? ''}`.trim();
  if (!text || !UPDATE_SAMPLE_INTENT.test(text)) return false;
  if (DANGEROUS_CLICK.test(text)) return false;
  return isSafeCurrentNode(element, 'action');
}

export function isSafeReadOnlyOpener(selector: string): boolean {
  return !DANGEROUS_CLICK.test(selector) && !UNSAFE_CLICK.test(selector) && SAFE_READ_ONLY_OPENER.test(selector);
}

export function isSafeNavigationUrl(url: string): boolean {
  try {
    const parsed = new URL(url, 'https://test-platform.invalid');
    return !containsDangerousUrlToken(`${parsed.pathname} ${parsed.search} ${parsed.hash}`);
  } catch {
    return !containsDangerousUrlToken(url);
  }
}

/** Split separators and camelCase before comparison: /deleteUser and ?action=batchDelete are unsafe too. */
function containsDangerousUrlToken(value: string): boolean {
  const compact = value
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff]+/g, ' ');
  return DANGEROUS_URL_TOKENS.some((token) => compact.split(/\s+/).some((part) => part === token || part.startsWith(token)));
}

function isSafeActionOpener(actionKind: ActionKind, selector: string): boolean {
  if (UNSAFE_CLICK.test(selector)) return false;
  // 新增/修改/详情/查看等「打开只读界面」动作：只要节点级安全判定通过即可点击（由 isSafeCurrentNode 保证）。
  // 打开编辑表单不产生写入（写入只发生在点保存/提交时），因此 update 与 create/detail 同性质，
  // 不再额外要求 data-safe-opener/aria-haspopup 这类**自定义属性**（通用系统根本没有该属性，
  // 会导致修改入口一律判不可点 —— 真实事故：菜单里「修改」按钮从未被探索）。
  // 修改的前置安全条件是「先选中一行」，由 triggerable 的 sample 要求保证。
  if (actionKind === 'create' || actionKind === 'detail' || actionKind === 'update') return true;
  return isSafeReadOnlyOpener(selector);
}

type ElementReadOnlySemantics = ExploredElement & {
  role?: string;
  ariaHasPopup?: string;
  safeReadOnlyOpener?: boolean;
};

export function findCurrentElement(
  elements: ExploredElement[],
  selector: string,
  text?: string,
): ElementReadOnlySemantics | undefined {
  const norm = (v: string): string => String(v ?? '').replace(/\s+/g, '').toLowerCase();
  const target = norm(text ?? '');
  // 文本是否与动作词相符（包含或相等皆算）；**空文本不算相符**
  const textMatches = (element: ExploredElement): boolean => {
    if (!target) return true;
    const t = norm(`${element.text ?? ''} ${element.label ?? ''}`);
    if (!t) return false;
    return t.includes(target) || target.includes(t);
  };
  // ⛔ 2026-11-15 真机取证修正：**动作文本是比 selector 更强的身份信号**。
  //   语义层的 stableSelector 对「无 id / 无 name」的元素只返回**标签名路径**（最多 4 段）
  //   ⇒ 同一层级里多个元素（行内「编辑」/「删除」/「更多操作」）**selector 完全相同**。
  //   若 selector 命中即返回，就会拿到**错误的兄弟节点**（真机：sample 命中了行内「删除」）
  //   ⇒ 安全门判定失败 ⇒ 入口永远点不开。
  //   正解：同 selector 的多个候选里，**优先取文本相符者**；
  //   ⚠ 但**不得**因文本不符就把该 selector 整体排除 —— 元素文本可能为空（图标按钮）
  //   ⇒ 那时仍要退回「第一个同 selector 节点」，否则会引入回归。
  const sameSelector = elements.filter((element) => element.selector === selector || element.ref === selector);
  // ① 同 selector 的候选里，**文本相符者**优先。
  //   ⚠️ 2026-11-15 真机取证修正（ruoyi 38 个 create/update 功能点全灭的直接原因）：
  //   旧实现 `?? sameSelector[0]` 在此处**提前返回** ⇒ 下面的「全页面文本回退」**永远走不到**。
  //   而探索阶段写进功能点档案的 actionSelector 指向的可能是**同类别里的另一个按钮**
  //   （真机：档案指 `div#toolbar>a.btn.btn-success:nth-of-type(1)`，
  //     真实「新增」按钮是 `btn-primary`）⇒ 拿到的是文本为空的错误节点
  //   ⇒ 安全门（OPEN_FORM_INTENT 需要动作文本）拒绝放行 ⇒ 「入口未触发」
  //   ⇒ 38 个 create/update 功能点结构性 needs_review。
  //   正解：**文本相符 → 全页面文本回退 → 都没有才退回第一个同 selector 节点**（保底，防回归）。
  const bySelector = sameSelector.find((element) => textMatches(element));
  if (bySelector) return bySelector as ElementReadOnlySemantics | undefined;
  // selector 失配（探索阶段生成的 selector 可能不可用）时，按功能点动作文本在当前页 DOM 中回退定位，
  // 保证「按路径点击」在真实按钮上执行而不是静默跳过。
  //
  // ⛔ 2026-11-15 真机取证修正（ruoyi 角色管理页，DOM_WALK 修复后仍 118 个功能点里 13 个采不到证据）：
  //   旧实现 `elements.find(...)` **取第一个**文本命中的候选。
  //   而语义层的候选里**祖先节点也含该动作文本**（真机实测：「新增」有 6 个候选，
  //   第一个是 `DIV#toolbar`，text='新增\n\t  '，selector='#toolbar'）——
  //   它是容器不是按钮 ⇒ 点它不会打开表单 ⇒ create 状态永远采不到 ⇒ 功能点 needs_review。
  //   正解（通用、零系统指纹）：候选里**优先取「文本精确相等且可交互」的元素**，
  //   其次「可交互」，最后才退回任意候选。
  //   判据只用**元素自身文本 + 交互性**（与具体系统无关）。
  if (text?.trim()) {
    if (!target) return undefined;
    const candidates = elements.filter((element) => {
      const t = norm(`${element.text ?? ''} ${element.label ?? ''}`);
      // ⚠ 空文本必须排除：`target.includes('')` 恒为真 ⇒ 会把页面上**所有空文本元素**
      //   变成候选（真机实测：「新增」有 5 个候选，其中 3 个 text 为空）。
      if (!t) return false;
      return t.includes(target) || target.includes(t);
    });
    if (candidates.length === 0) {
      // 全页面也没有文本相符者 ⇒ 退回「第一个同 selector 节点」保底（元素文本可能为空：图标按钮）。
      return sameSelector[0] as ElementReadOnlySemantics | undefined;
    }
    // ① 最高优先：**原始文本完全相等**，且**必须可交互**（容器节点不是动作控件）。
    //    ⛔ 不能用「去掉所有空白后相等」—— 容器节点的 textContent 常是
    //    「新增\n\t          」（按钮文本 + 换行缩进），去空白后与动作词同样相等，
    //    仍会误命中容器（真机实测：#toolbar 的 text='新增\n\t  '）。
    const exactRaw = candidates.find((element) => element.text === (text ?? '').trim() && element.interactive);
    if (exactRaw) return exactRaw as ElementReadOnlySemantics | undefined;
    // ② 次选：去空白后相等（覆盖控件文本带少量空白的情形）
    const exactNormalized = candidates.find((element) => element.interactive && norm(element.text ?? '') === target);
    if (exactNormalized) return exactNormalized as ElementReadOnlySemantics | undefined;
    // ③ 再次：任意可交互候选
    const anyInteractive = candidates.find((element) => element.interactive);
    if (anyInteractive) return anyInteractive as ElementReadOnlySemantics | undefined;
    // ④ **没有可交互候选** ⇒ 退回「任一文本相符候选」（保持既有行为：不让功能点直接失败）。
    //   ⚠️ 不能退回 `sameSelector[0]`：本场景的 selector 常常完全失配（探索期生成的选择器
    //   在当前页不存在）⇒ 退回 sameSelector 会得到 undefined ⇒ 功能点直接判「未定位到入口」。
    const anyCandidate = candidates[0];
    if (anyCandidate) return anyCandidate as ElementReadOnlySemantics | undefined;
    // ⑤ 全页面也没有文本相符者 ⇒ 退回「第一个同 selector 节点」保底（元素文本可能为空：图标按钮）。
    return sameSelector[0] as ElementReadOnlySemantics | undefined;
  }
  // 无动作文本可用（目标只有 selector）⇒ 退回「第一个同 selector 节点」保底。
  return sameSelector[0] as ElementReadOnlySemantics | undefined;
}

/** 基础安全（任何点击的前置条件）：可见可交互、非表单控件、无**提交类**写操作语义。
 *  注意与 DANGEROUS_CLICK 的差异：新增/详情/修改等「只读打开器」不是写操作 —— 打开表单不等于提交，
 *  真正的写入由引擎层写请求拦截 + 写入守卫兜底；故这里只拦硬写词（提交/保存/删除/导入/导出/审核…）。
 *  「修改|编辑」必须放行：它们与「新增」同性质（只打开编辑表单），拦掉会导致修改表单字段永远采不到。 */
function isBasicSafeNode(element: ElementReadOnlySemantics | undefined): boolean {
  if (!element) return false;
  const text = `${element.text ?? ''} ${element.label ?? ''}`.trim();
  if (/提交|保存|删除|移除|导入|导出|发布|上架|下架|审核|清空|重置|登录|退出|send|submit|save|delete|remove|import|export|publish|reset|logout/i.test(text)) return false;
  if (element.isFormControl || element.disabled) return false;
  return element.interactive === true;
}

function isSafeCurrentNode(element: ElementReadOnlySemantics | undefined, purpose: 'action' | 'sample' | 'container'): boolean {
  if (!element || !element.interactive || element.isFormControl || element.disabled || element.checked !== undefined || element.role === 'switch') return false;
  const tag = element.tag.toLowerCase();
  const type = (element.inputType ?? '').toLowerCase();
  const text = `${element.text ?? ''} ${element.label ?? ''}`.trim();
  if (!text || ['input', 'select', 'textarea', 'option'].includes(tag) || ['checkbox', 'radio', 'file', 'submit'].includes(type)) return false;
  const identity = `${element.selector} ${element.ref} ${text}`;
  // “新增/修改”可能是只读弹窗 opener；提交、保存、删除及传输/审批始终不可点。
  const hardDangerous = /提交|保存|删除|移除|导入|导出|发布|审核|approve|reject|submit|save|delete|remove|import|export|publish/i;
  if (hardDangerous.test(identity) || UNSAFE_CLICK.test(identity)) return false;
  if (purpose === 'container') return element.containers?.some((container) => (container.kind === 'tab' || container.kind === 'collapse') && container.selector === element.selector) === true;
  if (purpose === 'sample') return SAFE_SAMPLE.test(identity);
  // 打开只读界面的语义按钮（新增/添加/创建/新建/修改/编辑/详情/查看/打开/录入）：
  // 不含提交/保存/删除/导入/导出/审核等硬危险词即可作为安全打开入口。
  return (tag === 'a' && !!element.href && isSafeNavigationUrl(element.href))
    || element.role === 'link'
    || element.ariaHasPopup === 'dialog'
    || element.safeReadOnlyOpener === true
    || (OPEN_FORM_INTENT.test(text) && !hardDangerous.test(identity));
}

export interface FeatureEvidenceBudget {
  maxStates: number;
  maxSemanticNodes: number;
  maxVirtualScrollSteps: number;
  timeoutMs: number;
}

export const DEFAULT_FEATURE_EVIDENCE_BUDGET: FeatureEvidenceBudget = {
  maxStates: 50,
  maxSemanticNodes: 5000,
  maxVirtualScrollSteps: 100,
  timeoutMs: 60_000,
};

export interface FeatureEvidenceOptions {
  /** 测试点标识（base_NN） */
  featureId: string;
  systemId?: string;
  featureRevision?: string;
  /** 名称兜底已点击进入目标动作页时的初始状态 */
  initialState?: FeatureEvidence['states'][number];
  /** 动作身份（探索阶段透传；缺省 other） */
  actionKind?: ActionKind;
  /** 真实页面 URL（导航进入） */
  url?: string;
  /** SPA 点击定位符（click: 之后的 selector），仅用于打开页面 */
  clickSelector?: string;
  /**
   * 本次点击是否为「页面进入」型菜单点击（只读导航）。
   * 菜单项语义各异（有的是纯导航链接、有的是展开父菜单），不能按「动作 opener」白名单判定；
   * 置 true 后放行 opener 语义校验，但**仍保留节点级安全校验**（命中提交/保存/删除等写操作词一律不点）。
   */
  entryClick?: boolean;
  /** 系统入口 URL（entryClick 模式下重放菜单点击前先回到这里）；缺省时不重放 */
  entryUrl?: string;
  /** 功能点自身的安全状态入口（在 base 页面采集后才使用） */
  actionSelector?: string;
  /** 原始入口文本，仅作为证据记录，不参与点击判断 */
  actionText?: string;
  /** 来源页 URL（用于证据记录） */
  pageUrl?: string;
  /** 当前功能点的稳定页面入口，用于证据身份校验 */
  pageEntry?: string;
  /** 单功能点探索超时（ms） */
  timeoutMs?: number;
  /** 采集预算，默认使用 DEFAULT_FEATURE_EVIDENCE_BUDGET */
  budget?: Partial<FeatureEvidenceBudget>;
  /**
   * 本功能点**目标页**的真实落地 URL（探索阶段记录）。
   * 只在 `verifyEntryLanding` 为真时用于判断「点击进入后是否真的到了目标页」。
   */
  targetPageUrl?: string;
  /**
   * 是否校验「首次进入」的落地真值。仅在 `entry_only` + 跨路径进入时启用。
   * ⛔ 只影响「要不要把当前页内容写成本功能点证据」，**绝不触发按地址跳转**。
   */
  verifyEntryLanding?: boolean;
}

export interface FeatureEvidenceResult {
  evidence: FeatureEvidence;
  /** 原始抽取元素（保持完整，供 stage-case 旧路径消费；T6 迁移到 evidence 后可弃） */
  raw: ExploredElement[];
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return Promise.race([
    p,
    new Promise<T>((_, reject) => setTimeout(() => reject(new Error(`timeout after ${ms}ms`)), ms)),
  ]);
}

/** 从 fields/tables 派生确定性覆盖键（T6 动作矩阵将消费 coverageKeys 做质量门） */
/**
 * R82（2026-11-24）：覆盖键里的实体名可读性 —— 只拦**明确形态异常**的名字。
 *
 * 真机取证（batch_993bfbf9 导出件 / 真库 featureEvidence）：
 *   `list.column.2026-11-18 23:16:05`、`list.column.汉阴县智融大数据集团有限公司`
 *   （数据行被当表头）、`list.query.field.今日 昨日 明日 本周…`（快捷选项容器文本）、
 *   `query.field.span > ul > li > input`（CSS 选择器 / DOM 标识符）、
 *   `query.field.请选择时间,格式：yyyy-MM-dd HH:mm:ss`（占位提示语）
 *   ⇒ 这些不是字段名/列名，却被写进用例 operation / expected，用户截图「生成内容与实际不符」。
 *
 * ⛔ 只用**形态结构事实**（长度 / 换行 / 日期 / 纯数字 / CSS 与 DOM 标识符），
 *    零系统名、零框架类名、零中文词表（HARD RULE #0）。
 * ⛔ **不做中文短语白名单/黑名单**：「汉阴县智融大数据集团有限公司」这类中文数据值
 *    与真列名形态完全相同，字面判据必然误杀真列名（第五次「修过头」教训：
 *    判据一旦可能误杀真证据，先撤掉，宁可留噪声）。它的根治点在 DOM 表头识别，
 *    由 `playwright-engine.ts` 的 `<th>` 结构判据承担，不在本层硬删。
 * ⚠ 本函数只作用于**覆盖键派生**，不删 `featureEvidence.fields/tables`，
 *    因此不会把 `generated` 掉成 `evidence_missing`（证据门同源纪律）。
 */
export function readableCoverageEntity(raw: string): string {
  const name = String(raw ?? '').replace(/\s+/g, ' ').trim();
  if (!name || name.length > 24) return '';
  // 数据值形态：日期/时间、纯数字或金额
  if (/^\d{4}[-/.]\d{1,2}[-/.]\d{1,2}/u.test(name)) return '';
  if (/^\d+(?:[.,:]\d+)*$/.test(name)) return '';
  // DOM / CSS 选择器形态（如 `span > ul > li > input`、`div[data-x]`）。
  // ⛔ 只认 `>` `[` `]` 这类**结构性**字符，绝不拦 `()`：真实列名常见「金额(元)」「数量(件)」，
  //    把括号当脏字符会误杀真列名（第五次「修过头」教训）。
  // ⛔ 也不做英文词表黑名单：真实字段名可能就叫 input / option。
  if (/[>\[\]]/.test(name)) return '';
  return name;
}

function deriveCoverageKeys(
  fields: FieldSemantic[],
  tables: TableSemantic[],
  actionKind: ActionKind,
  states: FeatureEvidence['states'],
  actionEntries: FeatureEvidence['actionEntries'],
  capabilities: PageCapabilities,
): string[] {
  const keys = new Set<string>();
  if (actionKind === 'list') {
    for (const table of tables) {
      keys.add('list.display');
      if (table.columns.length) keys.add('list.headers');
      if (table.hasPagination) keys.add('list.pagination');
      if (table.hasSorting || table.sortableColumns?.length) keys.add('list.sort');
      for (const column of table.columns) {
        const name = readableCoverageEntity(column);
        if (name) keys.add(`list.column.${name}`);
      }
      for (const column of table.sortableColumns ?? []) {
        const name = readableCoverageEntity(column);
        if (name) keys.add(`list.sort.${name}`);
      }
    }
    // ⚠ 2026-11-11 批3（T3-01）：列表页**同时**具备筛选能力时，筛选维度不得丢失。
    //   旧实现把页面按「有表格 ⇒ list」互斥分类 ⇒ 筛选表单被整个吞掉
    //   （用户诉求③：列表中应该包含查询）。
    //   现按**能力集**表达：表格 ⇒ list.* 键；页面级筛选表单 ⇒ list.query.field.* 键
    //   （族键 list.query，由 stage-case 归一为「列表组并入的查询能力」族）。
    if (capabilities.hasList && capabilities.hasQuery) {
      for (const raw of capabilities.filterFields) {
        const name = readableCoverageEntity(raw);
        if (name) keys.add(`list.query.field.${name}`);
      }
    }
  }
  if (actionKind === 'query' || actionKind === 'reset') {
    for (const field of fields) {
      // ⚠ 无可读字段名（标签缺失且 DOM ref 是合成 token）⇒ 不派生覆盖键，
      //   避免产出 query.field.fi3 这类把 token 写进用例的键。
      const name = readableFieldName(field);
      if (!name) continue;
      keys.add(`query.field.${name}`);
    }
  }
  if ((actionKind === 'create' || actionKind === 'update') && states.includes(actionKind)) {
    keys.add(`${actionKind}.ready`);
    for (const field of fields) {
      const name = readableFieldName(field);
      if (field.required) { keys.add(`${actionKind}.required`); if (name) keys.add(`${actionKind}.required.${name}`); }
      if (field.pattern) { keys.add(`${actionKind}.format`); if (name) keys.add(`${actionKind}.pattern.${name}`); }
      if (field.minLength !== undefined || field.maxLength !== undefined) { keys.add(`${actionKind}.length`); if (name) keys.add(`${actionKind}.length.${name}`); }
      if (field.minimum !== undefined || field.maximum !== undefined) { keys.add(`${actionKind}.range`); if (name) keys.add(`${actionKind}.range.${name}`); }
      if (field.options?.length) { keys.add(`${actionKind}.enum`); if (name) keys.add(`${actionKind}.enum.${name}`); }
      if (actionKind === 'update' && field.readonly) { keys.add('update.readonly'); if (name) keys.add(`update.readonly.${name}`); }
    }
  }
  for (const entry of actionEntries) {
    if (!entry.observed) continue;
    if (entry.actionKind === 'delete') keys.add('delete.entry');
    if (entry.actionKind === 'batch_delete') keys.add('batch_delete.entry');
    if (entry.actionKind === 'import') keys.add('import.entry');
    if (entry.actionKind === 'export') keys.add('export.entry');
  }
  return [...keys];
}

function snapshotFingerprint(elements: ExploredElement[]): string {
  return elements
    .map((element) => `${element.selector}|${element.text ?? ''}|${element.label ?? ''}|${element.containers?.map((container) => `${container.kind}:${container.expanded}`).join(',') ?? ''}`)
    .sort()
    .join('\n');
}

function addUncovered(uncovered: UncoveredItem[], item: UncoveredItem): void {
  if (!uncovered.some((existing) => existing.kind === item.kind && existing.reason === item.reason)) uncovered.push(item);
}

async function currentUrl(engine: McpEngine): Promise<string | undefined> {
  try {
    return (await engine.getCurrentUrl()) || undefined;
  } catch {
    return undefined;
  }
}

/** 登录页 URL 判定（token 级匹配，避免误伤含 auth 的业务路径） */
function isLoginPageUrl(u: string): boolean {
  try {
    const url = new URL(u);
    const segs = ((url.pathname || '') + '#' + (url.hash || '')).split(/[/#?&._-]+/);
    return segs.some((seg) => ['login', 'signin', 'sso', 'logon'].includes(seg.toLowerCase()));
  } catch {
    return false;
  }
}

/** 同文档判定：同 origin+pathname+search（仅 hash 可能不同）。SPA hash 路由切换不重载、会话安全。 */
function sameDocUrl(a: string, b: string): boolean {
  try {
    const ua = new URL(a);
    const ub = new URL(b);
    return ua.origin === ub.origin && ua.pathname === ub.pathname && ua.search === ub.search;
  } catch {
    return false;
  }
}

/**
 * 浏览器实例不可用时，把范围内所有功能点**如实标注**为需人工复核。
 *
 * 原则（沿用「证据缺失就诚实标注，不得模板补齐」的既有铁律）：
 * 浏览器没起来 ⇒ 采不到任何真实证据 ⇒ 全部 needs_review + 明确原因，
 * **绝不**伪造证据、也**绝不**让调用方无限等待。
 */
function markAllNeedsReview(
  ids: Iterable<string>,
  profilesById: Map<string, FeatureProfile | undefined>,
  evidence: Record<string, FeatureEvidence>,
  reason: string,
): void {
  for (const id of ids) {
    const profile = profilesById.get(id);
    evidence[id] = needsReviewEvidence(
      { featureId: id, actionKind: profile?.actionKind },
      reason,
    ).evidence;
  }
}

/**
 * 「浏览器实例不可用」判据（通用语义，零系统指纹）。
 *
 * 真实事故（2026-10-28 ruoyi/OA 真机取证）：侧车浏览器的持久 profile 被另一个
 * chrome 进程占锁 ⇒ 每次导航都报
 *   `Browser is already in use for <profile>, use --isolated to run multiple instances`
 * 而旧实现只把导航失败记一条 warn 就继续下一个功能点 ⇒
 * **24 个功能点 × 多次导航 × 每次 ~15s ≈ 14 分钟**，前端一直显示「生成中」，
 * 且最终 0 元素（浏览器根本没起来，采不到任何东西）。
 *
 * 正解：这类错误**重试无意义**（浏览器实例层面不可用，不是页面问题），
 * 必须**立即熔断**并如实记录原因。
 *
 * 判据用**错误语义**（浏览器实例/进程/profile 层面的不可用），
 * 不匹配任何系统名、框架 class 名或具体库名。
 */
function isBrowserUnavailableError(err: unknown): boolean {
  const msg = String(err instanceof Error ? err.message : err ?? '');
  if (!msg) return false;
  return /browser is already in use|use --isolated|target (?:page|closed)|browser has been closed|browser (?:instance|context) (?:is )?closed|connection closed|session closed|websocket (?:closed|error)|browser (?:dis)?connected|no active browser|context (?:was )?closed/i.test(msg);
}

function isExpectedPostClickUrl(before: string | undefined, after: string, allowSafePathChange = false): boolean {
  if (!isSafeNavigationUrl(after)) return false;
  if (!before) return true;
  try {
    const previous = new URL(before);
    const next = new URL(after);
    return previous.origin === next.origin && (allowSafePathChange || previous.pathname === next.pathname);
  } catch {
    return before === after;
  }
}

/**
 * 页面状态指纹（**走引擎既有通道** `extractPageElements`，不使用 evaluate）。
 * 原因（真实事故）：evaluate 在 direct 引擎下运行于只读沙箱副本，与真实页 DOM 不同步 ——
 * 在沙箱里判「基页是否恢复」永远失真（实测按钮数 6→3 漂移）。
 * 指纹 = 可见可交互元素文本集合 + 表单控件数 + 表格数，跨系统成立、无框架指纹。
 */
async function _pageFingerprint(engine: McpEngine): Promise<string> {
  try {
    const elements = await engine.extractPageElements();
    const texts = elements
      .map((el) => `${el.tag}:${String(el.label ?? el.text ?? '').replace(/\s+/g, ' ').trim().slice(0, 24)}`)
      .filter((t) => !/^[a-z]+:$/.test(t))
      .sort()
      .join('|');
    const fields = elements.filter((el) => el.isFormControl).length;
    const tables = elements.filter((el) => el.tableInfo).length;
    return `${fields}#${tables}#${texts}`;
  } catch {
    return '';
  }
}


/**
 * 判断节点在**当前页面**是否仍可见（只读采集一次）。
 * 用于点击失败归因：节点刚刚可点、现在不可见 ⇒ 页面已切换（离开当前功能页），
 * 与具体系统无关（通用判据）。采集失败时保守返回 true（不误判为离开）。
 */
async function isNodeStillVisible(engine: McpEngine, node: { selector?: string; ref?: string }): Promise<boolean> {
  try {
    const elements = await engine.extractPageElements();
    const key = (node.selector ?? node.ref ?? '').trim();
    if (!key) return true;
    return elements.some((el) => (el.selector ?? el.ref ?? '') === key || (el.ref ?? '') === (node.ref ?? ''));
  } catch {
    return true;
  }
}

/**
 * 导航/结构标签集合（HTML 语义，非系统指纹）：这些标签承载「跳转到别处」或数据结构，
 * 不是页面内动作控件 —— 全按钮遍历必须跳过，否则点了就离开当前功能页。
 */
const NAVIGATION_TAGS = new Set([
  'link', 'nav', 'li', 'ul', 'ol', 'dl', 'dd', 'dt', 'menu',
  'table', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td', 'caption',
]);

/**
 * 是否属于「数据值型元素」—— 其可见文本是**纯数字**（通用形态判据，非系统指纹）。
 *
 * 真实事故（2026-11-09 真机）：OA 列表页的**序号列单元格**被语义层标为可交互，
 * 于是被当成「功能按钮」采集 ⇒ `actionEntries` 里出现 `text: '50'` / `text: '3'`
 * 这类**行号数字** ⇒ 证据里既没有「查询」等真实按钮文本，
 * 又让下游 AI 安全门失去锚点来源（AI 写【查询】被误判为「发明控件」）。
 *
 * 判据依据（与具体系统无关）：
 *   **动作控件的文本是「动作词」，数据单元格的文本是「数据值」**；
 *   纯数字（可含千分位/小数/百分号）只可能是数据值 —— 序号、ID、数量、金额。
 *   ⇒ 纯数字文本的元素不是动作入口，不参与按钮遍历。
 *
 * ⚠ 只看**文本形态**，不引用任何系统名/类名/文案清单（HARD RULE #0）。
 */
function isDataValueElement(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  // 允许 50 / 1,234 / 3.5 / 12% / 1,234.56 —— 都是数据值形态
  return /^[\d,.\s%+-]*\d[\d,.\s%+-]*$/.test(trimmed);
}

/**
 * 是否属于「会离开当前功能页的导航元素」（通用判据，HTML 规范层面，非系统指纹）。
 *
 * 关键点：**不能只看标签**。大量后台把动作按钮写成
 * `<a class="btn" href="javascript:;" onclick="add()">新增</a>` ——
 * 按标签一刀切会把动作按钮全灭（真实事故：某系统工具栏的「新增/修改/删除/导入/导出」
 * 全是 a 标签 → 候选为 0 → 遍历只跑菜单两次、证据只剩 base）。
 * 真正决定「是否导航」的是 **href 是否指向真实地址**：
 *   - 有真实地址（http(s)/相对路径）→ 导航，排除
 *   - 空 / javascript: / mailto: / tel: / about: / # → 命令式动作控件，保留
 * 标签本身只排除纯结构元素（li/ul/nav/table 系等，它们从不承载动作）。
 */
function isNavigationElement(element: ExploredElement): boolean {
  if (element.tag === 'a') {
    const href = String(element.href ?? '').trim();
    if (!href || href === '#' || /^(javascript|mailto|tel|about|data):/i.test(href)) return false;
    return true;
  }
  return NAVIGATION_TAGS.has(element.tag);
}

/**
 * 页面身份（通用判据，无框架指纹）：当前功能页的**可读语义特征** —— 表格列标题集合 +
 * 表单字段标签集合。身份变了就说明「不在同一个功能页」了。
 * 用途：点击后判断这是「页面内动作」（特征仍在/增加）还是「切换到另一个页面」
 * （特征被换掉）。侧栏菜单 `<li>` 常被语义层标为可交互、点击后整页内容被换掉 ——
 * 只靠 URL 判定在 iframe/SPA 形态下会失效（真实事故：点了侧栏「首页」导致后续按钮
 * 全部点不到，states 只剩 base）。
 */
function pageIdentity(elements: readonly ExploredElement[]): string {
  const cols: string[] = [];
  const labels: string[] = [];
  for (const el of elements) {
    for (const c of el.tableInfo?.columns ?? []) { const t = String(c).replace(/\s+/g, '').trim(); if (t) cols.push(t); }
    if (el.isFormControl) {
      const l = String(el.label ?? el.text ?? '').replace(/\s+/g, ' ').trim();
      if (l && l.length <= 24 && !isLeakedToken(l)) labels.push(l);
    }
  }
  return [...new Set(cols)].sort().join(',') + '||' + [...new Set(labels)].sort().join(',');
}

/**
 * 身份关系判定：**新增了大量原页没有的特征 ⇒ 同页叠加层（弹窗/抽屉/Tab）；原页特征
 * 整体消失且没有新特征 ⇒ 换到了另一个页面**。
 *
 * 为什么不能只看「原特征是否还在」：弹窗打开后会覆盖内容区，表格列往往随之采不到
 * （实测：列表页 8 列 → 弹窗打开后 0 列，但换来 10 个表单字段）。只按「原特征还在吗」
 * 判断会把弹窗误判成换页 → create/detail 状态全被丢弃（真实事故：点新增 performed、
 * 采到 11 个字段，证据里却只有 base）。
 */
function isSamePageIdentity(before: string, after: string): boolean {
  if (!before || !after) return true;               // 特征不足时不误判
  const [colsA, labelsA] = before.split('||');
  const [colsB, labelsB] = after.split('||');
  const colsAArr = String(colsA).split(',').filter(Boolean);
  const labelsAArr = String(labelsA).split(',').filter(Boolean);
  const colsBArr = String(colsB).split(',').filter(Boolean);
  const labelsBArr = String(labelsB).split(',').filter(Boolean);
  const colsBSet = new Set(colsBArr);
  const labelsBSet = new Set(labelsBArr);
  if (colsAArr.length === 0 && labelsAArr.length === 0) return true;
  // ① 叠加层：出现了多项原页没有的新特征
  const newLabels = labelsBArr.filter((l) => !labelsAArr.includes(l)).length;
  const newCols = colsBArr.filter((c) => !colsAArr.includes(c)).length;
  if (newLabels >= 3 || newCols >= 3) return true;
  // ② 换页：原特征整体消失，且没有新增特征
  const keptCols = colsAArr.filter((c) => colsBSet.has(c)).length;
  const keptLabels = labelsAArr.filter((l) => labelsBSet.has(l)).length;
  if (colsAArr.length >= 2 && keptCols === 0 && labelsAArr.length >= 2 && keptLabels === 0) return false;
  return true;
}

/**
 * 关闭语义词表（**通用动作语义，非系统指纹**）：表达「关闭当前浮层」这一动作的
 * 中/英/简/繁写法与符号形式。注意判据同时取「可见文本 / aria-label / placeholder /
 * title」，因此图标化按钮（无可见文本但带 aria-label）也能命中，不依赖任何框架类名。
 * 覆盖面不足时由 Escape 键通道与重放菜单通道兜底，三条通道互不依赖。
 */
const OVERLAY_CLOSE_TEXT =
  /^(取消|關閉|关闭|關閉|×|✕|✖|╳|⨯|close|dismiss|cancel|hide|×)$/i;

/** 浮层关闭控件定位（通用判据：关闭动作语义 + 多来源可访问名，不依赖弹层类名） */
function findOverlayCloseControl(elements: readonly ExploredElement[]): ExploredElement | undefined {
  return elements.find((el) => {
    if (!el.interactive || el.isFormControl) return false;
    // 可见文本与可访问名都作为来源：图标化关闭钮常常只有 aria-label/title
    const candidates = [el.text, el.label, (el as { placeholder?: string }).placeholder, (el as { ariaLabel?: string }).ariaLabel];
    for (const raw of candidates) {
      const text = String(raw ?? '').replace(/\s+/g, '').trim();
      if (text.length > 0 && text.length <= 12 && OVERLAY_CLOSE_TEXT.test(text)) return true;
    }
    return false;
  });
}

/**
 * 关闭浮层：基于**已采集元素**定位关闭控件并真实点击（**零额外元素采集**）。
 * 为什么不自行采集：采集有预算与调用序列语义；触发 reset 时该次快照的元素已在手（lastSnapshotElements），
 * 直接复用。另：evaluate 不可用于此处 —— direct 引擎下 evaluate 跑在只读沙箱副本，与真实页不同步
 * （真实事故：按钮数 6→3 漂移 → 误判基页未恢复）。
 */
/**
 * 向**所有可见同源 iframe 文档**派发 Escape 键盘事件（跨 frame 浮层清理，通道②）。
 *
 * 背景（2026-10-27 ruoyi 真机事故）：后台形态常见「主框架 + 功能页 iframe」，
 * 弹层开在 iframe 内部 ⇒ 主文档的 Esc 到不了 ⇒ 遮罩残留 ⇒ 后续点击全被拦截。
 *
 * ⛔ 通用性：只依赖「可见同源 iframe」这一 DOM 结构事实，
 *    **不出现任何框架类名 / 系统特征**（AGENTS.md HARD RULE #0）。
 */
async function dispatchEscapeInFrames(engine: McpEngine): Promise<boolean> {
  if (typeof engine.evaluate !== 'function') return false;
  try {
    const hit = await engine.evaluate((): number => {
      const g = globalThis as any;
      let doc: any = g.document;
      try {
        const topDoc = g.top && g.top.document;
        if (topDoc) doc = topDoc;
      } catch { /* 跨源：保持当前文档 */ }
      if (!doc) return 0;
      let count = 0;
      const fire = (d: any): void => {
        try {
          const ev = new d.defaultView.KeyboardEvent('keydown', {
            key: 'Escape', code: 'Escape', keyCode: 27, which: 27, bubbles: true, cancelable: true,
          });
          d.dispatchEvent(ev);
          count += 1;
        } catch { /* ignore */ }
      };
      for (const f of Array.from(doc.querySelectorAll('iframe')) as any[]) {
        const r = f.getBoundingClientRect ? f.getBoundingClientRect() : null;
        if (!r || r.width === 0 || r.height === 0) continue;
        let idoc: any = null;
        try { idoc = f.contentDocument; } catch { continue; }
        if (idoc && idoc.body) fire(idoc);
      }
      return count;
    });
    return typeof hit === 'number' && hit > 0;
  } catch {
    return false;
  }
}

/**
 * 点击可见的**模态遮罩层**（浮层清理通道④）。
 *
 * 遮罩的通用结构特征（几何判据，不依赖任何框架类名）：
 *   - 覆盖视口大面积（宽 ≥ 视口 80%、高 ≥ 视口 60%）；
 *   - position 为 fixed / absolute（跟随视口，不随内容滚动）；
 *   - 背景非 transparent（确为遮罩而非普通容器）。
 * 多数模态框「点遮罩即关闭」。
 */
async function clickOverlayShade(engine: McpEngine): Promise<boolean> {
  if (typeof engine.evaluate !== 'function') return false;
  try {
    const hit = await engine.evaluate((): number => {
      const g = globalThis as any;
      // 同源时优先顶层文档：模态遮罩常在主文档，而 evaluate 可能落在功能页 iframe 内。
      let doc: any = g.document;
      try {
        const topDoc = g.top && g.top.document;
        if (topDoc) doc = topDoc;
      } catch { /* 跨源：保持当前文档 */ }
      if (!doc) return 0;
      const vw = (g.top && g.top.innerWidth) || g.innerWidth || 0;
      const vh = (g.top && g.top.innerHeight) || g.innerHeight || 0;
      if (!vw || !vh) return 0;
      const tryClickIn = (d: any): number => {
        const win = d.defaultView;
        if (!win) return 0;
        let n = 0;
        // ⛔ 性能（2026-10-27 真机回归）：模态遮罩是挂在 **body 下的独立层**
        //   （通用结构事实，不依赖任何框架类名）⇒ 只扫 body 的直接子级即可。
        //   初版遍历全部后代并逐个 getBoundingClientRect（强制重排）
        //   ⇒ 后台页面数千元素 ⇒ evaluate 超时 ⇒ MCP 侧车异常 ⇒ 后续全灭。
        const els = Array.from(d.body ? d.body.children : []) as any[];
        for (const el of els) {
          const r = el.getBoundingClientRect ? el.getBoundingClientRect() : null;
          if (!r || r.width < vw * 0.8 || r.height < vh * 0.6) continue;
          const st = win.getComputedStyle ? win.getComputedStyle(el) : null;
          if (!st) continue;
          if (st.position !== 'fixed' && st.position !== 'absolute') continue;
          const bg = st.backgroundColor || '';
          if (!bg || bg === 'transparent' || /^rgba\(\s*0\s*,\s*0\s*,\s*0\s*,\s*0\s*\)$/.test(bg)) continue;
          if (st.pointerEvents === 'none') continue;
          // 点**所有**候选（不只第一个）：可能同时存在多层遮罩/包裹层，
          // 只点第一个会留下仍在拦截的那一层（真实事故：点掉外层，内层仍拦）。
          try { el.click(); n += 1; } catch { /* ignore */ }
        }
        return n;
      };
      let hit = 0;
      hit += tryClickIn(doc);
      // 主文档与各 iframe 内的遮罩**都要清**（同一弹层可能同时挂两层，或前一次遗留 iframe 内的）
      for (const f of Array.from(doc.querySelectorAll('iframe')) as any[]) {
        const r = f.getBoundingClientRect ? f.getBoundingClientRect() : null;
        if (!r || r.width === 0 || r.height === 0) continue;
        let idoc: any = null;
        try { idoc = f.contentDocument; } catch { continue; }
        if (idoc && idoc.body) hit += tryClickIn(idoc);
      }
      return hit;
    });
    return typeof hit === 'number' && hit > 0;
  } catch {
    return false;
  }
}

/**
 * 清理页面上的浮层（遮罩 + 对话框），返回是否尝试过清理。
 *
 * 三条通用通道（均不依赖任何框架类名 / 系统特征）：
 *   ① 语义关闭控件（由调用方按快照找）；
 *   ② **跨 frame** 派发 Escape（后台常见「主框架 + 功能页 iframe」，弹层开在 iframe 内，
 *      主文档的 Esc 到不了 ⇒ 遮罩残留 ⇒ 后续点击全被拦截）；
 *   ③ 点击**可见遮罩层**（几何判据：覆盖视口大面积 + fixed/absolute + 非透明背景）。
 */
async function clearOverlays(engine: McpEngine): Promise<boolean> {
  // ⛔ 2026-10-27 ruoyi 真机取证：两条通道**都必须执行**，不能「Escape 成功就跳过遮罩」。
  //   layui 弹层（遮罩 + iframe 内的内容弹层）**不响应 Esc** —— Escape 派发成功
  //   只说明事件已投递，不代表浮层关闭 ⇒ 若此时 return，重试仍会被同一遮罩拦。
  //   反之亦然：有的系统只响应 Esc、点遮罩无效。两条都是幂等无害操作，全做最稳。
  let acted = false;
  // ② 跨 frame Escape
  if (await dispatchEscapeInFrames(engine)) {
    await engine.waitForTimeout(600);
    acted = true;
  }
  // ③ 点遮罩（几何判据，与框架无关）
  if (await clickOverlayShade(engine)) {
    await engine.waitForTimeout(600);
    acted = true;
  }
  return acted;
}

async function closeOverlayFromSnapshot(
  engine: McpEngine,
  elements: readonly ExploredElement[],
): Promise<boolean> {
  const clickFn = engine.runReadOnlyClick?.bind(engine);
  if (!clickFn) return false;
  // 通道①（常规路径，零额外采集）：按「关闭动作语义」定位控件并真实点击。
  // 语义词表覆盖中/英/简/繁 + 符号，且同时取可见文本与 aria-label/placeholder，
  // 因此图标化关闭钮也能命中，不需要依赖任何框架类名。
  const target = findOverlayCloseControl(elements);
  if (!target) {
    // 通道②（兜底之一）：**跨 frame** 派发 Escape。
    //
    // ⛔ 2026-10-27 真机修复：旧实现只对**主文档**按 Escape。后台形态常见
    //   「主框架 + 功能页 iframe」，弹层（遮罩 + 对话框）开在 **iframe 内部** ⇒
    //   主文档的 Esc 根本到不了 iframe ⇒ 遮罩残留 ⇒ 后续所有点击都被
    //   「遮罩 intercepts pointer events」拦截 ⇒ 一次成功后全盘皆灭。
    //   真实事故：ruoyi 用户管理页第一个功能点采到字段与列名，其余 12 个全灭。
    //   判据通用：向**所有可见同源 iframe 文档**派发 Escape 键盘事件，
    //   不依赖任何框架类名或系统特征。
    if (await dispatchEscapeInFrames(engine)) {
      await engine.waitForTimeout(700);
      return true;
    }
    // 通道③（兜底之二）：找不到语义控件时按 Escape（主文档）。
    // 按下即认为「已尝试关闭」，**不做验证性采集**（采集有预算与调用序列语义，且此处验证
    // 不影响正确性）：Esc 本身无副作用；若该系统没绑定 Esc，浮层会继续遮挡后续点击，
    // 由 clickAndCheck 的「目标节点不可见」归因触发基页恢复自愈。
    try {
      await engine.runStep({ kind: 'press', selector: 'body', key: 'Escape' });
      await engine.waitForTimeout(700);
      return true;
    } catch {
      /* 继续尝试遮罩关闭 */
    }
    // 通道④（兜底之三）：**点击可见遮罩层**。
    // 模态遮罩是「覆盖视口大面积的半透明固定层」—— 这是所有模态框的通用结构特征，
    // 用几何判据识别（宽 ≥ 视口 80% / 高 ≥ 视口 60% / position fixed / 非透明背景），
    // **不依赖任何框架类名**。多数模态框点遮罩即关闭。
    if (await clickOverlayShade(engine)) {
      await engine.waitForTimeout(700);
      return true;
    }
    return false;
  }
  const label = String(target.label ?? target.text ?? '').replace(/\s+/g, ' ').trim();
  const candidates = [target.selector, target.ref].filter((v): v is string => !!v);
  // 语义节点导出的 selector 常是结构路径（如 body > div > div > button），可能匹配多个节点
  // 而被引擎拒绝（实测「要求 selector 精确匹配一个当前 DOM 节点」）→ 用「标签+可见文本」
  // 精确定位重试（与 clickAndCheck 的重试策略同源，通用判据非系统指纹）。
  if (label) {
    const escaped = label.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    // `:visible` 只匹配可见元素 —— 多个弹层同时存在于 DOM 时（多数只打开其一），
    // 无 :visible 的文本定位会匹配到隐藏副本 → 引擎按「非唯一」拒绝（实测）。
    candidates.push(`${target.tag}:has-text("${escaped}"):visible`);
    if (target.tag !== 'button') candidates.push(`button:has-text("${escaped}"):visible`);
  }
  for (const selector of candidates) {
    try {
      const result = await withTimeout(clickFn(selector, 'action') as Promise<ReadOnlyClickResult>, 8000);
      if (result.status === 'performed') {
        await engine.waitForTimeout(900);
        return true;
      }
    } catch {
      /* 试下一个候选 */
    }
  }
  return false;
}

async function restoreBase(engine: McpEngine, baseUrl: string | undefined, forceReload = false): Promise<void> {
  if (!baseUrl || !isSafeNavigationUrl(baseUrl)) return;
  const cur = await currentUrl(engine);
  if (!forceReload && cur && sameDocUrl(baseUrl, cur)) {
    // 同文档（SPA hash 路由）：仅切换 hash，避免整页 reload（首页无限刷新根因之一）
    try {
      const target = new URL(baseUrl);
      const current = new URL(cur);
      if (current.hash !== target.hash && typeof engine.evaluate === 'function') {
        await engine.evaluate('(hash: string) => { try { window.location.hash = hash; } catch {} }', target.hash);
        await engine.waitForTimeout(300);
      }
      return;
    } catch {
      /* 回退到 navigate */
    }
  }
  await engine.navigate(baseUrl);
}

async function restoreAndVerifyBase(engine: McpEngine, baseUrl: string | undefined, uncovered: UncoveredItem[]): Promise<void> {
  await restoreBase(engine, baseUrl);
  if (!baseUrl) return;
  const restored = await currentUrl(engine);
  if (!restored || !isExpectedPostClickUrl(baseUrl, restored)) {
    addUncovered(uncovered, { kind: 'write_required_state', reason: '只读状态采集后未能验证恢复到 base URL' });
  }
}

/**
 * **已离开基页时强制按地址撤回**基页（安全回收动作）。
 *
 * ⛔ 2026-11-15 安全修复（真机取证）：安全点击后若落到**危险/非预期 URL**
 *   （如删除页 / 跨源地址），旧实现只调 `resetToBase()` —— 而它只在
 *   「能关掉浮层」或「能重放菜单路径」时才恢复基页；两者皆不可时
 *   **按设计不按地址恢复**（保持「只点不跳」红线）⇒ **页面停在危险地址**
 *   ⇒ 后续状态采集继续发生在危险页上（如删除确认页），只读红线形同虚设。
 *
 * 判据（通用、零系统指纹）：**当前 URL 与基页不是同一文档** ⇒ 点击把我们带离了基页。
 *   - 仍在基页（可能只是弹了浮层）⇒ 不动，交给 `resetToBase` 关浮层 / 重放菜单；
 *   - 已离开 ⇒ **必须撤回**。
 *
 * ⚠ 与「不按地址恢复（只点不跳红线）」**不冲突**：红线禁止的是**主动跳去别处采集**；
 *   这里是**撤回自己已知的基页**（baseUrl 已经过 `isSafeNavigationUrl` 校验）。
 */
async function restoreBaseIfLeft(engine: McpEngine, baseUrl: string | undefined): Promise<void> {
  if (!baseUrl || !isSafeNavigationUrl(baseUrl)) return;
  const cur = await currentUrl(engine).catch(() => '');
  if (!cur) return;
  if (sameDocUrl(baseUrl, cur)) return; // 仍在基页 ⇒ 不动（浮层场景交给 resetToBase）
  await restoreBase(engine, baseUrl, true);
}

/**
 * 在系统入口页（baseUrl）上，按目标页面 URL 或菜单文本定位「进入该页面的菜单链接」选择器。
 * 用于 entry_only 模式：复用登录会话、经菜单点击进入目标页（而非直接 navigate 深链 —— 深链在 SPA 下常因
 * 会话未持久化而落在登录页）。优先按 href（普通路由 / hash 路由均可）精确匹配；否则按可见文本兜底。
 * 返回可直接交给 runReadOnlyClick 的 CSS 选择器（如 `a[href="/system/user"]`），未命中返回 undefined。
 */
/** 菜单文本段是否可点击（危险语义拦截 —— 菜单路径也不得命中写操作词） */
function isSafeMenuSegment(text: string): boolean {
  return !DANGEROUS_CLICK.test(text) && !UNSAFE_CLICK.test(text);
}

/**
 * 统计**跨所有可见同源文档**的可见表单控件数（input/select/textarea，排除 hidden）。
 *
 * 用途（2026-10-28 OA 真机取证）：新增/详情类入口点开后**弹层是异步渲染**的
 * —— 实测点「新建项目」后 1.5s 时弹层还没出现、2.5s 才出现 43 个表单控件，
 * 而弹层开在 **iframe** 内（主文档的控件数不变）⇒ 固定等待 1.5s 就会**采到半成品**
 * ⇒ 表现为「证据缺少create动作状态」。
 */
async function countVisibleFormControls(engine: McpEngine): Promise<number> {
  try {
    const out = await engine.evaluate((): number => {
      const g = globalThis as any;
      const docs: any[] = [];
      const push = (d: any): void => { if (d && d.body && docs.indexOf(d) < 0) docs.push(d); };
      try { push(g.document); } catch { /* ignore */ }
      try {
        const topDoc = g.top && g.top.document;
        push(topDoc);
        for (const f of Array.from(topDoc.querySelectorAll('iframe')) as any[]) {
          try {
            const r = f.getBoundingClientRect ? f.getBoundingClientRect() : null;
            if (r && (r.width <= 0 || r.height <= 0)) continue;
            push(f.contentDocument);
          } catch { /* 跨源 */ }
        }
      } catch { /* 跨源 */ }
      let n = 0;
      for (const d of docs) {
        const inputs = d.querySelectorAll('input, select, textarea');
        for (const el of Array.from(inputs) as any[]) {
          if (el.type === 'hidden') continue;
          if (el.offsetParent === null) continue;
          n += 1;
        }
      }
      return n;
    });
    return typeof out === 'number' ? out : 0;
  } catch {
    return 0;
  }
}

/**
 * 等待「点击入口后新增的表单控件」出现（弹层/详情面板异步渲染）。
 *
 * 判据（通用，零系统指纹）：**可见表单控件数比点击前增加** ⇒ 新界面已渲染完
 * ⇒ 此刻采集才能拿到完整字段。超时上限 6s（等不到就按现状采集，不伪造）。
 */
async function waitForRenderedForm(engine: McpEngine, baseline: number, maxWaitMs = 6000): Promise<void> {
  const deadline = Date.now() + maxWaitMs;
  while (Date.now() < deadline) {
    const cur = await countVisibleFormControls(engine);
    if (cur > baseline) return;
    await engine.waitForTimeout(700);
  }
}

/**
 * 在**所有可见同源文档**（顶层 + 当前 + 各 iframe）里点击「可见文本匹配」的元素。
 *
 * ## 为什么必须跨文档（2026-10-28 OA 真机事故，决定性）
 *   MCP 的 `browser_evaluate` / `browser_snapshot` **只在「当前聚焦的 frame」内执行**，
 *   而**后台系统的菜单可能在 iframe 内**，也可能在主文档 —— 取决于系统形态：
 *   - 形态 A（ruoyi）：菜单在**主文档**，功能页在 iframe ⇒ 需向上找 `window.top.document`；
 *   - 形态 B（OA）：主文档是**极简壳页**（16 个元素），**菜单与内容都在 iframe 内**
 *     ⇒ 需向下穿透到 iframe 的 contentDocument。
 *   ⇒ **两种形态都要覆盖**：只查一个文档必然在另一种形态下失败。
 *   实测证据：OA 入口页 `document.querySelectorAll('iframe').length = 1`，
 *   而主文档文本只有「JFT 导航切换 10 首页」，点「项目管理」返回 false。
 *
 * ## 判据（通用，零系统指纹）
 * - **自身文本**精确等于 label（排除祖先容器）；
 * - **可见**（innerText 非空 + offsetParent/getClientRects 可见）；
 * - 取**最深**候选；
 * - 命中即 `el.click()`（走完整 onclick 链，等价人工点击）。
 *
 * ## 安全
 * 写操作语义（DANGEROUS_CLICK / UNSAFE_CLICK）直接拒绝点击。
 */
async function clickAcrossDocuments(engine: McpEngine, label: string): Promise<boolean> {
  const want = (label || '').trim();
  if (!want) return false;
  if (!isSafeMenuSegment(want)) return false;
  try {
    const out = await engine.evaluate((text: string): number => {
      const g = globalThis as any;
      const norm = (s: string): string => (s || '').replace(/[^\w\u4e00-\u9fa5]+/g, '');
      const wantNorm = norm(text);
      if (!wantNorm) return 0;

      // 收集候选文档：顶层 + 当前 + 全部可见同源 iframe（去重）
      const docs: any[] = [];
      const pushDoc = (d: any): void => {
        if (!d || !d.body) return;
        if (docs.indexOf(d) < 0) docs.push(d);
      };
      try { pushDoc(g.document); } catch { /* ignore */ }
      try {
        const topDoc = g.top && g.top.document;
        pushDoc(topDoc);
        // 顶层文档里的 iframe（菜单常在顶层 frame 内）
        const topFrames = topDoc ? topDoc.querySelectorAll('iframe') : [];
        for (const f of Array.from(topFrames) as any[]) {
          try {
            const r = f.getBoundingClientRect ? f.getBoundingClientRect() : null;
            if (r && (r.width <= 0 || r.height <= 0)) continue;
            pushDoc(f.contentDocument);
          } catch { /* 跨源不可访问 */ }
        }
      } catch { /* 跨源 */ }
      // 当前文档里的 iframe
      try {
        for (const f of Array.from(g.document.querySelectorAll('iframe')) as any[]) {
          try {
            const r = f.getBoundingClientRect ? f.getBoundingClientRect() : null;
            if (r && (r.width <= 0 || r.height <= 0)) continue;
            pushDoc(f.contentDocument);
          } catch { /* 跨源 */ }
        }
      } catch { /* ignore */ }

      for (const doc of docs) {
        // ⛔ 性能：只扫可能承载短文本的标签，不扫全量后代（避免强制重排导致 evaluate 超时）
        const cands = Array.prototype.slice.call(
          doc.querySelectorAll('a, li, span, button, [role="tab"], [role="menuitem"], [role="button"]'),
        ) as any[];
        // ⛔ 匹配必须用 **textContent**（含隐藏后代的文本），**不能用 innerText**。
        //   真实事故（2026-10-28 OA 取证）：菜单项 `A.addTabPage` 几何可见（47×50、
        //   offsetParent=true）但其**文本包在 display:none 的 span 里** ⇒ innerText 为空
        //   ⇒ 用 innerText 匹配会把**可见菜单项**整体漏掉 ⇒ 菜单永远点不到。
        //   语义正交：**匹配看 textContent，可见看 offsetParent**。
        const visibleCands: any[] = [];
        for (const el of cands) {
          if (el.offsetParent === null) continue;
          visibleCands.push(el);
        }
        for (const el of visibleCands) {
          const tc = (el.textContent || '').trim();
          if (!tc || tc.length > 60) continue;
          if (norm(tc) !== wantNorm) continue;
          // 取**最深**候选：若其后代里还有更短的可见匹配项，则它不是最深的
          let deeper = false;
          try {
            const sub = el.querySelectorAll('a, li, span, button, [role="tab"], [role="menuitem"], [role="button"]');
            for (const s of Array.from(sub) as any[]) {
              if (s === el) continue;
              if (s.offsetParent === null) continue;
              const st = (s.textContent || '').trim();
              // ⭐ 2026-11-15 真机取证（G-1 卡在 37.6% 的直接根因之一）：
              //   后台侧栏常见 `<li><a>角色管理</a></li>` —— li 与 a 的 textContent **完全等长**，
              //   旧判据 `st.length >= tc.length` 把等长后代排除在「更深」之外 ⇒ 文档序在前的
              //   **li 容器**被当成叶子点击 ⇒ 事件不会向下派发给 a 上的菜单 handler ⇒ 点击静默无效，
              //   但函数仍返回 1（伪装成功）⇒ 之后采到的全是首页元素（#version / 首页通知）。
              //   正解：**等长且同文本的后代也算更深**，优先点最内层候选。
              //   安全依据：click 事件从 target 向所有祖先冒泡 ⇒ 点最内层能触发的 handler
              //   是「点祖先」的超集，不会漏掉挂在 li / a / 容器上的委托监听。
              if (!st || st.length > tc.length) continue;
              if (norm(st) === wantNorm) { deeper = true; break; }
            }
          } catch { /* ignore */ }
          if (deeper) continue;
          try { el.click(); return 1; } catch { /* 试下一个文档 */ }
        }
      }
      return 0;
    }, want);
    return typeof out === 'number' && out > 0;
  } catch {
    return false;
  }
}

/**
 * 按菜单路径逐级点击进入（'menu:一级>二级'）：每段按可见文本精确匹配定位（打标），
 * 点击后等待下级菜单展开 —— 与「人在侧车里逐级点菜单」完全同构，不依赖 URL。
 * 段命中写操作/危险语义立即拒绝（不伪装点击成功）。
 */
/**
 * 判定页面中是否存在「可见文本精确等于 label」的元素（主文档 + 可见同源 iframe）。
 *
 * 用途（2026-10-27 ruoyi 真机事故）：后台侧栏一级菜单多为**切换式**（点一次展开、
 * 再点一次收起）。若每次进入功能页都从一级菜单点起，第二次点会把已展开的二级菜单
 * **收起** ⇒ 后续段再也点不到 ⇒ 一个功能点成功后其余全灭。
 * 正解：**目标段已可见 ⇒ 菜单已处于目标状态 ⇒ 只点目标，不再点中间层。**
 *
 * ⛔ 通用性：只依赖「可见文本」这一可访问性事实，不依赖任何框架类名 / 系统特征。
 */
async function hasVisibleText(engine: McpEngine, label: string): Promise<boolean> {
  if (typeof engine.evaluate !== 'function') return false;
  try {
    const want = (label || '').replace(/\s+/g, '');
    if (!want) return false;
    // ⛔ 性能（2026-10-27 真机回归）：初版遍历 querySelectorAll('*') 并逐个
    //   getBoundingClientRect()（强制重排）—— 后台页面数千元素 ⇒ evaluate 超时
    //   ⇒ MCP 侧车进入异常态 ⇒ 后续所有调用全灭（实测 13/13 全灭）。
    //   正解：用 **innerText**（一次调用；且 innerText 只含**已渲染**文本，
    //   天然排除 display:none 的菜单项 ⇒ 与「可见」语义一致），零强制布局。
    // ⚠ 2026-10-30 真机取证修正：**「可见」必须按「元素级文本 + 可见性」判定，不能用 body.innerText**。
    //   真实事故（OA）：侧栏菜单项是 `LI.treeview`，其**文本不在 body.innerText 里**
    //   （实测主文档 innerText 仅 80 字符：「JFT 导航切换 10 首页 Copyright …」），
    //   但按元素 textContent 能精确匹配到「行政管理 / 我的办公」。
    //   ⇒ innerText 判据恒为 false ⇒ 「下一段是否已可见」永远判否
    //   ⇒ 逐级点击退化成「每次都从第一段点起」⇒ 切换式菜单被点成**收起**
    //   ⇒ 后续段再也点不到 ⇒ 18 个真实页面功能点全灭（只有顶栏部件被采到）。
    //   正解：在**顶层文档 + 可见同源 iframe** 内找「文本匹配且可见」的元素
    //   （可见性用 offsetParent 判定，**不触发强制重排**，避免 evaluate 超时）。
    const hit = await engine.evaluate((text: string): number => {
      const g = globalThis as any;
      const docs: any[] = [];
      const pushDoc = (d: any): void => {
        if (d && d.body && !docs.some((x) => x === d)) docs.push(d);
      };
      try { pushDoc(g.document); } catch { /* ignore */ }
      try {
        const topDoc = g.top && g.top.document;
        if (topDoc) {
          pushDoc(topDoc);
          for (const f of Array.from(topDoc.querySelectorAll('iframe')) as any[]) {
            const r = f.getBoundingClientRect ? f.getBoundingClientRect() : null;
            if (!r || r.width === 0 || r.height === 0) continue;
            try { pushDoc(f.contentDocument); } catch { /* 跨源 */ }
          }
        }
      } catch { /* 跨源 */ }
      const norm = (s: string): string => (s || '').replace(/\s+/g, '');
      const want = norm(text);
      if (!want) return 0;
      let n = 0;
      for (const d of docs) {
        const nodes = Array.from(d.querySelectorAll('a, li, span, div, p, button, label, [role="menuitem"], [role="tab"]')) as any[];
        for (const el of nodes) {
          // 自身文本（含后代）匹配 —— 与「按文本精确匹配定位点击」用的是同一口径
          const t = norm(el.textContent || '');
          if (!t || t !== want) continue;
          // 可见性：offsetParent 非空（不触发重排）
          if (el.offsetParent === null) continue;
          const st = d.defaultView ? d.defaultView.getComputedStyle(el) : null;
          if (st && (st.display === 'none' || st.visibility === 'hidden')) continue;
          n += 1;
          break;
        }
      }
      return n;
    }, want);
    return typeof hit === 'number' && hit > 0;
  } catch {
    return false;
  }
}

/**
 * 读取「页面是否落地」的**结构信号**（通用、零系统指纹、零中文控件清单）。
 *
 * ## 为什么需要（2026-11-15 真机取证，G-1 = 37.6%）
 *   ruoyi 形态 = 主文档常驻侧栏 + 功能页在 iframe。点完最后一段菜单后，
 *   `clickMenuByPath` 旧实现只 `waitForTimeout(900)` 就返回 performed，
 *   **既不看 URL（iframe 形态下主文档 URL 恒为 /index），也不看 iframe**。
 *   ⇒ 只要点击静默失效，后面 4000ms 等待后采到的仍是首页 iframe 的内容
 *   （真机日志：baseElements=90、候选只有 #version / 首页新增通知公告消息）。
 *
 * ## 四个通用信号（行为 > 结构 > 几何）
 *   ① 顶层文档 URL（**去掉 # 锚点**，锚点变化不算落地）；
 *   ② **可见** iframe 的当前 src（tab-iframe 形态靠这一条，隐藏的旧 tab 不算）；
 *   ③ 顶层 + 可见同源 iframe 里**可见交互元素的文本指纹**（SPA 无 URL 变化时靠这一条）。
 *
 * ## 诚实性边界
 *   引擎不提供 evaluate / 返回非字符串 / 执行抛错 ⇒ 返回 undefined ⇒ 调用方**完全不判**，
 *   保持旧行为（未知系统、单测 mock 一律不受影响，避免 HARD RULE #0 误杀真菜单）。
 */
async function readLandingSignal(engine: McpEngine): Promise<string | undefined> {
  if (typeof engine.evaluate !== 'function') return undefined;
  try {
    const out = await engine.evaluate((): string => {
      const g = globalThis as any;
      const stripHash = (raw: string): string => {
        try {
          const u = new g.URL(raw, g.location.href);
          return u.origin + u.pathname + u.search;
        } catch {
          return String(raw || '').split('#')[0];
        }
      };
      const parts: string[] = [];
      let topDoc: any = null;
      try { topDoc = g.top && g.top.document; } catch { topDoc = null; }
      if (!topDoc) topDoc = g.document;
      try { parts.push('top=' + stripHash(g.top.location.href)); } catch { parts.push('top=?'); }
      const docs: any[] = [];
      if (topDoc && topDoc.body) docs.push(topDoc);
      try {
        const frames = Array.from(topDoc.querySelectorAll('iframe')) as any[];
        for (const f of frames) {
          const r = f.getBoundingClientRect ? f.getBoundingClientRect() : null;
          if (!r || r.width <= 0 || r.height <= 0) continue;
          let src = 'cross';
          try {
            const win = f.contentWindow;
            src = stripHash((win && win.location && win.location.href) || f.getAttribute('src') || '');
          } catch { /* 跨源：只记不可读这一事实 */ }
          parts.push('frame=' + src);
          try { if (f.contentDocument && f.contentDocument.body) docs.push(f.contentDocument); } catch { /* 跨源 */ }
        }
      } catch { /* ignore */ }
      const texts: string[] = [];
      for (const d of docs) {
        try {
          const els = Array.from(d.querySelectorAll('a, button, input, select, [role="tab"], [role="menuitem"]')) as any[];
          for (const el of els) {
            if (el.offsetParent === null) continue;
            const raw = el.textContent || el.getAttribute('placeholder') || el.getAttribute('aria-label') || '';
            const t = String(raw).trim();
            if (!t || t.length > 40) continue;
            texts.push(t);
            if (texts.length >= 80) break;
          }
        } catch { /* ignore */ }
        if (texts.length >= 80) break;
      }
      parts.push('doc=' + texts.length + ':' + texts.join('|'));
      return parts.join(';');
    });
    // ⚠ 只认**本函数自己生成的信号格式**（以 `top=` 开头）。
    //   `engine.evaluate` 在别处也用于 DOM 打标，会返回 `[data-explore-target="..."]`
    //   之类的字符串；旧实现「任意非空字符串都算信号」会把这类返回值误当成落地信号
    //   ⇒ 前后恒相等 ⇒ 误判「没落地」。收紧后这类情况按「读不到信号」处理，完全不判。
    return typeof out === 'string' && out.startsWith('top=') ? out : undefined;
  } catch {
    return undefined;
  }
}

/** 在 maxWaitMs 内等落地信号变化；观测能力中途失效按「不判」处理（返回 true）。 */
async function waitForLandingChange(engine: McpEngine, before: string, maxWaitMs = 3600): Promise<boolean> {
  const deadline = Date.now() + maxWaitMs;
  while (Date.now() < deadline) {
    const cur = await readLandingSignal(engine);
    if (cur === undefined) return true;
    if (cur !== before) return true;
    await engine.waitForTimeout(400);
  }
  return false;
}

async function clickMenuByPath(
  engine: McpEngine,
  segments: string[],
  baseUrl?: string,
  /** 仅「本功能点首次进入」才做落地校验；浮层恢复时的菜单重放是幂等点击，不判。 */
  verifyLanding = false,
): Promise<{ status: 'performed' | 'blocked'; reason?: string }> {
  const labels = segments.map((seg) => seg.trim()).filter(Boolean);
  if (labels.length === 0) return { status: 'blocked', reason: '菜单路径为空' };
  // ⛔ 2026-10-27 ruoyi 真机事故：后台侧栏一级菜单多为**切换式**（点一次展开、再点收起）。
  //   逐级点击时若一级菜单当前是**展开**状态，点它会变成**收起** ⇒ 下一段再也点不到。
  //   ⇒ 双向自愈（不依赖任何框架特征，只看「下一段是否可见」）：
  //     ① 点当前段**之前**：若下一段已可见 ⇒ 菜单已展开 ⇒ **跳过当前段**（避免点成收起）；
  //     ② 点当前段**之后**：若下一段仍不可见 ⇒ 说明本段是切换式 ⇒ **再点一次**把它展开。
  for (let idx = 0; idx < labels.length; idx += 1) {
    const label = labels[idx];
    if (!isSafeMenuSegment(label)) {
      return { status: 'blocked', reason: `菜单段命中写操作/危险语义，拒绝点击: ${label}` };
    }
    // ① 下一段已可见 ⇒ 当前段已在展开态，跳过它（直接点下一段）
    if (idx + 1 < labels.length && (await hasVisibleText(engine, labels[idx + 1]))) {
      continue;
    }
    const doClick = engine.runReadOnlyClick?.bind(engine);
    if (!doClick) return { status: 'blocked', reason: '引擎未提供只读点击能力' };
    // ⭐ 2026-11-15 A 路线：最后一段菜单点击后的**落地识别**。
    //   ⛔ 保守红线（四次「修过头」的教训）：
    //     ① 引擎读不到落地信号 ⇒ 完全不判，保持旧行为（未知系统 / 单测 mock 零影响）；
    //     ② 未观测到变化 **绝不升级为 blocked** ⇒ 不触发 `菜单路径点击未完成` 的 URL 兜底，
    //        守住用户裁定的「只点不跳 / 禁止按地址跳转功能页」；
    //     ③ 最多补一次「引擎真实只读点击」，不重复点击、不改变退出状态。
    //   ⚠ 2026-11-15 真机二次取证：浮层恢复（resetToBase）会**重放**同一菜单路径，
    //     此时目标页往往已经打开 ⇒ 点击是幂等的、落地信号本就不该变。
    //     给重放也做「等变化」判据会产生大量误报 + 无谓重试 + 每点数十秒空等
    //     （实测 19 点跑到 12/19 才被预算/服务中断）。⇒ 只在首次进入启用。
    const isLastSegment = idx === labels.length - 1;
    const landingBefore = verifyLanding && isLastSegment ? await readLandingSignal(engine) : undefined;
    const waitLanding = async (): Promise<boolean> => {
      if (!isLastSegment || landingBefore === undefined) return true;
      return waitForLandingChange(engine, landingBefore);
    };
    // ⛔ 2026-10-27 ruoyi 真机取证（决定性）：**MCP 的 browser_snapshot / browser_evaluate
    //   都在「当前聚焦的 frame」内执行**。
    //   ruoyi 的功能页 iframe 获得焦点后，快照与 evaluate 里的 document 都是**功能页 iframe 的文档**，
    //   而**侧边栏菜单在主文档** ⇒ 快照里根本没有菜单项、evaluate 里也只看得见 7 个元素
    //   ⇒ 无论用「快照 ref」还是「DOM 打标」都定位不到菜单段。
    //
    // 正解（通用、且与既有 iframe 通道同一手法）：**在顶层文档里按可见文本直接 el.click()** ——
    //   el.click() 走完整 onclick 事件链，等价「测试者手动点击」。
    //   安全约束与既有通道同源：写操作词由 isSafeMenuSegment 拦截；只点**可见**元素（不点隐藏副本）。
    // ⚠ 2026-10-28 OA 真机事故：**菜单可能在 iframe 内**（OA 的主文档只是极简壳页，
    //   菜单与内容都在 iframe 里），而旧实现只查 top/current 两个文档 ⇒ 定位不到。
    //   正解：跨**所有可见同源文档**（顶层 + 当前 + 各 iframe）定位并点击。
    const topClicked = await clickAcrossDocuments(engine, label);
    if (topClicked) {
      await engine.waitForTimeout(900);
      if (await waitLanding()) continue;
      // 落地信号未变化 ⇒ 说明这次 el.click() 很可能点到了不承载 handler 的容器。
      // 再给引擎一次「真实点击」机会（带可操作性 / 可见性检查，能命中真正的叶子链接）。
      console.log(`[explore-evidence] 菜单段「${label}」跨文档点击后未见落地信号，改用引擎只读点击重试（不按地址跳转）`);
      const retry = await doClick(`text=${label}`, 'action').catch(() => ({ status: 'blocked' as const }));
      if (retry.status === 'performed') {
        await engine.waitForTimeout(900);
        if (!(await waitLanding())) {
          console.log(`[explore-evidence] 菜单段「${label}」重试后仍未见落地信号，按现状采证（不判失败、不按地址跳转）`);
        }
      }
      // ⛔ 无论是否落地都保持 performed：绝不把「信号没变」变成 blocked，避免触发 URL 兜底。
      continue;
    }
    // 回退：交由引擎的快照通道定位（某些系统菜单在 iframe 内，此时快照通道反而更合适）
    const direct = await doClick(`text=${label}`, 'action');
    if (direct.status === 'performed') {
      await engine.waitForTimeout(900);
      if (!(await waitLanding())) {
        console.log(`[explore-evidence] 菜单段「${label}」引擎点击已执行但未见落地信号，按现状采证（不按地址跳转）`);
      }
      continue;
    }
    const marked = await engine.evaluate((text: string): string | undefined => {
      const g = globalThis as any;
      // 同源时优先顶层文档（菜单常在主文档）；跨源访问会抛异常 ⇒ 回落到当前文档。
      let doc: any = g.document;
      try {
        const topDoc = g.top && g.top.document;
        if (topDoc) doc = topDoc;
      } catch { /* 跨源：保持当前文档 */ }
      if (!doc) return undefined;
      // ⛔ 菜单项文本常混入**图标字体的私用区字符**（显示为空白但不是空白字符），
      //   单纯去空白后仍与目标不等 ⇒ 一级菜单永远定位不到。
      //   正解：比较时**只保留语义字符**（汉字/字母/数字）—— 通用事实，与框架无关。
      const semantic = (s: string): string => (s || '').replace(/[^\w\u4e00-\u9fa5]+/g, '');
      const want = semantic(text);
      if (!want) return undefined;
      // ⛔ 性能：只扫**可能承载短文本的菜单类标签**（不扫 div/全部后代）——
      //   后台页面上千元素时，全量遍历 + textContent 拼接会拖到 evaluate 超时
      //   ⇒ MCP 侧车进入异常态 ⇒ 后续所有调用全灭（真实事故：13/13 全灭）。
      const all = Array.prototype.slice.call(doc.querySelectorAll('a, li, span, button, [role="menuitem"]')) as any[];
      let visible: any = undefined;
      let visibleLen = Number.MAX_SAFE_INTEGER;
      let any: any = undefined;
      let anyLen = Number.MAX_SAFE_INTEGER;
      for (const el of all) {
        const tc = el.textContent || '';
        if (tc.length > 60) continue; // 菜单项文本都很短；长文本必是容器
        if (semantic(tc) !== want) continue;
        const rect = el.getBoundingClientRect ? el.getBoundingClientRect() : null;
        const isVis = !!rect && rect.width > 0 && rect.height > 0;
        if (isVis && tc.length < visibleLen) { visible = el; visibleLen = tc.length; }
        if (tc.length < anyLen) { any = el; anyLen = tc.length; }
      }
      const target = visible ?? any;
      if (!target) return undefined;
      const mark = `m${g.Date.now().toString(36)}${g.Math.floor(g.Math.random() * 1e6).toString(36)}`;
      target.setAttribute('data-explore-target', mark);
      return `[data-explore-target="${mark}"]`;
    }, label);
    // ⛔ 引擎的 evaluate 会把浏览器的 undefined 还原成**字符串** "undefined"
    //   （返回值解析路径会剥引号）⇒ `if (!marked)` 拦不住 ⇒ 后续拿着 "undefined" 去点击。
    //   实测症状：菜单段点击报「快照中未定位到目标元素: undefined」。
    if (!marked || marked === 'undefined' || !marked.startsWith('[')) {
      return { status: 'blocked', reason: `菜单段未找到: ${label}` };
    }
    // 快照行不含 data 属性（真实事故：打标 selector 在快照中永远找不到）——
    // 回读打标元素的可见文本，用 text= 让快照按文本定位（快照只含可见元素，等价命中）。
    // ⚠ 引擎 evaluate 会把 undefined 还原成字符串 "undefined" ⇒ 必须显式排除。
    const segTextRaw = await engine.evaluate((sel: string): string => {
      const doc = (globalThis as any).document;
      if (!doc) return '';
      const el = doc.querySelector(sel) as any;
      if (!el) return '';
      return (el.innerText || el.textContent || '').trim().replace(/\s+/g, ' ');
    }, marked);
    const segText = typeof segTextRaw === 'string' && segTextRaw !== 'undefined' ? segTextRaw : '';
    const clickTarget = segText && segText.length >= 1 && segText.length <= 40 ? `text=${segText}` : marked;
    let result = await doClick(clickTarget, 'action');
    // ⛔ 2026-10-27 ruoyi 真机事故：上一次动作残留的**弹层遮罩**会拦截点击
    //   （浏览器报 "… intercepts pointer events" / 点击超时），
    //   于是「菜单段点击未完成」⇒ 后续所有功能点全灭。
    //   三层兜底（逐级加强，均为通用手段，不匹配任何框架类名）：
    //     ① 清浮层（跨 frame Escape + 点几何判据遮罩）后重试；
    //     ② 仍被挡 ⇒ **整页恢复基页**（iframe 与遮罩层一并重建）后重试；
    //     ③ 仍失败 ⇒ 诚实记 blocked。
    for (let attempt = 0; attempt < 3 && result.status !== 'performed'; attempt += 1) {
      const reason = String(result.reason ?? '');
      const blockedByOverlay = /intercepts pointer events|Timeout|超时|not stable|element is not|not receive pointer/i.test(reason);
      if (!blockedByOverlay) break;
      if (attempt === 0) {
        await clearOverlays(engine);
      } else if (attempt === 1 && baseUrl) {
        // ⛔ forceReload=true：**同文档也整页重建**。
        //   默认的「同文档只切 hash」优化对「遮罩/浮层拦截」场景无效 ——
        //   iframe 承载形态下主文档 URL 恒等于入口地址（如 /index），
        //   切 hash 不会重建文档 ⇒ 遮罩原样留在页面上 ⇒ 重试仍被同一遮罩拦。
        //   「被遮挡」的唯一可靠解法是重建文档（遮罩随之消失）。
        try { await restoreBase(engine, baseUrl, true); await engine.waitForTimeout(1800); } catch { /* 恢复失败继续重试 */ }
      }
      result = await doClick(clickTarget, 'action');
      if (result.status === 'performed') break;
    }
    if (result.status !== 'performed') {
      return { status: 'blocked', reason: `菜单段点击未执行: ${label} — ${result.reason ?? result.status}` };
    }
    // 等待下级菜单展开/页面响应（逐级点击的中间态）
    await engine.waitForTimeout(900);
    if (!(await waitLanding())) {
      console.log(`[explore-evidence] 菜单段「${label}」打标兜底点击后未见落地信号，按现状采证（不按地址跳转）`);
    }
    // ② 本段是「切换式」菜单（点一下是收起）⇒ 下一段仍不可见 ⇒ 再点一次把它展开
    if (idx + 1 < labels.length && !(await hasVisibleText(engine, labels[idx + 1]))) {
      const again = await doClick(clickTarget, 'action');
      if (again.status === 'performed') await engine.waitForTimeout(900);
    }
  }
  return { status: 'performed' };
}

async function findMenuEntrySelector(
  engine: McpEngine,
  targetUrl: string,
  label: string | undefined,
): Promise<string | undefined> {
  try {
    return await engine.evaluate(
      (args: { targetUrl: string; label?: string }): string | undefined => {
        const g = globalThis as any;
        const doc = g.document;
        if (!doc) return undefined;
        const normalize = (raw: string): string => {
          try {
            const url = new g.URL(raw, doc.location.href);
            return url.hash ? `${url.origin}${url.pathname}${url.hash}` : `${url.origin}${url.pathname}${url.search}`;
          } catch {
            return raw;
          }
        };
        const target = normalize(args.targetUrl);
        // 目标路径信号（通用数据属性判据，非框架类名）：href / data-id / data-url / data-href。
        // 大量后台菜单（JS handler 驱动）无 href，路径只存在于 data-* 属性中。
        const anchors = Array.prototype.slice.call(doc.querySelectorAll('a')) as any[];
        const pathSignal = (anchor: any): string => {
          for (const attr of ['href', 'data-id', 'data-url', 'data-href']) {
            const v = (anchor.getAttribute(attr) || '').trim();
            if (v && !/^(javascript|mailto|tel|data|about):/i.test(v) && v !== '#') return v;
          }
          return '';
        };
        // ① 路径匹配（href 或 data-* 值与目标 URL 的路径一致）
        for (const anchor of anchors) {
          const signal = pathSignal(anchor);
          if (!signal) continue;
          if (normalize(new g.URL(signal, doc.location.href).href) === target) {
            const mark = `m${g.Date.now().toString(36)}${g.Math.floor(g.Math.random() * 1e6).toString(36)}`;
            anchor.setAttribute('data-explore-target', mark);
            return `[data-explore-target="${mark}"]`;
          }
        }
        // ② 可见文本精确匹配（不限 href —— 纯 JS handler 菜单的唯一信号是文本）
        if (args.label) {
          const norm = (value: string): string => value.replace(/\s+/g, '');
          const expected = norm(args.label);
          if (expected) {
            for (const anchor of anchors) {
              if (norm(anchor.textContent || '') !== expected) continue;
              const rect = anchor.getBoundingClientRect ? anchor.getBoundingClientRect() : null;
              if (rect && rect.width <= 0 && rect.height <= 0) continue; // 隐藏副本跳过
              const mark = `m${g.Date.now().toString(36)}${g.Math.floor(g.Math.random() * 1e6).toString(36)}`;
              anchor.setAttribute('data-explore-target', mark);
              return `[data-explore-target="${mark}"]`;
            }
          }
        }
        return undefined;
      },
      { targetUrl, label },
    );
  } catch {
    return undefined;
  }
}

/**
 * 「点击进入后是否真的到了目标页」的**保守判定**（行为 > 结构 > 几何，零系统指纹）。
 *
 * - 引擎读不到信号（任一为 undefined）⇒ 返回 undefined ⇒ 调用方**完全不判**（未知系统零影响）；
 * - 信号变了 ⇒ 认为进过页面（R26 的四信号：URL / iframe src / iframe 数 / 可见文本指纹）；
 * - 信号没变、但当前信号里**已经能看到目标页地址** ⇒ 本来就在目标页（幂等重放，不误杀）；
 * - 只有「信号没变 + 也看不到目标页」才判没落地。
 *
 * ⚠ 判没落地的**唯一后果**是「不把入口首页内容写成本功能点的证据」，
 *   既不升级为 blocked、也不按 opts.url 跳转（用户裁定「只点不跳」不变）。
 */
function didLandOnTarget(
  before: string | undefined,
  after: string | undefined,
  targetUrl: string,
): boolean | undefined {
  if (before === undefined || after === undefined) return undefined;
  if (after !== before) return true;
  let path = (targetUrl || '').replace(/#.*$/, '');
  try {
    const u = new URL(path);
    path = u.origin + u.pathname + u.search;
  } catch { /* 非绝对 URL：按原串比对 */ }
  return path.length > 0 && after.includes(path) ? true : false;
}

/** fail-safe：任何异常都返回 needsReview 证据，绝不抛出、绝不伪装覆盖 */
function needsReviewEvidence(
  opts: FeatureEvidenceOptions,
  reason: string,
  partial?: Partial<FeatureEvidence>,
): FeatureEvidenceResult {
  const base: FeatureEvidence = {
    featureId: opts.featureId,
    actionKind: opts.actionKind ?? 'other',
    ...(opts.systemId ? { systemId: opts.systemId } : {}),
    ...(opts.featureRevision ? { featureRevision: opts.featureRevision } : {}),
    pageUrl: opts.pageUrl ?? opts.url,
    ...(opts.pageEntry ? { pageEntry: opts.pageEntry } : {}),
    states: [],
    fields: [],
    tables: [],
    actionEntries: [],
    containers: [],
    evidenceLevel: 'needs_review',
    coverageKeys: [],
    needsReview: true,
    reviewReason: reason,
    uncovered: [],
  };
  return { evidence: { ...base, ...partial }, raw: [] };
}

/**
 * 对单个功能点做只读证据采集，返回隔离的 FeatureEvidence（含原始元素）。
 * 失败一律 fail-safe：返回 needsReview 证据，绝不抛出。
 */
export async function exploreFeatureEvidence(engine: McpEngine, opts: FeatureEvidenceOptions): Promise<FeatureEvidenceResult> {
  const budget = { ...DEFAULT_FEATURE_EVIDENCE_BUDGET, ...opts.budget };
  const timeout = opts.timeoutMs ?? budget.timeoutMs;
  const deadline = Date.now() + timeout;
  const timed = <T>(operation: Promise<T>): Promise<T> => {
    const remaining = deadline - Date.now();
    return remaining > 0 ? withTimeout(operation, remaining) : Promise.reject(new Error(`timeout after ${timeout}ms`));
  };
  let actionKind = opts.actionKind ?? 'other';
  // ⚠ 2026-10-26：档案里的 actionKind='other' 视为「尚未识别」，需按动作文本重判。
  // 理由：档案可能来自历史探索产物（旧探索词典把「新建AI智能视频制作任务」「删除废弃工程」
  // 等真实按钮判成 other）。不重判 → 二次探索只采通用证据，跳过 create/update/detail
  // 的表单采集 → 覆盖键退化 → 用例退化为占位文案。
  // 判定用**通用动词语义**（跨系统普适），不含任何系统名/域名/框架 class 名（HARD RULE #0）。
  //
  // ⛔ 安全边界：重判结果**只用于「采什么证据」，不得用于放宽点击安全**。
  // 点击放行一律看**档案原始 actionKind**（见 clickAllowanceKind）：
  // 档案是 other 时必须走严格安全门（SAFE_READ_ONLY_OPENER），
  // 否则历史档案会把原本被拦的按钮放行点击 —— 违反「只读红线」。
  const clickAllowanceKind = actionKind;
  if (actionKind === 'other') {
    const text = (opts.actionText ?? '').trim();
    if (text) {
      actionKind = classifyActionLabel(text) ?? 'other';
    }
  }
  try {
    // ⭐ 2026-11-15 入口层根因修复：**没进目标页，就绝不把入口首页内容写成证据**。
    //   真机日志：菜单点击「未见落地信号」后仍「按现状采证」⇒ 首页 #version / 公告
    //   被当成本功能点的 fields/tables，屏④ 却报「无可生成的覆盖场景」。
    //   这里只在「本功能点首次进入 + entry_only 跨路径」时读一次结构信号；
    //   引擎读不到信号 ⇒ 完全不判（未知系统 / 单测 mock 零影响）。
    const verifyLanding = opts.verifyEntryLanding === true && !!opts.targetPageUrl;
    const landingBefore = verifyLanding ? await readLandingSignal(engine) : undefined;
    // ① 进入目标页（只读进入，不写）
    // **进入优先级：菜单路径点击 > 页内入口点击 > URL（且 entryClick 下禁用 URL）**。
    // 旧顺序把 opts.url 放在链首 → menu: 分支永不可达，二次探索恒退化为「直接打开功能页地址」
    // （真实事故：用户看到地址栏反复跳转、实际未探索）。菜单路径必须优先判定。
    if (opts.clickSelector?.startsWith('menu:')) {
      // 菜单路径进入（数据层 menu: 语义）：按文本逐级点击，天然免疫 URL 脏数据
      const menuSpec = opts.clickSelector.slice('menu:'.length);
      if (!engine.runReadOnlyClick) return needsReviewEvidence(opts, '引擎未提供只读点击能力，MCP/未知引擎不会执行点击');
      // 首次进入：启用 iframe/URL/DOM 落地识别（A 路线）；重放由 resetToBase 关闭。
      const mr = await clickMenuByPath(engine, menuSpec.split('>'), opts.entryUrl, true);
      if (mr.status !== 'performed') {
        // ⚠ 2026-10-28 OA 真机事故：**菜单路径可能与真实 DOM 不一致**（归档错误归组）。
        //   真实案例：档案 `menu:项目管理>项目总览` —— 但 OA 的侧栏里**根本没有「项目总览」这一项**
        //   （实测侧栏展开后只有「项目管理 / 工时管理」），「项目总览」其实是**页面内的分组**。
        //   ⇒ 逐级点菜单永远进不去 ⇒ 24 个功能点全灭。
        //
        //   正解（**通用降级链**，仍以「点菜单」为首选）：
        //     ① 优先按菜单路径逐级点击（= 人在浏览器里点菜单）；
        //     ② 菜单路径在真实 DOM 里不存在 ⇒ 回落到**探索阶段记录的真实落地 URL**
        //        （`featurePaths` = 探索时**实际点击后**的落地地址，是既有的真实证据，
        //          **不是**臆造的地址，也不是「随便按地址跳」）；
        //     ③ 落到页面后再点**页面内的功能点入口**（tab / 页内按钮）。
        //   回落时**如实记录**原因，绝不静默伪装成「点菜单成功」。
        // ⭐ R46（用户裁定）：菜单路径点击失败 ⇒ **回到 Portal 系统入口页，
        //    再重放菜单点击 / 按功能点入口文本点击进入**，绝不导航到功能页落地 URL。
        //   真机事故：旧实现 `engine.navigate(fallbackUrl)` 直达功能页深链 ⇒ 丢掉
        //   Portal 外壳（菜单 / 布局容器 / 样式），弹窗双列表单被挤成左侧一列、右侧大片空白。
        //   ⚠ 允许 navigate(entryUrl)：那是登录会话内的**系统入口**，外壳完整、菜单常驻可点，
        //     与「按地址跳转功能页」是两件事 —— 用户硬裁定只禁止后者。
        //   ⚠ 回入口重放用同一套 clickMenuByPath 自愈逻辑，零系统名 / 零页面名 / 零控件清单。
        const portalUrl = opts.entryUrl;
        if (!portalUrl || !isSafeNavigationUrl(portalUrl)) {
          return needsReviewEvidence(opts, `菜单路径点击未完成且无安全系统入口: ${mr.reason ?? mr.status}`);
        }
        await timed(engine.navigate(portalUrl));
        await timed(engine.waitForTimeout(2000));
        const replay = await clickMenuByPath(engine, menuSpec.split('>'), portalUrl, false);
        if (replay.status !== 'performed') {
          const fallbackLabel = (opts.actionText ?? '').trim();
          const retried = fallbackLabel
            ? await withTimeout(
              clickAcrossDocuments(engine, fallbackLabel).catch(() => false),
              6000,
            ).catch(() => false)
            : false;
          if (!retried) {
            return needsReviewEvidence(opts, `菜单路径点击未完成，回系统入口重放后仍未落地: ${mr.reason ?? mr.status}`);
          }
        }
        await timed(engine.waitForTimeout(3000));
      } else {
        // iframe 形态：菜单点击后内容页在 iframe 加载需 3-5s（300ms/1200ms 会采到空 iframe）
        await timed(engine.waitForTimeout(4000));
      }
      // ⚠ 2026-10-28 OA 真机事故：菜单路径只到**页面级**，而功能点入口常是**页面内的 tab**。
      //   例：档案 `menu:项目管理>项目总览` + 功能点「我参与」——
      //   「我参与」是「项目总览」页里的 tab，**不是菜单项**。
      //   旧实现点完菜单就直接采整页 ⇒ 每个功能点采的都是同一页的证据
      //   ⇒ 22/24 功能点「未定位到功能点入口」全灭。
      //   正解：进入页面后，若页面内存在与功能点名同名的**可见可点**元素，点它再采。
      const entryLabel = (opts.actionText ?? '').trim();
      // 新增/详情类入口点开会弹出**异步渲染的表单**（实测弹层在 iframe 内、约 2.5s 后才出现）
      // ⇒ 点完必须等「新表单控件出现」再采，否则采到半成品（缺 create 动作状态）。
      const expectsForm = clickAllowanceKind === 'create' || clickAllowanceKind === 'detail';
      const formBaseline = expectsForm ? await countVisibleFormControls(engine) : 0;
      if (entryLabel) {
        // ⛔ 入口点击**必须自带超时与兜底**：它失败（超时/异常）绝不能让整个功能点失败
        //   （真实事故：入口点击 evaluate 超时 ⇒ 功能点整体抛异常 ⇒ 采到 0 元素）。
        //   跨文档通道：OA 的页面内 tab 也在 iframe 内（主文档只是壳页）。
        const hit = await withTimeout(
          clickAcrossDocuments(engine, entryLabel).catch(() => false),
          Math.min(8000, Math.max(2000, deadline - Date.now() - 3000)),
        ).catch(() => false);
        if (hit) {
          await timed(engine.waitForTimeout(1500));
          if (expectsForm) await timed(waitForRenderedForm(engine, formBaseline));
        }
      }
    } else if (opts.clickSelector) {
      // ⛔ 2026-11-15 **撤回记录（第五次「修过头」，务必记住）**：
      //   曾在此处加「先按 opts.url 导航进功能页，再点页内入口」，动机是真机上
      //   G-1 卡在 37.6%、菜单点击未落地、功能页 URL 明明可用。
      //   但这**实质绕过了用户裁定的「只点不跳 / 禁止按地址跳转功能页」硬约束**
      //   ⇒ `featureEvidenceExplorer.test.ts` 的 Fix-A / 只点不跳专项共 4 条立即回归。
      //   ⛔ 绝不为覆盖率数字绕开用户裁定：G-1 不达标只能归因并修**菜单点击能力**
      //     （`clickMenuByPath` / iframe 落地识别），不能改成按 URL 直达。
      //   保持原状：本分支只做当前页的入口点击定位，不导航。
      const currentElements = await timed(engine.extractPageElements());
      // 打开只读表单/详情页（create/detail）属于只读进入：即便 selector 不匹配 SAFE_READ_ONLY_OPENER，
      // 也允许走节点级 isSafeCurrentNode 的 openerIntent 放行（新增/详情/查看…）。实际写操作（提交/保存/删除…）
      // 由 isSafeCurrentNode 的硬危险词拦截，绝不误触。
      const allowOpen = opts.entryClick === true || clickAllowanceKind === 'create' || clickAllowanceKind === 'detail' || isSafeReadOnlyOpener(opts.clickSelector);
      const entryNode = findCurrentElement(currentElements, opts.clickSelector, opts.actionText);
      // 页面进入型菜单点击（entryClick）：按基础安全判定（无写操作词、非表单控件、可见）。
      // 菜单常无 href 且无 opener 动词（如「角色管理」），动作级 openerIntent 校验必然误拒 ——
      // 但页面进入本身不是动作打开，只受基础安全 + 引擎只读点击硬约束（写请求/写入守卫）保护。
      const entrySafe = opts.entryClick === true ? isBasicSafeNode(entryNode) : isSafeCurrentNode(entryNode, 'action');
      if (!allowOpen || !entrySafe) {
        try {
          const _fs = await import('node:fs');
        } catch { /* ignore */ }
        return needsReviewEvidence(opts, `clickSelector 未匹配当前安全语义节点，跳过点击以防误触: ${opts.clickSelector}`);
      }
      if (!engine.runReadOnlyClick) return needsReviewEvidence(opts, '引擎未提供只读点击能力，MCP/未知引擎不会执行点击');
      const result = await timed(engine.runReadOnlyClick(opts.clickSelector, 'action'));
      if (result.status !== 'performed') return needsReviewEvidence(opts, `只读点击未执行: ${result.reason ?? result.status}`);
      await timed(engine.waitForTimeout(600));
    } else if (opts.entryClick === true) {
      // entryClick（菜单点击进入）模式：**禁止 URL 兜底**。菜单/入口点击定位失败即诚实记录，
      // 绝不改为直接打开功能页地址 —— 那是用户明确禁止的「按地址跳转」（评审文档 §6.3 末句）。
      return needsReviewEvidence(opts, `点击进入失败且 entryClick 模式不按地址兜底（保持只点不跳）: ${opts.clickSelector ?? '(无入口选择器)'}`);
    } else if (opts.url) {
      // URL 兜底（仅非 entryClick 场景允许）：仍走安全导航校验与登录页校验
      if (!isSafeNavigationUrl(opts.url)) {
        return needsReviewEvidence(opts, `危险导航 URL，跳过访问以防触发写操作: ${opts.url}`);
      }
      await timed(engine.navigate(opts.url));
      await timed(engine.waitForTimeout(3000));
      const afterNav = await currentUrl(engine);
      if (afterNav && isLoginPageUrl(afterNav) && !isLoginPageUrl(opts.url)) {
        return needsReviewEvidence(opts, `登录会话失效（${opts.url} 导航后落在登录页 ${afterNav}），请重新登录/人工接管后重试；未反复自动登录`);
      }
    }

    if (verifyLanding && landingBefore !== undefined) {
      const landingAfter = await readLandingSignal(engine);
      if (didLandOnTarget(landingBefore, landingAfter, opts.targetPageUrl!) === false) {
        console.log(`[explore-evidence] 功能点 ${opts.featureId} 点击进入后页面落地信号未变化（仍在入口页）⇒ 不采集入口页内容，诚实标注入口未定位（不按地址跳转）`);
        return needsReviewEvidence(
          opts,
          '未定位到功能点入口（页面或按钮不可见）：点击进入后页面未落地，当前内容仍为入口页，未写成本功能点证据',
          { entryLocated: false },
        );
      }
    }

    // ② 有界状态采集：base + 一个安全动作状态 + 至多两个 Tab/折叠状态。
    const fields: FieldSemantic[] = [];
    const tables: TableSemantic[] = [];
    const containers = [] as FeatureEvidence['containers'];
    const uncovered: UncoveredItem[] = [];
    const states: FeatureEvidence['states'] = [];
    const actionEntries: FeatureEvidence['actionEntries'] = [];
    /**
     * ⭐ R39（2026-11-17）：**真正采到「动作表单快照」**的动作类别。
     *
     * ⚠ 必须与 `states` **严格分离**，两者的语义完全不同：
     *   - `states` 里的 `create/update/detail` 可能只是「入口控件可见」的**预记账**
     *     （见下方 :2229，为让下游证据门 `requiredActionState` 通过），
     *     也可能是名称兜底路径传入的 `initialState`（orchestrator/index.ts:965，
     *     只表示点进了目标功能页）——**两者都不代表表单已被打开、字段已被采集**。
     *   - 本集合只在 `appendSnapshot` **确实采到新指纹快照**时登记，
     *     由全按钮遍历用于「同一动作不重复采」的去重。
     *
     * 旧实现用 `states.includes(discoveredKind)` 判重 ⇒ 预记账一旦发生，
     * 遍历就**永远不再尝试**点击该动作入口 ⇒ 表单字段永远采不到，
     * 证据只剩 base 页的筛选控件 ⇒ 生成侧只能反复产出「查询不存在值」。
     * 真机实测：74 个功能点仅 12 个到达表单态，与 `triggerable=true` 的 12 个完全吻合。
     *
     * ⛔ 修复只改**去重口径**：`isSafeCurrentNode` / `DANGEROUS_CLICK` / `writeWords` /
     *    `clickAndCheck` 等所有点击安全判据一律不动 ⇒ AC-12 写操作零点击红线不变。
     * ⛔ 零系统名 / 零页面名 / 零控件文案清单（HARD RULE #0）。
     */
    const actionStatesWithSnapshot = new Set<FeatureEvidence['states'][number]>();
    const fingerprints = new Set<string>();
    const raw: ExploredElement[] = [];
    /** ⭐ 页面可见文本集合（跨快照累积）—— 用于判别「DOM 机器标识符」与「人写的可读标签」。 */
    const visibleTexts = new Set<string>();
    const appendSnapshot = (state: FeatureEvidence['states'][number], elements: ExploredElement[]): boolean => {
      const fingerprint = snapshotFingerprint(elements);
      if (fingerprints.has(fingerprint)) return false;
      if (states.length >= budget.maxStates) {
        addUncovered(uncovered, { kind: 'budget_exceeded', reason: `状态采集达到上限 ${budget.maxStates}` });
        return false;
      }
      const remainingNodes = budget.maxSemanticNodes - raw.length;
      if (remainingNodes <= 0) {
        addUncovered(uncovered, { kind: 'budget_exceeded', reason: `语义节点采集达到上限 ${budget.maxSemanticNodes}` });
        return false;
      }
      fingerprints.add(fingerprint);
      lastSnapshotElements = elements;
      const snapshot = elements.slice(0, remainingNodes);
      raw.push(...snapshot);
      // ⚠️ 2026-11-15：状态去重（入口已观察时可能已记过一次 ⇒ 快照到达时不重复记）。
      if (!states.includes(state)) states.push(state);
      // ⭐ 2026-11-13：本次快照的**页面可见文本集合**（用于判别「DOM 标识符 vs 人写的可读标签」）。
      //   用整页 elements（而非 snapshot 切片）构建 ⇒ 可见文本不会因预算截断而漏。
      for (const t of buildVisibleTextSet(elements)) visibleTexts.add(t);
      if (snapshot.length < elements.length) addUncovered(uncovered, { kind: 'budget_exceeded', reason: `语义节点采集达到上限 ${budget.maxSemanticNodes}` });
      for (const element of snapshot) {
        containers.push(...(element.containers ?? []));
        for (const item of element.uncovered ?? []) addUncovered(uncovered, item);
        if (element.isFormControl) {
          const fieldLabel = element.label ?? element.text ?? '';
          // 防止 DOM token（theSelect/btSelectItem/userName）泄漏为查询字段名：控件缺可读中文标签时跳过，
          // 不写入 fields（避免 theSelect 类合成名进入用例）。属诚实降级，不伪装覆盖。
          if (isLeakedToken(fieldLabel)) continue;
          // ⚠ 2026-11-13：拦截**不可见的 DOM 标识符**（真机 43/79 行含 cost-form/worked-form 等）。
          //   采集器 label 链最后兜底是 DOM `name` 属性 ⇒ 页面上并不可见，却成了字段名。
          //   判据 = 规范要求的「有无可读标签」：**页面上看不见 ⇒ 不是给人看的标签 ⇒ 丢弃**。
          //   ⚠ 不写死任何具体 token（换系统即失效）；判据只看「可见性」，对任意系统成立。
          if (isInvisibleDomIdentifier(fieldLabel, visibleTexts)) continue;
          // ⚠ 2026-11-10（T1-05）：标签**完全缺失**且 DOM ref 本身是合成序号 token 时同样跳过。
          //   真实事故：iframe 内表单控件的 ref 由采集器按序号生成（'fi' + 序号 ⇒ fi1/fi3…），
          //   标签为空时该字段以「空名」入库，下游按 ref 回退 ⇒ 产出 query.field.fi3，
          //   把临时 token 直接写进用例字段名。此处提前丢弃，属诚实降级，不伪装覆盖。
          if (!fieldLabel.trim() && isLeakedToken(element.ref)) continue;
          fields.push({
            ref: element.ref,
            selector: element.selector,
            name: element.label ?? element.text ?? '',
            inputType: element.inputType,
            required: element.required,
            readonly: element.readonly,
            disabled: element.disabled,
            minLength: element.minLength,
            maxLength: element.maxLength,
            minimum: element.minimum,
            maximum: element.maximum,
            pattern: element.pattern,
            options: element.options,
            multiple: element.multiple,
          });
        } else if (element.tableInfo) {
          tables.push({
            ref: element.ref,
            selector: element.selector,
            columns: element.tableInfo.columns,
            rowCount: element.tableInfo.rowCount,
            hasPagination: element.tableInfo.hasPagination,
            paginationInfo: element.tableInfo.paginationInfo,
            hasSorting: element.tableInfo.hasSorting,
            sortableColumns: element.tableInfo.sortableColumns,
            hasFilter: element.tableInfo.hasFilter,
            filterFields: element.tableInfo.filterFields,
            hasEmptyState: false,
            isVirtualList: element.tableInfo.isVirtualList,
          });
        }
      }
      return true;
    };

    const baseElements = await timed(engine.extractPageElements());
    // 最近一次快照的元素：关闭浮层时据此定位关闭控件（零额外采集）
    let lastSnapshotElements: readonly ExploredElement[] = baseElements;
    appendSnapshot(opts.initialState ?? 'base', baseElements);
    // ⚠ 2026-11-11 批3（T3-01）：页面能力集（列表展示 / 筛选查询 / 筛选字段集合）。
    //   纯结构判据，不看任何按钮文案；一次快照算一次，后续快照不重算（base 快照即页面结构本体）。
    const capabilities = detectPageCapabilities(baseElements);
    const baseUrl = opts.url ?? await currentUrl(engine);
    // 目标页绝对 URL：漂移判定基准（点击后导航离开此页 = 菜单行为而非页面功能）

    // 页面反推 actionKind：profile 未分类（other/undefined）时，依据打开页内容保守推断，
    // 纠正"功能点全 other"塌缩（问题④根因之一）。仅升级 other→list/query，二者覆盖键所需的
    // 表格/字段在只读 base 快照中即可观测，不会引入伪造或额外 needs_review（见 deriveCoverageKeys）。
    //
    // ⚠ 2026-11-11 批3（T3-01）：判据由「有表格 ⇒ list，否则有表单 ⇒ query」的**互斥分类**
    //   改为**能力集**（detectPageCapabilities）。互斥分类会把"表格 + 筛选表单"的页面判成纯 list，
    //   筛选维度整段丢失（用户诉求③：列表中应该包含查询）。
    //   现按能力集反推：表格 ⇒ list（筛选维度另由 list.query.field.* 键承载）；
    //   无表格但有筛选表单 ⇒ query。**两条分支不互斥**：hasList/hasQuery 可同时为真。
    if (!actionKind || actionKind === 'other') {
      if (capabilities.hasList) actionKind = 'list';
      else if (capabilities.hasQuery) actionKind = 'query';
    }
    const clickAndCheck = async (selector: string, purpose: 'action' | 'sample' | 'container', currentElements: ExploredElement[], allowSafePathChange = false, fallbackText?: string): Promise<boolean> => {
      // ⛔ 2026-11-15 真机取证修正：sample 目的此前**既不带文本兜底、也只认 data-safe-sample**
      //   ⇒ 行内「编辑」这类真实入口永远点不开（selector 是 DOM 路径，语义层里未必唯一命中）。
      //   正解：sample 目的按**自身文本**回退定位，且安全判定并列「只读打开语义」通道。
      // ⛔ 2026-11-15 真机取证修正（**遍历点击跑偏 ⇒ 遍历整体失效**）：
      //   旧实现对 `purpose==='action'` 一律用 **`opts.actionText`（功能点动作词）** 去
      //   `findCurrentElement` 重新定位 —— 但**全按钮遍历**的候选是页面上**任意**按钮
      //   （如「新增」），动作词却是本功能点的动作（如「用户管理」）。
      //   ⇒ 重新定位按动作词匹配 ⇒ 命中**另一个元素**（真实复现：候选 `#add`「新增」
      //   被重定位成侧栏 li「用户管理」）⇒ 点错元素 ⇒ 离开当前功能页 ⇒ 证据污染。
      //   ⚠ 真机放大效应：遍历会为**每个候选**都按同一个动作词重定位 ⇒
      //   几乎所有遍历点击都落在同一两个元素上 ⇒ 「全按钮遍历」实质失效
      //   （这正是真机「证据只剩 base」的深层原因之一）。
      //   正解：**调用方给了候选自身文本（fallbackText）就优先用它**；
      //   动作入口点击（未传 fallbackText）仍用 `opts.actionText` ⇒ 既有行为零变化。
      const node = purpose === 'action'
        ? findCurrentElement(currentElements, selector, fallbackText ?? opts.actionText)
        : purpose === 'sample'
          ? findCurrentElement(currentElements, selector, fallbackText)
          : findCurrentElement(currentElements, selector);
      // 动作点击 = 基础安全 ∪ 动作级安全的并集：引擎层 runReadOnlyClick（写操作词 + 写请求拦截）
      // 才是安全守门员；动作级 openerIntent 白名单单独会误拒「查询」等普通按钮（真实事故），
      // 而基础安全会误拒「新增/详情」等只读打开器 —— 二者取并集，硬危险词在两路中都被拦截。
      const safe = purpose === 'action'
        ? (isBasicSafeNode(node) || isSafeCurrentNode(node, 'action'))
        : purpose === 'sample'
          ? (isSafeCurrentNode(node, 'sample') || isSafeOpenOnlySampleNode(node))
          : isSafeCurrentNode(node, purpose);
      if (!safe) {
        addUncovered(uncovered, { kind: 'write_required_state', reason: `selector 未匹配当前 ${purpose} 安全语义节点，未点击: ${selector}` });
        return false;
      }
      if (!engine.runReadOnlyClick) {
        addUncovered(uncovered, { kind: 'write_required_state', reason: '引擎未提供可拦截网络和下载的只读点击能力，未点击' });
        return false;
      }
      const effectiveSelector = node?.selector || node?.ref || selector;
      const before = await currentUrl(engine);
      // 单次点击的独立超时护栏：元素不可见/被遮挡时引擎会等满点击超时（实测 15s），
      // 多个候选叠加会吃光功能点预算 → 整个功能点崩溃、证据全空（真实事故）。
      // 超时按「未执行」处理（记 uncovered 并继续下一个候选），不拖垮整体。
      const clickFn = engine.runReadOnlyClick?.bind(engine);
      // ⚠️ 2026-11-15：purpose 契约**保持不变**（action / sample / container）。
      //   曾试过新增 'safe_action' 语义（上游已判语义 ⇒ 引擎只保留硬约束），
      //   但它**破坏了 orchestrator↔engine 的既有契约**：
      //     ① 全部既有单测断言 `runReadOnlyClick(sel, 'action')` ⇒ 大面积回归失败；
      //     ② 引擎侧 `purpose` 是**公开契约**（`ReadOnlyClickPurpose`），
      //        PRD §8.2 只允许 `readOnlyClickPolicy = 'strict' | 'allow_all'` 两个可配置档位
      //        （PRD:688）⇒ 新增第三个 purpose 语义**超出授权范围**。
      //   正解：**不放宽引擎契约**，改为走 PRD 已授权的可配置档位 ——
      //   `readOnlyClickPolicy: 'allow_all'`（前端屏④「只读点击：放行」开关，默认即 allow_all，
      //   见 app/src/context.tsx:595）⇒ 引擎放行「非写操作按钮/链接」，
      //   而**写操作词（提交/保存/删除/导入/导出/发布/审核）、icon-only、表单控件、switch
      //   四道硬约束仍然全部生效** ⇒ AC-12（写操作零点击）不变。
      //   ⇒ 框架渲染的无 href 按钮（真机 ruoyi：`<a class="btn btn-success">新增</a>`）可点开，
      //   create/update 功能点不再结构性 needs_review。
      const clickOnce = async (sel: string): Promise<ReadOnlyClickResult> => {
        if (!clickFn) return { status: 'unsupported', beforeUrl: before, reason: '引擎未提供只读点击能力' };
        const budgetMs = Math.min(8000, Math.max(1500, deadline - Date.now() - 2000));
        try {
          return await withTimeout(clickFn(sel, purpose) as Promise<ReadOnlyClickResult>, budgetMs);
        } catch {
          return { status: 'blocked', beforeUrl: before, reason: `只读点击超时（${budgetMs}ms），按未执行处理` };
        }
      };
      // selector 可能不精确（匹配多个节点）导致 runReadOnlyClick 拒绝：先试节点 selector，
      // 失败时用 Playwright 原生 `tag:has-text("动作文本")` 精确定位重试（allow_all 策略下按钮可点）。
      let result = await clickOnce(effectiveSelector);
      const retryText = fallbackText ?? opts.actionText;
      if (result.status !== 'performed' && (purpose === 'action' || purpose === 'sample') && retryText?.trim()) {
        const escaped = retryText.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
        // ⛔ 2026-11-15 真机取证修正（ruoyi，16 个功能点直接失败）：
        //   语义层 stableSelector 对「无 id / 无 name」的元素只给**标签名路径** ⇒
        //   同一父下多个兄弟元素 selector 完全相同 ⇒ runReadOnlyClick 以
        //   「selector 精确匹配一个节点」为由拒绝点击 ⇒ 入口永远点不开。
        //   正解（**不依赖 selector 唯一性**）：用**精确文本**定位 —— `*:text-is("动作词")`
        //   在整页范围内唯一命中该动作控件（不限标签 ⇒ 不会落到容器上）。
        //   ⚠ 保留旧兜底（`tag:has-text`）作为二次回退 ⇒ 既有行为零回归。
        //   ⚠ sample 目的额外加 `>> nth=0`：行内动作每行一个 ⇒ has-text 会匹配多个。
        const withNth = (loc: string): string => (purpose === 'sample' ? `${loc} >> nth=0` : loc);
        result = await clickOnce(withNth(`*:text-is("${escaped}")`));
        if (result.status !== 'performed' && node?.tag) {
          result = await clickOnce(withNth(`${node.tag}:has-text("${escaped}")`));
        }
      }
      if (result.status !== 'performed') {
        // 通用归因：点击失败且「刚才还能点的节点现在不可见」= 已离开当前功能页
        // （误点导航链接/菜单导致 section 切换或 iframe 重载，真实事故：此后所有按钮点击
        // 都会 15s 超时 → 功能点证据全空）。此时立即恢复基页，让后续候选重新在正确页面上执行。
        const stillVisible = node ? await isNodeStillVisible(engine, node) : true;
        addUncovered(uncovered, {
          kind: 'write_required_state',
          reason: stillVisible
            ? `只读点击被阻止或不支持: ${result.reason ?? result.status}`
            : `点击失败且目标节点已不可见（疑似已离开当前功能页），已恢复基页: ${result.reason ?? result.status}`,
        });
        await resetToBase();
        return false;
      }
      // iframe 形态：点击菜单后内容在 iframe 里加载需 3-5s，300ms 即采集
      // 会拿到空 iframe（真实事故：fields/tables 全空 → 大量「缺少可生成场景」）
      await timed(engine.waitForTimeout(3000));
      const after = await currentUrl(engine);
      if (!after) {
        addUncovered(uncovered, { kind: 'write_required_state', reason: '点击后的 URL/下载/网络副作用观察能力不可用' });
        await resetToBase();
        return false;
      }
      if (!isExpectedPostClickUrl(before ?? baseUrl, after, allowSafePathChange)) {
        addUncovered(uncovered, { kind: 'write_required_state', reason: `安全点击后出现危险或非预期 URL，已停止采集: ${after}` });
        await resetToBase();
        // ⛔ 2026-11-15 安全修复：已落到危险/非预期地址 ⇒ **必须撤回基页**，
        //   否则后续采集会继续发生在危险页上（只读红线失效）。
        await restoreBaseIfLeft(engine, baseUrl);
        return false;
      }
      return true;
    };

    // 恢复「干净的目标基页」：点击打开的浮层（弹窗/抽屉/遮罩）不会随 URL 恢复自动关闭，
    // 会拦截下一次点击（真实系统同理，仅恢复 URL 不够）。entry_click 模式重放菜单点击
    // （保持「点击进入」语义，不直接 navigate 深链）；navigate 模式重新导航目标页。
    const menuSegments = opts.clickSelector?.startsWith('menu:')
      ? opts.clickSelector.slice('menu:'.length).split('>').map((seg) => seg.trim()).filter(Boolean)
      : undefined;
    const resetToBase = async (): Promise<void> => {
      try {
        // ① 优先「点关闭控件」：浮层由本次点击打开，其关闭控件就在该次快照里（零额外采集）
        if (await closeOverlayFromSnapshot(engine, lastSnapshotElements)) return;
        // ② 无浮层或关不掉 → 重放菜单点击重新进入目标页（点击语义，非地址导航）
        if (menuSegments?.length && engine.runReadOnlyClick) {
          const mr = await clickMenuByPath(engine, menuSegments, opts.entryUrl);
          if (mr.status === 'performed') {
            await timed(engine.waitForTimeout(4000));  // iframe 内容页加载需 3-5s
            return;
          }
          addUncovered(uncovered, { kind: 'no_safe_sample', reason: `浮层关闭后重放菜单点击未完成: ${mr.reason ?? mr.status}` });
          return;
        }
        // ③ 两者皆不可 → 诚实记录，不按地址恢复（保持「只点不跳」红线）
        addUncovered(uncovered, { kind: 'no_safe_sample', reason: '浮层无法关闭且本功能点无菜单路径可重放（不按地址恢复）' });
      } catch (e) {
        addUncovered(uncovered, { kind: 'no_safe_sample', reason: `重建基页失败: ${e instanceof Error ? e.message : String(e)}` });
      }
    };

    if (opts.actionSelector) {
      const state = actionKind === 'create' || actionKind === 'detail' || actionKind === 'update' ? actionKind : undefined;
      const actionNode = findCurrentElement(baseElements, opts.actionSelector, opts.actionText);
      // ⛔ 2026-11-15 真机取证修正（ruoyi 角色管理页「修改」功能点永远 needs_review）：
      //   旧实现只认 `data-safe-sample` 显式属性（isSafeCurrentNode(...,'sample')），
      //   而真实系统里进入编辑态的入口是**行内的「编辑/修改」链接**（只打开表单，不写数据）
      //   ⇒ 真实系统永远没有 data-safe-sample ⇒ 每个 update 类功能点必然 no_safe_sample。
      //   现补：允许**只读打开语义**的行内动作作为样例入口（修改/编辑/变更/详情/查看…），
      //   但**硬危险词**（删除/导出/提交/保存…）一律不放行 ⇒ 安全边界不变。
      const sample = actionKind === 'update'
        ? baseElements.find((element) => {
          const node = element as ElementReadOnlySemantics;
          return isSafeCurrentNode(node, 'sample') || isSafeOpenOnlySampleNode(node);
        })
        : undefined;
      // ⛔ 两条通道的安全判据**必须分开**（2026-10-27 批次 A）：
      //   - `clickSelector`（进页面入口，点的是菜单/链接）→ 用**档案原始 kind**（clickAllowanceKind）
      //     走严格 opener 门；档案说 other 就不能凭文本猜着点。
      //   - `actionSelector`（页面内动作按钮，点的是表单入口）→ 用**重判后的 kind**。
      //     理由：此处的真实安全边界由节点级判定 `isSafeCurrentNode` 完整承担 ——
      //     它已拦截硬危险词（提交/保存/删除/导入/导出/审核）、icon-only、行内操作、
      //     表单控件、禁用控件，并显式放行「新增/添加/创建/修改/编辑/详情/查看」这类
      //     只读打开语义（`OPEN_FORM_INTENT`，第 185 行）。
      //     若在此再叠一层「档案必须已分类」的严格门，等于把只读打开表单的入口全部封死
      //     —— 真实后果是「新增/编辑」表单字段永远采不到，用例退化为证据缺失。
      const triggerable = !!state && isSafeActionOpener(actionKind, opts.actionSelector) && isSafeCurrentNode(actionNode, 'action') && (actionKind !== 'update' || !!sample);
      // ⭐ R62：入口 URL 本身就是表单页时，按钮已不在当前视图。
      //   此时「页面已处于表单态」是比「按钮仍在 DOM」更强的行为事实 ⇒ 记入动作状态，
      //   让 deriveCoverageKeys 能派生必填/格式/长度/枚举/入口族（场景不再只剩列表+查询）。
      //   ⛔ 判据在 hasArrivedAtFormState 内，零系统名、零文案清单，且入口节点存在时一律不启用。
      const formArrived = hasArrivedAtFormState(actionNode, baseElements);
      const observed = (!!actionNode && actionNode.interactive && !actionNode.isFormControl) || formArrived;
      actionEntries.push({ actionKind, ref: opts.actionSelector, selector: opts.actionSelector, text: opts.actionText, triggerable, observed });
      // ⛔ 2026-11-15 真机取证修正（ruoyi 38 个 create/update 功能点全灭的最后一环）：
      //   PRD **AC-12「写操作零点击」** ⇒ 点开「新增 / 修改」表单属于**写操作入口**，
      //   平台**不允许**点击（引擎层写请求拦截 + 客户端写入守卫双重兜底）。
      //   而下游两处都要求 states 里含 create/update：
      //     ① stage-case 证据门 `requiredActionState`（缺 ⇒ 「证据缺少create动作状态」）；
      //     ② 场景派生 `states.includes(actionKind)`（缺 ⇒ create/update 场景**永不生成**）。
      //   ⇒ 若只认「点开表单才算状态」，则 PRD 自身要求的零点击与场景生成**互斥**。
      //   正解：**动作入口已观察**（控件在目标页可见可交互，observed=true）即记该动作状态。
      //   判据只用「入口控件是否存在且可交互」这一**结构事实**（零系统指纹、零中文词表）。
      //   ⚠ 诚实性边界：字段证据仍取**页面上真实可见的具名字段**（下方 snapshot 采集），
      //     不虚构表单字段 ⇒ PRD FR-10「无真实字段证据不得虚构边界/异常场景」不受影响。
      if (observed && state && !states.includes(state)) {
        states.push(state);
        // ⚠ 措辞必须与既有「写操作入口按红线拒绝」的可选缺口**同前缀**
        //   （`isOptionalGap` 判据：kind='write_required_state' 且 reason 以
        //    「只读点击被阻止或不支持」开头且不含危险/非预期/跨源），
        //   否则这条**说明性**信息会被当成「证据缺口」把整份证据拉成 needs_review。
        addUncovered(uncovered, {
          kind: 'write_required_state',
          reason: formArrived
            ? `只读点击被阻止或不支持: ${state} 页面已进入表单态，动作入口无需再点开；字段证据取当前页可见具名字段`
            : `只读点击被阻止或不支持: ${state} 动作入口按写操作零点击红线未点开表单；字段证据取页面可见具名字段`,
        });
      }
      if (triggerable && state) {
        // ⚠ 2026-11-15：文本兜底用**样例节点自身的文本**（如行内「编辑」），
        //   而不是档案动作词（如「修改」）—— 两者措辞常不同，用错就定位不到。
        const sampleSelected = actionKind !== 'update' || await clickAndCheck(
          sample!.selector || sample!.ref || '',
          'sample',
          baseElements,
          false,
          (sample!.text ?? '').trim() || undefined,
        );
        // 记录点击前的 URL：动作入口若跳到**独立路由页**（如「新增」→ /add），
        // 这是该动作的正常形态（表单页就是要换页），此时采新页字段是对的；
        // 但若跳到的是**别的功能页**（如把菜单项当成了动作入口），采了就是串页污染。
        const urlBeforeAction = await currentUrl(engine);
        if (sampleSelected && await clickAndCheck(opts.actionSelector, 'action', baseElements, true)) {
          const urlAfterAction = await currentUrl(engine);
          // 换页判定（与遍历路径一致）：同源换页 + 动作文本是只读打开语义 → 视为「打开了该动作页」，采；
          // 否则视为串页 → 不采。
          const openedActionPage = OPEN_FORM_INTENT.test(opts.actionText ?? '')
            && !DANGEROUS_CLICK.test(opts.actionText ?? '');
          const changedPage = !!urlBeforeAction && !!urlAfterAction
            && /^https?:/i.test(urlAfterAction) && !sameDocUrl(urlBeforeAction, urlAfterAction);
          if (!changedPage || openedActionPage) {
            try {
              if (appendSnapshot(state, await timed(engine.extractPageElements()))) {
                actionStatesWithSnapshot.add(state);
              }
            } finally {
              await restoreAndVerifyBase(engine, baseUrl, uncovered);
            }
          } else {
            await restoreAndVerifyBase(engine, baseUrl, uncovered);
            addUncovered(uncovered, { kind: 'write_required_state', reason: `动作入口跳到了其他页面（${urlAfterAction}），未采集其内容以防串页污染` });
          }
        }
      } else if (actionKind === 'update' && !formArrived) {
        addUncovered(uncovered, { kind: 'no_safe_sample', reason: '修改入口未找到可安全前置的样例行（无 data-safe-sample 属性，且当前页未找到只读打开语义的动作入口）' });
      } else if (state && !formArrived) {
        // ⛔ 2026-11-15 真机取证修正：**诊断必须与判定同口径** ——
        //   打出**判定实际用的那批候选**（同一份 norm/包含规则），
        //   否则日志报的原因与真实失配点对不上，排查会被严重误导。
        const label = (opts.actionText ?? '').trim();
        const norm = (v: string): string => String(v ?? '').replace(/\s+/g, '').toLowerCase();
        const target = norm(label);
        const cands = target
          ? baseElements.filter((el) => {
            const t = norm(`${el.text ?? ''} ${el.label ?? ''}`);
            if (!t) return false;
            return t.includes(target) || target.includes(t);
          })
          : [];
        console.log(
          `[explore-evidence] 入口未触发：featureId=${opts.featureId} kind=${actionKind}`
          + ` actionSelector=${opts.actionSelector} actionText=${label}`
          + ` baseElements=${baseElements.length} 文本候选=${cands.length}`
          + ` actionNode=${actionNode ? `${actionNode.tag}/${String(actionNode.text ?? '').trim().slice(0, 12)}` : 'NONE'}`
          // ⚠ 2026-11-22 R53 真机诊断（**只加可观测，不改任何判据**）：
          //   `文本候选=0` 有两个完全不同的根因 ——「菜单没落地到目标页」与
          //   「按钮在 iframe 内没被采进 baseElements」。旧日志只有数字，两者不可分。
          //   打出当前页前若干个可见元素文本，即可判断采到的是壳页 / 目标页 / 空 iframe。
          + ` 元素样例=${JSON.stringify(baseElements.slice(0, 16).map((c) => String(c.text ?? c.label ?? '').trim().slice(0, 12)).filter(Boolean))}`
          // ⚠ 2026-11-22 R56 真机：只打前 16 个文本仍看不出「按钮到底在不在采集范围内」。
          //   打出全部**可交互元素**的文本与 selector，可直接区分两种情况：
          //     ① 按钮在页面上但 extractPageElements 没穿透到 iframe ⇒ 交互元素列表里没有；
          //     ② 按钮根本不在当前视图（落到了详情页 / 另一个 tab）⇒ 列表里有别的按钮。
          + ` 交互元素=${JSON.stringify(baseElements.filter((c) => c.interactive).slice(0, 30).map((c) => ({ t: String(c.text ?? c.label ?? '').trim().slice(0, 14), s: String(c.selector ?? '').slice(0, 46) })))}`
          + ` 候选=${JSON.stringify(cands.slice(0, 3).map((c) => ({ tag: c.tag, interactive: c.interactive, text: String(c.text ?? '').trim().slice(0, 10), sel: String(c.selector ?? '').slice(0, 40) })))}`,
        );
        addUncovered(uncovered, { kind: 'write_required_state', reason: observed ? `${state} 入口不是允许的只读打开入口` : `${state} 入口 selector 未匹配当前页面节点，未采集状态` });
      }
    }

    // ②-extra-b 有界全按钮遍历（用户要求：点击里面所有按钮查看功能）：页面上全部可见、
    // 非写操作按钮逐个点击 + 快照（指纹去重、菜单漂移自动识别并恢复、查询等普通按钮全部覆盖）。
    // 写操作词（提交/保存/删除/导入/导出/发布/审核/修改/编辑）一律不碰 —— 安全红线；
    // 引擎层 runReadOnlyClick（写请求拦截 + 下载/弹窗拦截）兜底。
    if (states.length < budget.maxStates) {
      const createIntent = /新增|添加|创建|新建|录入|登记/i;
      const updateIntent = /修改|编辑|变更/i;
      const detailIntent = /详情|查看|明细|预览|查阅|打开/i;
      // **提交类**写操作词：点了就会写数据，红线不碰。新增/修改/详情等「打开类」不在此列
      //（打开表单≠提交，引擎层写请求拦截兜底）—— 否则这些按钮永远进不了候选。
      const writeWords = /提交|保存|删除|移除|导入|导出|发布|审核|清空|重置|登录|退出|send|submit|save|delete|logout/i;
      const candidates = baseElements.filter((element) => {
        const text = `${element.text ?? ''} ${element.label ?? ''}`.trim();
        if (!element.interactive || element.isFormControl || element.disabled) return false;
        // 排除 Tab/折叠等容器节点（由下方容器循环单独处理，避免重复点击同一节点）
        if ((element.containers ?? []).some((container) => container.kind === 'tab' || container.kind === 'collapse')) return false;
        if (!text || writeWords.test(text)) return false;
        // ⛔ 2026-11-09 真机取证修正：排除**纯数字文本**的元素（序号/ID/数量等数据单元格）。
        //   真实事故：OA 列表的序号列被语义层标为可交互 ⇒ 被当成功能按钮采集
        //   ⇒ actionEntries 里出现 text='50'/'3' 这类**行号**，
        //   既丢失了真实按钮文本（如「查询」），也让下游 AI 安全门失去锚点来源。
        //   判据：动作控件的文本是**动作词**，纯数字只可能是**数据值**（通用形态，非系统指纹）。
        if (isDataValueElement(text)) return false;
        // 排除导航/结构标签：链接与列表项是「进入另一个页面」的入口，不是本页功能按钮。
        // 误点会离开当前功能页（真实事故：点侧栏菜单 li → 内容整页被换 → 后续按钮全部
        // 点不到 / 15s 超时 → 功能点证据只剩 base）。判据是 HTML 标签语义
        // （a/link=链接、li/ul/ol/dl/dd/dt/nav=导航列表结构、table 系=数据容器），
        // 与任何具体系统无关，非写死。动作控件一律是 button/input/[role=button]/span/div 等。
        if (isNavigationElement(element)) return false;
        // 语义层已判定为「导航/填写」的元素一律不作为功能按钮遍历：a→navigate、
        // input/select/textarea→fill。命令式菜单（`<a href="javascript:;" onclick="goMenu()">`
        // 「在线/注销/系统管理」等）也属此类 —— 只看 href 会把它们误当动作按钮反复点空
        //（真实事故：候选里塞满顶栏部件与菜单，点不动 → 反复重放菜单 → 预算耗尽）。
        if (element.suggestedAction && element.suggestedAction !== 'click') return false;
        return true;
      });
      const seenSelector = new Set<string>();
      for (const candidate of candidates) {
        if (states.length >= budget.maxStates) break;
        const selector = candidate.selector || candidate.ref;
        if (!selector || seenSelector.has(selector)) continue;
        const text = `${candidate.text ?? ''} ${candidate.label ?? ''}`.trim();
        // 新增/修改/详情入口按动作类型专项采集；普通按钮（查询等）按 views 采集 —— 全部覆盖。
        // 「修改」与「新增」同性质（只打开编辑表单），必须同样纳入遍历，否则修改态字段采不到。
        const discoveredKind: ActionKind | undefined = createIntent.test(text)
          ? 'create'
          : updateIntent.test(text)
            ? 'update'
            : detailIntent.test(text)
              ? 'detail'
              : undefined;
        // 同一动作类型仅采集一个入口（避免重复采集同一模态/详情）。
        // ⭐ R39：判重依据改为「**是否真的采过该动作的表单快照**」，
        //   而非 `states.includes(...)` —— 后者会被「入口可见」的预记账提前满足，
        //   使表单入口被永久跳过（真机 62/74 功能点采不到写表单字段的根因）。
        if (discoveredKind && actionStatesWithSnapshot.has(discoveredKind)) continue;
        seenSelector.add(selector);
        // 漂移判定基准 = **点击前实际所在的主文档 URL**，不是功能页地址。
        // 原因（真实事故）：iframe 形态下主文档恒为系统入口 /index，功能页地址（/system/user）
        // 永远与它不相等 → 每点一次页内按钮都被判「漂移」→ 证据里只剩 base
        // （点新增 performed、11 个字段已采到，却一行没进）。
        const urlBeforeAction = await currentUrl(engine);
        if (!(await clickAndCheck(selector, 'action', baseElements, true, text))) continue;
        // 点击导致主文档导航离开 = 「切换到另一个页面」而非「页面内功能」（侧栏菜单等），
        // 不采集（防止串页污染）、立即恢复基页。SPA hash 路由的换页由下面的身份判定兜底。
        //
        // ⚠ 例外（批次 D，2026-10-27）：后台的「新增/编辑」常是**独立路由页**
        // （如 /system/user/add），点击后主文档 URL 必然变化 —— 若一律判「换页」跳过，
        // 新增表单字段就永远采不到（真实系统必现，用例全部退化为证据缺失）。
        // 区分判据（**通用语义**，不涉及任何系统特征）：
        //   动作文本命中「只读打开语义」（新增/添加/创建/修改/编辑/详情/查看…）
        //   ⇒ 换页是「打开了该动作的目标页面」，**在新页采一次快照**；
        //   否则（侧栏菜单项、面包屑、树节点等）仍判换页并跳过，防串页污染。
        const curAfterClick = await currentUrl(engine);
        const openedActionPage = OPEN_FORM_INTENT.test(text) && !DANGEROUS_CLICK.test(text);
        if (urlBeforeAction && curAfterClick && /^https?:/i.test(curAfterClick)
          && !sameDocUrl(urlBeforeAction, curAfterClick) && !openedActionPage) {
          await resetToBase();
          continue;
        }
        const state2: FeatureEvidence['states'][number] = discoveredKind ?? 'views';
        // 指纹变化才采集：弹窗打开/Tab 切换/表格刷新都会产生新状态
        const afterElements = await timed(engine.extractPageElements());
        const identityKept = isSamePageIdentity(pageIdentity(baseElements), pageIdentity(afterElements));
        if (!identityKept && !openedActionPage) {
          // 点击把内容整个换掉了 = 这是「切换到另一个页面」而非「页面内功能」
          // （侧栏菜单项、面包屑、树节点等）。不采集串页内容，立即恢复基页。
          await resetToBase();
          continue;
        }
        // openedActionPage（只读打开语义的动��打开了独立路由页，如「新增」→ /add）：
        // 允许采快照 —— 新页的表单字段正是该动作要采的证据。
        // 状态名用该动作语义（create/update/detail），覆盖键才能正确派生。
        if (appendSnapshot(state2, afterElements)) {
          if (discoveredKind) actionStatesWithSnapshot.add(discoveredKind);
          actionEntries.push({ actionKind: discoveredKind ?? 'other', ref: selector, selector, text, triggerable: true, observed: true });
          // 反推：原 other/undefined 且发现新增入口时，升级为 create 以便覆盖键正确生成
          if ((!actionKind || actionKind === 'other') && discoveredKind === 'create') actionKind = 'create';
          await resetToBase();
        }
      }
    }

    const queuedContainers = baseElements.flatMap((element) => element.containers ?? []);
    const visitedContainers = new Set<string>();
    for (let index = 0; index < queuedContainers.length; index++) {
      const container = queuedContainers[index];
      if (visitedContainers.has(container.selector) || !(container.kind === 'tab' || container.kind === 'collapse') || container.expanded !== false) continue;
      visitedContainers.add(container.selector);
      if (DANGEROUS_CLICK.test(container.selector) || UNSAFE_CLICK.test(container.selector)) continue;
      if (states.length >= budget.maxStates) {
        addUncovered(uncovered, { kind: 'budget_exceeded', reason: `状态采集达到上限 ${budget.maxStates}` });
        break;
      }
      const containerNode = findCurrentElement(baseElements, container.selector);
      if (!await clickAndCheck(container.selector, 'container', baseElements)) break;
      try {
        const snapshot = await timed(engine.extractPageElements());
        appendSnapshot('views', snapshot);
        for (const element of snapshot) queuedContainers.push(...(element.containers ?? []));
      } finally {
        // Tab/折叠只恢复自身原状态；不会触碰保存、提交或任意行内操作。
        if (containerNode && engine.runReadOnlyClick) {
          const restored = await timed(engine.runReadOnlyClick(container.selector, 'container'));
          if (restored.status !== 'performed') addUncovered(uncovered, { kind: 'write_required_state', reason: `容器状态无法安全恢复: ${restored.reason ?? restored.status}` });
        }
      }
    }

    const virtualSelectors = raw
      .filter((element) => element.tableInfo?.isVirtualList || element.containers?.some((container) => container.kind === 'virtual_list'))
      .map((element) => element.tableInfo?.isVirtualList ? element.selector : element.containers?.find((container) => container.kind === 'virtual_list')?.selector)
      .filter((selector): selector is string => !!selector);
    for (const selector of new Set(virtualSelectors)) {
      let stable = false;
      for (let step = 0; step < budget.maxVirtualScrollSteps; step++) {
        try {
          const moved = await timed(engine.evaluate<boolean>(
            '(target) => { const element = document.querySelector(target); if (!element) return false; const previous = element.scrollTop; element.scrollTop += Math.max(element.clientHeight, 1); return element.scrollTop !== previous; }',
            selector,
          ));
          if (!moved) {
            stable = true;
            break;
          }
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error);
          addUncovered(uncovered, /timeout/i.test(reason)
            ? { kind: 'budget_exceeded', reason: `虚拟列表采集超时: ${reason}` }
            : { kind: 'write_required_state', reason: `虚拟列表 ${selector} 的安全滚动/副作用观察能力不可用` });
          stable = true;
          break;
        }
        await timed(engine.waitForTimeout(150));
        if (!appendSnapshot('views', await timed(engine.extractPageElements()))) {
          stable = true;
          break;
        }
      }
      if (!stable) addUncovered(uncovered, { kind: 'budget_exceeded', reason: `虚拟列表滚动达到上限 ${budget.maxVirtualScrollSteps}` });
    }

    const coverageKeys = deriveCoverageKeys(fields, tables, actionKind, states, actionEntries, capabilities);
    const uniqueContainers = containers.filter((container, index, all) => all.findIndex((item) => item.kind === container.kind && item.selector === container.selector) === index);
    const uniqueUncovered = uncovered.filter((item, index, all) => all.findIndex((other) => other.kind === item.kind && other.reason === item.reason) === index);
    const observed = fields.length > 0 || tables.length > 0 || uniqueContainers.length > 0;
    // needs_review 判定：仅当「无可观测证据」或存在非点击类缺口时阻断 ——
    // 已观测到表格/字段/容器、且全部缺口只是可选点击未执行（如全局部件快照定位失败、
    // 写操作入口按红线拒绝）时，证据足以生成覆盖键：失败项保留在 uncovered 诚实展示，
    // 不阻断用例生成（真实事故：topbar 部件点击失败把整份含真实表格列的证据拉成 needs_review）。
    // 安全红线类停止（危险/非预期 URL、跨源跳转）不属于可选缺口 —— 必须阻断
    const isOptionalGap = (item: { kind: string; reason: string }): boolean =>
      item.kind === 'write_required_state'
      && /^只读点击被阻止或不支持/.test(item.reason)   // 遍历中的可选点击失败（快照定位/引擎拒绝）
      && !/危险|非预期|跨源/.test(item.reason);        // 安全红线类停止必须阻断
    const onlyOptionalClickGaps = observed && uniqueUncovered.every(isOptionalGap);
    const needsReview = uniqueUncovered.length > 0 && !onlyOptionalClickGaps;

    const evidence: FeatureEvidence = {
      featureId: opts.featureId,
      actionKind,
      ...(opts.systemId ? { systemId: opts.systemId } : {}),
      ...(opts.featureRevision ? { featureRevision: opts.featureRevision } : {}),
      pageUrl: opts.pageUrl ?? opts.url,
      ...(opts.pageEntry ? { pageEntry: opts.pageEntry } : {}),
      states,
      fields,
      tables,
      actionEntries,
      containers: uniqueContainers,
      evidenceLevel: needsReview ? 'needs_review' : observed ? 'observed' : 'derived',
      coverageKeys,
      needsReview,
      ...(needsReview ? { reviewReason: uniqueUncovered.map((item) => item.reason).join('; ') } : {}),
      uncovered: uniqueUncovered,
    };

    // ④ 三重保护：契约校验，失败置 needsReview（不得伪装覆盖）
    const parsed = FeatureEvidenceSchema.safeParse(evidence);
    if (!parsed.success) {
      return needsReviewEvidence(opts, `FeatureEvidence 契约校验失败: ${parsed.error.message}`, {
        ...evidence,
        evidenceLevel: 'needs_review',
        needsReview: true,
      });
    }
    return { evidence: parsed.data, raw };
  } catch (e) {
    const detail = e instanceof Error ? e.message : String(e);
    // ⛔ 浏览器实例不可用（profile 被占 / 连接断开）⇒ **向上抛出**让批量层熔断。
    //   旧实现在此一律转成 needs_review 并继续下一个功能点 ⇒ 逐功能点空转
    //   （24 个功能点 × 多次导航 × ~15s ≈ 14 分钟），前端永远「生成中」，最终 0 元素。
    if (isBrowserUnavailableError(e)) throw e;
    const reason = `功能点证据采集异常: ${detail}`;
    return needsReviewEvidence(opts, reason, /timeout/i.test(detail) ? { uncovered: [{ kind: 'timeout', reason }] } : undefined);
  }
}

/**
 * T4：按 featureId 隔离的页面证据采集（替代旧 exploreByFeaturePaths 的全局合并）。
 * 逐功能点独立抽取 → Record<featureId, FeatureEvidence>（隔离，杜绝跨功能点串用）；
 * 同时返回扁平 elements 供 stage-case 旧路径消费（T6 迁移到 evidence 后可弃）。
 * - 保留 click: SPA 定位符路径（点击打开菜单常驻页）；
 * - 外链（非系统域名）跳过，避免导航到 bogus 地址挂死；
 * - 任一功能点失败仅告警跳过，不中断整体。
 */
export async function exploreFeatureEvidenceMap(
  engine: McpEngine,
  opts: FeatureEvidenceMapOptions,
): Promise<{ evidence: Record<string, FeatureEvidence>; elements: ExploredElement[] }> {
  const { featurePaths, featureTable, featureProfiles, selectedModuleIds, scope, baseUrl, logger, timeoutMs, budget, featureIds, systemId, featureRevision, crossPathNavigation = 'allow', onEvidence, isCancelled, perFeatureHardTimeoutMs: injectedHardTimeoutMs } = opts;
  const evidence: Record<string, FeatureEvidence> = {};
  const elements: ExploredElement[] = [];
  const log = logger ?? { info: () => {}, warn: () => {} };
  if (!featurePaths && !(featureProfiles ?? []).some((profile) => profile.pageUrl || profile.sourceSelector || profile.clickSelector)) {
    return { evidence, elements };
  }

  const FC = DEFAULT_FEATURE_COLUMNS;
  const profilesById = new Map((featureProfiles ?? []).map((profile) => [profile.featureId, profile]));
  const scopeAll = scope === 'all' || !selectedModuleIds || selectedModuleIds.length === 0;

  // 计算生成范围内的测试点标识集合
  // 约定：featureTable 形态为 [[...行]]（外层再包一层），与 exploreByFeatureNames / stageCase 一致，用 .flat() 取行
  const inScopeIds = new Set<string>();
  for (const r of featureTable.flat()) {
    const id = r[FC.testPointId] ?? '';
    if (!id) continue;
    if (featureIds && !featureIds.has(id)) continue;
    const profile = profilesById.get(id);
    // 跳过「没有真实页面可探索」的功能点。
    //
    // ⛔ 2026-10-27 真机修复：旧实现是 `profile.source !== 'web'` 一刀切，
    //   把 **manual（人工补录）**也一起排除了 —— 语义误判：
    //   `source` 表达的是「功能点从哪来」（人工补录 / 设计稿 / 网页探索），
    //   **不是**「能不能探索」。人工补录的功能点照样在真实页面上
    //   （带真实 URL 与真实按钮 selector），完全可以也应该二次探索。
    //   真实事故：ruoyi 全部功能点为 manual 来源 ⇒ 13/13 被跳过 ⇒ 零证据，
    //   表现为「二次探索只点了菜单、什么字段都没采到」。
    //
    // 正解按「**有没有真实落地页**」判定（通用，不依赖来源名）：
    //   - design: 开头（openapi / workflow）⇒ 来自设计稿，没有可点的页面 ⇒ 跳过；
    //   - 有 sourceSelector（菜单路径/动作 selector）或 pageUrl ⇒ 有真实页面 ⇒ 纳入范围
    //     （**人工补录 manual 的功能点也在此列** —— 它照样在真实页面上）；
    //   - 三者皆无 ⇒ 无从进入 ⇒ 跳过（避免对空档案做无意义的探索）。
    // ⭐ 2026-11-27 全量探索配套：契约 `FeatureSource = web|openapi|workflow|manual`。
    //   只有 web / manual 才可能有真实可点页面；设计稿来源（openapi/workflow/design）
    //   无页面 ⇒ 排除。白名单语义（「谁有真实页面」），零系统名/文案/类名（HARD RULE #0）。
    //   source 省略 ⇒ 按既有 Web 输入处理（契约语义）。与 orchestrator 私有方法 hasPageHint 同源。
    if (profile?.sourceSelector?.startsWith('design:')) continue;
    if (profile?.source && profile.source !== 'web' && profile.source !== 'manual') continue;
    // 页面线索可能落在档案上，也可能落在 featurePaths 上（测试/旧数据只给后者）。
    const pageHint = profile?.sourceSelector || profile?.pageUrl || featurePaths?.[id];
    if (!pageHint) continue;
    if (scopeAll) {
      inScopeIds.add(id);
      continue;
    }
    const sub = r[FC.subModule];
    const main = r[FC.mainModule];
    if (selectedModuleIds!.includes(sub) || selectedModuleIds!.includes(main)) inScopeIds.add(id);
  }

  const norm = (u: string): string => {
    if (/^https?:\/\//i.test(u)) return u;
    if (baseUrl) {
      if (u.startsWith('/')) {
        // 相对路径必须用 baseUrl 的 origin 拼接：capturedUrl 可能是 /index 等子路径，
        // 直接用 baseUrl 全串会把子路径误当前缀（如 /index + /system/user = /index/system/user）。
        try {
          return new URL(u, new URL(baseUrl).origin).href;
        } catch {
          return baseUrl.replace(/\/$/, '') + u;
        }
      }
      // 纯 hash 定位符（#/a/b）同文档切换，用 baseUrl 补全
      if (u.startsWith('#')) return baseUrl.replace(/\/$/, '') + u;
    }
    return u;
  };
  const hostOf = (u: string): string | null => {
    try {
      return new URL(u).host;
    } catch {
      return null;
    }
  };
  /** 同文档判定：同 origin+pathname+search（仅 hash 可能不同）。SPA hash 路由切换不重载、会话安全，可安全导航；跨路径页面不直接打开。 */
  const isSameDocUrl = (a: string, b: string): boolean => {
    try {
      const ua = new URL(a);
      const ub = new URL(b);
      return ua.origin === ub.origin && ua.pathname === ub.pathname && ua.search === ub.search;
    } catch {
      return false;
    }
  };

  /**
   * 保证「可从入口开始点菜单」，但**不无条件整页 reload**。
   *
   * 真实事故（用户可见症状：每采一个功能点地址栏就跳回首页）：
   *   旧实现在每个功能点前后都 `engine.navigate(baseUrl)`。在 iframe/多标签形态下，
   *   整页 reload 会连带重建菜单 iframe 与页签容器 —— 已展开的父菜单被收起、
   *   浮层状态丢失，下一段菜单点击找不到目标，只能再次 reload，形成
   *   「回首页 → 菜单点不动 → 再回首页」的循环；同时每次 reload 吃掉数秒预算，
   *   后面按钮的点击预算被压缩甚至超时（证据里表现为按钮没点上）。
   *
   * 正确做法（通用判据，无系统指纹）：
   *   - 当前仍在入口同文档（同 origin+path）→ 不动它，直接点菜单；
   *   - 仅当确实离开了入口文档（如被重定向到登录页/错误页/别的路径）才导航回入口；
   *   - 浮层残留由调用方的 closeOverlayFromSnapshot / 菜单重放通道处理，不靠整页刷新。
   * 返回 true 表示确实执行了导航（调用方据此更新 lastPageUrl）。
   */
  const ensureEntryReachable = async (): Promise<boolean> => {
    if (!baseUrl || !isSafeNavigationUrl(baseUrl)) return false;
    const cur = await currentUrl(engine);
    // 已在入口同文档：菜单常驻可点，无需任何导航
    if (cur && isSameDocUrl(baseUrl, cur)) return false;
    // 落在登录页：整页导航回不去，交给上层的登录态处理，不做无效 reload
    if (cur && isLoginPageUrl(cur)) return false;
    try {
      await engine.navigate(baseUrl);
      return true;
    } catch (e) {
      // ⛔ 浏览器实例不可用（profile 被占 / 连接断开 / 实例已关闭）⇒ **重试无意义**。
      //   旧实现只记 warn 并继续下一个功能点 ⇒ 24 个功能点 × 多次导航 ≈ 14 分钟，
      //   前端永远「生成中」，且最终 0 元素（浏览器根本没起来）。
      //   正解：**向上抛出**，由批量层熔断并如实记录原因。
      if (isBrowserUnavailableError(e)) throw e;
      log.warn('orchestrator', `回到系统入口失败: ${e instanceof Error ? e.message : String(e)}`);
      return false;
    }
  };

  // 系统域名判定：优先 baseUrl 的 host；否则取候选 URL 中出现最多的 host（剔除外链）。
  let systemHost = baseUrl ? hostOf(baseUrl) : null;
  if (!systemHost) {
    const hostCounts = new Map<string, number>();
    for (const id of inScopeIds) {
      const u = featurePaths?.[id] ?? profilesById.get(id)?.pageUrl;
      if (!u || u.startsWith('click:')) continue;
      if (!/^https?:\/\//i.test(u.trim())) continue; // 伪 URL（javascript: 等）不参与域名统计
      const h = hostOf(norm(u));
      if (h) hostCounts.set(h, (hostCounts.get(h) ?? 0) + 1);
    }
    let best: string | null = null;
    let bestN = 0;
    for (const [h, n] of hostCounts) {
      if (n > bestN) {
        bestN = n;
        best = h;
      }
    }
    systemHost = best;
  }

  // 点击定位符（click:）需先回到系统首页（菜单常驻可点）
  const clickLocators = [...inScopeIds]
    .map((id) => featurePaths?.[id] ?? profilesById.get(id)?.pageUrl)
    .filter((u): u is string => !!u && u.startsWith('click:'))
    .map((u) => u.slice('click:'.length));
  if (clickLocators.length > 0 && baseUrl && isSafeNavigationUrl(baseUrl)) {
    try {
      // 不再无条件 reload：已在入口同文档时保持现状（菜单常驻可点）
      await ensureEntryReachable();
    } catch (e) {
      // 浏览器实例不可用 ⇒ 后续所有功能点都采不到，直接熔断（见下方熔断说明）
      if (isBrowserUnavailableError(e)) {
        log.warn('orchestrator', `浏览器实例不可用，中止二次探索: ${e instanceof Error ? e.message : String(e)}`);
        markAllNeedsReview(inScopeIds, profilesById, evidence, '浏览器实例不可用（浏览器 profile 被占用或实例已断开），本次二次探索无法执行；请关闭占用该浏览器的窗口后重试');
        return { evidence, elements };
      }
      /* 其他导航失败忽略，交由下方点击兜底 */
    }
  }

  // 同页面功能点共享一次导航（参考 D:\\Test 逐页面采集）：按 norm URL 分组，避免 48 个功能点逐页导航导致卡死/超慢。
  let lastPageUrl = '';
  // ⚠ 2026-11-09 真机取证：加**进度日志**（每 10 个功能点一条）。
  //   真实事故：二次探索主体此前**完全静默**（只有 log.info/warn，不写后端日志）
  //   ⇒ 真机看到「二次探索进行中…」心跳但**不知道跑到哪**、跑了多少功能点、
  //   是否在推进 ⇒ 无法判断「是慢」还是「卡住」。
  //   正解：进度日志写 stdout（后端日志可见），每 10 个功能点 + 每 30 秒一条。
  let progressCounter = 0;
  let lastProgressAt = Date.now();
  /**
   * ⭐ R30-4 真机取证（2026-11-16）：**单点硬超时**。
   * `exploreFeatureEvidence` 内部 `timed()` 只包住部分 await，仍有裸 await
   * （入口落地信号、ensureEntryReachable、当前页兜底等）；某一环的 MCP 通道僵死时
   * 整个 for 循环会永久卡住，只剩总预算心跳（真机 741s+ 零操作日志）。
   * 正解：在批量层给**每个功能点整体**兜一层超时，保证「挂一个点」不拖死整批。
   * 阈值取「配置值 / 默认 60s」与 150s 的较大值 —— 真机慢页面实测 27~60s，留 2.5x 余量。
   */
  const perFeatureHardTimeoutMs = injectedHardTimeoutMs ?? Math.max(timeoutMs ?? DEFAULT_FEATURE_EVIDENCE_BUDGET.timeoutMs, 150_000);
  const reportProgress = (id: string, done: number, total: number, elapsedMs?: number): void => {
    const now = Date.now();
    if (done % 10 !== 0 && now - lastProgressAt < 30_000) return;
    lastProgressAt = now;
    console.log(`[explore-evidence] 进度 ${done}/${total}（最近功能点=${id}${elapsedMs !== undefined ? `，本点耗时 ${Math.round(elapsedMs / 1000)}s` : ''}）`);
  };

  for (const id of inScopeIds) {
    // R11：总预算耗尽 ⇒ 立即停止逐点循环（已采证据照常返回并落库，不整批丢弃）。
    if (isCancelled?.()) {
      console.log(`[explore-evidence] 已取消（预算耗尽），停止逐点循环；已采 ${Object.keys(evidence).length} 个功能点`);
      break;
    }
    progressCounter += 1;
    const featureStartAt = Date.now();
    reportProgress(id, progressCounter, inScopeIds.size);
    // ⚠ 2026-11-09：循环开头打一行（continue 也会经过这里）⇒ 真机能看到每个功能点的结局与耗时
    console.log(`[explore-evidence] 开始处理功能点 ${id}（${progressCounter}/${inScopeIds.size}）`);
    const profile = profilesById.get(id);
    // ⚠ 2026-10-30 真机取证修正：**「可导航入口」只认 http(s) URL 或 click: 定位器**。
    //   真实事故（OA）：菜单 href 是 `javascript:;` ⇒ profile.pageUrl 落盘为该伪 URL
    //   ⇒ 旧实现把它当「页面地址」⇒ 归一化后仍非 http ⇒ 命中 `!/^https?:\/\//i.test(nu)` 的
    //   **静默 continue** ⇒ 该功能点**根本没进到下方的 `menu:` 菜单路径点击逻辑**
    //   ⇒ 27 个功能点里 26 个（pageUrl 全是 `javascript:;`）全部采不到证据
    //   ⇒ needs_review 占比 70%+，只剩少数「顶栏部件」能命中。
    //   正解：伪 URL（javascript: / # / mailto: 等）**视为「没有页面 URL」**，
    //   回落到「有 sourceSelector(菜单路径) / clickSelector 就用系统入口 baseUrl」。
    //   判据是**URL 结构事实**（协议 + 形态），零系统指纹（HARD RULE #0）。
    const isNavigableLoc = (u: string | undefined): u is string =>
      !!u && (u.startsWith('click:') || /^https?:\/\//i.test(u.trim()));
    const rawLoc = featurePaths?.[id] ?? profile?.pageUrl ?? undefined;
    const loc = isNavigableLoc(rawLoc)
      ? rawLoc
      : ((profile?.sourceSelector || profile?.clickSelector) ? baseUrl : undefined);
    if (!loc) {
      console.log(`[explore-evidence] 功能点 ${id} 跳过：缺少安全页面 URL（rawLoc=${String(rawLoc).slice(0, 40)}，sourceSelector=${String(profile?.sourceSelector ?? '').slice(0, 40)}）`);
      evidence[id] = needsReviewEvidence({ featureId: id, actionKind: profile?.actionKind }, '缺少安全页面 URL，无法采集功能点证据').evidence;
      continue;
    }
    if (rawLoc && !isNavigableLoc(rawLoc)) {
      // 保留可观测性：伪 URL 不再静默吞掉（否则线上完全看不出为何整批零采集）。
      log.info('orchestrator', `feature ${id} 页面地址为非可导航形式（${String(rawLoc).slice(0, 24)}），改用菜单路径入口`);
    }

    let nu = '';
    if (!loc.startsWith('click:')) {
      nu = norm(loc);
      // 相对路径（/system/user、logout 等）基于系统入口解析为绝对 URL —— 旧逻辑在此
      // 静默 continue，整批功能点零导航零采集（真实事故：23/23 全灭且无任何日志）
      if (nu && !/^https?:\/\//i.test(nu) && baseUrl && isSafeNavigationUrl(baseUrl)) {
        try { nu = norm(new URL(nu, baseUrl).href); } catch { /* 保持原值，走下方校验 */ }
      }
      if (!/^https?:\/\//i.test(nu)) {
        console.log(`[explore-evidence] 功能点 ${id} 跳过：归一化后不是 http URL（loc=${String(loc).slice(0, 60)} → nu=${String(nu).slice(0, 60)}）`);
        continue;
      }
      if (!isSafeNavigationUrl(nu)) {
        console.log(`[explore-evidence] 功能点 ${id} 跳过：危险导航 URL（${String(nu).slice(0, 60)}）`);
        evidence[id] = needsReviewEvidence({ featureId: id, actionKind: profile?.actionKind, url: nu }, `危险导航 URL，跳过访问以防触发写操作: ${nu}`).evidence;
        continue;
      }
      // 外链（非系统域名）跳过，避免导航到 bogus 地址挂死（M6）
      if (systemHost && hostOf(nu) !== systemHost) {
        // R30-4：外链跳过必须打到 stdout（log.warn 不写后端日志）⇒ 真机否则完全看不出
        //   「最后两个功能点为什么没有处理完成日志」，误判为整体挂死。
        console.log(`[explore-evidence] 功能点 ${id} 跳过：外链非系统域名（nu=${nu.slice(0, 80)}）`);
        log.warn('orchestrator', `feature ${id} 外链 ${nu} 跳过（非系统域名）`);
        continue;
      }
    }

    // entry_only：跨路径时优先经系统菜单「点击进入」目标页（复用登录会话、避免直接深链落到登录页），
    // 满足用户要求"在项目基础上点击而非直接打开地址"。命中顺序：显式 clickSelector → 按目标 URL/菜单文本定位菜单链接。
    const entryOnly = crossPathNavigation === 'entry_only';
    // ⛔ 职责分离（2026-10-27 批次 A）：两个 selector 语义不同，**不可混用**：
    //   - `entrySel`（进页面用）：菜单路径 `menu:一级>二级` —— 与 URL 无关、免疫路径退化脏数据；
    //   - `actionSel`（动作入口用）：**页面内真实按钮 selector**（如「新增」按钮）——
    //     二次探索要靠它点开表单采字段，此前被 `menu:` 覆盖导致「只点了菜单、字段永远采不到」。
    // 旧实现 `sourceSelector ?? clickSelector` 让菜单路径覆盖了真实按钮 selector，
    // 再按 `menu:` 前缀清空 actionSelector → 动作表单专项路径整段永不执行。
    const entrySel = profile?.sourceSelector;
    const actionSel = profile?.clickSelector;
    // 菜单路径优先（数据层 menu: 语义）：与 URL 无关、天然免疫路径退化脏数据；
    // 回到系统入口（菜单常驻可点）后按文本逐级点击进入
    const menuSel = entrySel?.startsWith('menu:') ? entrySel : undefined;
    const crossPath = !loc.startsWith('click:') && !!nu && !!baseUrl && !sameDocUrl(baseUrl, nu);
    let menuEntrySelector: string | undefined;
    let useClickEntry = entryOnly && (!!menuSel || (crossPath && !!entrySel));
    if (entryOnly && crossPath && !entrySel && !!nu && !!baseUrl && isSafeNavigationUrl(baseUrl)) {
      // 无显式点击选择器时：确保处于系统入口（菜单常驻可点），再按目标 URL/菜单文本定位进入链接
      try {
        if (await ensureEntryReachable()) lastPageUrl = baseUrl;
        menuEntrySelector = await findMenuEntrySelector(engine, nu, profile?.sourceLabel);
        useClickEntry = !!menuEntrySelector;
      } catch (e) {
        // 浏览器实例不可用 ⇒ 熔断（其余功能点同样采不到）
        if (isBrowserUnavailableError(e)) {
          log.warn('orchestrator', `浏览器实例不可用，中止二次探索: ${e instanceof Error ? e.message : String(e)}`);
          markAllNeedsReview(inScopeIds, profilesById, evidence, '浏览器实例不可用（浏览器 profile 被占用或实例已断开），本次二次探索无法执行；请关闭占用该浏览器的窗口后重试');
          return { evidence, elements };
        }
        menuEntrySelector = undefined;
        useClickEntry = false;
      }
    }

    // 同页面（同 origin+path，仅 hash 可能不同）复用当前页，不重复导航；不同页才导航（含跨路径）
    const reusePage = !loc.startsWith('click:') && !useClickEntry && lastPageUrl !== '' && sameDocUrl(lastPageUrl, nu);
    if (!reusePage && !loc.startsWith('click:') && !useClickEntry && nu) {
      lastPageUrl = nu;
    }

    try {
      let navUrl: string | undefined;
      let clickSelector: string | undefined;
      if (loc.startsWith('click:')) {
        clickSelector = loc.slice('click:'.length);
      } else if (useClickEntry) {
        // entry_only：确保处于系统入口（菜单常驻可点）再点击进入（只读打开目标页）。
        // 关键：只在确实不在入口同文档时才导航 —— 旧实现无条件 navigate(baseUrl)，
        // 导致每个功能点前都整页 reload 回首页（iframe 形态下连带重建菜单与页签），
        // 用户可见症状就是「每次第一跳都回首页」，且菜单被重置后点不动。
        if (baseUrl && lastPageUrl !== baseUrl) {
          if (await ensureEntryReachable()) lastPageUrl = baseUrl;
        }
        clickSelector = menuSel ?? entrySel ?? menuEntrySelector;
        // 传入功能页的**真实落地 URL**（探索阶段实际点击后记录的地址），
        // 供「菜单路径在真实 DOM 里不存在」时的降级回落使用（见 exploreFeatureEvidence 内的降级链）。
        // ⚠ 菜单路径仍是**首选**：这里只是把兜底 URL 一起带下去，不改变「先点菜单」的优先级。
        navUrl = nu;
      } else {
        navUrl = reusePage ? undefined : nu;
      }
      const res = await withTimeout(exploreFeatureEvidence(engine, {
        featureId: id,
        systemId,
        featureRevision,
        actionKind: profile?.actionKind,
        // 同页复用：不传 url（不重复导航，exploreFeatureEvidence 在当前页采集并恢复）；不同页：传 url 导航
        url: navUrl,
        clickSelector,
        // 动作入口 = 页面内真实按钮 selector（如「新增」按钮）—— 二次探索据此点开表单采字段。
        // 不再因 `menu:` 前缀被清空（那是「进页面」用的菜单路径，与动作入口是两件事）。
        actionSelector: actionSel,
        actionText: profile?.sourceLabel,
        pageUrl: loc.startsWith('click:') ? baseUrl : nu,
        pageEntry: loc,
        timeoutMs,
        budget,
        entryClick: useClickEntry,
        entryUrl: baseUrl,
        // 只在「只点不跳 + 跨路径进入」时校验落地真值：同文档 / hash 路由 / 名称兜底
        // 一律不判（信号本就不该变），避免误杀未知系统。
        ...(entryOnly && crossPath && nu ? { targetPageUrl: nu, verifyEntryLanding: true } : {}),
      }), perFeatureHardTimeoutMs);
      // entry_only：进入下一个功能点前**不整页 reload**。
      // 旧实现在此无条件 navigate(baseUrl) 复位，是「每采一个功能点就跳回首页」的直接原因：
      //   ① iframe/多标签形态下整页刷新会重建菜单 iframe 与页签容器，父菜单重新收起，
      //      下一段菜单点击找不到目标；  ② 每次 reload 吃掉数秒预算，后续按钮点击被压缩甚至超时。
      // 改为「只有真的离开入口文档才导航」；浮层残留由 resetToBase 的关闭控件/菜单重放通道处理。
      if (useClickEntry && baseUrl) {
        try {
          if (await ensureEntryReachable()) lastPageUrl = baseUrl;
        } catch (e) {
          // 浏览器实例不可用 ⇒ 熔断（见 isBrowserUnavailableError 说明）
          if (isBrowserUnavailableError(e)) {
            log.warn('orchestrator', `浏览器实例不可用，中止二次探索: ${e instanceof Error ? e.message : String(e)}`);
            markAllNeedsReview(inScopeIds, profilesById, evidence, '浏览器实例不可用（浏览器 profile 被占用或实例已断开），本次二次探索无法执行；请关闭占用该浏览器的窗口后重试');
            return { evidence, elements };
          }
          /* 复位失败忽略 */
        }
      }
      evidence[id] = res.evidence;
      elements.push(...res.raw);
      // R11：逐点回写（每采完一个功能点立刻通知上层落库）。
      // ⚠ 回写异常不得中断采集（回写是「尽力而为」的旁路，不是采集的前置条件）。
      try {
        onEvidence?.(id, res.evidence);
      } catch (e) {
        log.warn('orchestrator', `feature ${id} 证据回写失败（不影响本轮采集）: ${e instanceof Error ? e.message : String(e)}`);
      }
    } catch (e) {
      // ⛔ 浏览器实例不可用 ⇒ **立即熔断整个批次**。
      //   旧实现只 warn 一条继续下一个功能点 ⇒ 24 个功能点 × 多次导航 × ~15s
      //   ≈ 14 分钟，前端永远「生成中」，最终 0 元素（真实事故：2026-10-28 真机取证）。
      if (isBrowserUnavailableError(e)) {
        log.warn('orchestrator', `浏览器实例不可用，中止二次探索: ${e instanceof Error ? e.message : String(e)}`);
        markAllNeedsReview(inScopeIds, profilesById, evidence, '浏览器实例不可用（浏览器 profile 被占用或实例已断开），本次二次探索无法执行；请关闭占用该浏览器的窗口后重试');
        return { evidence, elements };
      }
      log.warn('orchestrator', `feature ${id} 证据采集失败: ${e instanceof Error ? e.message : e}`);
      // R30-4：单点硬超时/异常必须**如实标注并打点**，不能静默略过（否则真机看不出该点为何没产物）。
      console.log(`[explore-evidence] 功能点 ${id} 采集失败/超时（硬超时 ${perFeatureHardTimeoutMs}ms）：${e instanceof Error ? e.message : String(e)}`);
      if (!evidence[id]) {
        evidence[id] = needsReviewEvidence(
          { featureId: id, actionKind: profile?.actionKind, url: nu || undefined },
          `单点证据采集超时或失败（${perFeatureHardTimeoutMs}ms）：${e instanceof Error ? e.message : String(e)}`,
        ).evidence;
      }
    }
    // ⚠ 2026-11-09：报告本功能点耗时（真机实测每点约 48 秒 ⇒ 138 点需 110 分钟 ⇒ 必须定位热点）
    console.log(`[explore-evidence] 功能点 ${id} 处理完成，耗时 ${Math.round((Date.now() - featureStartAt) / 1000)}s（证据=${evidence[id] ? '有' : '无'}）`);
  }

  log.info('orchestrator', `T4 按功能点隔离证据采集完成: ${Object.keys(evidence).length} 个功能点, ${elements.length} 个元素`);
  return { evidence, elements };
}
