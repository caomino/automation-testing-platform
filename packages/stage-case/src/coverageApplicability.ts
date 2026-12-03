/**
 * @file coverageApplicability.ts
 * @description 五类覆盖维度的**适用性矩阵** + 覆盖键的维度/极性/性质判定（批5 · T5-01）。
 *
 * ## 为什么需要这个模块
 * 覆盖维度（normal / boundary / exception / process / permission）是**覆盖维度**，不是五条用例。
 * 每个维度的结论必须回答两个问题：
 *   ① 这个维度对当前功能点**适用吗**？不适用 ⇒ 明确写 `not_applicable`，不硬凑用例。
 *   ② 适用时，其覆盖点是由**实测证据**支撑的，还是由**结构性质推导**的？
 *      （这决定该场景的 `evidenceLevel` 是 `observed` 还是 `derived`。）
 *
 * ## 判据原则（HARD RULE #0）
 * 适用性与推导判据**只允许**使用结构性质：
 *   - 字段的**约束属性**（required / pattern / minLength / maxLength / minimum / maximum / options）
 *   - 容器的**形态**（dialog / drawer / tab …）
 *   - 动作入口的**可写性**（是否存在已观测到的写动作入口）
 *   - 页面**可达状态**（是否进入过表单态）
 * ⛔ 不得出现任何**控件中文文案清单**（如「保存 / 取消 / 确定」这类按钮名）——
 *    那是**系统指纹**（HARD RULE #0 明令禁止），不是结构性质。
 *    本模块出现的字符串全部是**覆盖键词汇表常量**（覆盖协议的既有契约，与具体系统无关），
 *    以及**键的结构形态**（前缀 + 分隔符 + 任意后缀）。
 *
 * ## 「权限」「流程」的适用性（2026-11-27 更新）
 * 公司金标准实测（887 条）中两类分支为 0，因此**缺省**仍不适用。
 * 但真库证据里已有可审核的结构线索（选项组 + 表头列、跨表格共享列轴），
 * ⇒ 有线索时按结构事实判适用，无线索时诚实 `not_applicable`。
 * ⚠ 判据与生成侧共用 `flowPermissionEvidence.collectFlowPermissionClues`（零系统指纹）。
 *
 * @frozen 覆盖键词汇表常量与结构形态规则；新增维度需同步 contracts 的 CoverageCategory。
 */
import type { ActionKind, CoverageCategory, FeatureEvidence, FeatureSource, PageState } from '@test-platform/contracts';
import { hasReadableEntityName } from './companyStyle';
import { collectFlowPermissionClues } from './flowPermissionEvidence';

/** 覆盖维度（五类）。与 contracts 的 `CoverageCategory` 同名同义。 */
export type CoverageDimension = CoverageCategory;

/**
 * 场景断言的**性质**：
 * - `fact`：**已观测事实**（元素存在 / 列表有列 / 表单可打开 / 查询可执行）⇒ 可标 `observed`。
 * - `outcome`：**由结构推导出的「未达成 / 受限」结果**（必填校验提示、取消后无变更、
 *   确认弹窗、边界超限提示…）⇒ 只读探索**无法直接观测**，只能标 `derived`。
 */
export type ScenarioNature = 'fact' | 'outcome';

/**
 * 排序极性（金标准口径）：
 * - `forward`：正向 / 中性（建上下文、核心成功、可选的常规操作）。
 * - `reverse`：反向 · 异常（失败、取消、确认、受限、超限…）。
 *
 * ⚠ 金标准实测：**反向 · 异常出现在 Step1 的用例 = 0/223 = 0%** ⇒ 反向步永不打头。
 */
export type ScenarioPolarity = 'forward' | 'reverse';

/** 单个字段的**结构性质**（只取与覆盖维度判定相关的属性，与具体系统无关）。 */
export interface FieldStructure {
  /** 字段名（控件标签）；无名字段不参与判定 */
  name: string;
  /** 必填属性 */
  required: boolean;
  /** 带格式约束 */
  hasPattern: boolean;
  /** 带长度约束 */
  hasLength: boolean;
  /** 带数值范围约束 */
  hasRange: boolean;
  /** 带可选项（枚举） */
  hasEnum: boolean;
  /** 可写（非只读、非禁用） */
  writable: boolean;
}

/** 功能点的**结构性质**集合（与具体系统无关）。 */
export interface StructuralEvidence {
  /** 具名字段的结构性质 */
  fields: FieldStructure[];
  /** 是否存在**已观测到的写动作入口**（写动作存在 ⇒ 该功能点有可写交互面） */
  hasWritableAction: boolean;
  /** 是否存在**弹窗容器**（容器形态 ⇒ 存在二次确认界面的结构前提） */
  hasDialogContainer: boolean;
  /** 是否**进入过表单态**（create / update 状态可达 ⇒ 表单可被打开与放弃） */
  reachedFormState: boolean;
  /**
   * ⭐ R80：本功能点**自己的 create/update 动作入口**是否被真实观察到、
   * 且探索器**已明确落账「该动作状态没采到」**。
   *
   * 与 `hasWritableAction` 的区别：后者要求 `observed=true`（二次探索成功点到），
   * 而动作入口本身在**首次探索**就已写进功能点表（「测试点(按钮名)」列）。
   * iframe 承载形态下二次探索只读点击可能被拒 ⇒ `observed=false` 但入口仍是真实结构事实。
   *
   * ⛔ 必须同时有「采集缺口」：`uncovered` 里明确记录 `write_required_state` /
   *   `no_safe_sample`。否则就是**二次探索正常完成但没进表单态**，此时按 T6-02
   *   冻结契约仍须诚实降级（不产出、不伪装）—— 防止「无条件派生放弃分支」。
   */
  hasOwnActionEntry: boolean;
}

