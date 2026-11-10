/**
 * @file queryAttribution.ts
 * @description 查询能力的**归属规则**（批3 · T3-04）：查询用例该独立成组，还是并入列表用例组。
 *
 * ## 规则（用户诉求③的落位口径）
 * - 功能点表在**同一页面**（同一测试点 base）下**有独立查询测试点**
 *   ⇒ 查询归那个查询用例组（列表用例组不再重复承载查询维度）；
 * - 功能点表在同 base 下**没有独立查询测试点**
 *   ⇒ 查询维度**并入列表用例组**（族键 `list.query`），
 *   并在 `featureResults.reasons` 显式记录「页面存在筛选表单但功能点表缺少独立查询测试点」
 *   —— **绝不静默丢弃**。
 *
 * ## 「同一页面」的判定
 * 测试点标识形如 `{base}_NN`（`{base}` = 3 段 base = 页面身份，见 featureScope.baseOfTestPointId），
 * 同 base 的测试点即同一页面下的平行测试点 —— 这正是平台承载「并行用例组」的既有机制
 * （每个功能点一个用例编号 = featureId，平行功能点自然形成 `_NN` 槽位）。
 *
 * ## 「独立查询测试点」的判定 —— 业务动作语义，**不是 UI 控件文案**
 * ⚠ 这层区分是 HARD RULE #0 的关键边界，必须写清，避免后人误读：
 *   - 本文件判定的是**功能点表里的业务动作语义**（"这一步在业务上是什么动作"），
 *     即动作档案（featureProfiles）的 `actionKind`；
 *   - HARD RULE #0 禁止的是**把 UI 控件文案当过滤清单**（即拿按钮/输入框上的字面词
 *     去筛功能点、把控件文案写死成规则表）；
 *   - 两者是**不同层面**：业务动作语义来自**动作档案**这一结构化契约，
 *     控件文案只是页面渲染的产物。同一页面上「查询」按钮可能叫「检索」「筛选」「查一查」，
 *     文案随系统/版本漂移 ⇒ 拿它当判据必然写死系统；
 *   - 因此本文件**只复用仓库既有的动作识别器**（featureSnapshot.inferActionKind），
 *     它作用于**功能点表的业务动作名**（测试点/功能点名称），
 *     **不新增任何中文关键词清单**（HARD RULE #0）。
 *
 * ## 为什么不把决策放在编排器
 * 编排器里证据要经过制品合并 / 持久化 / 需求接入等多条路径，在那里改证据会放大改动面。
 * 决策所需的输入（功能点表 + 动作档案）**本就在 stage-case 手里**，
 * 于是决策放在 stage-case，并用**同一份决策**同时驱动
 * ① 用例生成（run）② 覆盖清单核对（caseRows）—— 两处口径必然一致。
 *
 * ## 复杂度
 * 判定「同 base 下是否存在查询维度测试点」是**页面级**事实 ⇒ 可一次遍历预计算
 * （`buildQueryLandingIndex`），随后每个功能点 O(1) 查表。
 * 否则逐功能点重扫整张功能点表 ⇒ O(n²)（实测 OA 138 个功能点即 ~1.9 万次行扫描）。
 */
import {
  DEFAULT_FEATURE_COLUMNS,
  type ActionKind,
  type FeatureEvidence,
  type FeatureProfile,
  type FeatureRow,
} from '@test-platform/contracts';
import { baseOfTestPointId } from './featureScope';
import { inferActionKind } from './featureSnapshot';

const FC = DEFAULT_FEATURE_COLUMNS;

/**
 * 查询维度的落位决策。
 * - `own_group`：查询由**独立查询用例组**承载（本组自带查询，或同 base 下已有独立查询测试点）。
 * - `merged_into_list`：查询**并入列表用例组**（同 base 下缺少独立查询测试点）。
 */
export type QueryLanding = 'own_group' | 'merged_into_list';

/**
 * 并入列表组时的**必记原因**（显式落账，绝不静默丢弃）。
 *
 * 措辞固定，便于前端/验收按字符串核对。
 */
export const QUERY_MERGED_REASON = '页面存在筛选表单但功能点表缺少独立查询测试点';

/** 是否「页面级查询能力」的覆盖键（族键 `list.query` 及其成员键）。 */
export function isListQueryKey(coverageKey: string): boolean {
  return coverageKey === 'list.query' || coverageKey.startsWith('list.query.');
}

/** 证据里是否带「页面级查询能力」的覆盖键。 */
export function hasListQueryKeys(evidence: FeatureEvidence | undefined): boolean {
  if (!evidence) return false;
  const manifest = evidence.coverageManifest;
  return [
    ...(evidence.coverageKeys ?? []),
    ...(manifest?.requiredKeys ?? []),
    ...(manifest?.observedKeys ?? []),
    ...(manifest?.needsReviewKeys ?? []),
    ...(manifest?.missingKeys ?? []),
  ].some((key) => isListQueryKey(key));
}

/**
 * 去掉证据里的「页面级查询能力」覆盖键（返回**新对象**，不修改入参）。
 *
 * 用于「查询已由独立查询用例组承载」的情形：列表用例组此时**不得**再重复承载查询维度，
 * 否则同一页面的查询会被写两遍（金标准形态：一个页面下【查询】与【列表展示】各一条用例，
 * 互不重叠）。
 *
 * ⚠ 只动**覆盖键**，证据的字段/表格/动作入口原样保留 ——
 *   那些是页面结构事实，与「查询归谁承载」无关。
 *
 * @param evidence 原始证据
 * @returns 去掉查询能力键后的证据副本（无需改动时返回原引用）
 */
