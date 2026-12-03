/**
 * @file coverageKeyFamily.ts
 * @description 覆盖键族归一单一真源（coverage key family normalization）。
 *
 * ## 为什么需要「族」
 * 覆盖键（coverageKey）是「一个可观测事实」的标识。**同族**的多个键描述的其实是
 * **同一个关注点**的不同侧面：例如「列表默认展示 / 列表表头 / 逐列展示」三者在说的
 * 都是「这张表长什么样」。把它们各写成一个 Step，用例就会按列数线性膨胀
 * （实测一个 10 列的列表功能点被展开成 12 步），这正是用户抱怨的「内容非常冗余」。
 *
 * ## 族（family）模型
 * - **族键**（familyKey）：折叠后对外暴露的**唯一**覆盖键 —— 一个族 = 一个 Step。
 * - **成员**（members）：被折叠掉的原始覆盖键，按输入顺序保序。
 * - **实体名清单**（labels）：成员携带的实体名（列名 / 可排序列名 / 筛选字段名），
 *   作为**元数据**随族键传给渲染层 ⇒ 折叠**不销毁信息**，列名清单不丢。
 *
 * ## 判据（HARD RULE #0）
 * 族的划分依据**只有键的结构形态**（前缀 + 分隔符 + 任意非空后缀），
 * 不含任何系统名 / 页面名 / 类名 / 具体列名 / 中文文案清单 ⇒ 对任意系统成立。
 * 例：`list.column.<任意后缀>` 与 `list.sort.<任意后缀>` 都是「前缀 + 任意后缀」形态，
 * 因此能被同一套规则识别，无需认识任何一个真实列名。
 *
 * ⚠ 覆盖键词汇表本身（`list.display` / `list.headers` / `list.pagination` …）是
 *   覆盖协议的既有契约常量，与具体系统无关；本文件不引入任何**新的**系统相关常量。
 *
 * ## 批次边界
 * - 批 2：归一 **list 族**（`list.display` / `list.sort` / `list.search`）。
 * - 批 3（T3-02）：归一 **查询族** —— `query.field.*` → `query.fields`，
 *   `list.query.field.*` → `list.query`。
 *   两者**刻意分成两个族**：`query.fields` 是「独立查询用例组」的查询能力，
 *   `list.query` 是「列表用例组里并入的查询能力」（归属规则见 `run()` 的归因逻辑）。
 *   两者混为一族 ⇒ 无法区分「该用例组自带查询」和「查询被并入列表组」。
 *
 * ## 族键与后缀前缀的**互不前缀**约束
 * 族键不得是本族后缀前缀的前缀，否则自折叠（`list.query` 被 `list.query.field.` 吞掉）。
 * 本文件所有族键均满足：`list.display` / `list.sort` / `list.search` / `query.fields` / `list.query`。
 */

import type { FeatureEvidence } from '@test-platform/contracts';

/** 族成员在族内的语义角色（结构性质，与具体系统无关）。 */
export type FamilyMemberRole =
  | 'primary'
  | 'header'
  | 'column'
  | 'sortable'
  | 'searchable'
  | 'queryable'
  // ── 反向 · 边界族角色（2026-11-13）────────────────────────────────
  | 'required'      // 必填校验分支
  | 'abandon'       // 表单放弃（取消 / 关闭）分支
  | 'confirm'       // 二次确认分支
  | 'decline'       // 确认弹窗上的取消分支
  | 'constrained'   // 字段取值越界分支（格式 / 长度 / 范围）
  | 'enumerable'    // 枚举字段的候选取值分支（正向事实，非反向场景）
  | 'empty'         // 无匹配结果分支
  | 'reset';        // 清空条件分支

/** 族内单个成员。 */
export interface FamilyMember {
  /** 折叠前的原始覆盖键 */
  key: string;
  /** 成员在族内的语义角色 */
  role: FamilyMemberRole;
  /** 成员携带的实体名（列名 / 可排序列名 / 筛选字段名）；无实体名时为空串 */
  label: string;
}

/** 折叠后的一个族。 */
export interface CoverageKeyFamily {
  /** 族标识（语义名，仅用于日志 / 测试 / 文档，不进入用例文案） */
  familyId: string;
  /** 折叠后对外暴露的规范覆盖键：一个族 = 一个 Step */
  familyKey: string;
  /** 族内成员（保序、去重） */
  members: FamilyMember[];
  /** 族内实体名清单（去重保序）—— 列名等清单，供渲染层直接使用 */
  labels: string[];
}

