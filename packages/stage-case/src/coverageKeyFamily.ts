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
export type FamilyMemberRole = 'primary' | 'header' | 'column' | 'sortable' | 'searchable' | 'queryable';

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
  /** 族内**后缀型**成员：`<prefix><任意非空后缀>` */
  suffixMembers?: { prefix: string; role: FamilyMemberRole };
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
    suffixMembers: { prefix: 'list.column.', role: 'column' },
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
    suffixMembers: { prefix: 'list.sort.', role: 'sortable' },
  },
  {
    /** 「筛选族」：逐个筛选字段各写一步同样冗余，合并为一步并保留字段名清单。 */
    familyId: 'list.search',
    familyKey: 'list.search',
    exactMembers: [],
    suffixMembers: { prefix: 'list.search.', role: 'searchable' },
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
    suffixMembers: { prefix: 'query.field.', role: 'queryable' },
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
    suffixMembers: { prefix: 'list.query.field.', role: 'queryable' },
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
    const suffix = spec.suffixMembers;
    if (suffix && coverageKey.startsWith(suffix.prefix)) {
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