/** 单个维度的适用性结论。 */
export interface DimensionApplicability {
  /** 该维度对当前功能点是否适用 */
  applicable: boolean;
  /** 判据来源（结构性质的可读标识，机器可判定） */
  basis: ApplicabilityBasis;
  /** 结论说明（可落账到覆盖原因） */
  reason: string;
}

/** 适用性判据来源（**全部是结构性质**，无任何控件文案）。 */
export type ApplicabilityBasis =
  | 'always'
  | 'field_constraint'
  | 'required_field'
  | 'writable_action'
  | 'form_state'
  | 'dialog_container'
  | 'observed_option_group'
  | 'shared_column_axis'
  | 'gold_standard_zero'
  | 'none';

/** 五类覆盖维度的适用性矩阵。 */
export interface CoverageApplicability {
  normal: DimensionApplicability;
  boundary: DimensionApplicability;
  exception: DimensionApplicability;
  process: DimensionApplicability;
  permission: DimensionApplicability;
}

/** 可写动作的动作类别（**动作语义**，非控件文案清单）。 */
const WRITE_ACTION_KINDS: ReadonlySet<ActionKind> = new Set<ActionKind>([
  'create',
  'update',
  'delete',
  'batch_delete',
  'import',
  'export',
]);

/**
 * 从证据里抽取**结构性质**（单一真源）。
 *
 * ⚠ 只读取结构化字段元数据与容器形态，⛔ 不读取任何控件中文文案作为判据。
 *
 * @param evidence 功能点证据
 */
export function extractStructuralEvidence(evidence: FeatureEvidence | undefined): StructuralEvidence {
  const fields: FieldStructure[] = (evidence?.fields ?? [])
    .filter((field) => typeof field.name === 'string' && field.name.trim().length > 0)
    .map((field) => ({
      name: field.name,
      required: field.required === true,
      hasPattern: typeof field.pattern === 'string' && field.pattern.length > 0,
      hasLength: field.minLength !== undefined || field.maxLength !== undefined,
      hasRange: field.minimum !== undefined || field.maximum !== undefined,
      hasEnum: (field.options?.length ?? 0) > 0,
      writable: field.readonly !== true && field.disabled !== true,
    }));
  const hasWritableAction = (evidence?.actionEntries ?? []).some(
    (entry) => entry.observed === true && WRITE_ACTION_KINDS.has(entry.actionKind),
  );
  const hasDialogContainer = (evidence?.containers ?? []).some((container) => container.kind === 'dialog');
  const reachedFormState = (evidence?.states ?? []).some((state) => state === 'create' || state === 'update');
  // ⭐ R80：只认「本功能点证据包里**确认型/表单型**动作 + 带定位符」的入口，
  //   且探索器已明确记录该动作状态未采到（缺口落账）。
  //   ⭐ R83：delete / batch_delete 同为确认型动作 —— 真机 3 个删除点有真实行级入口
  //   与 `write_required_state` 缺口，却因只读红线没点开确认弹窗而无 dialog 容器，
  //   导致 `delete.confirm/cancel` 虽被派生却判 needs_review（派生与放行不同源）。
  //   ⛔ 不读任何字段 / 容器 / 文案清单 ⇒ 隐藏弹窗字段不会借此串进别的功能点（R50 防线）。
  const hasOwnEntry = (evidence?.actionEntries ?? []).some((entry) =>
    (entry.actionKind === 'create' || entry.actionKind === 'update'
      || entry.actionKind === 'delete' || entry.actionKind === 'batch_delete')
    && !!(entry.selector || entry.ref),
  );
  const hasOwnActionEntry = hasOwnEntry && hasActionStateGap(evidence);
  return { fields, hasWritableAction, hasDialogContainer, reachedFormState, hasOwnActionEntry };
}

/**
 * 探索器是否**明确落账**「该动作的状态没采到」。
 *
 * 判据只读缺口种类（结构事实），⛔ 不读具体 reason 文案（那是系统指纹）。
 * 与 T6-02 冻结契约的分界：缺口为空 ⇒ 采集正常完成，不额外推导放弃分支。
 */
function hasActionStateGap(evidence: FeatureEvidence | undefined): boolean {
  return (evidence?.uncovered ?? []).some((item) =>
    item.kind === 'write_required_state' || item.kind === 'no_safe_sample',
  );
}