/** 族的结构定义。 */
interface FamilySpec {
  /** 族标识（语义名） */
  familyId: string;
  /** 折叠后对外暴露的规范覆盖键 */
  familyKey: string;
  /** 族内**精确**成员键（无后缀形态） */
  exactMembers: readonly { key: string; role: FamilyMemberRole }[];
  /**
   * 族内**后缀型**成员：`<prefix><任意非空后缀>`。
   *
   * ⚠ 一个族可登记**多个**前缀（例：`create.required.` 与 `update.required.` 同属
   *   「必填校验」族）⇒ 折叠后 create/update 两类必填键合并为**同一条**反向场景。
   */
  suffixMembers?: readonly { prefix: string; role: FamilyMemberRole }[];
}

/**
 * 族定义表（单一真源）。
 *
 * ⚠ 折叠规则**只依赖键的结构形态**：精确成员按全等匹配，后缀成员按
 *   「前缀 + 任意非空后缀」匹配。这里出现的字符串都是**覆盖键词汇表常量**，
 *   不含任何系统名 / 页面名 / 具体列名。
 */
const FAMILY_SPECS: readonly FamilySpec[] = [
  {
    /**
     * 「列表列族」：默认展示 + 表头 + 逐列展示，描述的都是「这张表长什么样」。
     *
     * 折叠依据（公司金标准实测，Sheet1 纯「列表展示」类 15 条，步数分布 {1:6, 2:7, 3:2}）：
     * 列表内容、表头、列名**同属一步**，列名统一落在 expected 里；
     * 拆成多步即产生冗余（实测 12 步 → 折叠后 1 步）。
     *
     * 族键取 `list.display`（该族的锚点成员）：它是「列表展示」这一关注点的**既有规范键**，
     * 折叠后保持不变 ⇒ 历史产物的 `scenarioId`（`<featureId>__list.display`）与
     * 覆盖键引用继续有效，不需要迁移历史数据。
     */
    familyId: 'list.columns',
    familyKey: 'list.display',
    exactMembers: [
      { key: 'list.display', role: 'primary' },
      { key: 'list.headers', role: 'header' },
    ],
    suffixMembers: [{ prefix: 'list.column.', role: 'column' }],
  },
  {
    /**
     * 「排序族」：`list.sort` 与逐列排序键描述同一个关注点（这张表能不能按列排序）。
     *
     * ⚠ **单列时同样归一**（不按成员数分支）：让折叠规则保持「形态即归一」的确定性，
     *   避免出现「成员数决定是否折叠」这种随数据漂移的分支。
     */
    familyId: 'list.sort',
    familyKey: 'list.sort',
    exactMembers: [{ key: 'list.sort', role: 'primary' }],
    suffixMembers: [{ prefix: 'list.sort.', role: 'sortable' }],
  },
  {
    /** 「筛选族」：逐个筛选字段各写一步同样冗余，合并为一步并保留字段名清单。 */
    familyId: 'list.search',
    familyKey: 'list.search',
    exactMembers: [],
    suffixMembers: [{ prefix: 'list.search.', role: 'searchable' }],
  },
  {
    /**
     * 「查询族（独立查询用例组）」：逐个查询字段各写一步 ⇒ 步骤数随字段数线性膨胀。
     *
     * 金标准实测：查询类用例的 4 个步骤是**业务动作变体**（随机取一个下拉项 / 用列表已有数据查 /
     * 查不存在的数据 / 清空条件），**不是**「一个字段一步」⇒ 字段级键必须折叠成族，
     * 由渲染层展开成业务动作变体（见 actionScenarioEngine）。
     *
     * 族键取 `query.fields`：⛔ 不是 `query.field.` 的前缀（否则本族会被自己的成员前缀吞掉），
     *   展开出的变体键 `query.fields.<变体>` 也不会被折回本族。
     */
    familyId: 'query.fields',
    familyKey: 'query.fields',
    exactMembers: [{ key: 'query.fields', role: 'primary' }],
    suffixMembers: [{ prefix: 'query.field.', role: 'queryable' }],
  },
  {
    /**
     * 「并入列表组的查询族」：列表页自带筛选表单时的查询能力（探索侧 `list.query.field.*`）。
     *
     * ⚠ 与 `list.search` 区分：`list.search` 是**表格自带**筛选区的字段，
     *   `list.query` 是**页面级**筛选表单（表格容器之外的具名控件）的筛选能力。
     * ⚠ 与 `query.fields` 区分：`query.fields` 表示「该用例组自带独立查询用例」，
     *   `list.query` 表示「查询被并入列表用例组」（归属规则见 stage-case `run()` 的归因逻辑）。
     */
    familyId: 'list.query',
    familyKey: 'list.query',
    exactMembers: [{ key: 'list.query', role: 'primary' }],
    suffixMembers: [{ prefix: 'list.query.field.', role: 'queryable' }],
  },

  {
    /**
     * 「只读字段族」（R64 真机 batch_7065b1ef）：`*.readonly` 裸键与
     * `*.readonly.<字段名>` 逐字段键描述的是**同一个关注点** —— 视图里哪些字段不可编辑。
     *
     * 真机事故：OA 编辑点采到 1 个裸 `update.readonly` + 5 个逐字段键，
     * 本表却只登记了 `required` / `enum` 等族 ⇒ 6 个键各自成「单成员族」= 6 个 Step，
     * 单条用例被撑到 11 步（违反 PRD D-5「单条 ≤9 步」）；裸键没有字段名 ⇒
     * 渲染层回落成「查看 页面带该约束的字段 的只读或禁用状态」这类占位文案。
     *
     * ⚠ 族键取 `form.readonly`（不含动作前缀）：
     *   ① create / update / detail 的只读键合并为**同一条**场景；
     *   ② 不是 `*.readonly.` 后缀前缀的前缀 ⇒ 不会自折叠；
     *   ③ 与 `coverageApplicability` 的 `\.readonly(\.|$)` 结构规则同维度（boundary）。
     * ⚠ 判据只有键的结构形态，零系统名 / 页面名 / 中文控件词表（HARD RULE #0）。
     */
    familyId: 'form.readonly',
    familyKey: 'form.readonly',
    exactMembers: [
      { key: 'form.readonly', role: 'primary' },
      { key: 'create.readonly', role: 'constrained' },
      { key: 'update.readonly', role: 'constrained' },
      { key: 'detail.readonly', role: 'constrained' },
    ],
    suffixMembers: [
      { prefix: 'create.readonly.', role: 'constrained' },
      { prefix: 'update.readonly.', role: 'constrained' },
      { prefix: 'detail.readonly.', role: 'constrained' },
    ],
  },

  {
    /**
     * 「枚举字段族」（R46）：`create.enum` / `update.enum` 及其逐字段后缀键，
     * 描述的都是**同一个关注点** —— 表单里带候选取值的控件该怎么测。
     *
     * 真机事故：R39 采集侧修好表单快照后采到 26 个字段约束键，其中枚举键
     * 因本族缺失而**逐字段单独成步**，并被生成侧翻译成「查看…已采集的可选项」
     * 这类采集元数据 ⇒ 同一页面两个功能点各 8 步几乎逐字重复（用户截图2）。
     *
     * ⚠ 族键取 `form.enum`（不含 create/update 前缀）：
     *   ① 一个功能点里 create 与 update 的枚举键合并为**同一条**场景；
     *   ② 不以 `create.` 开头 ⇒ 不会被「反向键不得寄生在正向族」的机检误判；
     *   ③ 与 `create.enum.` / `update.enum.` 后缀前缀互不吞并。
     * ⚠ 这是**正向功能事实**，不是反向 / 异常场景（FR-10 r6：占比是结果指标）。
     */
    familyId: 'form.enum',
    familyKey: 'form.enum',
    exactMembers: [
      { key: 'form.enum', role: 'primary' },
      { key: 'create.enum', role: 'enumerable' },
      { key: 'update.enum', role: 'enumerable' },
    ],
    suffixMembers: [
      { prefix: 'create.enum.', role: 'enumerable' },
      { prefix: 'update.enum.', role: 'enumerable' },
    ],
  },

  // ── 反向 · 异常 / 边界族（2026-11-13）────────────────────────────────
  //   ⭐ **反向场景独立成条**的关键：反向 / 异常 / 边界覆盖点不再寄生在正向族
  //   （`create.*` / `update.*` / `delete.*`）里，而是各自成族 ⇒
  //   ① 覆盖键族分布能**直接看出**反向占比（金标准实测：反向·异常 Step 占 22%）；
  //   ② 反向场景在**独立**的覆盖键上被规划、被统计、被断言，不再与正向步骤混在一起。
  //
  //   ⚠ 判据只有**键的结构形态**（前缀 + 任意非空后缀），零系统名 / 页面名 / 控件名
  //   ⇒ 对任意系统成立（HARD RULE #0）。
  {
    /**
     * 「必填校验」反向族：`create.required.<字段>` / `update.required.<字段>`。
     *
     * 金标准实测（Sheet1 `QYYX_PZ_JCX_03 新增`）：Step3 = 「清空所有内容直接点击【保存】
     * → 界面弹出必填项校验提示，保存失败」——**一条**步骤覆盖**全部**必填字段，
     * 而**不是**每个字段一步 ⇒ 折叠成族既是金标准形态，也消除了「必填字段数 = 步骤数」的膨胀。
     */
    familyId: 'exception.required',
    familyKey: 'exception.required',
    exactMembers: [
      { key: 'exception.required', role: 'primary' },
      { key: 'create.required', role: 'required' },
      { key: 'update.required', role: 'required' },
    ],
    suffixMembers: [
      { prefix: 'create.required.', role: 'required' },
      { prefix: 'update.required.', role: 'required' },
    ],
  },
  {
    /**
     * 「表单放弃（取消 / 关闭）」反向族：`create.cancel` / `update.cancel`。
     *
     * 金标准实测（Sheet1 `QYYX_PZ_JCX_03 新增`）：Step4 = 「录入部分有效数据后点击【取消】
     * → 进入【检查室】列表页面，数据未新增」⇒ 形态是「**放弃**一次已开始的录入」，
     * 与「确认弹窗上的取消」（`exception.decline`）是**两个不同的反向分支** ⇒ 分族。
     */
    familyId: 'exception.abandon',
    familyKey: 'exception.abandon',
    exactMembers: [
      { key: 'exception.abandon', role: 'primary' },
      { key: 'create.cancel', role: 'abandon' },
      { key: 'update.cancel', role: 'abandon' },
    ],
  },
  {
    /**
     * 「二次确认弹窗」反向族：`delete.confirm` / `batch_delete.confirm`。
     *
     * 金标准实测（Sheet1 `QYYX_PZ_JCX_05 删除`）：Step1 = 「点击目标数据行的【删除】按钮
     * → 系统弹出删除确认提示框」⇒ 弹窗**出现**这一事实本身是一条独立的反向场景。
     */
    familyId: 'exception.confirm',
    familyKey: 'exception.confirm',
    exactMembers: [
      { key: 'exception.confirm', role: 'primary' },
      { key: 'delete.confirm', role: 'confirm' },
      { key: 'batch_delete.confirm', role: 'confirm' },
    ],
  },
  {
    /**
     * 「确认弹窗上的取消」反向族：`delete.cancel` / `batch_delete.cancel`。
     *
     * 金标准实测（Sheet1 `QYYX_PZ_JCX_05 删除`）：Step3 = 「在【提示框】中，点击【取消】按钮
     * → 操作取消，数据保留在列表中」⇒ 与「表单放弃」是不同分支（对象不同：弹窗 vs 表单）。
     */
    familyId: 'exception.decline',
    familyKey: 'exception.decline',
    exactMembers: [
      { key: 'exception.decline', role: 'primary' },
      { key: 'delete.cancel', role: 'decline' },
      { key: 'batch_delete.cancel', role: 'decline' },
    ],
  },
  {
    /**
     * 「格式越界」边界族：`create.pattern.<字段>` / `update.pattern.<字段>`。
     *
     * 金标准实测（Sheet1 `QYYX_PZ_JCX_04 编辑`）：Step4 = 「清空必填项并输入非法数据
     * → 界面弹出异常提示，保存失败」⇒ 格式约束是**一条**独立边界场景。
     */
    familyId: 'boundary.format',
    familyKey: 'boundary.format',
    exactMembers: [
      { key: 'boundary.format', role: 'primary' },
      { key: 'create.format', role: 'constrained' },
      { key: 'update.format', role: 'constrained' },
    ],
    suffixMembers: [
      { prefix: 'create.pattern.', role: 'constrained' },
      { prefix: 'update.pattern.', role: 'constrained' },
    ],
  },
  {
    /**
     * 「长度越界」边界族：`create.length.<字段>` / `update.length.<字段>`。
     *
     * 金标准实测（Sheet1 `QYYX_PZ_JCX_03 新增`）：Step6 = 「录入超长字符点击【保存】按钮
     * → 有字符超出提示或只保存符合要求的部分数据」⇒ 长度约束是**一条**独立边界场景。
     */
    familyId: 'boundary.length',
    familyKey: 'boundary.length',
    exactMembers: [
      { key: 'boundary.length', role: 'primary' },
      { key: 'create.length', role: 'constrained' },
      { key: 'update.length', role: 'constrained' },
    ],
    suffixMembers: [
      { prefix: 'create.length.', role: 'constrained' },
      { prefix: 'update.length.', role: 'constrained' },
    ],
  },
  {
    /**
     * 「数值范围越界」边界族：`create.range.<字段>` / `update.range.<字段>`。
     *
     * 与「长度越界」分族：长度与数值范围是**两种不同的取值边界**（约束属性不同 ⇒ 断言不同）。
     */
    familyId: 'boundary.range',
    familyKey: 'boundary.range',
    exactMembers: [
      { key: 'boundary.range', role: 'primary' },
      { key: 'create.range', role: 'constrained' },
      { key: 'update.range', role: 'constrained' },
    ],
    suffixMembers: [
      { prefix: 'create.range.', role: 'constrained' },
      { prefix: 'update.range.', role: 'constrained' },
    ],
  },
  {
    /**
     * 「查无匹配结果」边界族（查询能力的**无匹配**业务动作变体）。
     *
     * ⚠ 金标准实测（Sheet1 `QYYX_PZ_JCX_01 查询`）：Step3 = 「输入系统中不存在的【名称】信息
     * → 查询成功，列表显示为空」⇒ 空结果是**取值边界**，不是查询失败。
     * ⇒ 归入 `boundary.*` 族后，「反向/异常覆盖占比」才可被**统计**
     *   （此前它们混在查询族里，覆盖键族分布里看不到任何反向族）。
     *
     * ⚠ 成员保留**历史形态**键（`query.fields.absent` / `list.query.absent`）：
     *   族归一是**单一真源** ⇒ 历史产物行上的旧键与新键折叠到同一族键，
     *   覆盖清单与产物行的比对口径因此保持一致（见 caseRows 的族键比对）。
     */
    familyId: 'boundary.empty_result',
    familyKey: 'boundary.empty_result',
    exactMembers: [
      { key: 'boundary.empty_result', role: 'empty' },
      { key: 'query.fields.absent', role: 'empty' },
      { key: 'list.query.absent', role: 'empty' },
    ],
  },
  {
    /**
     * 「清空条件后查询」边界族（查询能力的**空值条件**业务动作变体）。
     *
     * ⚠ 金标准实测（Sheet1 `QYYX_PZ_JCX_01 查询`）：Step4 = 「点击【重置】或清空查询条件后
     * → 查询成功，列表返回全量数据记录」⇒ 属**取值边界**（空值），且排在正向步骤之后。
     */
    familyId: 'boundary.reset_conditions',
    familyKey: 'boundary.reset_conditions',
    exactMembers: [
      { key: 'boundary.reset_conditions', role: 'reset' },
      { key: 'query.fields.reset', role: 'reset' },
      { key: 'list.query.reset', role: 'reset' },
    ],
  },
];