export function stripListQueryKeys(evidence: FeatureEvidence | undefined): FeatureEvidence | undefined {
  if (!evidence) return evidence;
  const manifest = evidence.coverageManifest;
  const strip = (keys: readonly string[] | undefined): string[] | undefined =>
    keys ? keys.filter((key) => !isListQueryKey(key)) : keys;

  const coverageKeys = strip(evidence.coverageKeys);
  const nextManifest = manifest
    ? {
      ...manifest,
      requiredKeys: strip(manifest.requiredKeys) ?? manifest.requiredKeys,
      observedKeys: strip(manifest.observedKeys) ?? manifest.observedKeys,
      needsReviewKeys: strip(manifest.needsReviewKeys) ?? manifest.needsReviewKeys,
      missingKeys: strip(manifest.missingKeys) ?? manifest.missingKeys,
    }
    : manifest;

  // 「是否真的去掉过键」= 各键位长度是否变短（strip 只会减，不会增）。
  const coverageChanged = (coverageKeys?.length ?? 0) !== (evidence.coverageKeys?.length ?? 0);
  const manifestChanged = nextManifest !== manifest
    && (['requiredKeys', 'observedKeys', 'needsReviewKeys', 'missingKeys'] as const)
      .some((slot) => (nextManifest?.[slot]?.length ?? 0) !== (manifest?.[slot]?.length ?? 0));
  if (!coverageChanged && !manifestChanged) return evidence;

  return {
    ...evidence,
    ...(coverageKeys ? { coverageKeys } : {}),
    ...(nextManifest ? { coverageManifest: nextManifest } : {}),
  };
}

/** 求某测试点的动作语义（档案优先，缺失/other 时用既有识别器兜底）。 */
function actionKindOf(
  featureId: string,
  testPoint: string,
  featureName: string,
  profiles: Map<string, FeatureProfile>,
): ActionKind {
  const kind = profiles.get(featureId)?.actionKind;
  if (kind && kind !== 'other') return kind;
  return inferActionKind(testPoint, featureName);
}

/** 是否「查询维度」的测试点（查询 / 重置都属查询维度）。 */
function isQueryDimension(kind: ActionKind): boolean {
  return kind === 'query' || kind === 'reset';
}

/**
 * 落位判定的**预计算索引**：base → 该 base 下是否存在独立查询维度测试点。
 *
 * 一次遍历构建 ⇒ 后续每个功能点 O(1) 查表（避免逐功能点重扫功能点表的 O(n²)）。
 */
export interface QueryLandingIndex {
  /** base（页面身份）→ 该 base 下是否有独立查询维度测试点 */
  readonly hasQueryDimensionByBase: ReadonlyMap<string, boolean>;
}

/** 构建落位索引所需的输入（功能点表 + 动作档案）。 */
export interface QueryLandingSource {
  /** 九列功能点表（原始输入，未做 scope 过滤） */
  featureTable: FeatureRow[][];
  /** 动作档案（可选） */
  featureProfiles?: FeatureProfile[];
}

/**
 * 一次遍历预计算落位索引。
 *
 * ⚠ 判据只看**页面身份（base）+ 业务动作语义**，与证据无关 ⇒ 索引对同一张功能点表稳定。
 *
 * @param source 功能点表 + 动作档案
 * @returns base → 是否存在独立查询维度测试点
 */
export function buildQueryLandingIndex(source: QueryLandingSource): QueryLandingIndex {
  const rows = source.featureTable.flat();
  const profiles = new Map((source.featureProfiles ?? []).map((profile) => [profile.featureId, profile]));
  const hasQueryDimensionByBase = new Map<string, boolean>();

  for (const row of rows) {
    const featureId = (row[FC.testPointId] ?? '').trim();
    if (!featureId) continue;
    const base = baseOfTestPointId(featureId);
    // 同一 base 下只要出现一个查询维度测试点即可定论 ⇒ 已定论则跳过该 base 的其余行。
    if (hasQueryDimensionByBase.get(base) === true) continue;
    const kind = actionKindOf(
      featureId,
      (row[FC.testPoint] ?? '').trim(),
      (row[FC.featureName] ?? '').trim(),
      profiles,
    );
    if (isQueryDimension(kind)) hasQueryDimensionByBase.set(base, true);
  }

  return { hasQueryDimensionByBase };
}

export interface QueryLandingInput {
  /** 当前功能点标识 */
  featureId: string;
  /** 九列功能点表（原始输入，未做 scope 过滤）；未提供 index 时用于现算索引 */
  featureTable?: FeatureRow[][];
  /** 动作档案（可选） */
  featureProfiles?: FeatureProfile[];
  /**
   * 预计算的落位索引（可选）。
   * 批量场景（逐功能点判定）应**在循环外构建一次**并传入 ⇒ 每个功能点 O(1)。
   */
  index?: QueryLandingIndex;
}

/**
 * 判定查询维度的落位。
 *
 * @param input 当前功能点 + （功能点表或预计算索引）
 * @returns `own_group`（查询归独立查询用例组）/ `merged_into_list`（查询并入列表用例组）
 */
export function resolveQueryLanding(input: QueryLandingInput): QueryLanding {
  const index = input.index ?? buildQueryLandingIndex({
    featureTable: input.featureTable ?? [],
    featureProfiles: input.featureProfiles,
  });
  const base = baseOfTestPointId(input.featureId);
  return index.hasQueryDimensionByBase.get(base) === true ? 'own_group' : 'merged_into_list';
}