/**
 * 判定「**表单放弃**（取消 / 关闭）」分支的**结构前提**是否成立（批6 · T6-01）。
 *
 * ## 判据（**结构性质**，与具体系统无关）
 * **该动作类别自己的表单态被到达过**：
 * - `create` ⇒ 证据的 `states` 含 `'create'`；
 * - `update` ⇒ 证据的 `states` 含 `'update'`。
 *
 * ## 前置排除：**结构化设计来源没有 Web 表单**
 * 来源为 `openapi` / `workflow` 的功能点，其证据来自**设计文档**而非页面 ——
 * 不存在「表单」这个界面对象 ⇒ 表单放弃分支**不适用**（⛔ 不得把 Web 表单键混进
 * API / 流程场景；见 `actionScenarioEngine.test.ts` 的「不混入 Web 表单矩阵」约束）。
 *
 * ## 为什么这条结构事实能证明「表单存在退出路径」
 * 1. `states` 记录的是**实际渲染出来的页面状态**（不是意图、不是计划）——
 *    探索器能进入表单态 ⇒ 表单是该功能点里一个**真实存在、可进入的子界面**。
 * 2. 一个被到达过的表单态必然是**可离开**的：任何只读探索都必须离开当前页面态才能继续采集
 *    并恢复基页（探索器的恢复动作就是回到基页 URL）；
 *    而提交 / 保存类控件在只读边界内**永不点击** ⇒ 探索器离开表单的那一次路径
 *    **必然是一次「不提交的离开」**。
 * 3. 一次不提交的离开 ⇒ 回到父级列表页且数据未变更 ⇒ 正是本分支断言的结果
 *    （「放弃录入后返回原列表页面，数据未新增 / 未修改」）。
 *
 * ## 为什么这条判据在**从未见过的系统**上依然成立
 * - 它**只问一个结构问题**：「这个功能点的表单被打开过吗？」—— 与控件名、类名、系统名无关。
 * - 它**不假设退出路径的形态**：那个控件可能叫「取消」、可能叫「关闭」、可能是个 ✕ 图标、
 *   可能由 ESC 键或浏览器后退实现 —— 但**不提交地离开表单后回到列表且数据未变**这一**结果**不变。
 *   ⇒ 场景断言的是**结果**（可判定），不是「点了哪个按钮」。
 * - 探索侧（`featureEvidenceExplorer`）把被打开的动作页快照按动作语义记为
 *   `create` / `update` 态 ⇒ 该结构事实在真实证据里**可被采集到**，不是理论构造。
 *
 * ⛔ 判据**全程不读取任何控件文案**（「取消 / 关闭 / 保存 / 提交」等按钮名一律不读）——
 *    那是系统指纹（HARD RULE #0），不是结构性质。
 *
 * ## 与其它推导的**区分度**（防止两键同源、判据无区分度）
 * - `.entry`（`create.entry` / `update.entry`）用的是「**未观测到**的同类别动作入口」
 *   （`actionEntries` 里 `observed === false`）⇒ 本判据用的是「**已到达的表单态**」（`states`）
 *   ⇒ **两个键不同源**，条件互相独立。
 * - `delete.cancel` / `delete.confirm` 用的是「**观测到弹窗容器**」（`containers` 里 `kind === 'dialog'`）
 *   ⇒ 弹窗自带「确认 / 解除」两条分支；本判据针对的是**表单自带的一条放弃路径**。
 *   二者依据的容器形态不同（dialog vs 表单态）、动作类别不同（delete/batch_delete vs create/update）
 *   ⇒ **互不触发、互不覆盖，可并存**。
 *
 * @param actionKind 功能点的动作类别
 * @param source 功能点证据来源（页面探索 / 结构化设计 / 人工补录）
 * @param evidence 功能点证据
 */
export function hasFormAbandonPath(
  actionKind: ActionKind,
  source: FeatureSource,
  evidence: FeatureEvidence | undefined,
): boolean {
  // ⛔ 语义边界：本函数只表示**表单放弃**（新增/修改），删除类的「取消」是确认弹窗分支，
  //    由 reviewScenarioKeys 的 delete.confirm/cancel 通道单独派生，不得混用。
  if (actionKind !== 'create' && actionKind !== 'update') return false;
  return hasActionEntryPath(actionKind, source, evidence);
}