/** 单个覆盖键的族归属。 */
export interface KeyFamilyMatch {
  /** 族标识 */
  familyId: string;
  /** 折叠后对外暴露的规范覆盖键 */
  familyKey: string;
  /** 该键在族内的角色 */
  role: FamilyMemberRole;
  /** 该键携带的实体名（无则空串） */
  label: string;
}

/**
 * 判定单个覆盖键的族归属。
 *
 * @param coverageKey 原始覆盖键
 * @returns 族归属信息；不属于任何族时返回 `undefined`
 */
export function familyOfKey(coverageKey: string): KeyFamilyMatch | undefined {
  for (const spec of FAMILY_SPECS) {
    // 族键自身（幂等）：折叠后的键再折叠一次必须落到同一族。
    if (coverageKey === spec.familyKey) {
      return { familyId: spec.familyId, familyKey: spec.familyKey, role: 'primary', label: '' };
    }
    const exact = spec.exactMembers.find((member) => member.key === coverageKey);
    if (exact) {
      return { familyId: spec.familyId, familyKey: spec.familyKey, role: exact.role, label: '' };
    }
    const suffixes = spec.suffixMembers ?? [];
    for (const suffix of suffixes) {
      if (!coverageKey.startsWith(suffix.prefix)) continue;
      // ⚠ 后缀必须非空：`list.column.` 本身不是有效键（无法定位具体列）。
      const label = coverageKey.slice(suffix.prefix.length);
      if (label.length > 0) {
        return { familyId: spec.familyId, familyKey: spec.familyKey, role: suffix.role, label };
      }
    }
  }
  return undefined;
}

/**
 * 折叠一组覆盖键为族序列（保持首次出现顺序）。
 *
 * 不属于任何族的键原样保留为「单成员族」，因此本函数是**全覆盖**的：
 * 输入的每个键都能在输出里找到归属，不会丢键。
 *
 * @param keys 原始覆盖键序列
 * @param evidence 可选证据：用于在族内成员未携带实体名时，按证据补齐实体名清单
 *   （例如历史证据只带 `list.display`，但表格证据里有列名 ⇒ 列名清单不丢）
 */
export function normalizeCoverageKeyFamilies(
  keys: readonly string[],
  evidence?: FeatureEvidence,
): CoverageKeyFamily[] {
  const families: CoverageKeyFamily[] = [];
  const indexByKey = new Map<string, CoverageKeyFamily>();

  for (const key of keys) {
    const match = familyOfKey(key);
    let family = match ? indexByKey.get(match.familyKey) : undefined;
    if (!family) {
      family = match
        ? { familyId: match.familyId, familyKey: match.familyKey, members: [], labels: [] }
        : { familyId: key, familyKey: key, members: [], labels: [] };
      indexByKey.set(family.familyKey, family);
      families.push(family);
    }
    if (family.members.some((member) => member.key === key)) continue;
    const label = match?.label ?? '';
    family.members.push({ key, role: match?.role ?? 'primary', label });
    if (label && !family.labels.includes(label)) family.labels.push(label);
  }

  enrichWithEvidence(families, evidence);
  return families;
}