/**
 * ⭐ R80（2026-11-24 用户真机截图「无反向用例，测试场景不全」）：**动作入口已观察**
 * 等价于「表单可进入」这一结构前提的通用判据。
 *
 * ## 为什么必须补这条通道（真库事实）
 * `batch_e995e223… / OA_WDBG_FKSQ_03`：`states=['base']`、`actionEntries[0]`
 * `observed=false`，`uncovered` 记录「只读点击要求 selector 精确匹配一个当前 DOM 节点」。
 * 该页面是「应用壳 + 多个同源 iframe」形态，二次探索没点到行内「编辑」按钮，
 * ⇒ 表单态没被采到 ⇒ 旧判据（只认 `states`）让 `update.cancel` **永不派生**
 * ⇒ 编辑点一条反向用例都没有，而功能点表里「编辑」这个入口是首次探索真实观察到的。
 *
 * ## 判据（行为 > 结构，零系统指纹）
 * ① 来源不是纯结构化设计（openapi / workflow 无 Web 表单）；
 * ② 动作类别是 create / update（只有表单类动作才有「放弃录入」）；
 * ③ 满足任一：**该类别自己的表单态已到达**，或 **本功能点证据包里存在该类别
 *    且带定位符的动作入口，同时探索器已明确落账该动作状态未采到**
 *    （入口是首次探索写进功能点表的真实结构事实；缺口证明本次采样受阻而非「不适用」）。
 *
 * ## 诚实性边界（⛔ 不得越界）
 * · 「采集缺口」这一条**不可省**：否则等于无条件派生放弃分支，会打破 T6-02
 *   「表单态未到达 ⇒ 不产出、不伪装」的冻结契约，重演「假完整用例」。
 * · 断言的是**结果**「不提交地离开表单后回到列表且数据未变」，不点名任何控件
 *   （取消 / 关闭 / ✕ / ESC 在不同系统上形态各异）⇒ 不臆造控件名。
 * · 派生级别是 `derived`（结构推导），**绝不**标成 `observed`（实测）。
 * · ⛔ **不派生任何字段级场景**：真库该点 fields 是隐藏弹窗的脏 DOM 名，
 *   R50 已证明按字段派生会造成跨功能点字段泄漏。必填 / 格式 / 边界仍等采集侧真实证据。
 */
export function hasActionEntryPath(
  actionKind: ActionKind,
  source: FeatureSource,
  evidence: FeatureEvidence | undefined,
): boolean {
  if (source === 'openapi' || source === 'workflow') return false;
  const isFormAction = actionKind === 'create' || actionKind === 'update';
  // ⭐ R83（2026-11-24）：删除/批量删除也是**确认型动作**，其「确认 / 取消」分支与表单
  //    放弃分支同源：入口已观察 + 只读红线导致的表单/弹窗态采集缺口明确落账。
  //    真机 3 个 delete 点（`OA_WDBG_FKSQ_04` / `OA_GSGL_GSTB_06` / `OA_JKGL_GHJK_04`）
  //    都有真实 `delete.entry`（表格行级入口）与 `write_required_state` 缺口，
  //    却因「无 dialog 容器」被判零反向 ⇒ coveragePlanner 判 exception 适用、
  //    reviewScenarioKeys 却产不出覆盖点 ⇒ needs_review（判定与派生不同源）。
  const isConfirmAction = actionKind === 'delete' || actionKind === 'batch_delete';
  if (!isFormAction && !isConfirmAction) return false;
  if (isFormAction) {
    const ownFormState: PageState = actionKind === 'create' ? 'create' : 'update';
    if ((evidence?.states ?? []).includes(ownFormState)) return true;
  }
  // 表单类与确认类共用：**入口已观察 + 采集缺口明确落账**（R80 既有判据，零系统指纹）。
  if (!hasActionStateGap(evidence)) return false;
  return (evidence?.actionEntries ?? []).some((entry) =>
    entry.actionKind === actionKind && !!(entry.selector || entry.ref),
  );
}

/**
 * 判定五类覆盖维度各自的适用性。
 *
 * ## 逐维判据
 * - `normal`：**总是适用**（正向主流程对任何功能点都成立）。
 * - `boundary`：**有字段级约束证据**时适用（`minLength` / `maxLength` / `minimum` / `maximum` /
 *   `pattern` / `options` 之一存在）—— 没有约束就没有边界可测。
 * - `exception`：**有必填字段**或**有可写动作 / 已达表单态**时适用（必填校验与放弃路径成立）。
 * - `process`：有「选项组 + 表头列 + 兄弟列」结构时适用；否则默认不适用。
 * - `permission`：有跨表格共享列轴（角色维度线索）时适用；否则默认不适用。
 *
 * @param evidence 功能点证据
 */
export function judgeCoverageApplicability(evidence: FeatureEvidence | undefined): CoverageApplicability {
  const structure = extractStructuralEvidence(evidence);
  // ⭐ 2026-11-27：流程 / 权限不再恒判不适用。
  //   判据来自 collectFlowPermissionClues 的结构事实（与生成侧同一真源）：
  //   · 选项组字段与可信表头精确匹配 + 兄弟列共享词根 ⇒ 流程维度可审核；
  //   · 不同表格的列共享跨位置词根 ⇒ 角色维度可审核（推导，非实测拒绝）。
  //   ⛔ 没有这些结构事实时仍诚实返回 not_applicable，不伪造流程 / 权限场景。
  const clues = collectFlowPermissionClues(evidence);
  const optionGroup = clues.optionGroups[0];
  const roleAxis = clues.roleAxes[0];
  // ⭐ R70（真库 batch_99efab4a… 取证）：**依据判据必须与生成侧同源**。
  //   真库 20 个点的 `required` 字段名是脏 DOM 文本 `"必填"`（纯标记、无可读实体名）。
  //   `planCoverage` / `actionScenarioEngine` 已用 `hasReadableEntityName` 过滤，
  //   本函数此前只按 `field.required === true` 计数 ⇒ 写出「存在必填字段（1 个）
  //   ⇒ 必填校验分支成立」，却没有任何覆盖点产出 ⇒ 20 条自相矛盾的 needs_review。
  //   ⇒ 依据侧同源过滤：placeholder 不再被当成真实必填字段。
  //   ⚠ 只改**适用性依据**，不动 extractStructuralEvidence 的字段集合
  //     （`supportsDerivedOutcome` 的 named_field 支撑保持不变）⇒ 产物 Step 数逐字不变。
  //   ⚠ 判据复用通用结构谓词，零系统名 / 零中文控件词表（HARD RULE #0）。
  const constrained = structure.fields.filter(
    (field) => (field.hasPattern || field.hasLength || field.hasRange || field.hasEnum)
      && hasReadableEntityName(field.name),
  );
  const required = structure.fields.filter(
    (field) => field.required && hasReadableEntityName(field.name),
  );

  const exceptionBasis: ApplicabilityBasis = required.length > 0
    ? 'required_field'
    : structure.hasWritableAction
      ? 'writable_action'
      : structure.reachedFormState
        ? 'form_state'
        // ⭐ R80：动作入口已观察但表单态未采到 ⇒ 仍属「表单态可达」依据，
        //   只是依据来自首次探索的入口事实，而非二次探索的状态采样。
        : structure.hasOwnActionEntry
          ? 'form_state'
          : 'none';

  return {
    normal: {
      applicable: true,
      basis: 'always',
      reason: '正向主流程对任何功能点都适用',
    },
    boundary: {
      applicable: constrained.length > 0,
      basis: constrained.length > 0 ? 'field_constraint' : 'none',
      reason: constrained.length > 0
        ? `存在字段级约束证据（${constrained.length} 个字段带约束属性）⇒ 边界维度适用`
        : '未采集到字段级约束证据 ⇒ 边界维度不适用（不臆造边界值）',
    },
    exception: {
      applicable: required.length > 0 || structure.hasWritableAction || structure.reachedFormState || structure.hasOwnActionEntry,
      basis: exceptionBasis,
      reason: required.length > 0
        ? `存在必填字段（${required.length} 个）⇒ 必填校验分支成立`
        : structure.hasOwnActionEntry && !structure.reachedFormState && !structure.hasWritableAction
          ? '已观察本功能点动作入口但二次探索未采到表单态 ⇒ 放弃分支由结构推导成立（字段级校验仍待真实证据）'
          : structure.hasWritableAction || structure.reachedFormState
            ? '存在可写动作入口 / 已达表单态 ⇒ 放弃与校验分支成立'
            : '既无必填字段也无可写动作 ⇒ 异常维度不适用',
    },
    process: {
      applicable: !!optionGroup,
      basis: optionGroup ? 'observed_option_group' : 'gold_standard_zero',
      reason: optionGroup
        ? `已观测选项组【${optionGroup.fieldName}】与表头列精确匹配，并存在共享词根的兄弟列（${optionGroup.relatedColumns.join('、')}）⇒ 流程维度有可审核依据`
        : '公司金标准实测流程类分支 0 覆盖，且未观测到「选项组 + 表头列 + 兄弟列」结构 ⇒ 流程维度不适用（不臆造流程）',
    },
    permission: {
      applicable: !!roleAxis,
      basis: roleAxis ? 'shared_column_axis' : 'gold_standard_zero',
      reason: roleAxis
        ? `同一证据包的不同表格出现共享词根的列【${roleAxis.token}】：${roleAxis.columns.join('、')} ⇒ 角色维度有可审核依据（由列结构推导，未观测实际拒绝）`
        : '公司金标准实测权限类分支 0/887 完全不覆盖，且未观测到跨表格共享列轴 ⇒ 权限维度不适用（不臆造角色）',
    },
  };
}

/**
 * 结构支持种类：该「结果型」覆盖点需要哪一类**结构证据**支撑，才可由结构推导放行。
 *
 * ⛔ `none` 表示**没有结构依据** ⇒ 只能诚实降级为待人工复核，绝不生成。
 */
export type StructuralSupport =
  | 'none'
  | 'required_field'
  | 'pattern_constraint'
  | 'length_constraint'
  | 'range_constraint'
  | 'dialog_container'
  | 'form_state'
  | 'named_field';

/** 单条覆盖键规则（键的**结构形态** ⇒ 维度 / 性质 / 极性 / 结构支持）。 */
interface CoverageKeyRule {
  /** 键形态（覆盖键词汇表的结构形态，非具体系统内容） */
  pattern: RegExp;
  /** 所属覆盖维度 */
  dimension: CoverageDimension;
  /** 场景断言的性质 */
  nature: ScenarioNature;
  /** 排序极性 */
  polarity: ScenarioPolarity;
  /** 结构支持判据 */
  support: StructuralSupport;
  /** 是否是「字段级」键（后缀为字段名 ⇒ 结构支持按该字段判定） */
  fieldScoped?: boolean;
}