/**
 * 折叠一组覆盖键为**族键序列**（便捷入口）。
 *
 * @param keys 原始覆盖键序列
 * @param evidence 可选证据（用于补齐实体名清单）
 */
export function foldCoverageKeys(keys: readonly string[], evidence?: FeatureEvidence): string[] {
  return normalizeCoverageKeyFamilies(keys, evidence).map((family) => family.familyKey);
}

/**
 * 在族序列中查找指定族键对应的族。
 *
 * @param families 族序列
 * @param familyKey 族键
 */
export function findCoverageKeyFamily(
  families: readonly CoverageKeyFamily[],
  familyKey: string,
): CoverageKeyFamily | undefined {
  return families.find((family) => family.familyKey === familyKey);
}

/**
 * 用证据补齐族内实体名清单（仅在成员未携带实体名时补齐，绝不覆盖已观测到的成员值）。
 *
 * ⚠ 补齐来源同样是**结构化**的：列族取表格列名、排序族取可排序列名、筛选族取筛选字段名、
 *   查询族取页面级具名表单控件名；不含任何系统相关内容。
 */
function enrichWithEvidence(families: readonly CoverageKeyFamily[], evidence?: FeatureEvidence): void {
  const table = evidence?.tables?.[0];
  // 查询族（独立查询组 / 并入列表组的查询）的实体名 = 页面级具名表单控件名。
  // ⚠ 走证据是为了在「族键已存在但成员键缺失」的历史/精简证据下也不丢字段清单。
  const queryFieldNames = (evidence?.fields ?? [])
    .map((field) => String(field.name ?? '').trim())
    .filter((name) => name.length > 0);
  for (const family of families) {
    if (family.labels.length > 0) continue;
    if (family.familyId === 'list.columns') {
      family.labels = table ? [...table.columns] : [];
    } else if (family.familyId === 'list.sort') {
      family.labels = table ? [...(table.sortableColumns ?? [])] : [];
    } else if (family.familyId === 'list.search') {
      family.labels = table ? [...(table.filterFields ?? [])] : [];
    } else if (family.familyId === 'query.fields' || family.familyId === 'list.query') {
      family.labels = [...queryFieldNames];
    }
  }
}