/**
 * 覆盖键规则表（**单一真源**）。
 *
 * ## 维度划分的语义口径（对齐公司金标准的分支分类）
 * - `exception`（反向 · 异常）：**操作被拒绝 / 流程被中断** —— 必填校验、取消/关闭、确认弹窗、
 *   关联限制、保留策略、导入错误行、重复数据。
 * - `boundary`（边界）：**输入取值边界** —— 格式/非法值、超长、数值范围、唯一性、空结果，
 *   以及「清空条件 / 组合 / 模糊 / 日期范围」这类**取值面**的常规查询变体。
 *
 * ⚠ 规则只依赖**键的结构形态**（前缀 + 分隔符 + 任意后缀），
 *   ⛔ 不含任何系统名 / 页面名 / 控件名。
 * ⚠ 规则**按顺序**匹配，第一条命中即生效（例外规则必须排在通用规则之前）。
 * ⚠ 族键与逐字段键必须落在**同一维度** —— 否则同一语义会分裂在两个维度，
 *   令该维度的覆盖率统计失真（旧实现即栽在此处：逐字段必填键被算进 boundary）。
 */
const COVERAGE_KEY_RULES: readonly CoverageKeyRule[] = [
  // ── 反向 · 异常 / 边界族（2026-11-13）──────────────────────────────
  //   ⭐ 反向场景**独立成条**后，覆盖键的**族名**本身就标明了这个场景是反向/异常/边界
  //   ⇒ ① 覆盖键族分布能直接读出反向占比（金标准：反向·异常 Step 占 22%）；
  //   ② 反向场景在**独立**的覆盖键上被规划 / 统计 / 断言，不再与正向步骤混在一起。
  //
  //   ⚠ 下面每条规则的判据只有**键的结构形态**（前缀 + 分隔符），零系统名 / 页面名 / 控件名
  //   ⇒ 对任意系统成立（HARD RULE #0）。
  //
  //   ⚠ 族键**不含字段后缀** ⇒ `fieldScoped` 一律 false ⇒ 支撑判定按「**任一**字段满足」
  //   口径（族是聚合语义：一条反向场景覆盖全部同类字段，而非逐字段各判一次）。
  {
    pattern: /^exception\.required$/,
    dimension: 'exception',
    nature: 'outcome',
    polarity: 'reverse',
    support: 'required_field',
  },
  {
    pattern: /^exception\.abandon$/,
    dimension: 'exception',
    nature: 'outcome',
    polarity: 'reverse',
    support: 'form_state',
  },
  {
    pattern: /^exception\.confirm$/,
    dimension: 'exception',
    nature: 'outcome',
    polarity: 'reverse',
    support: 'dialog_container',
  },
  {
    pattern: /^exception\.decline$/,
    dimension: 'exception',
    nature: 'outcome',
    polarity: 'reverse',
    support: 'dialog_container',
  },
  {
    pattern: /^boundary\.format$/,
    dimension: 'boundary',
    nature: 'outcome',
    polarity: 'reverse',
    support: 'pattern_constraint',
  },
  {
    pattern: /^boundary\.length$/,
    dimension: 'boundary',
    nature: 'outcome',
    polarity: 'reverse',
    support: 'length_constraint',
  },
  {
    pattern: /^boundary\.range$/,
    dimension: 'boundary',
    nature: 'outcome',
    polarity: 'reverse',
    support: 'range_constraint',
  },
  {
    /**
     * 「查无匹配结果」边界族：查询能力在输入**无匹配取值**时返回空集。
     *
     * ⚠ 金标准实测（Sheet1 `QYYX_PZ_JCX_01 查询`）：Step3 = 「输入系统中不存在的【名称】信息
     * → 查询成功，列表显示为空」⇒ 空结果是**取值边界**，不是查询失败。
     * ⇒ 归入 `boundary.*` 族后，「反向/异常覆盖占比」才可被**统计**（此前它们混在查询族里，
     *   覆盖键族分布里看不到任何反向族）。
     */
    pattern: /^boundary\.empty_result$/,
    dimension: 'boundary',
    nature: 'outcome',
    polarity: 'reverse',
    support: 'named_field',
  },
  {
    /**
     * 「清空条件后查询」边界族：查询条件被清空（**空值**输入）后返回全量。
     *
     * ⚠ 金标准实测（Sheet1 `QYYX_PZ_JCX_01 查询`）：Step4 = 「点击【重置】或清空查询条件后
     * → 查询成功，列表返回全量数据记录」⇒ 属**取值边界**（空值），且排在正向步骤之后。
     */
    pattern: /^boundary\.reset_conditions$/,
    dimension: 'boundary',
    nature: 'fact',
    polarity: 'reverse',
    support: 'none',
  },

  // ── 权限类（语义上属反向分支；web 证据派生角色维度也落这里）──────────
  { pattern: /^permission\./, dimension: 'permission', nature: 'fact', polarity: 'forward', support: 'none' },
  { pattern: /\.permission$/, dimension: 'permission', nature: 'outcome', polarity: 'reverse', support: 'none' },
  {
    pattern: /^(auth|permission)\.(allow|deny)$/,
    dimension: 'permission',
    nature: 'outcome',
    polarity: 'reverse',
    support: 'none',
  },

  // ── 异常类：确认弹窗 / 取消放弃 / 必填 / 格式 / 关联限制 / 保留策略 / 导入错误行 / 重复 ──
  {
    pattern: /\.confirm$/,
    dimension: 'exception',
    nature: 'outcome',
    polarity: 'reverse',
    support: 'dialog_container',
  },
  {
    pattern: /^(delete|batch_delete)\.cancel$/,
    dimension: 'exception',
    nature: 'outcome',
    polarity: 'reverse',
    support: 'dialog_container',
  },
  {
    pattern: /^(create|update)\.cancel$/,
    dimension: 'exception',
    nature: 'outcome',
    polarity: 'reverse',
    support: 'form_state',
  },
  {
    pattern: /\.required(\.|$)/,
    dimension: 'exception',
    nature: 'outcome',
    polarity: 'reverse',
    support: 'required_field',
    fieldScoped: true,
  },
  {
    pattern: /^(import|export)\.(file_type|format|range)$/,
    dimension: 'exception',
    nature: 'fact',
    polarity: 'forward',
    support: 'none',
  },
  {
    pattern: /\.pattern(\.|$)/,
    dimension: 'boundary',
    nature: 'outcome',
    polarity: 'reverse',
    support: 'pattern_constraint',
    fieldScoped: true,
  },
  {
    pattern: /\.format$/,
    dimension: 'boundary',
    nature: 'outcome',
    polarity: 'reverse',
    support: 'pattern_constraint',
  },
  { pattern: /\.relation$/, dimension: 'exception', nature: 'outcome', polarity: 'reverse', support: 'none' },
  { pattern: /\.soft_delete$/, dimension: 'exception', nature: 'outcome', polarity: 'reverse', support: 'none' },
  { pattern: /\.error_rows$/, dimension: 'exception', nature: 'outcome', polarity: 'reverse', support: 'none' },
  { pattern: /\.duplicate$/, dimension: 'exception', nature: 'outcome', polarity: 'reverse', support: 'none' },
  {
    pattern: /^query\.performance$/,
    dimension: 'exception',
    nature: 'fact',
    polarity: 'forward',
    support: 'none',
  },

  // ── 边界类：长度 / 数值范围 / 枚举 / 只读 / 唯一性 / 空结果 / 清空 / 组合 / 模糊 / 日期范围 ──
  {
    pattern: /\.length(\.|$)/,
    dimension: 'boundary',
    nature: 'outcome',
    polarity: 'reverse',
    support: 'length_constraint',
    fieldScoped: true,
  },
  {
    pattern: /\.range(\.|$)/,
    dimension: 'boundary',
    nature: 'outcome',
    polarity: 'reverse',
    support: 'range_constraint',
    fieldScoped: true,
  },
  {
    pattern: /\.uniqueness(\.|$)/,
    dimension: 'boundary',
    nature: 'outcome',
    polarity: 'reverse',
    support: 'named_field',
  },
  {
    pattern: /^query\.empty$/,
    dimension: 'boundary',
    nature: 'outcome',
    polarity: 'forward',
    support: 'named_field',
  },
  {
    pattern: /^(query\.fields|list\.query)\.absent$/,
    dimension: 'boundary',
    nature: 'outcome',
    polarity: 'forward',
    support: 'named_field',
  },
  // ⭐ R46：枚举字段族是「正向功能事实」，不得被下面的 /.enum/ 规则算进 boundary 维度
  //   （否则正向用例会虚增反向占比，违背 FR-10 r6「占比是结果指标，不是生成配额」）。
  { pattern: /^form\.enum$/, dimension: 'normal', nature: 'fact', polarity: 'forward', support: 'none' },
  { pattern: /\.enum(\.|$)/, dimension: 'boundary', nature: 'fact', polarity: 'forward', support: 'none' },
  // ⭐ R64：只读族键与逐字段只读键必须落在**同一维度**（boundary）——
  //   否则族归一后该关注点会跨维度漂移，五类覆盖决策与统计口径失真。
  { pattern: /^form\.readonly$/, dimension: 'boundary', nature: 'fact', polarity: 'forward', support: 'none' },
  { pattern: /\.readonly(\.|$)/, dimension: 'boundary', nature: 'fact', polarity: 'forward', support: 'none' },
  { pattern: /^query\.clear$/, dimension: 'boundary', nature: 'fact', polarity: 'forward', support: 'none' },
  {
    pattern: /^query\.(combination|fuzzy|date_range)$/,
    dimension: 'boundary',
    nature: 'fact',
    polarity: 'forward',
    support: 'none',
  },
  {
    pattern: /^query\.fields(\.|$)/,
    dimension: 'boundary',
    nature: 'fact',
    polarity: 'forward',
    support: 'none',
  },
  {
    pattern: /^list\.query(\.|$)/,
    dimension: 'boundary',
    nature: 'fact',
    polarity: 'forward',
    support: 'none',
  },
  {
    pattern: /^api\.(parameter\.|body|response\.)/,
    dimension: 'boundary',
    nature: 'fact',
    polarity: 'forward',
    support: 'none',
  },

  // ── 流程类（金标准 0 覆盖；结构化工作流证据仍按事实呈现）─────────────
  { pattern: /^workflow\./, dimension: 'process', nature: 'fact', polarity: 'forward', support: 'none' },

  // ── 其余（列表展示、入口、表单准备、回显、详情、导入导出…）= 正向事实 ──
  { pattern: /.*/, dimension: 'normal', nature: 'fact', polarity: 'forward', support: 'none' },
];

/** 命中规则（未命中任何特化规则时返回默认规则）。 */
export function coverageKeyRule(coverageKey: string): CoverageKeyRule {
  for (const rule of COVERAGE_KEY_RULES) {
    if (rule.pattern.test(coverageKey)) return rule;
  }
  return COVERAGE_KEY_RULES[COVERAGE_KEY_RULES.length - 1];
}

/** 覆盖键所属的覆盖维度。 */
export function classifyCoverageDimension(coverageKey: string): CoverageDimension {
  return coverageKeyRule(coverageKey).dimension;
}

/** 覆盖键所断言的性质（事实 / 结果）。 */
export function natureOfCoverageKey(coverageKey: string): ScenarioNature {
  return coverageKeyRule(coverageKey).nature;
}

/** 覆盖键的排序极性。 */
export function polarityOfCoverageKey(coverageKey: string): ScenarioPolarity {
  return coverageKeyRule(coverageKey).polarity;
}

/**
 * 取覆盖键里的**字段名**（字段级键的后缀）；非字段级键返回空串。
 *
 * ⚠ 形如 `<族键>.<字段名>`（`create.required.名称`）⇒ 字段名 = `名称`；
 *   族键本身（`create.required`）⇒ 空串（表示「该族下任一字段满足即可」）。
 */
export function fieldNameOfCoverageKey(coverageKey: string): string {
  const rule = coverageKeyRule(coverageKey);
  if (!rule.fieldScoped) return '';
  const parts = coverageKey.split('.');
  return parts.length > 2 ? parts.slice(2).join('.') : '';
}

/**
 * 判定某个「结果型」覆盖点是否**有结构证据支撑**（可由结构推导放行为 `derived`）。
 *
 * ## 判据通用性
 * 每条规则只问一个**结构问题**，在任意系统上都成立：
 * - 必填校验 ⇒「该字段是否带必填属性？」
 * - 格式 / 长度 / 数值范围 ⇒「该字段是否带对应约束属性？」
 * - 确认弹窗 / 删除取消 ⇒「页面是否存在弹窗容器？」
 * - 表单放弃 ⇒「是否进入过表单态 / 存在写动作入口？」
 * - 空结果 / 唯一性 ⇒「是否存在具名可录入控件？」
 *
 * ⛔ 全程不涉及任何控件名 ⇒ 在从未见过的系统上同样成立。
 *
 * @param coverageKey 覆盖键
 * @param structure 结构性质
 */
export function supportsDerivedOutcome(coverageKey: string, structure: StructuralEvidence): boolean {
  const rule = coverageKeyRule(coverageKey);
  const fieldName = fieldNameOfCoverageKey(coverageKey);
  const scoped = fieldName
    ? structure.fields.filter((field) => field.name === fieldName)
    : structure.fields;

  switch (rule.support) {
    case 'none':
      return false;
    case 'required_field':
      return scoped.some((field) => field.required);
    case 'pattern_constraint':
      return scoped.some((field) => field.hasPattern);
    case 'length_constraint':
      return scoped.some((field) => field.hasLength);
    case 'range_constraint':
      return scoped.some((field) => field.hasRange);
    case 'dialog_container':
      // ⭐ R83：与 `reviewScenarioKeys` 的 delete.confirm/cancel 派生**同源**。
      //   确认弹窗是删除类动作的结构前提；只读探索不点开弹窗（AC-12 红线）时，
      //   「入口已观察 + 采集缺口落账」同样是「确认/取消分支可达」的结构证据 ⇒ 以 derived 放行。
      //   ⛔ 仍不是 observed，也不臆造字段值。
      return structure.hasDialogContainer || structure.hasOwnActionEntry;
    case 'form_state':
      // ⭐ R80：与生产侧 `reviewScenarioKeys` → `hasFormAbandonPath` **同口径**。
      //   旧实现只认 `reachedFormState || hasWritableAction`（后者还要求 observed=true），
      //   而 iframe 承载形态下动作入口真实存在但二次探索没点到 ⇒ 键会被派生却判为
      //   needs_review ⇒ 出现「键存在但无用例」的孤儿键，反向场景恒为 0。
      //   ⚠ 只放开「不引用字段」的放弃分支，字段级场景仍由各自约束属性独立判定。
      return structure.reachedFormState
        || structure.hasWritableAction
        || structure.hasOwnActionEntry;
    case 'named_field':
      return structure.fields.length > 0;
    default:
      return false;
  }
}

/** 排序极性 → 排序权重（正向在前，反向在后；组内保序由稳定排序保证）。 */
export function polarityRank(polarity: ScenarioPolarity): number {
  return polarity === 'reverse' ? 1 : 0;
}
