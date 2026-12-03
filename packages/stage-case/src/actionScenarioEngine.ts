import type { ActionKind, CoverageManifest, FeatureEvidence, FeatureProfile, ScenarioCandidate } from '@test-platform/contracts';
import { normalizeCoverageKeyFamilies, familyOfKey, type CoverageKeyFamily } from './coverageKeyFamily';
import { collectFlowPermissionClues } from './flowPermissionEvidence';
import {
  extractStructuralEvidence,
  fieldNameOfCoverageKey,
  hasActionEntryPath,
  hasFormAbandonPath,
  natureOfCoverageKey,
  polarityOfCoverageKey,
  polarityRank,
  supportsDerivedOutcome,
  type StructuralEvidence,
} from './coverageApplicability';
// ⚠ 批7（T7-03）：占位符残留判定（形态谓词单一真源在 companyStyle）。
// ⚠ 批8（D-06b）：尾随装饰标点的**类**判据同样住在 companyStyle（文案形态单一真源）。
import {
  hasPlaceholderResidue,
  hasReadableEntityName,
  isRecordLikeColumnLabel,
  normalizeDisplayEntityName,
  normalizeDisplayWhitespace,
  stripTrailingPunctuation,
} from './companyStyle';

/**
 * 可信表头列集合：**整张表**只要出现一个「记录值列」就整体丢弃。
 *
 * 背景（R62 真库取证）：`<tbody>` 被 div 网格结构兜底当表头时，一条数据行会变成
 * `columns`，其中只有日期/时长/序号是记录值，其余是普通中文词（工资确认 / 童琳）。
 * 逐列过滤无法识别后者，故按**表**判定：有一列像记录值 ⇒ 这不是表头表 ⇒ 整张不采信。
 * ⚠ 只用格式判据（isRecordLikeColumnLabel），零系统名 / 零中文列名清单。
 */
function trustedColumnNames(evidence: FeatureEvidence | undefined): Set<string> {
  const trusted = new Set<string>();
  for (const table of evidence?.tables ?? []) {
    const columns = (table.columns ?? []).map((c) => normalizeDisplayWhitespace(String(c ?? '')));
    // 只有表头列本身不可信时才整张丢弃；空列集合的表（如纯筛选区）不因此被误杀。
    if (columns.length > 0 && columns.some((c) => isRecordLikeColumnLabel(c))) continue;
    for (const c of columns) if (c) trusted.add(c);
    // 可排序列 / 筛选字段名是同一张表的具名实体，同样是可信展示名来源，
    // 否则 `list.sort.*` / `list.search.*` 会被 stale 判据误删（真回归实测）。
    for (const c of table.sortableColumns ?? []) trusted.add(normalizeDisplayWhitespace(String(c ?? '')));
    for (const c of table.filterFields ?? []) trusted.add(normalizeDisplayWhitespace(String(c ?? '')));
  }
  trusted.delete('');
  return trusted;
}

export interface ActionScenarioContext {
  featureName: string;
  subModule: string;
  testPoint: string;
  /**
   * **页面真名**（证据侧页面身份，见 `pageIdentity.resolvePageRealName`）。
   *
   * ⚠ 批8（D-05）：页面标签优先用它；为空 ⇒ 回落到「子模块的测试点」拼接（诚实降级）。
   */
  pageName?: string;
}

/**
 * 场景的**证据级别**（与 contracts 的 `evidenceLevel` 枚举一致，不新增契约）。
 *
 * - `observed`：场景断言的是**已观测事实**（元素存在、列表有列、表单可打开、查询可执行）。
 * - `derived`：场景断言的是**由结构性质推导的结果**（必填校验提示、取消后无变更、确认弹窗、
 *   边界超限提示…）—— 只读探索**无法直接观测**这些交互结果 ⇒ 不得伪装成实测。
 * - `needs_review`：**无任何依据** ⇒ 必须人工补充，不得生成可执行用例。
 */
type ScenarioLevel = 'observed' | 'derived' | 'needs_review';

type ScenarioDraft = Pick<ScenarioCandidate, 'coverageKey' | 'scenarioName' | 'priority' | 'operation' | 'expected'> & {
  /** 证据级别（三档，见上） */
  level: ScenarioLevel;
  reason: string;
};

function unique(keys: string[]): string[] {
  return [...new Set(keys)];
}

function reviewReason(evidence: FeatureEvidence | undefined, fallback: string): string {
  return evidence?.reviewReason || fallback;
}

function sourceOf(profile: FeatureProfile, evidence: FeatureEvidence | undefined): 'web' | 'openapi' | 'workflow' | 'manual' {
  return profile.source ?? evidence?.structuredDesign?.source ?? 'web';
}

function observedCoverageKeys(evidence: FeatureEvidence | undefined): Set<string> {
  if (!evidence) return new Set();
  const needsReview = new Set(canonicalCoverageKeys([...(evidence.coverageManifest?.needsReviewKeys ?? []), ...(evidence.coverageManifest?.missingKeys ?? [])]));
  return new Set(canonicalCoverageKeys([...evidence.coverageKeys, ...(evidence.coverageManifest?.observedKeys ?? [])]).filter((key) => !needsReview.has(key)));
}

function fieldKeys(kind: ActionKind, evidence: FeatureEvidence | undefined): string[] {
  const fields = evidence?.fields ?? [];
  // ⚠ 过滤无名字段（2026-10-26）：证据里存在 name 为空的控件（如无 label 的 textarea），
  // 直接拼键会产出 `query.field.` / `create.required.` 这类**空后缀键**，
  // 进而在用例文案里渲染成「在 [] 输入…」的畸形内容。
  // 字段名是覆盖键的身份部分，无名即无法定位该字段 —— 直接跳过，不生成空后缀键。
  // ⭐ R65：归一后仍不可读的名字（纯「必填」标记 / DOM 路径 / 日期格式串 placeholder）
  //   同样不是实体 ⇒ 不得派生字段级键，否则族内无可用实体名，渲染层只能写泛化占位文案。
  //   判据与 coveragePlanner 共用 companyStyle.hasReadableEntityName（单一真源）。
  const named = fields.filter((field) => hasReadableEntityName(field.name));
  if (kind === 'query' || kind === 'reset') return named.map((field) => `query.field.${field.name}`);
  if (kind !== 'create' && kind !== 'update') return [];
  const keys: string[] = [];
  for (const field of named) {
    if (field.required) keys.push(`${kind}.required.${field.name}`);
    if (field.pattern) keys.push(`${kind}.pattern.${field.name}`);
    if (field.minLength !== undefined || field.maxLength !== undefined) keys.push(`${kind}.length.${field.name}`);
    if (field.minimum !== undefined || field.maximum !== undefined) keys.push(`${kind}.range.${field.name}`);
    if (field.options?.length) keys.push(`${kind}.enum.${field.name}`);
    if (kind === 'update' && field.readonly) keys.push(`update.readonly.${field.name}`);
  }
  return keys;
}

// ⛔ R50 主动撤回（第六次「修过头」自查）：曾在 `buildScenarioDrafts` 里
//    追加 `constraintFamilyKeys(evidence)`，把 evidence.fields 的 required / options / range
//    等属性按「与 actionKind 无关」直接派生 exception.* / boundary.* / form.enum 族键。
//    dist A/B 看似把反向 Step 从 62 增到 77，但真库复核证明这是**假收益**：
//      · 74 点里 58 点从未到达过自己的表单态（`reached/own_entry` 只有 16 点）；
//      · list 点 fields 里的 `required` 来自同页**隐藏弹窗**（撤回原因等），
//        给「列表」功能点产「保持必填为空并提交」= FR-09 r3 明令禁止的跨功能点字段泄漏；
//      · 收紧到「只认自己到达过表单态」后，带约束的仅 5 点，且这 5 点都已有
//        `create.required*` 键，折叠后不新增任何场景 ⇒ 净收益≈0。
//    ⇒ 按「判据一旦可能制造假内容，先撤掉，宁可留噪声」整体撤回。
//    ✅ 真正的缺口在**采集侧证据**：featureEvidenceExplorer.ts:2032-2038 本来就读
//       pattern / maxLength / minLength / readonly，而真库 74 份证据里这些属性为 0
//       （OA 用 JS 校验，DOM 无 HTML5 约束属性）⇒ FR-10 r6 下不得伪造。
//       要补「非法格式 / 超长字符」这类反向用例，只能补设计源 / 知识库 / 按入口重采。
function structuredObservedKeys(profile: FeatureProfile, evidence: FeatureEvidence | undefined): string[] {
  const source = sourceOf(profile, evidence);
  if (source === 'openapi') {
    const api = evidence?.structuredDesign?.api;
    return unique([
      'api.request',
      ...((api?.parameters ?? []).map((parameter) => `api.parameter.${parameter.in}.${parameter.name}`)),
      ...(api?.requestBody ? ['api.body'] : []),
      ...((evidence?.fields ?? [])
        .filter((field) => !(api?.parameters ?? []).some((parameter) => parameter.name === field.name))
        .map((field) => `api.body.field.${field.name}`)),
      ...((api?.responses ?? []).map((response) => `api.response.${response.status}`)),
      ...((api?.security ?? []).map((name) => `api.security.${name}`)),
    ]);
  }
  if (source === 'workflow') {
    const workflow = evidence?.structuredDesign?.workflow;
    return unique([
      ...(workflow?.transitions.flatMap((transition) => [
        `workflow.transition.${transition.id}`,
        ...workflow.roles.map((role) => `workflow.role.${transition.id}.${role}`),
        ...transition.preconditions.map((_, index) => `workflow.precondition.${transition.id}.${index}`),
        ...transition.postconditions.map((_, index) => `workflow.postcondition.${transition.id}.${index}`),
      ]) ?? []),
    ]);
  }
  return [];
}

/**
 * 列表类覆盖键的派生（**单一真源**）。
 *
 * ⚠ 2026-11-11 批2（T2-03）：本函数此前在 `coveragePlanner` 里被**重复实现**了一份，
 *   导致「覆盖清单口径」与「用例生成口径」各算各的（两套派生实现）。
 *   现导出为共享实现，coveragePlanner 改为引用本函数 ⇒ 全仓只有一份列表派生逻辑。
 */
export function observedListCoverageKeys(evidence: FeatureEvidence | undefined): string[] {
  const table = evidence?.tables[0];
  if (!table) return [];
  // R62：数据行冒充表头时，逐列键不得进入候选（伪列名会写进 expected）。
  const trusted = trustedColumnNames({ ...(evidence ?? {}), tables: [table] } as FeatureEvidence);
  return unique([
    'list.display',
    ...(trusted.size > 0 ? ['list.headers'] : []),
    ...(table.hasEmptyState ? ['list.empty'] : []),
    ...(table.hasPagination ? ['list.pagination'] : []),
    ...(table.hasSorting || (table.sortableColumns?.length ?? 0) > 0 ? ['list.sort'] : []),
    ...table.columns.filter((column) => trusted.has(normalizeDisplayWhitespace(String(column ?? ''))))
      .map((column) => `list.column.${column}`),
    ...(table.sortableColumns ?? []).map((column) => `list.sort.${column}`),
    ...(table.filterFields ?? []).map((field) => `list.search.${field}`),
  ]);
}

/** Candidate keys are evidence-derived; no fixed action matrix is used. */
function observedScenarioKeys(profile: FeatureProfile, evidence: FeatureEvidence | undefined): string[] {
  if (!evidence) return [];
  // R62：证据里可能残留「数据行冒充表头」派生出的 list.column.* 键。
  // 整表判据见 trustedColumnNames；不可信的列键不进候选（否则 expected 粘贴整表真实数据）。
  const trustedCols = trustedColumnNames(evidence);
  const hasTrustedCols = trustedCols.size > 0;
  const isStaleColumnKey = (key: string): boolean => {
    // ⚠ 只管 `list.column.*`（表头逐列键）——伪表头只从这里混进来。
    //   `list.search.*` / `list.sort.*` 是筛选字段与可排序列的**声明式**证据，
    //   不在 `table.columns` 里，用同一把尺子过滤会把真实的 list.search 族误删
    //   （listCaseShape / case.verify 真回归实测）。
    if (!key.startsWith('list.column.')) return false;
    const label = normalizeDisplayWhitespace(key.slice('list.column.'.length));
    return hasTrustedCols ? !trustedCols.has(label) : isRecordLikeColumnLabel(label);
  };
  const explicit = canonicalCoverageKeys([
    ...evidence.coverageKeys,
    ...(evidence.coverageManifest?.observedKeys ?? []),
  ]).filter((key) => key !== 'update.echo').filter((key) => !(key.startsWith('update.echo.')
    && !evidence.fields.some((field) => field.name === key.slice('update.echo.'.length) && field.defaultValue !== undefined))).filter((key) => !new Set(canonicalCoverageKeys([
    ...(evidence.coverageManifest?.needsReviewKeys ?? []),
    ...(evidence.coverageManifest?.missingKeys ?? []),
  ])).has(key)).filter((key) => !isStaleColumnKey(key));
  // A collector-provided coverage list is authoritative. Do not silently add
  // unrelated table/field-derived keys to a feature-bound evidence package;
  // derive supplemental keys only for legacy packages that have no explicit
  // observed coverage list.
  if (explicit.length > 0) {
    return unique([
      ...structuredObservedKeys(profile, evidence),
      ...explicit,
      ...(profile.actionKind === 'create' || profile.actionKind === 'update' ? fieldKeys(profile.actionKind, evidence) : []),
      ...(profile.actionKind === 'create' && evidence.states.includes('create') ? ['create.ready'] : []),
      ...(profile.actionKind === 'update' && evidence.states.includes('update') ? ['update.ready'] : []),
    ]);
  }
  const supplemental = [
    ...evidence.actionEntries
      .filter((entry) => !explicit.some((key) => key.startsWith(`${entry.actionKind}.`)))
      .map((entry) => `${entry.actionKind}.entry`),
    ...(profile.actionKind === 'create' ? ['create.ready'] : []),
    ...(profile.actionKind === 'update' ? ['update.ready'] : []),
    ...(profile.actionKind === 'detail' ? ['detail.view'] : []),
    ...(profile.actionKind === 'export' ? ['export.entry'] : []),
    ...(profile.actionKind === 'import' ? ['import.entry'] : []),
    ...(profile.actionKind === 'query' && evidence.fields.length === 0 ? ['query.entry'] : []),
    ...(profile.actionKind === 'delete' ? ['delete.entry'] : []),
    ...(profile.actionKind === 'batch_delete' ? ['batch_delete.entry'] : []),
    ...fieldKeys(profile.actionKind, evidence),
    ...(profile.actionKind === 'update'
      ? evidence.fields.filter((field) => field.defaultValue !== undefined).map((field) => `update.echo.${field.name}`)
      : []),
    ...(profile.actionKind === 'list' ? observedListCoverageKeys(evidence) : []),
    // ⭐ R63 真机（batch_deb5a416，OA 4 个 evidence_missing）：**写动作点也能看到列表**。
    //   现象：页面已真实落在功能页（表格有可信表头 + 数据行），但只读探索出于红线
    //   没触发 create/update/delete 入口 ⇒ coverageKeys=[]、states=['base']、
    //   actionEntries[0].observed=false。旧实现只对 actionKind==='list' 派生列表族，
    //   其余动作点唯一候选是 `${kind}.entry` 且因未观测被判 needs_review
    //   ⇒ 一条可交付用例都没有 ⇒ 功能点报错，而列表展示明明是**已实测的结构事实**。
    //   ✅ 通用判据：可信列名数 ≥3 才认定「这是真表格」并派生列表族；
    //      1~2 列的串页噪声（ruoyi 入口首页公告文本）保持不可交付，绝不误放。
    //      零系统名 / 零中文词表 / 不新增任何未经观测的业务概念。
    ...(profile.actionKind !== 'list' && hasTrustedCols && trustedCols.size >= 3
      ? observedListCoverageKeys(evidence) : []),
  ];
  const derived = unique([
    ...structuredObservedKeys(profile, evidence),
    ...explicit,
    ...supplemental,
  ]);
  if (derived.length === 0) {
    return [`${profile.actionKind || 'action'}.entry`];
  }
  return derived;
}

function invalidUpdateEchoKeys(evidence: FeatureEvidence | undefined): string[] {
  if (!evidence) return [];
  return canonicalCoverageKeys([
    ...evidence.coverageKeys,
    ...(evidence.coverageManifest?.observedKeys ?? []),
  ]).filter((key) => key.startsWith('update.echo.') && !evidence.fields.some((field) =>
    field.name === key.slice('update.echo.'.length) && field.defaultValue !== undefined));
}

/** 适配旧 collector key，避免同一结构化规则生成两条候选。 */
function canonicalCoverageKeys(keys: string[]): string[] {
  return keys.map((key) => key.startsWith('api.field.') ? `api.body.field.${key.slice('api.field.'.length)}` : key)
    .filter((key) => !/^api\.(get|post|put|patch|delete)\./.test(key));
}

function actionEntryObserved(kind: ActionKind, evidence: FeatureEvidence | undefined): boolean {
  if (!evidence) return false;
  if (evidence.actionEntries.some((entry) => entry.actionKind === kind && entry.observed === true)) {
    return true;
  }
  if (evidence.coverageManifest?.observedKeys.includes(`${kind}.entry`) === true) {
    return true;
  }
  return false;
}

function isObserved(coverageKey: string, profile: FeatureProfile, evidence: FeatureEvidence | undefined): boolean {
  if (!evidence) return false;
  if (coverageKey === 'update.echo' || coverageKey.startsWith('update.echo.')) {
    const fieldName = coverageKey.slice('update.echo.'.length);
    return fieldName.length > 0 && evidence.fields.some((field) => field.name === fieldName && field.defaultValue !== undefined);
  }
  if (coverageKey === 'delete.entry') return actionEntryObserved('delete', evidence);
  if (coverageKey === 'batch_delete.entry') return actionEntryObserved('batch_delete', evidence);
  if (coverageKey === 'import.entry') return actionEntryObserved('import', evidence);
  if (coverageKey === 'export.entry') return actionEntryObserved('export', evidence);
  if (coverageKey === 'query.entry') return actionEntryObserved('query', evidence) || evidence.fields.length > 0;
  if (coverageKey === 'create.entry' || coverageKey === 'create.ready') return actionEntryObserved('create', evidence) || (profile.actionKind === 'create' && evidence.fields.length > 0);
  if (coverageKey === 'update.entry' || coverageKey === 'update.ready') return actionEntryObserved('update', evidence) || (profile.actionKind === 'update' && evidence.fields.length > 0);
  if (coverageKey === 'detail.entry' || coverageKey === 'detail.view') return actionEntryObserved('detail', evidence) || (profile.actionKind === 'detail' && evidence.fields.length > 0);
  if (coverageKey.endsWith('.entry')) {
    const kind = coverageKey.slice(0, -'.entry'.length);
    return evidence.actionEntries.some((entry) => entry.actionKind === kind && entry.observed === true);
  }
  // ⚠ 2026-11-13（反向场景独立成条）：反向 / 边界**族键**的观测态判定。
  //   族键不再带动作前缀 ⇒ 这里按**族语义**判定（结构事实），不按旧键名。
  if (coverageKey === 'exception.required') return evidence.fields.some((field) => field.required);
  if (coverageKey === 'exception.abandon') {
    return evidence.states.includes('create') || evidence.states.includes('update');
  }
  if (coverageKey === 'exception.confirm' || coverageKey === 'exception.decline') {
    // ⚠ 弹窗分支是**结构推导**（derived），不是实测 ⇒ 只有上游显式声明已观测才算 observed。
    return evidence.coverageManifest?.observedKeys.includes(coverageKey) === true;
  }
  if (coverageKey === 'boundary.format') return evidence.fields.some((field) => !!field.pattern);
  if (coverageKey === 'boundary.length') return evidence.fields.some((field) => field.minLength !== undefined || field.maxLength !== undefined);
  if (coverageKey === 'boundary.range') return evidence.fields.some((field) => field.minimum !== undefined || field.maximum !== undefined);
  // ⚠ R12（FR-10 r4）：「查无匹配」由已观测的可录入字段推导（结构推导，证据是字段本身）；
  //   「清空条件」则必须另有重置控件的可观察证据，不能同样用 fields.length 冒充 observed。
  if (coverageKey === 'boundary.empty_result') return evidence.fields.length > 0;
  if (coverageKey === 'boundary.reset_conditions') return hasObservedResetControl(evidence);
  const observedKeys = observedCoverageKeys(evidence);
  if (observedKeys.has(coverageKey)) return true;
  // ⚠ 2026-11-11 批2（T2-02 回归修复）：**族键继承族内成员的观测状态**。
  //   历史证据带的是逐列 / 逐字段键（如 list.search.keyword），折叠成族键后
  //   族键本身不在 observedKeys 里 ⇒ 若不继承，会被误判为「未观测」，
  //   导致明明已观测的列表用例被降级成待复核。
  //   规则：族内**任一成员**已观测 ⇒ 该族已观测。
  for (const observedKey of observedKeys) {
    const match = familyOfKey(observedKey);
    if (match && match.familyKey === coverageKey) return true;
  }

  const source = sourceOf(profile, evidence);
  if (source === 'openapi') {
    const api = evidence.structuredDesign?.api;
    if (!api) return false;
    if (coverageKey === 'api.request') return true;
    if (coverageKey === 'api.body') return !!api.requestBody;
    if (coverageKey.startsWith('api.parameter.')) return api.parameters.some((parameter) => coverageKey === `api.parameter.${parameter.in}.${parameter.name}`);
    if (coverageKey.startsWith('api.body.field.')) return evidence.fields.some((field) => field.name === coverageKey.slice('api.body.field.'.length));
    if (coverageKey.startsWith('api.response.')) return api.responses.some((response) => coverageKey === `api.response.${response.status}`);
    if (coverageKey.startsWith('api.security.')) return api.security.some((security) => coverageKey === `api.security.${security}`);
    return false;
  }
  if (source === 'workflow') {
    const workflow = evidence.structuredDesign?.workflow;
    if (!workflow) return false;
    if (coverageKey.startsWith('workflow.transition.')) return workflow.transitions.some((transition) => coverageKey === `workflow.transition.${transition.id}`);
    if (coverageKey.startsWith('workflow.role.')) {
      const [, , transitionId, role] = coverageKey.split('.');
      return !!role && workflow.roles.includes(role) && workflow.transitions.some((transition) => transition.id === transitionId);
    }
    if (coverageKey.startsWith('workflow.precondition.') || coverageKey.startsWith('workflow.postcondition.')) {
      const [, kind, transitionId, indexText] = coverageKey.split('.');
      const conditions = workflow.transitions.find((transition) => transition.id === transitionId)?.[kind === 'precondition' ? 'preconditions' : 'postconditions'];
      return Number.isInteger(Number(indexText)) && !!conditions?.[Number(indexText)];
    }
    return false;
  }

  const table = evidence.tables[0];
  if (coverageKey === 'list.display') return !!table;
  if (coverageKey === 'list.headers') return !!table?.columns?.length;
  if (coverageKey === 'list.empty') return table?.hasEmptyState === true;
  if (coverageKey === 'list.pagination') return table?.hasPagination === true;
  if (coverageKey === 'list.sort') return table?.hasSorting === true || !!table?.sortableColumns?.length;
  if (coverageKey.startsWith('list.column.')) return (table?.columns ?? []).includes(coverageKey.slice('list.column.'.length));
  if (coverageKey.startsWith('list.sort.')) return table?.sortableColumns?.includes(coverageKey.slice('list.sort.'.length)) === true;
  // ⚠ 族键形态（见 coverageKeyFamily）：折叠后逐列/逐字段键不再单独出现，
  // 族键的「已观测」判定改由**族的存在性**决定。
  if (coverageKey === 'list.search') return (table?.filterFields ?? []).length > 0;

  const fields = evidence.fields;
  if (coverageKey.startsWith('query.field.')) return fields.some((field) => field.name === coverageKey.slice('query.field.'.length));
  // ⚠ 批3（T3-02/T3-03）：查询族键（`query.fields` / `list.query`）的观测判定。
  //   族内成员是逐字段键（如 query.field.名称），折叠后族键本身不在 observedKeys 里；
  //   族继承规则能覆盖「证据自带覆盖键」的情形，但覆盖不到「按字段派生」的情形
  //   （证据未带 coverageKeys 时），故此处显式判定：页面存在具名控件 ⇒ 查询能力已观测。
  if (coverageKey === 'query.fields' || coverageKey === 'list.query') return fields.length > 0;
  if (coverageKey === 'query.clear' || coverageKey === 'query.empty') return fields.length > 0;
  if (coverageKey === 'query.combination') return fields.length > 1;
  if (coverageKey === 'query.date_range') return fields.some((field) => field.inputType === 'date' || field.inputType === 'datetime');
  if (coverageKey === 'query.fuzzy') return fields.some((field) => field.inputType === 'text' || !field.inputType);

  const state = profile.actionKind === 'create' ? 'create' : profile.actionKind === 'update' ? 'update' : 'detail';
  const stateObserved = evidence.states.includes(state) || evidence.states.includes('base') || evidence.fields.length > 0 || evidence.actionEntries.length > 0;
  if (coverageKey === 'create.ready') return stateObserved || profile.actionKind === 'create';
  if (coverageKey === 'update.ready' || coverageKey === 'update.echo') return stateObserved || profile.actionKind === 'update';
  if (coverageKey === 'detail.view' || coverageKey === 'detail.back') return profile.actionKind === 'detail' && stateObserved;
  if (coverageKey === 'detail.readonly') return profile.actionKind === 'detail' && (fields.some((field) => field.readonly) || stateObserved);
  if (coverageKey === 'update.readonly') return stateObserved && fields.some((field) => field.readonly);
  // ⭐ R64：只读族键的结构判定（证据只有 fields 属性、没有显式 coverageKeys 时也要成立）。
  //   判据只读字段的 readonly / disabled 结构属性，零系统名 / 零控件文案。
  if (coverageKey === 'form.readonly') return fields.some((field) => field.readonly === true || field.disabled === true);
  if (coverageKey === 'create.required' || coverageKey === 'update.required') return fields.some((field) => field.required);
  if (coverageKey === 'create.format') return fields.some((field) => !!field.pattern);
  if (coverageKey === 'create.length') return fields.some((field) => field.minLength !== undefined || field.maxLength !== undefined);
  if (coverageKey === 'create.range') return fields.some((field) => field.minimum !== undefined || field.maximum !== undefined);
  if (coverageKey === 'create.enum') return fields.some((field) => !!field.options?.length);
  if (coverageKey === 'update.constraints') return fields.some((field) => !!field.pattern || field.minLength !== undefined || field.maxLength !== undefined || field.minimum !== undefined || field.maximum !== undefined || !!field.options?.length);
  if (coverageKey.startsWith('create.') || coverageKey.startsWith('update.')) {
    const fieldName = coverageKey.split('.').slice(2).join('.');
    return fields.some((field) => field.name === fieldName) || stateObserved;
  }

  if (coverageKey === 'delete.entry') return actionEntryObserved('delete', evidence);
  if (coverageKey === 'batch_delete.entry') return actionEntryObserved('batch_delete', evidence);
  if (coverageKey === 'import.entry') return actionEntryObserved('import', evidence);
  if (coverageKey === 'import.file_type') return fields.some((field) => field.inputType === 'file');
  if (coverageKey === 'export.entry') return actionEntryObserved('export', evidence);
  if (coverageKey === 'workflow.entry') return actionEntryObserved('workflow', evidence);
  if (coverageKey === 'workflow.transition') return [...observedCoverageKeys(evidence)].some((key) => key.startsWith('workflow.transition.'));
  return false;
}

type RenderedScenario = Pick<ScenarioDraft, 'scenarioName' | 'priority' | 'operation' | 'expected'>;

function fieldForKey(coverageKey: string, evidence: FeatureEvidence | undefined): FeatureEvidence['fields'][number] | undefined {
  const parts = coverageKey.split('.');
  const fieldName = parts.length > 2 ? parts.slice(2).join('.') : '';
  return evidence?.fields.find((field) => field.name === fieldName);
}

/**
 * 字段约束的**可读描述**。
 *
 * ⚠ 批7（T7-03）：**只渲染已采集到的那一侧**。
 *   旧实现写 `长度范围 ${minLength ?? '未采集'}-${maxLength ?? '未采集'}` ——
 *   采集到上限、没采到下限时，「未采集」三个字**直接进了交付文案**
 *   （实测：实库存在「长度范围 未采集-11」这种没法执行的用例）。
 *   ⇒ 宁可不写那一侧，也不写占位符。
 */
function fieldConstraint(field: FeatureEvidence['fields'][number] | undefined): string {
  if (!field) return '该字段声明的取值规则';
  if (field.pattern) return `格式规则 ${field.pattern}`;
  if (field.minLength !== undefined || field.maxLength !== undefined) {
    const parts: string[] = [];
    if (field.minLength !== undefined) parts.push(`最小长度 ${field.minLength}`);
    if (field.maxLength !== undefined) parts.push(`最大长度 ${field.maxLength}`);
    return parts.join('，');
  }
  if (field.minimum !== undefined || field.maximum !== undefined) {
    const parts: string[] = [];
    if (field.minimum !== undefined) parts.push(`最小值 ${field.minimum}`);
    if (field.maximum !== undefined) parts.push(`最大值 ${field.maximum}`);
    return parts.join('，');
  }
  if (field.options?.length) return `可选项 ${field.options.join('、')}`;
  return '该字段声明的取值规则';
}

function styleText(text: string): string {
  return text.replace(/\[([^\]]+)\]/g, '【$1】');
}

/**
 * **展示名**：证据派生的实体名（字段名 / 列名 / 控件名 …）进文案前的形态归一。
 *
 * ⚠ 批8（D-06b）：采集侧常把页面 label 原文照抄（`流程名称:` / `项目名称：`），
 *   直接进文案就像语法错误（金标准里字段名**不带尾随标点**：`【院区/科室】` / `【名称】`）。
 *   ⇒ 展示前去掉**尾随**装饰标点（Unicode `Po` / `Pd` 类，见 companyStyle.stripTrailingPunctuation）。
 *   · 只去**尾随**一段 ⇒ `院区/科室` 的中间斜杠原样保留（语义分隔符）；
 *   · 纯标点的名字**不被清空**（清空 = 名字消失 = 假内容）。
 *
 * ⚠ 2026-11-13：补**内部空白归一**。真机事故 —— `<select>` 的可见文本把**所有选项**
 *   用换行拼在一起，被采集侧当成字段名 ⇒ 用例正文出现断行乱码（实测 8/79 行）。
 *   ⇒ 换行/多空格压成单空格（换行不可能是标签的有意表达 ⇒ 压平是保真的）。
 *
 * ⚠ **只用于展示**：覆盖键（`query.field.<名>`）的拼装、键与证据的匹配一律仍用**原始名** ——
 *   键本身就是拿原始名拼的，改了就对不上（会误判「字段没采到」）。
 *
 * @param raw 原始名（可为空）
 */
function displayName(raw: string | undefined): string {
  // R62：首尾必填星号 / 冒号 / 纯「必填」标记 / DOM 属性路径标识符一律不进文案。
  // 判据在 companyStyle.normalizeDisplayEntityName（格式与结构，零系统指纹）。
  return normalizeDisplayEntityName(stripTrailingPunctuation(String(raw ?? '')));
}

/** 展示名列表：逐个归一，并丢掉归一后为空的空名。 */
function displayNames(names: readonly (string | undefined)[]): string[] {
  return names.map((name) => displayName(name)).filter((name) => name.length > 0);
}

/**
 * 功能点绑定的**具名入口文本**。
 *
 * ⭐ 2026-11-17（FR-09 r2 内容闭环）：功能点表「测试点」列是真实动作名
 *   （跟踪 / 撤回 / 打印 / 新增申请…），采集侧却可能把 `actionKind` 归为 `list`
 *   （icon-only 无可见文本、只读点击被拒），生成侧于是只产「列表展示 / 表头核对 /
 *   随机查询 / 空结果」四件套 ⇒ 用例与功能点动作完全不符（真机 OA 24/50 组）。
 *
 * ⛔ 判据只用**身份相等**：测试点列文本 == 证据里某个入口的真实文本。
 *    不含系统名、页面名、中文控件清单或任何动作词表 ⇒ 对任意系统 / 任意语言成立
 *    （HARD RULE #0）。证据里没有匹配项即返回空串 ⇒ 调用方保持原文案，绝不虚构入口。
 */
function boundTestPointEntry(ctx: ActionScenarioContext, evidence: FeatureEvidence | undefined): string {
  const point = displayName(ctx.testPoint);
  if (!point) return '';
  const matched = (evidence?.actionEntries ?? [])
    .find((entry) => displayName(entry.text) === point);
  return matched ? displayName(matched.text) : '';
}

/**
 * 去掉预期结果**句末**的句号（金标准口径）。
 *
 * 判据来源：公司金标准《区域影像测试用例.xls》实解析 —— 887 条预期结果**句末无句号**
 * （0 条带句号）。旧实现保留了生成模板里的句末 `。`，与金标准不一致。
 *
 * ⚠ 只去**句末**一个符号（`。` / `.`），句中的标点与内容原样保留。
 */
function stripTrailingPeriod(text: string): string {
  return text.replace(/[。.]\s*$/, '');
}

/**
 * 取某个动作入口在证据里的**真实文本**（控件名）。
 *
 * ⚠ 2026-11-11 批5（T5-05）：**没有兜底文案**。
 *   证据里没有该动作入口 ⇒ 返回空串 ⇒ 渲染层改用**动作类别**措辞（如「执行提交」）。
 *   ⛔ 绝不虚构按钮名（旧实现的 `'保存'` / `'清空'` / `'查询'` 兜底 = 把系统指纹写进产物，
 *      违反 HARD RULE #0：在从未见过的系统上，那个按钮可能根本不叫这个名字，甚至不存在）。
 *
 * @param evidence 功能点证据
 * @param kind 动作类别
 */
function observedActionText(evidence: FeatureEvidence | undefined, kind: ActionKind): string {
  return displayName(evidence?.actionEntries.find((entry) => entry.actionKind === kind && entry.observed)?.text ?? '');
}

/**
 * 收集「证据侧拿不准」的覆盖键（**复核候选池**）。
 *
 * ⚠ 2026-11-11 批5（T5-03）：**反向键不再一律进 review**。
 *   本函数只负责把「证据侧未确证」的键收进候选池，**最终级别由 `resolveScenarioLevel` 判定**：
 *   - 有结构证据支撑（字段必填属性 / 弹窗容器 / 可写动作…）⇒ 以 `derived` 放行（可见、可执行）；
 *   - 无结构证据 ⇒ 诚实降级为 `needs_review`（不可见，待人工补充）。
 *   ⛔ `derived` **不是** `observed`：结构推导不得伪装成实测。
 *
 * @param profile 功能点档案
 * @param evidence 功能点证据
 * @param observedKeys 已观测到的覆盖键（避免重复收集）
 */
function reviewScenarioKeys(profile: FeatureProfile, evidence: FeatureEvidence | undefined, observedKeys: string[]): string[] {
  const isDeleteAction = profile.actionKind === 'delete' || profile.actionKind === 'batch_delete';
  // ⭐ R83：删除确认/取消分支的结构依据**与 coveragePlanner 的 exception 适用性判据同源**。
  //   ① 有 dialog 容器（批5 既有结构证据）；或
  //   ② 删除入口已观察 + 只读红线造成的采集缺口明确落账（R80/R81 同款 `hasActionEntryPath`）。
  //   ⛔ 旧实现只认 ① ⇒ 真机 3 个 delete 点（有真实 delete.entry + write_required_state，
  //      但只读探索不点开确认弹窗 ⇒ 无 dialog 容器）被判「exception 适用却零覆盖点」⇒ needs_review。
  //   ✅ 派生的是 `derived`（结构推导），不是 observed；不臆造字段值、不伪造实测。
  const deleteConfirmBasis = isDeleteAction && (
    (evidence?.containers ?? []).some((container) => container.kind === 'dialog')
    || hasActionEntryPath(profile.actionKind, sourceOf(profile, evidence), evidence)
  );
  const reviewOnlyKeys = [
    ...(evidence?.actionEntries.filter((entry) => !entry.observed).map((entry) => `${entry.actionKind}.entry`) ?? []),
    // ⚠ `evidence?.containers.some(...)` 的可选链只覆盖到 `containers`，
    // containers 缺失时 `.some` 仍会抛 TypeError（实测遗留证据包缺该字段即崩）。
    // 必须写成 `(evidence?.containers ?? []).some(...)`。
    // ⚠ 批5（T5-03）：**弹窗容器是结构证据** ⇒ 确认 / 取消两个反向分支由此**结构推导**得出，
    //   以 `derived` 放行（不再一律进 review），⛔ 不得标成 observed。
    ...(deleteConfirmBasis
      ? [`${profile.actionKind}.confirm`, `${profile.actionKind}.cancel`]
      : []),
    // ⚠ 批6（T6-01）：**表单放弃（取消 / 关闭）**分支的结构推导。
    //   此前 `create.cancel` / `update.cancel` **没有任何派生源** ⇒ 永远不会被产出
    //   ⇒ 「取消/放弃」这一维度的覆盖率恒为 0（金标准实测 6.09%）。
    //   判据 = `hasFormAbandonPath`：**该动作类别自己的表单态被到达过**（结构事实，见
    //   coverageApplicability 的完整论证：表单态被到达 ⇒ 表单是真实可达的子界面 ⇒
    //   存在「不提交地离开」的路径 ⇒ 回到列表且数据未变）。
    //   ⛔ 判据**不读取任何控件文案**（不认「取消 / 关闭 / 保存」等按钮名）—— 那是系统指纹。
    //   ⛔ 与 `.entry` 的推导**不同源**：`.entry` 用「未观测到的动作入口」，本判据用「已到达的表单态」。
    //   ⛔ 结构化设计来源（openapi / workflow）**没有 Web 表单** ⇒ 不产出（见 hasFormAbandonPath）。
    //   ⚠ 只产出 `cancel`（放弃）：表单**没有**「确认」分支 —— 确认弹窗是删除类动作的结构前提。
    ...(hasFormAbandonPath(profile.actionKind, sourceOf(profile, evidence), evidence)
      ? [`${profile.actionKind}.cancel`]
      : []),
    ...invalidUpdateEchoKeys(evidence),
    ...(evidence?.coverageManifest?.needsReviewKeys ?? []),
    ...(evidence?.coverageManifest?.missingKeys ?? []),
  ];
  return unique(reviewOnlyKeys.flatMap((key) => canonicalCoverageKeys([key]))).filter((key) => !observedKeys.includes(key));
}

function schemaConstraint(schema: { type?: string; format?: string; minLength?: number; maxLength?: number; minimum?: number; maximum?: number; pattern?: string; enum?: string[] } | undefined): string {
  if (!schema) return '设计文档未声明额外约束';
  // ⚠ 批7（T7-03）：同 `fieldConstraint` —— **只写已声明的那一侧**，不写「未声明」占位。
  const lengthParts: string[] = [];
  if (schema.minLength !== undefined) lengthParts.push(`最小长度 ${schema.minLength}`);
  if (schema.maxLength !== undefined) lengthParts.push(`最大长度 ${schema.maxLength}`);
  const rangeParts: string[] = [];
  if (schema.minimum !== undefined) rangeParts.push(`最小值 ${schema.minimum}`);
  if (schema.maximum !== undefined) rangeParts.push(`最大值 ${schema.maximum}`);
  const parts = [
    schema.type ? `类型 ${schema.type}` : '', schema.format ? `格式 ${schema.format}` : '', schema.pattern ? `格式规则 ${schema.pattern}` : '',
    lengthParts.length > 0 ? `长度 ${lengthParts.join('，')}` : '',
    rangeParts.length > 0 ? `范围 ${rangeParts.join('，')}` : '',
    schema.enum?.length ? `枚举 ${schema.enum.join('、')}` : '',
  ].filter(Boolean);
  return parts.join('；') || '设计文档未声明额外约束';
}

/**
 * 删除类场景的**触发动作**表述（批5 · T5-05）。
 *
 * 证据里存在该删除入口 ⇒ 用其真实文本（`点击【删除】按钮`）；
 * 不存在 ⇒ 用**动作类别**（`触发删除操作`），⛔ 不虚构控件名。
 *
 * ⚠ 2026-11-13（反向场景独立成条）：入参从**覆盖键**改为**动作类别** ——
 *   反向族键（`exception.confirm`）已不带 `delete` / `batch_delete` 前缀，
 *   动作类别改由**族成员**还原（见 `actionKindOfFamily`）。
 */
function deleteTriggerText(evidence: FeatureEvidence | undefined, kind: 'delete' | 'batch_delete'): string {
  const control = observedActionText(evidence, kind);
  return control ? `点击[${control}]按钮` : '触发删除操作';
}

/**
 * 拼装「输入及操作说明」。
 *
 * ⛔ 2026-11-06 真机取证修正：**改为连贯动作句**（对齐公司金标准）。
 *   金标准写法（`区域影像测试用例.xls` 实解析）：
 *     「在【检查室】页面，随机在【院区/科室】下拉框选择一条数据，并录入【名称】等有效查询条件，点击【查询】按钮」
 *     「在【添加检查室】页面，清空所有内容直接点击【保存】按钮」
 *   旧实现写法（机械两段 + 换行编号）：
 *     「1. 进入[项目总览]的[列表]页面\n2. 查看列表区域显示的 A、B、C…等列和内容，加载状态和提示信息」
 *   差距：① 金标准是**一句连贯动作**（主语=页面 + 动作 + 控件），旧实现是**两段模板拼接**；
 *        ② 金标准用**中文方括号【】**标控件，旧实现混用 `[ ]`；③ 机械 `1./2.` 编号是
 *        「步骤列」的职责，写进「操作说明」列造成**语义重复**。
 *
 *   正解：把「进入页面」压成「在【页面】页面」的前置状语，后接动作本身，形成单句。
 *   ⚠ 步数**不变**（用户 2026-11-06 拍板：粒度保持现状，由证据决定）。
 *   ⚠ 判据只依赖文案结构，不含任何系统名/页面名/控件名硬编码（HARD RULE #0）。
 */
export function composeOperation(pageLabel: string, action: string): string {
  const actionText = String(action ?? '').trim();
  // 动作本身已含「在…页面」状语时不再重复前置（避免「在【X】页面，在【X】页面…」）
  if (/^在[【[][^】\]]+[】\]]页面/.test(actionText)) return styleText(actionText);
  return styleText(`在【${pageLabel}】页面，${actionText}`);
}

/**
 * 取列表族内的实体名清单（列名 / 可排序列名 / 筛选字段名）。
 *
 * 优先用**族成员携带**的清单（= 已观测到的实体名，折叠不丢信息）；
 * 成员未携带时按表格证据补齐（历史证据只带 `list.display` 的情形）。
 *
 * ⚠ 批8（D-06b）：这里的清单**只用于展示** ⇒ 逐个去掉尾随装饰标点
 *   （`流程名称:` → `流程名称`）；族成员本身仍保留原始名（键与证据匹配要用原始名）。
 */
function familyLabels(family: CoverageKeyFamily | undefined, evidence: FeatureEvidence | undefined): string[] {
  if (family && family.labels.length > 0) return displayNames(family.labels);
  const table = evidence?.tables?.[0];
  if (!table) return [];
  if (family?.familyId === 'list.sort') return displayNames(table.sortableColumns ?? []);
  if (family?.familyId === 'list.search') return displayNames(table.filterFields ?? []);
  return displayNames(table.columns ?? []);
}

/**
 * 查询族的**业务动作变体**（批3 · T3-03）。
 *
 * ## 为什么不是「一个字段一步」
 * 金标准实测：查询类用例的步骤是**业务动作变体**，不是逐字段展开：
 *   ① 随机取一个可选项 + 录入有效条件 → 查询成功，列表显示匹配的数据
 *   ② 用列表里已存在的数据反查       → 查询成功，列表显示匹配的数据
 *   ③ 查一个不存在的数据             → 查询成功，列表显示为空
 *   ④ 清空查询条件（重置）          → 查询成功，列表返回全量数据记录
 * 逐字段展开会让步骤数随字段数线性膨胀（与批2 折叠列族的动机一致）。
 *
 * ## 诚实降级（不臆造）
 * 每个变体只在**证据支持**时才生成：
 * - 「随机取一条」需要证据里存在**可枚举控件**（带可选项）⇒ 没有则不生成；
 * - 「用已有数据反查」需要证据里存在**列表数据**（行数 > 0）⇒ 没有则不生成；
 * - 「查不存在的数据」需要证据里存在**可录入控件**（非枚举、非只读、非禁用）⇒ 没有则不生成；
 * - 「清空条件」只需存在**具名筛选字段**（清空对任何筛选控件都成立）⇒ 没有则不生成。
 * 宁可少一个变体，也不编造页面上不存在的控件或数据。
 *
 * ## 判据（HARD RULE #0）
 * 变体判据只用**证据里的结构化字段元数据**（可选项 / 只读 / 禁用 / 表格行数），
 * 字段名一律取自证据；⛔ 不硬编码任何控件名、按钮名、系统名。
 */

/** 变体标识（进入覆盖键：`<族键>.<变体标识>`）。 */
const QUERY_VARIANT_RANDOM = 'random';
const QUERY_VARIANT_EXISTING = 'existing';
const QUERY_VARIANT_ABSENT = 'absent';
const QUERY_VARIANT_RESET = 'reset';

/**
 * 一个业务动作变体。
 */
interface QueryVariantDraft {
  /** 变体标识 */
  variantId: string;
  /**
   * 变体对应的**覆盖键**（进入产物的 `coverageKeys`）。
   *
   * ⚠ 2026-11-13（反向场景独立成条）：
   *   - 正向变体（随机取值 / 用已有数据反查）⇒ 留在**查询族**下
   *     （`query.fields.random` / `list.query.random`）—— 它们断言的是「查询可执行」这一**事实**；
   *   - 反向变体（查无匹配 / 清空条件）⇒ 归入**边界族**
   *     （`boundary.empty_result` / `boundary.reset_conditions`）——
   *     它们断言的是「取值落在边界上」这一**反向覆盖点**，
   *     此前寄居在查询族里 ⇒ 覆盖键族分布**看不到任何反向族**，反向覆盖占比无法统计。
   */
  coverageKey: string;
  /** 场景名 */
  scenarioName: string;
  /** 动作（不含页面前缀，由 composeOperation 统一拼装） */
  action: string;
  /** 预期结果（必须可判定） */
  expected: string;
  /** 优先级 */
  priority: ScenarioCandidate['priority'];
}

/** 是否查询族（独立查询用例组 `query.fields` / 并入列表组的查询 `list.query`）。 */
function isQueryFamily(family: CoverageKeyFamily): boolean {
  return family.familyId === 'query.fields' || family.familyId === 'list.query';
}

/**
 * 是否「列表列族」（族锚点为 `list.display`）。
 * 判据只用族自身的**结构身份**（familyId / familyKey），零系统名、零列名清单（HARD RULE #0）。
 */
function isListColumnsFamily(family: CoverageKeyFamily): boolean {
  return family.familyId === 'list.columns' || family.familyKey === 'list.display';
}

/** 具名控件（无名字段不参与查询文案与变体判定）。 */
function namedEvidenceFields(evidence: FeatureEvidence | undefined): FeatureEvidence['fields'] {
  return (evidence?.fields ?? []).filter((field) => field.name && field.name.trim().length > 0);
}

/** 结果区称谓：有表格证据 ⇒「列表」；无表格证据 ⇒「结果区」（不臆造列表）。 */
function resultAreaWord(evidence: FeatureEvidence | undefined): string {
  return (evidence?.tables?.length ?? 0) > 0 ? '列表' : '结果区';
}

/** 「重置 / 清空查询条件」族 ID（与 `coverageKeyFamily.ts` 的族定义同源）。 */
const RESET_FAMILY_ID = 'boundary.reset_conditions';

/**
 * 是否观测到「重置 / 清空查询条件」的**结构化证据**。
 *
 * ⚠ R12（PRD FR-10 r4「反向场景必须来自真实可观察证据」/ FR-09 边界与例外）：
 *   反向场景不能只凭「页面上有几个具名字段」推导出来。真机 2026-11-14 实测，
 *   OA 两个系统在 `featureEvidence` 里 **0 个** 重置入口、**0 个** 重置族覆盖键，
 *   却产出 37 条「清空…条件后查询」步骤（其中 16 条落在非查询功能点上），
 *   使 AC-29 反向占比达 40.3%（验收容差 [15%,30%]）。
 *
 * 判据只用**结构化身份**，不含系统名、页面名、中文控件词表（HARD RULE #0）：
 *   ① `actionEntries` 中 `actionKind === 'reset'` 且 `observed === true`
 *      —— `page-probe.classifyActionType` 是采集侧唯一真源，已把重置/清空/reset/clear
 *         归一为该 ActionKind（非中文 UI 亦成立）；
 *   ② 证据显式登记的重置族覆盖键（含 `query.fields.reset` / `list.query.reset`
 *      等 exactMembers、`reset.*` 入口键），覆盖 OpenAPI / workflow 等结构化设计源
 *      与历史证据。显式族键本身会由 `normalizeCoverageKeyFamilies` 产出草稿
 *      ⇒ 真有重置证据的系统不会被误杀。
 */
function hasObservedResetControl(evidence: FeatureEvidence | undefined): boolean {
  if (!evidence) return false;
  if ((evidence.actionEntries ?? []).some((entry) => entry.actionKind === 'reset' && entry.observed === true)) {
    return true;
  }
  const declared: string[] = [
    ...(evidence.coverageKeys ?? []),
    ...(evidence.coverageManifest?.observedKeys ?? []),
  ];
  return declared.some((key) => {
    const text = String(key);
    return text.startsWith('reset.') || familyOfKey(text)?.familyId === RESET_FAMILY_ID;
  });
}

/**
 * 生成查询族的业务动作变体（判据见上方说明）。
 *
 * @param family 查询族（族内标签 = 筛选字段名清单）
 * @param evidence 功能点证据（字段元数据 + 表格行数）
 */
/**
 * 该字段的 `name` 是否为「选项列表拼接文本」。
 *
 * ⭐ R50 单一真源：采集侧把 `<select>` 的 textContent（全部 option 用换行拼起来）
 *   当成 `field.name`，真实选项另放在 `field.options`。判据只用两个结构事实：
 *   ① 有可选项；② 原始 name 含换行/制表符 ⇒ 这是选项列表，不是控件标签。
 *   ⚠ 零系统名 / 零中文词表 / 零语言假设（HARD RULE #0）。
 *   ⚠ 不带 options 的含换行字段保持历史形态（`normalizeDisplayWhitespace` 冻结行为）。
 */
function isOptionConcatenatedName(field: FeatureEvidence['fields'][number] | undefined): boolean {
  return !!field
    && (field.options?.length ?? 0) > 0
    && /[\r\n\t]/.test(String(field.name ?? ''));
}

function queryFamilyVariants(family: CoverageKeyFamily, evidence: FeatureEvidence | undefined): QueryVariantDraft[] {
  const fields = namedEvidenceFields(evidence);
  // 字段名清单：优先用族内成员携带的（= 已观测到的），否则取证据里的具名控件。
  // ⚠ 批8（D-06b）：展示前去掉**尾随**装饰标点（`流程名称:` → `流程名称`）。
  const labels = displayNames(family.labels.length > 0 ? family.labels : fields.map((field) => field.name));
  // 可枚举控件（带可选项）⇒ 支撑「随机取一条」。
  const enumField = fields.find((field) => (field.options?.length ?? 0) > 0);
  // ⭐ R50：`<select>` 的 textContent 会把**所有选项**用换行拼成一块，被采集侧当成 name。
  //   把它写进 `【…】` 就得到一个根本不存在的「控件」（真机产物：
  //   「随机在【今日 昨日 明日 本周 上一周 下一周 本月 上一月】下拉框选择一条数据」）
  //   ⇒ 人无法执行（FR-09 r3 四要素）。
  //   ⚠ 判据只用结构事实：`options` 非空 + `name` 含换行/制表符 ⇒ 这是选项列表拼接，
  //      不是控件标签。零系统名 / 零中文词表 / 零语言假设（HARD RULE #0）。
  //   ⇒ 改用 `options` 里的**真实选项值**措辞：不丢证据、不删 Step、不虚构控件名。
  const enumOptions = displayNames(enumField?.options ?? []);
  const enumNameIsOptionText = isOptionConcatenatedName(enumField);
  // 可录入控件（无枚举项、非只读、非禁用）⇒ 支撑「录入值」。
  const inputField = fields.find((field) => (field.options?.length ?? 0) === 0
    && field.readonly !== true && field.disabled !== true);
  // ⚠ 批8（D-06b）：**展示名**为空（原始名是纯标点）⇒ 该控件没法在文案里被指名
  //   ⇒ 对应变体**不产出**（诚实降级，不写出空括号 `【】` 这种没法执行的文案）。
  const enumName = enumNameIsOptionText ? '' : displayName(enumField?.name);
  const inputName = displayName(inputField?.name);
  // 列表数据 ⇒ 支撑「用已有数据反查」。
  const hasListData = (evidence?.tables?.[0]?.rowCount ?? 0) > 0;
  const area = resultAreaWord(evidence);
  // 场景名前缀区分落位：并入列表组 vs 独立查询组。
  const prefix = family.familyId === 'list.query' ? '列表内查询' : '查询';
  const variants: QueryVariantDraft[] = [];
  // ⭐ 2026-11-17 族策略（AC-33 / 金标准内容特异性）：查询变体的 expected 必须携带
  //   **证据里真实存在的具名字段**，否则不同功能点会复用同一句「查询成功，列表显示匹配的数据」
  //   ⇒ 实测 expected 重复率 71.71%（金标准 9.7%）。名字取不到时诚实回落到通用措辞，
  //   绝不写 `【】` 空括号占位（HARD RULE #0：零系统名 / 零中文控件清单）。
  const anchorOf = (name: string | undefined): string => {
    const shown = displayName(name);
    return shown ? `按【${shown}】` : '';
  };

  if (enumField && (enumName || enumNameIsOptionText)) {
    // ⭐ R50：选项拼接文本不能冒充控件名 ⇒ 用真实选项值措辞；
    //   其余情况保持既有「在【真实字段名】下拉框」形态不变（冻结断言不回归）。
    const enumPart = enumNameIsOptionText
      ? `在下拉条件中选择【${enumOptions[0]}】等选项`
      : `随机在【${enumName}】下拉框选择一条数据`;
    const action = inputField && inputName && inputName !== enumName
      ? `${enumPart}，并录入【${inputName}】等有效查询条件，执行查询`
      : `${enumPart}，执行查询`;
    const anchor = enumNameIsOptionText ? `按【${enumOptions[0]}】等选项` : anchorOf(enumName);
    variants.push({
      variantId: QUERY_VARIANT_RANDOM,
      coverageKey: `${family.familyKey}.${QUERY_VARIANT_RANDOM}`,
      scenarioName: `${prefix}-随机条件`,
      action,
      expected: `${anchor}执行查询，${area}显示匹配的数据`,
      priority: 'P0',
    });
  }

  if (hasListData && inputField && inputName) {
    variants.push({
      variantId: QUERY_VARIANT_EXISTING,
      coverageKey: `${family.familyKey}.${QUERY_VARIANT_EXISTING}`,
      scenarioName: `${prefix}-已有数据`,
      action: `从列表数据中选择一条已存在的【${inputName}】值，在【${inputName}】查询条件中录入该值并执行查询`,
      expected: `${anchorOf(inputName)}已有数据反查，${area}显示匹配的数据`,
      priority: 'P0',
    });
  }

  if (inputField && inputName) {
    variants.push({
      variantId: QUERY_VARIANT_ABSENT,
      // ⚠ 反向变体 ⇒ 归入**边界族**（不再寄居在正向查询族里）。
      coverageKey: 'boundary.empty_result',
      scenarioName: `${prefix}-无匹配数据`,
      action: `在【${inputName}】查询条件中录入系统中不存在的值，执行查询`,
      expected: `${anchorOf(inputName)}查询不存在的值，${area}显示为空`,
      priority: 'P0',
    });
  }

  // ⚠ R12（PRD FR-10 r4）：无「重置 / 清空」控件的可观察证据时，**不得**虚构该反向场景。
  //   旧判据 `labels.length > 0` 等价于「只要有具名字段就造一条清空场景」⇒ 真机 37/196 行
  //   无证据反向步骤，其中半数还落在非查询功能点上（FR-09「不得把其他功能点字段带入当前组」）。
  //   收紧后，有重置证据的系统仍由本变体或显式族键产出（见 hasObservedResetControl）。
  if (labels.length > 0 && hasObservedResetControl(evidence)) {
    variants.push({
      variantId: QUERY_VARIANT_RESET,
      // ⚠ 反向变体 ⇒ 归入**边界族**（清空条件 = 取值落在「空值」边界上）。
      coverageKey: 'boundary.reset_conditions',
      scenarioName: `${prefix}-重置条件`,
      action: `清空【${labels[0]}】等查询条件后执行查询`,
      expected: `清空【${labels[0]}】等条件后，${area}返回全量数据记录`,
      priority: 'P0',
    });
  }

  return variants;
}

/**
 * ⚠ 2026-11-11 批5（T5-02）：本函数（原 `expandFamilyCoverageKeys`）已**删除**。
 *
 * 原因：清单与用例产出现已共用 `buildScenarioDrafts`（唯一口径）——
 *   族 → 覆盖键的展开（查询族展开为业务动作变体、其余族 1 族 1 键）在草稿构建里完成，
 *   再单独保留一份展开实现 ⇒ 又一次「两套派生实现」的口径漂移风险（批2 T2-03 已清理过一次）。
 */

/**
 * 实体引用：名字已知 ⇒ `[名字]`；**未知 ⇒ 通用措辞**。
 *
 * ⚠ 批7（T7-03）：旧实现对未知字段写死 `【页面字段】` —— 那是**占位符**，
 *   实库 1677 行里有 384 行含这类占位符（22.9%），这样的步骤**没法执行**。
 *   ⇒ 拿不到名字时改用通用措辞（表单中所有必填项 / 页面对应字段），**绝不写占位符**。
 *
 * ⚠ 批8（D-06b）：名字进文案前去掉**尾随**装饰标点（`流程名称:` → `流程名称`）。
 *
 * @param name 实体名（可为空）
 * @param fallback 名字未知时的通用措辞（零系统指纹）
 */
function entityRef(name: string | undefined, fallback: string): string {
  const trimmed = displayName(name);
  return trimmed ? `[${trimmed}]` : fallback;
}

/**
 * 页面标签：**页面真名**优先，拿不到 ⇒ 回落到「子模块 + 的 + 测试点」。
 *
 * ⚠ 批8（D-05）：旧实现恒写 `${subModule}的${testPoint}` ⇒ 产出「我的流程的列表」这种
 *   **拼接**标签（金标准写的是页面真名「在【检查室】页面」）。
 *   ⇒ 优先用**证据侧页面真名**（导航路径末段 / 证据页面入口，见 pageIdentity）；
 *   ⚠ 证据侧拿不到 ⇒ **诚实降级**回旧拼接（不臆造页面名，也不做「去掉『的』」这种字符串手术）。
 * ⚠ 批7（T7-03）：子模块为空时不得产出「在【的新增】页面」这种**结构残缺**的标签。
 */
function pageLabel(ctx: ActionScenarioContext): string {
  const realName = String(ctx.pageName ?? '').trim();
  if (realName) return realName;
  const sub = String(ctx.subModule ?? '').trim();
  const point = String(ctx.testPoint ?? '').trim();
  if (sub && point) return `${sub}的${point}`;
  if (point) return point;
  if (sub) return sub;
  return '当前页面';
}

/** Pure coverage-key renderer: produces visible, executable text without changing candidate metadata. */
function renderScenarioText(coverageKey: string, ctx: ActionScenarioContext, evidence: FeatureEvidence | undefined, family?: CoverageKeyFamily): RenderedScenario {
  const field = fieldForKey(coverageKey, evidence);
  // ⚠ 批7（T7-03）：**不写「页面字段」占位** —— 字段名未知时改用通用措辞。
  // ⚠ 批8（D-06b）：字段名进文案前去掉**尾随**装饰标点（`流程名称:` → `流程名称`）；
  //   ⚠ 覆盖键与证据的匹配仍用**原始名**（`fieldForKey` 不受影响）。
  const fieldName = displayName(field?.name);
  const listColumn = coverageKey.startsWith('list.column.') ? displayName(coverageKey.slice('list.column.'.length)) : '';
  const sortColumn = coverageKey.startsWith('list.sort.') ? displayName(coverageKey.slice('list.sort.'.length)) : '';
  const simple = (scenarioName: string, action: string, observation: string, priority: ScenarioCandidate['priority'] = 'P1'): RenderedScenario => ({
    scenarioName,
    priority,
    operation: composeOperation(pageLabel(ctx), action),
    expected: stripTrailingPeriod(styleText(observation)),
  });

  const api = evidence?.structuredDesign?.api;
  if (api && coverageKey === 'api.request') return simple('接口正常请求', `按 OpenAPI 调用 [${api.method} ${api.path}]，使用设计文档允许的请求数据，不增加页面表单步骤`, `接口按 ${api.method} ${api.path} 的设计处理请求并返回已声明响应。`, 'P0');
  if (api && coverageKey.startsWith('api.parameter.')) {
    const [, , parameterIn, ...nameParts] = coverageKey.split('.');
    const name = nameParts.join('.');
    const parameter = api.parameters.find((item) => item.in === parameterIn && item.name === name);
    return simple(`接口参数-${name}`, `在 ${parameterIn} 位置提供参数 [${name}]${parameter?.description ? `（${parameter.description}）` : ''}，分别验证必填与 ${schemaConstraint(parameter?.schema)} 的边界输入`, `${parameterIn} 参数 [${name}] 的必填要求为 ${parameter?.required ? '是' : '否'}，并按 ${schemaConstraint(parameter?.schema)} 校验。`);
  }
  if (api && coverageKey === 'api.body') return simple('接口请求体', `按 ${api.requestBody?.contentType ?? '声明的内容类型'} 构造请求体${api.requestBody?.description ? `（${api.requestBody.description}）` : ''}，覆盖必填属性 ${api.requestBody?.schema?.required?.map((name) => `[${name}]`).join('、') || '（未声明）'}`, `请求体结构符合 ${schemaConstraint(api.requestBody?.schema)}，服务端按设计文档校验。`);
  if (api && coverageKey.startsWith('api.body.field.')) {
    const name = coverageKey.slice('api.body.field.'.length);
    const bodyField = evidence?.fields.find((item) => item.name === name);
    // ⚠ 批8（D-06b）：请求体字段名来自**证据字段** ⇒ 展示前归一（匹配仍用原始名 `name`）。
    const shown = displayName(name);
    return simple(`请求体字段-${shown}`, `在请求体中设置 [${shown}]，验证 ${fieldConstraint(bodyField)} 对应的边界或非法输入`, `请求体字段 [${shown}] 按 ${fieldConstraint(bodyField)} 得到明确校验结果。`);
  }
  if (api && coverageKey.startsWith('api.response.')) {
    const status = coverageKey.slice('api.response.'.length);
    const response = api.responses.find((item) => item.status === status);
    return simple(`接口响应-${status}`, `调用 [${api.method} ${api.path}] 并检查响应码 ${status}、描述和响应体结构`, `返回 ${status}${response?.description ? `（${response.description}）` : ''}，响应结构包含 ${response?.schema?.properties?.map((name) => `[${name}]`).join('、') || '设计文档声明的字段'}。`);
  }
  if (api && coverageKey.startsWith('api.security.')) {
    const security = coverageKey.slice('api.security.'.length);
    return simple('接口鉴权', `使用与缺失 [${security}] 鉴权凭据分别调用 [${api.method} ${api.path}]`, `接口按 ${security} 鉴权方案处理已授权和未授权请求。`);
  }
  if (api && (coverageKey === 'api.idempotency' || coverageKey === 'api.rate_limit' || coverageKey === 'api.concurrency')) return simple(`接口-${coverageKey.slice('api.'.length)}`, `核对 [${api.method} ${api.path}] 的 ${coverageKey.slice('api.'.length)} 规则说明，不臆测未声明的行为`, '设计源未提供该规则，保留待复核并记录补充依据。');

  const workflow = evidence?.structuredDesign?.workflow;
  const transitionId = coverageKey.split('.')[2];
  const transition = workflow?.transitions.find((item) => item.id === transitionId);
  // ⚠ 批8（D-06b）：工作流的状态 / 动作名同样走展示归一（尾随装饰标点）。
  const wfFrom = displayName(transition?.from);
  const wfTo = displayName(transition?.to);
  const wfAction = displayName(transition?.action);
  if (workflow && coverageKey.startsWith('workflow.transition.') && transition) return simple(`流程转换-${wfAction}`, `由 [${wfFrom}] 状态执行 [${wfAction}]，不实际提交状态变更，核对目标状态 [${wfTo}]`, `转换 [${wfAction}] 的来源状态为 [${wfFrom}]，目标状态为 [${wfTo}]。`, 'P0');
  if (workflow && coverageKey.startsWith('workflow.role.') && transition) {
    // ⚠ 角色名**原始值**用于与设计稿的 allowed 列表比对（匹配语义）；
    //   展示时才归一（`role` 只进文案）。
    const rawRole = coverageKey.split('.')[3];
    const role = displayName(rawRole);
    const allowed = transition.actorRoles.includes(rawRole);
    return simple(`流程角色-${role}`, `以 [${role}] 角色在 [${wfFrom}] 状态查看 [${wfAction}] 入口`, allowed ? `[${role}] 属于允许角色，可执行 [${wfAction}] 并迁移到 [${wfTo}]。` : `[${role}] 不属于允许角色，系统应拒绝 [${wfAction}]，状态保持 [${wfFrom}]。`);
  }
  if (workflow && coverageKey.startsWith('workflow.precondition.') && transition) {
    const index = Number(coverageKey.split('.')[3]);
    const condition = transition.preconditions[index];
    return simple('流程前置条件', `在 [${wfFrom}] 状态核对执行 [${wfAction}] 前置条件：${condition ?? '未声明'}`, `仅满足“${condition ?? '未声明'}”时允许执行 [${wfAction}]。`);
  }
  if (workflow && coverageKey.startsWith('workflow.postcondition.') && transition) {
    const index = Number(coverageKey.split('.')[3]);
    const condition = transition.postconditions[index];
    return simple('流程后置条件', `查看 [${wfAction}] 从 [${wfFrom}] 到 [${wfTo}] 后的后置条件：${condition ?? '未声明'}`, `转换完成后满足“${condition ?? '未声明'}”，状态为 [${wfTo}]。`);
  }

  // ⭐ 2026-11-27：web 证据派生的流程 / 角色场景。
  //   所有实体名（选项 / 列名 / 词根）都来自 collectFlowPermissionClues 的证据原文，
  //   ⛔ 不硬编码任何系统文案，不臆造角色、状态或按钮。
  const clues = collectFlowPermissionClues(evidence);
  if (coverageKey.startsWith('workflow.option_filter.')) {
    const fieldName = coverageKey.slice('workflow.option_filter.'.length);
    const clue = clues.optionGroups.find((group) => group.fieldName === fieldName);
    if (clue) {
      const field = displayName(clue.fieldName);
      const options = displayNames(clue.options).slice(0, 6);
      const related = displayNames(clue.relatedColumns).slice(0, 4);
      const optionText = options.map((option) => `[${option}]`).join('、');
      const relatedText = related.join('、');
      return simple(
        `流程条件筛选-${field}`,
        `在 [${field}] 条件依次选择 ${optionText}${relatedText ? `，并核对列表的 ${relatedText} 列` : ''}`,
        `列表按 [${field}] 的所选选项显示匹配记录${relatedText ? `，并展示 ${relatedText} 等信息` : ''}`,
        'P0',
      );
    }
  }
  if (coverageKey.startsWith('workflow.role_axis.')) {
    const token = coverageKey.slice('workflow.role_axis.'.length);
    const clue = clues.roleAxes.find((axis) => axis.token === token);
    if (clue) {
      const columns = displayNames(clue.columns);
      const columnText = columns.join('、');
      return simple(
        `流程角色核对-${displayName(token)}`,
        `查看列表中 ${columns.map((name) => `[${name}]`).join('、')} 列，逐项核对同一记录在这些列上的取值`,
        `列表展示 ${columnText} 等信息，同一记录在这些列上的取值可读取且可核对`,
      );
    }
  }
  if (coverageKey.startsWith('permission.role_axis.')) {
    const token = coverageKey.slice('permission.role_axis.'.length);
    const clue = clues.roleAxes.find((axis) => axis.token === token);
    if (clue) {
      const columns = displayNames(clue.columns);
      const columnText = columns.join('、');
      return simple(
        `角色维度查看-${displayName(token)}`,
        `查看列表中 ${columns.map((name) => `[${name}]`).join('、')} 列，并核对当前页面可见记录在这些列上的取值`,
        `列表展示 ${columnText} 等列，当前可见记录的取值可读取且未被隐藏`,
      );
    }
  }

  // 列表列名清单（用于把「列表展示 / 表头」的文案写成**真实列名**，
  // 与金标准一致：列名清单落在**预期结果**里，操作说明保持一句动作）。
  //
  // ⚠ 2026-11-11 批2（T2-02）金标准对齐：列表用例的文案形态改为
  //   「在【<页面真名>】页面，查看当前页面的列表数据内容」+
  //   「列表正常展示<列1>、<列2>、…等字段信息」。
  //   旧实现把列名同时塞进 operation 与 expected（两句各复述一遍），
  //   且逐列再各出一个 Step ⇒ 既冗余又长。
  //   判据只依赖文案结构，不含任何系统名/页面名/列名硬编码（HARD RULE #0）。
  const listColumns = familyLabels(family, evidence);
  const columnSummary = listColumns.length > 0 ? listColumns.join('、') : '';

  if (coverageKey === 'list.display') {
    const action = '查看当前页面的列表数据内容';
    const expected = columnSummary
      ? `列表正常展示${columnSummary}等字段信息`
      : '列表正常展示当前页面的列表数据，加载状态与提示信息清晰';
    return simple('列表默认展示', action, expected, 'P0');
  }
  if (coverageKey === 'list.headers') {
    // 兜底分支：`list.headers` 正常会被折叠进列族（见 coverageKeyFamily），
    // 此处保留仅用于未折叠键的防御性渲染。
    const action = columnSummary
      ? `观察并核对列表的表头字段信息（${columnSummary}）`
      : '观察并核对列表的表头字段信息';
    const expected = columnSummary
      ? `列表正确展示${columnSummary}等列`
      : '列表表头与列标题一致';
    return simple('列表表头展示', action, expected);
  }
  if (coverageKey === 'list.empty') return simple('列表空态展示', '在无数据或空查询结果条件下查看列表空态', '列表展示明确的空态提示，不显示错误内容。');
  if (coverageKey === 'list.pagination') return simple('列表分页', '查看分页按钮并切换到相邻页（不修改数据）', '分页按钮可用，列表按页展示数据。');
  if (coverageKey === 'list.page_size') return simple('列表页大小', '查看分页区域提供的每页条数选择按钮', '页大小按钮的可选范围和当前选择状态可读取。');
  if (coverageKey === 'list.page_jump') return simple('列表跳页', '查看分页区域的页码跳转按钮及输入限制', '跳页按钮存在，页码校验提示清晰。');
  if (coverageKey === 'list.sort') {
    const sortable = familyLabels(family, evidence);
    const sortableSummary = sortable.join('、');
    const action = sortableSummary
      ? `查看可排序列表头（${sortableSummary}）并触发只读排序展示`
      : '查看可排序列表头并触发只读排序展示';
    const expected = sortableSummary
      ? `${sortableSummary}等列的排序状态和排序结果可观察`
      : '排序状态和排序结果在列表头或列表内容中可观察';
    return simple('列表排序', action, expected);
  }
  if (coverageKey === 'list.selection') return simple('列表选择', '勾选列表中的一条或多条记录并核对已选数量提示', '已选数量与勾选记录数一致，批量操作入口进入可用状态。');
  if (coverageKey === 'list.large_data') return simple('列表大数据量', '查看列表在较多数据或虚拟滚动状态下的加载与定位提示', '列表加载状态可观察，页面保持可用。');
  if (coverageKey === 'list.refresh') return simple('列表刷新', '触发列表刷新并核对刷新前后的数据', '列表重新加载并展示最新数据，行结构与刷新前一致。');
  if (coverageKey === 'list.permission') return simple('列表访问权限', '以无列表访问权限的角色进入页面', '系统限制访问或展示明确的权限提示。');
  if (coverageKey === 'list.search') {
    const filters = familyLabels(family, evidence);
    const filterSummary = filters.join('、');
    const action = filterSummary
      ? `在列表筛选区按【${filterSummary}】等条件执行筛选并查看列表`
      : '在列表筛选区执行一次筛选并查看列表';
    const expected = filterSummary
      ? `${filterSummary}等筛选条件被应用，列表结果可读取`
      : '筛选条件被应用，列表结果可读取';
    return simple('列表筛选', action, expected);
  }
  // ⚠ 以下分支为**未折叠键**的防御性兜底：正常路径下逐列 / 逐字段键已被族归一折叠
  // （见 coverageKeyFamily），不应再单独成步。
  if (listColumn) return simple(`列表列展示-${listColumn}`, `查看表格列 [${listColumn}] 的列标题和单元格内容`, `列表展示 [${listColumn}] 列，内容可读取。`);
  if (sortColumn) return simple(`列表列排序-${sortColumn}`, `查看 [${sortColumn}] 列的排序按钮并触发排序展示`, `[${sortColumn}] 列的排序状态和结果可观察。`);
  if (coverageKey.startsWith('list.search.')) {
    const searchField = displayName(coverageKey.slice('list.search.'.length));
    return simple(`列表筛选-${searchField}`, `在 [${searchField}] 筛选按钮输入页面允许的查询条件并查看列表`, `[${searchField}] 筛选条件被应用，列表结果可读取。`);
  }

  if (coverageKey.startsWith('query.field.')) {
    const queryField = displayName(coverageKey.slice('query.field.'.length));
    return simple(`查询条件-${queryField}`, `在 [${queryField}] 输入页面允许的有效查询条件并执行查询`, '查询结果与该查询条件匹配。');
  }
  // ⚠ 批3（T3-03）兜底：查询族键（`query.fields` / `list.query`）正常路径下会展开成
  //   业务动作变体（见 queryFamilyVariants），只有**证据不足以展开任何变体**时
  //   才会落到这里 ⇒ 产出一条通用查询步（诚实降级，不臆造具体动作与数据）。
  if (coverageKey === 'query.fields' || coverageKey === 'list.query') {
    const namedField = displayName(namedEvidenceFields(evidence)[0]?.name);
    const area = resultAreaWord(evidence);
    return simple(
      '查询条件',
      namedField
        ? `在【${namedField}】录入页面允许的有效查询条件，执行查询`
        : '查看页面的查询条件区并执行一次允许的查询',
      `查询成功，${area}显示匹配的数据`,
      'P0',
    );
  }
  if (coverageKey === 'query.clear') {
    const queryField = displayName(evidence?.fields[0]?.name);
    const clearControl = observedActionText(evidence, 'query');
    // ⚠ 批5（T5-05）：证据里没有查询入口文本 ⇒ **不虚构按钮名**，改用动作类别措辞。
    return simple(
      '清空查询条件',
      clearControl
        ? `清空${queryField ? `[${queryField}]查询条件` : '查询条件'}并点击[${clearControl}]按钮执行查询`
        : `清空${queryField ? `[${queryField}]查询条件` : '查询条件'}后执行查询`,
      '查询条件被清空，列表恢复默认展示。',
    );
  }
  if (coverageKey === 'query.empty') return simple('查询无结果', '输入页面允许但无匹配结果的查询条件并执行查询', '系统展示明确的无结果状态。');
  if (coverageKey === 'query.combination') return simple('组合查询', '在两个查询条件字段中分别填写有效值并执行查询', '查询结果同时满足已填写条件。');
  if (coverageKey === 'query.date_range') return simple('日期范围查询', '使用页面提供的日期控件设置合法日期范围并执行查询', '日期范围条件被正确应用到查询结果。');
  if (coverageKey === 'query.fuzzy') return simple('模糊查询', '在文本查询按钮输入部分关键字并执行查询', '系统按页面支持的模糊匹配规则展示结果。');
  if (coverageKey === 'query.performance') return simple('查询性能', '执行页面允许的查询并观察加载状态和结果返回', '查询过程有明确反馈，页面不异常。');
  if (coverageKey === 'query.permission') return simple('查询权限', '以无查询权限角色执行查询', '系统限制查询或展示明确权限提示。');
  // query.entry：查询入口本身（未采集到具名查询字段时也会落到这里）。
  // ⚠ 必须有渲染分支：isObserved 判定 query.entry 为「已观测」（页面存在表单/查询控件），
  // 但若渲染侧缺分支就会掉进末尾「证据缺失」兜底 → 产出「标记为待人工复核」的畸形文案，
  // 与 evidenceLevel='observed' 自相矛盾（实测真实系统必现）。
  if (coverageKey === 'query.entry') {
    const namedField = displayName(evidence?.fields.find((field) => field.name && field.name.trim().length > 0)?.name);
    const queryControl = observedActionText(evidence, 'query');
    // ⚠ 批5（T5-05）：无证据支撑的按钮名一律不写（改用动作类别措辞）。
    return simple(
      '查询入口',
      namedField
        ? (queryControl
          ? `在 [${namedField}] 输入页面允许的有效查询条件，点击[${queryControl}]按钮执行查询`
          : `在 [${namedField}] 输入页面允许的有效查询条件后执行查询`)
        : (queryControl
          ? `查看页面的查询条件区与[${queryControl}]按钮，并执行一次允许的查询`
          : '查看页面的查询条件区，并执行一次允许的查询'),
      '查询条件被应用，列表结果可读取。',
      'P0',
    );
  }

  // ⭐ 2026-11-17（FR-09 r2/r3 内容闭环）：**用例是给人执行的，不是采集机器人的观察日志**。
  //   AC-12「只读红线」约束的是**探索阶段不得点击写操作**，不是交付用例不得描述写操作。
  //   旧实现把「不能点」错误地延伸成「只能写『查看…不提交数据』」⇒ 真机 OA 里
  //   「新增申请」产出「打开新增视图…不提交数据」、「删除」产出「查看删除入口…不执行删除」，
  //   与功能点表第 8 列的真实动作完全不符（24/50 个非列表功能点）。
  //   ⇒ 改为描述**人该执行的完整动作 + 可观察结果**；控件名仍只取证据里的真实文本。
  // ⭐ R62：`create.ready` / `update.ready` 是**提交前的前置核对**，
  //   不是 `create.entry` / `update.entry`（录入并提交）的复述。
  //   旧实现两条 Step 的 operation 与 expected 几乎逐字相同 ⇒ 用户反复反馈「用例重复」。
  //   ⇒ 改为「核对表单字段与操作按钮可用、未提交前数据不变」这一独立可执行场景。
  if (coverageKey === 'create.ready') return simple(
    '新增表单准备',
    '打开新增视图并核对表单各字段与操作按钮的可用状态，暂不提交',
    '新增视图展示可录入字段与可用操作按钮，未提交前列表中记录数不变。',
    'P0',
  );
  if (coverageKey === 'update.ready') return simple(
    '修改表单准备',
    '选择一条已有记录打开修改视图并核对待修改字段与操作按钮的可用状态，暂不保存',
    '修改视图展示该记录已有字段值与可用操作按钮，未保存前列表中该记录内容不变。',
    'P0',
  );
  if (coverageKey === 'update.echo') return simple('修改数据回显', '打开目标记录的修改视图，逐项核对各字段的回显值后执行保存', `[${ctx.testPoint}] 字段回显与当前记录展示一致，保存后记录值未发生非预期变化。`, 'P0');
  if (coverageKey.startsWith('update.echo.')) {
    const echoField = displayName(coverageKey.slice('update.echo.'.length));
    // ⚠ 批7（T7-03）：**回显值没采到就不写值** —— 旧实现写死「未采集」，
    //   那三个字会**直接进入交付文案**（实测存在「回显值[未采集]」这种没法执行的用例）。
    const rawValue = fieldForKey(coverageKey, evidence)?.defaultValue;
    const hasValue = rawValue !== undefined && String(rawValue).trim().length > 0;
    const value = hasValue ? `[${String(rawValue).trim()}]` : '';
    const target = entityRef(echoField, '对应字段');
    return simple(
      `修改回显${echoField ? `-${echoField}` : ''}`,
      hasValue
        ? `打开修改视图并核对${target}的回显值${value}`
        : `打开修改视图并核对${target}的回显内容`,
      hasValue
        ? `${target}回显值为${value}，与当前记录展示一致。`
        : `${target}回显内容可读取，与当前记录展示一致。`,
      'P0',
    );
  }
  if (coverageKey === 'update.no_safe_sample') return simple('修改安全样例前置', '在列表中选定一条可安全修改的样例记录并打开其修改视图', '选定记录的修改视图可打开，原值完整回显，缺少安全样例时保留待复核原因。');

  // ── 反向 · 异常 / 边界族（2026-11-13）──────────────────────────────
  //   ⭐ 反向场景**独立成条**：族键落在 `exception.*` / `boundary.*` 命名空间下，
  //   ⇒ 覆盖键族分布能直接读出反向占比（金标准：反向·异常 Step 占 22%~26%），
  //   且反向分支不再寄居在正向族（`create.*` / `query.*`）里被统计成正向覆盖。
  //
  //   ⚠ 措辞一律**动作类别化**（不指名任何具体控件）——「取消/关闭/保存」在不同系统上
  //   千差万别，写死即系统指纹（HARD RULE #0）。
  //   ⚠ 动作类别（新增 / 修改 / 删除）从**族成员**还原（族键本身已不带前缀）。
  if (coverageKey === 'exception.required') {
    const kind = actionKindOfFamily(family, evidence?.actionKind) === 'update' ? 'update' : 'create';
    const submit = observedActionText(evidence, kind);
    // ⚠ 批7（T7-03）：字段名未知 ⇒ **通用措辞**，不写「【页面字段】」占位。
    // ⚠ 2026-11-13：字段名来自**族成员**（折叠后族键不再带字段名）⇒ 仍指名真实字段。
    const required = fieldsOfFamily(family, evidence).filter((item) => item.field.required);
    const target = required.length > 0
      ? required.map((item) => `[${item.name}]`).join('、')
      // ⚠ R65：族内没有可用实体名时也不写「页面带必填约束的字段」这类占位句，
      //   改成可执行、可判定的动作（对所有必填项同时留空）。
      : '表单中所有必填项';
    return simple(
      '表单必填校验',
      submit
        ? `保持${target}为空并点击[${submit}]按钮提交`
        : `保持${target}为空后执行提交`,
      '必填字段展示明确校验提示，本次提交未生效。',
    );
  }
  if (coverageKey === 'exception.abandon') {
    // ⚠ 批6（T6-01）：预期结果按动作类别区分「未新增 / 未修改」——
    //   修改表单放弃后断言的是「数据未修改」，写成「未新增」与断言对象不符（预期不可判定）。
    const isCreate = actionKindOfFamily(family, evidence?.actionKind) !== 'update';
    const kind = isCreate ? '新增' : '修改';
    return simple(
      `${kind}取消`,
      '在表单中录入部分内容后放弃本次录入并返回列表页面',
      isCreate ? '放弃录入后返回原列表页面，数据未新增。' : '放弃录入后返回原列表页面，数据未修改。',
    );
  }
  if (coverageKey === 'exception.confirm') {
    // ⭐ 反向分支同样必须是**可执行用例**：旧文案「查看弹窗…本次不执行确认」只是观察记录。
    const trigger = deleteTriggerText(evidence, actionKindOfFamily(family, evidence?.actionKind) === 'batch_delete' ? 'batch_delete' : 'delete');
    return simple(
      '删除确认提示',
      `${trigger}后核对删除确认弹窗中的影响范围说明并点击确认按钮`,
      '确认后该记录从列表中移除，列表刷新后不再展示该记录；确认前数据保持不变。',
    );
  }
  if (coverageKey === 'exception.decline') {
    const trigger = deleteTriggerText(evidence, actionKindOfFamily(family, evidence?.actionKind) === 'batch_delete' ? 'batch_delete' : 'delete');
    return simple(
      '删除取消',
      `${trigger}后在删除确认弹窗中点击取消按钮`,
      '确认弹窗关闭，该记录仍保留在列表中，数据未发生变化。',
    );
  }
  if (coverageKey === 'boundary.format') {
    // ⚠ 约束文案取**族内字段**（证据里真实采集到的字段）⇒ 不虚构约束。
    const constrained = fieldsOfFamily(family, evidence).filter((item) => !!item.field.pattern);
    if (constrained.length === 0) {
      return simple('表单格式校验', '在表单中录入不符合已声明格式约束的值并查看校验提示', '格式不符合约束的字段展示明确校验提示，本次提交未生效。');
    }
    const actions = constrained.map((item) => `在[${item.name}]输入不符合 ${fieldConstraint(item.field)} 的值`);
    const expected = constrained.map((item) => `[${item.name}] 按 ${fieldConstraint(item.field)} 展示校验提示`);
    return simple('表单格式校验', `${actions.join('；')}并查看校验提示`, `${expected.join('；')}。`);
  }
  if (coverageKey === 'boundary.length') {
    const constrained = fieldsOfFamily(family, evidence)
      .filter((item) => item.field.minLength !== undefined || item.field.maxLength !== undefined);
    if (constrained.length === 0) {
      return simple('表单长度校验', '在表单中录入超出已声明长度边界的值并查看校验提示', '超出长度边界的字段展示明确校验提示或截断录入，本次提交未生效。');
    }
    const actions = constrained.map((item) => `在[${item.name}]输入 ${fieldConstraint(item.field)} 的边界值`);
    const expected = constrained.map((item) => `[${item.name}] 的 ${fieldConstraint(item.field)} 生效`);
    return simple('表单长度校验', `${actions.join('；')}并查看校验提示`, `${expected.join('；')}。`);
  }
  if (coverageKey === 'boundary.range') {
    const constrained = fieldsOfFamily(family, evidence)
      .filter((item) => item.field.minimum !== undefined || item.field.maximum !== undefined);
    if (constrained.length === 0) {
      return simple('表单数值范围', '在表单中录入超出已声明数值范围的值并查看校验提示', '超出数值范围的字段展示明确校验提示，本次提交未生效。');
    }
    const actions = constrained.map((item) => `在[${item.name}]输入 ${fieldConstraint(item.field)} 的边界值`);
    const expected = constrained.map((item) => `[${item.name}] 的 ${fieldConstraint(item.field)} 生效`);
    return simple('表单数值范围', `${actions.join('；')}并查看校验提示`, `${expected.join('；')}。`);
  }
  if (coverageKey === 'boundary.empty_result') {
    // ⚠ 查无匹配结果：断言的是「结果区为空」这一**未达成结果** ⇒ 结构推导（derived），
    //   绝不可标成 observed（只读探索无法观测到空结果）。
    const named = namedEvidenceFields(evidence)[0];
    const area = resultAreaWord(evidence);
    return simple(
      '查询无匹配结果',
      named
        ? `在【${displayName(named.name)}】查询条件中录入系统中不存在的值，执行查询`
        : '在查询条件中录入系统中不存在的值并执行查询',
      `查询成功，${area}显示为空`,
    );
  }
  if (coverageKey === 'boundary.reset_conditions') {
    const labels = displayNames(family?.labels ?? []);
    const target = labels.length > 0 ? `【${labels.join('】【')}】` : '查询条件';
    const area = resultAreaWord(evidence);
    return simple(
      '查询条件重置',
      `清空${target}后执行查询`,
      `查询成功，${area}返回全量数据记录`,
    );
  }

  if (coverageKey === 'create.cancel' || coverageKey === 'update.cancel') {
    // ⚠ 批5（T5-05）：**动作类别**措辞（不指名任何具体控件）——
    //   「取消/关闭」在不同系统上的控件名千差万别，写死即系统指纹。
    const isCreate = coverageKey.startsWith('create');
    const kind = isCreate ? '新增' : '修改';
    return simple(
      `${kind}取消`,
      '在表单中录入部分内容后放弃本次录入并返回列表页面',
      // ⚠ 批6（T6-01）：预期结果按动作类别区分「未新增 / 未修改」——
      //   修改表单放弃后断言的是「数据未修改」，写成「未新增」与断言对象不符（预期不可判定）。
      isCreate ? '放弃录入后返回原列表页面，数据未新增。' : '放弃录入后返回原列表页面，数据未修改。',
    );
  }
  if (coverageKey === 'create.uniqueness') return simple('新增唯一性', '使用已存在记录的相同字段值录入一条新数据并执行提交', '系统展示重复数据校验提示，本次新增未生效，列表中不产生第二条相同记录。');
  if (coverageKey === 'create.permission' || coverageKey === 'update.permission') return simple('表单操作权限', '以无操作权限角色查看对应表单入口', '系统限制操作或展示明确权限提示。');
  if (coverageKey === 'create.server_rule') return simple('服务端规则', '在表单中录入不符合页面规则的值并执行提交', '页面展示与规则一致的校验提示，本次提交未生效。');
  if (coverageKey === 'update.concurrency') return simple('修改并发控制', '在修改视图中修改字段并执行保存，核对页面给出的版本或并发提示', '页面展示版本、锁定或并发相关提示，保存结果与提示一致。');
  if (coverageKey === 'update.constraints') return simple('修改字段约束', '在修改表单中对带格式、范围或枚举约束的字段分别录入合法值与越界值并执行保存', '合法值被接受，越界值展示明确校验提示且本次保存未生效。');
  if (coverageKey === 'update.readonly') return simple('修改只读字段', '打开修改视图，核对不可编辑字段保持只读，再修改可编辑字段并保存', '不可编辑字段保持只读并展示原值，可编辑字段修改后保存成功');
  if (coverageKey === 'create.required' || coverageKey === 'update.required') {
    const kind = coverageKey.startsWith('create') ? 'create' : 'update';
    const submit = observedActionText(evidence, kind);
    // ⚠ 批5（T5-05）：证据里没有该动作入口 ⇒ **不虚构按钮名**（「点击【保存】按钮」），
    //   改用动作类别措辞（「执行提交」）—— 在从未见过的系统上，那个控件未必叫「保存」。
    // ⚠ 批7（T7-03）：字段名未知 ⇒ **通用措辞**，不写「【页面字段】」占位。
    const target = entityRef(fieldName, '表单中所有必填项');
    return simple(
      '表单必填校验',
      submit
        ? `保持${target}为空并点击[${submit}]按钮提交`
        : `保持${target}为空后执行提交`,
      '必填字段展示明确校验提示，本次提交未生效。',
    );
  }
  if (coverageKey === 'create.format') return simple('表单格式校验', '在表单中录入不符合已声明格式约束的值并查看校验提示', '格式不符合约束的字段展示明确校验提示，本次提交未生效。');
  if (coverageKey === 'create.length') return simple('表单长度校验', '在表单中录入超出已声明长度边界的值并查看校验提示', '超出长度边界的字段展示明确校验提示或截断录入，本次提交未生效。');
  if (coverageKey === 'create.range') return simple('表单数值范围', '在表单中录入超出已声明数值范围的值并查看校验提示', '超出数值范围的字段展示明确校验提示，本次提交未生效。');
  // ⭐ R46：枚举约束键归一为 `form.enum` 族后，整族只产出**一条**正向场景。
  // ⛔ 旧实现写「查看枚举字段的已采集可选项」—— 那是**采集元数据**，不是人可执行的
  //   测试操作（PRD FR-09 r3 要求真实页面 / 字段 / 控件 / 动作四要素）。
  //   ⚠ 字段名与可选项都取自证据；证据缺失时用通用措辞，绝不写占位符。
  if (coverageKey === 'form.enum') {
    const pairs = fieldsOfFamily(family, evidence);
    // ⭐ R50：选项拼接文本不是控件标签 ⇒ 不指名，改用下面的真实选项值措辞
    //   （与 queryFamilyVariants 共用同一判据，避免「一处修了另一处漏」）。
    const names = displayNames(
      pairs.filter((item) => !isOptionConcatenatedName(item.field)).map((item) => item.name),
    ).slice(0, 3);
    const withOptions = pairs.find((item) => (item.field.options?.length ?? 0) > 0);
    const options = displayNames(withOptions?.field.options ?? []).slice(0, 4);
    const fieldPart = names.length > 0 ? `【${names.join('】【')}】` : '各枚举字段';
    const optionPart = options.length > 0 ? `【${options.join('】【')}】` : '页面提供的各个可选项';
    return simple(
      '枚举字段取值',
      `在 ${fieldPart} 下拉框依次选择 ${optionPart} 并核对选中值，随后执行提交`,
      '所选可选项均被表单接受，提交后记录中保存的值与选择一致。',
    );
  }
  // ⭐ R64（PRD D-5 ≤9 步 + FR-09 r3 四要素）：只读字段归一为 `form.readonly` 族后，
  //   整族只产出**一条**场景。字段名取自族成员携带的真实实体名（折叠不丢信息），
  //   动作按族成员还原出的动作类别措辞（修改 / 新增 / 详情视图），零系统指纹。
  // ⛔ 旧实现逐字段输出「查看 X 的只读或禁用状态」、裸键输出
  //    「查看 页面带该约束的字段 的只读或禁用状态」—— 后者是占位文案，不可执行。
  if (coverageKey === 'form.readonly') {
    // ⭐ R66：族成员的 label 是**原始名**，归一后可能出现同名字段
    //   （真库 `update.readonly.金额大写` 与 `update.readonly. 金额大写` 两个键归一后同名）
    //   ⇒ 展示名必须按归一结果再去重，否则「等 6 个字段」会虚报成 6 个（实际只有 5 个）。
    const names = [...new Set(displayNames(family?.labels ?? []))];
    const head = names.slice(0, 4);
    const target = head.length > 0 ? `【${head.join('】【')}】` : '不可编辑字段';
    const tail = names.length > head.length ? `等 ${names.length} 个` : '';
    const kind = actionKindOfFamily(family);
    const view = kind === 'detail' ? '详情视图' : kind === 'create' ? '新增视图' : '修改视图';
    const expected = kind === 'detail'
      ? `${target}${tail}字段保持只读并展示原值，返回列表页面后记录内容不变`
      : `${target}${tail}字段保持只读并展示原值，可编辑字段修改后保存成功`;
    return simple(
      '只读字段核对',
      // ⚠ 详情视图没有「保存」动作：动作与预期必须同一场景，不能写出逻辑矛盾的用例。
      kind === 'detail'
        ? `打开${view}，核对${target}${tail}字段保持不可编辑，再返回列表页面`
        : `打开${view}，核对${target}${tail}字段保持不可编辑，再修改可编辑字段并保存`,
      expected,
    );
  }
  // 历史产物 / 精简证据里可能仍带裸枚举键：同样给可执行文案，不回退到元描述。
  if (coverageKey === 'create.enum' || coverageKey === 'update.enum') {
    return simple('枚举字段取值', '在表单的枚举字段中依次选择每一个可选项并核对选中值，随后执行提交', '所选可选项均被表单接受，提交后记录中保存的值与选择一致。');
  }
  if (coverageKey.startsWith('create.') || coverageKey.startsWith('update.')) {
    const [kind, rule] = coverageKey.split('.');
    const action = kind === 'create' ? '新增' : '修改';
    // ⚠ 批7（T7-03）：字段名未知 ⇒ 通用措辞 + 场景名不带空后缀（不留「…必填-」这种残缺名）。
    // ⚠ R64：旧兜底「页面带该约束的字段」在真机导出件里被用户判定为占位文案；
    //   收窄为「页面对应字段」（描述性措辞，不是占位符），字段名已知时仍用真名。
    const target = entityRef(fieldName, '页面对应字段');
    const suffix = fieldName ? `-${fieldName}` : '';
    if (rule === 'required') {
      const submit = observedActionText(evidence, kind === 'create' ? 'create' : 'update');
      // ⚠ 批5（T5-05）：无证据支撑的控件名不写，改用动作类别措辞。
      return simple(
        `${action}必填${suffix}`,
        submit
          ? `保持${target}为空并点击[${submit}]按钮提交`
          : `保持${target}为空后执行提交`,
        `${target} 展示必填校验提示，本次提交未生效。`,
        'P0',
      );
    }
    if (rule === 'pattern') return simple(`${action}格式${suffix}`, `在 ${target} 输入不符合 ${fieldConstraint(field)} 的值并查看校验提示`, `${target} 按 ${fieldConstraint(field)} 展示校验提示。`);
    if (rule === 'length' || rule === 'range') return simple(`${action}${rule === 'length' ? '长度' : '范围'}${suffix}`, `在 ${target} 输入 ${fieldConstraint(field)} 的边界值并查看校验提示`, `${target} 的 ${fieldConstraint(field)} 生效。`);
    if (rule === 'enum') return simple(`${action}枚举${suffix}`, `在 ${target} 下拉框依次选择每个可选项并核对选中值，随后执行提交`, `${target} 接受所选值，提交后记录中保存的值与选择一致。`);
    if (rule === 'readonly') return simple(`修改只读${suffix}`, `核对 ${target} 保持不可编辑，再修改可编辑字段并保存`, `${target} 保持只读并展示原值，可编辑字段修改后保存成功`);
  }

  if (coverageKey === 'delete.entry' || coverageKey === 'batch_delete.entry') {
    const trigger = deleteTriggerText(evidence, coverageKey.startsWith('batch') ? 'batch_delete' : 'delete');
    return simple(coverageKey.startsWith('batch') ? '批量删除入口' : '删除入口', `${trigger}后进入删除确认流程并核对待删除记录`, '删除确认流程正常进入，弹窗中展示待删除记录的标识与影响范围。', 'P0');
  }
  // create.entry / update.entry / detail.entry（2026-10-26 补齐）：
  // 这三个键在 isObserved 侧可判定为 true（表单/详情视图已打开、字段可读），
  // 但渲染侧原本没有专属分支 → 掉进末尾「证据缺失」兜底，产出与 evidenceLevel='observed'
  // 自相矛盾的「标记为待人工复核」畸形文案。实测真实系统必现。
  if (coverageKey === 'create.entry') {
    const submit = observedActionText(evidence, 'create');
    // ⚠ 批5（T5-05）：无证据支撑的控件名不写 —— 回落用动作类别措辞，绝不虚构按钮名。
    return simple(
      '新增入口',
      submit
        ? `打开新增视图，逐项录入表单数据并核对操作按钮（保存按钮：[${submit}]）后提交`
        : '打开新增视图，逐项录入表单数据并核对操作按钮后提交',
      '提交成功后返回列表页面并展示新增记录，字段值与录入内容一致。',
      'P0',
    );
  }
  if (coverageKey === 'update.entry') {
    const submit = observedActionText(evidence, 'update');
    return simple(
      '修改入口',
      submit
        ? `在列表中选择一条已有记录，点击[${submit}]打开修改视图，修改可编辑字段后保存`
        : '在列表中选择一条已有记录打开修改视图，修改可编辑字段后保存',
      '保存成功后列表中的该记录展示修改后的字段值。',
      'P0',
    );
  }
  if (coverageKey === 'detail.entry') {
    return simple('详情入口', '打开只读详情视图，查看字段展示与返回入口', '详情字段与页面展示一致，可返回列表页面。', 'P0');
  }
  if (coverageKey === 'import.file_type') {
    return simple('导入文件类型', '在导入入口选择一个不符合页面声明类型的文件并执行导入', '系统展示文件类型不符的校验提示，本次导入未产生新记录。');
  }
  if (coverageKey.endsWith('.confirm') && (coverageKey.startsWith('delete') || coverageKey.startsWith('batch_delete'))) {
    // ⚠ 批5（T5-05）：删除入口名**只在证据里存在时**才写；否则用动作类别措辞
    //   （「触发删除操作」）—— ⛔ 不虚构控件名。
    // ⚠ 2026-11-13：删除类反向键已折叠进 `exception.confirm` 族 ⇒ 本分支仅作兜底。
    const trigger = deleteTriggerText(evidence, coverageKey.startsWith('batch_delete') ? 'batch_delete' : 'delete');
    return simple(
      '删除确认提示',
      `${trigger}后核对删除确认弹窗中的影响范围说明并点击确认按钮`,
      '确认后该记录从列表中移除；确认前数据保持不变。',
    );
  }
  if (coverageKey.endsWith('.cancel') && (coverageKey.startsWith('delete') || coverageKey.startsWith('batch_delete'))) {
    // ⚠ 2026-11-13：删除类反向键已折叠进 `exception.decline` 族 ⇒ 本分支仅作兜底。
    const trigger = deleteTriggerText(evidence, coverageKey.startsWith('batch_delete') ? 'batch_delete' : 'delete');
    return simple(
      '删除取消',
      `${trigger}后在删除确认弹窗中点击取消按钮`,
      '确认弹窗关闭，该记录仍保留在列表中，数据未发生变化。',
    );
  }
  if (coverageKey.includes('.relation')) return simple('删除关联限制', '选择一条存在关联数据的记录触发删除并核对系统的限制提示', '系统展示关联限制提示，该记录未被删除，列表中仍可查询到。');
  if (coverageKey.includes('.soft_delete')) return simple('删除保留策略', '删除一条记录后按页面声明的保留策略核对列表与保留区域', '删除后的记录按页面保留策略可追溯，列表不再展示该记录。');
  if (coverageKey.endsWith('.permission') && (coverageKey.startsWith('delete') || coverageKey.startsWith('batch_delete'))) return simple('删除权限', '以无删除权限角色查看删除入口', '系统限制删除操作或展示明确权限提示。');

  if (coverageKey.endsWith('.entry')) {
    const kind = coverageKey.slice(0, -'.entry'.length);
    const entry = displayName(evidence?.actionEntries.find((item) => item.observed && item.actionKind === kind)?.text);
    if (entry) return simple(`${entry}入口`, `点击[${entry}]进入对应操作视图，按页面要求完成该操作`, `[${entry}]操作完成后页面状态或数据发生对应变化，结果可在列表中核对。`, 'P0');
  }

  if (coverageKey === 'detail.view') return simple('详情展示', '打开只读详情视图并查看字段展示', '详情字段和页面展示一致。', 'P0');
  if (coverageKey === 'detail.readonly') return simple('详情只读', '查看详情视图字段的只读状态', '详情字段不可编辑或有明确只读提示。');
  if (coverageKey === 'detail.back') return simple('详情返回', '关闭详情视图或返回列表页面', '返回后列表页面结构保持完整。');
  if (coverageKey === 'detail.related') return simple('详情关联信息', '展开详情中的关联区域或页签并核对关联记录', '关联记录与当前详情的主记录对应，展开后字段展示完整。');
  if (coverageKey === 'detail.permission') return simple('详情权限', '以无详情权限角色进入详情入口', '系统限制访问或展示明确权限提示。');
  if (coverageKey === 'detail.missing_data') return simple('详情缺失数据', '查看缺失或空字段在详情中的展示方式', '页面展示明确的缺失数据提示。');

  if (coverageKey.startsWith('import.')) {
    const upload = observedActionText(evidence, 'import');
    return simple(`导入-${coverageKey.slice('import.'.length)}`, upload ? `点击[${upload}]选择符合页面要求的文件并执行导入` : '通过导入入口选择符合页面要求的文件并执行导入', '导入结果可查看，成功记录展示在列表中或失败原因清晰可见。', coverageKey === 'import.entry' ? 'P0' : 'P1');
  }
  if (coverageKey.startsWith('export.')) {
    const trigger = observedActionText(evidence, 'export');
    return simple(`导出-${coverageKey.slice('export.'.length)}`, trigger ? `点击[${trigger}]按当前筛选条件执行导出` : '通过导出入口按当前筛选条件执行导出', '导出的文件包含当前列表的筛选结果，字段与列表列一致。', coverageKey === 'export.entry' ? 'P0' : 'P1');
  }
  if (coverageKey === 'auth.allow' || coverageKey === 'permission.allow') return simple('角色许可', '以已授权角色查看操作入口和可见范围', '授权角色可见的操作范围与页面证据一致。');
  if (coverageKey === 'auth.deny' || coverageKey === 'permission.deny') return simple('角色拒绝', '以无权限角色访问对应入口', '系统拒绝访问或展示明确权限提示。');
  if (coverageKey === 'workflow.entry') return simple('流程入口', '核对流程当前状态后执行该状态下允许的状态转换', '流程状态更新为转换后的状态，状态记录可追溯。', 'P0');
  if (coverageKey === 'workflow.transition') return simple('流程状态转换', '按流程转换的前置条件执行该状态转换', '流程进入转换后的状态，前后置条件与页面说明一致。');
  if (coverageKey.startsWith('workflow.transition.')) { const transitionId = displayName(coverageKey.slice('workflow.transition.'.length)); return simple(`流程转换-${transitionId}`, `查看状态转换 [${transitionId}] 的角色、前后置条件和入口`, `状态转换 ${transitionId} 的状态条件可追溯。`); }
  if (coverageKey.startsWith('workflow.role.')) { const role = displayName(coverageKey.slice('workflow.role.'.length)); return simple(`流程角色-${role}`, `查看角色 [${role}] 对流程操作的许可范围`, '角色许可或拒绝规则可追溯。'); }
  if (coverageKey.startsWith('workflow.precondition.') || coverageKey.startsWith('workflow.postcondition.')) return simple('流程前后置条件', `查看流程转换的${coverageKey.includes('.precondition.') ? '前置' : '后置'}条件证据`, '流程条件与结构化工作流证据一致。');

  if (coverageKey.startsWith('api.response.')) return simple(`接口响应-${coverageKey.slice('api.response.'.length)}`, `查看结构化 API 证据中的响应码 ${coverageKey.slice('api.response.'.length)} 和响应结构`, `接口响应码 ${coverageKey.slice('api.response.'.length)} 的响应结构可追溯。`);
  if (coverageKey.startsWith('api.security.')) return simple('接口鉴权', `查看结构化 API 证据中的鉴权方案 ${coverageKey.slice('api.security.'.length)}`, '鉴权要求和无权限响应规则可追溯。');
  if (coverageKey.startsWith('api.field.')) return simple('接口参数约束', `查看接口参数 [${coverageKey.slice('api.field.'.length)}] 的结构化约束`, '参数约束与 API 设计证据一致。');
  // 兜底：无安全页面或设计证据时，必须诚实标注证据缺失并待人工复核，不得伪装成可执行的完整用例（设计文档 §9 禁止假完整用例、§13 要求 evidence_missing/needs_review）。
  return simple(
    `证据缺失·${coverageKey}`,
    `【${ctx.testPoint}】证据缺失：${coverageKey} —— 只读探索未取得该覆盖点所需的安全页面或设计证据，标记为待人工复核（evidence_missing）。`,
    `因 ${coverageKey} 无安全页面或设计证据，本场景不得伪造成可完成用例；待人工补充该系统真实信息后重新生成。`,
    'P1',
  );
}

/**
 * 判定场景的**证据级别**（observed / derived / needs_review）。
 *
 * ## 三档语义（保证不伪装实测）
 * - `observed`：断言的是**已观测事实**。
 * - `derived`：断言的是**由结构性质推导的结果**（只读探索无法直接观测的交互结果）。
 * - `needs_review`：**无任何依据** ⇒ 必须人工补充。
 *
 * ## 判定顺序（自上而下，短路）
 * 1. **上游显式声明待复核**（`manifest.needsReviewKeys` / `missingKeys`）⇒ 保持 `needs_review`
 *    （尊重上游的明确判断，不擅自放行）。
 * 2. 断言「事实」⇒ 实测到即 `observed`，否则 `needs_review`。
 * 3. 断言「结果」⇒
 *    - 上游**显式声明已观测**（`manifest.observedKeys`）⇒ `observed`；
 *    - 有**结构证据支撑**（见 coverageApplicability）⇒ `derived`（**放行**反向分支）；
 *    - 否则 ⇒ `needs_review`（诚实降级，绝不生成假的实测）。
 *
 * @param coverageKey 覆盖键
 * @param observed 该键在证据侧的观测判定结果
 * @param evidence 功能点证据
 * @param structure 结构性质
 */
function resolveScenarioLevel(
  coverageKey: string,
  observed: boolean,
  evidence: FeatureEvidence | undefined,
  structure: StructuralEvidence,
  relatedKeys: readonly string[] = [],
): ScenarioLevel {
  const manifest = evidence?.coverageManifest;
  // ⚠ 2026-11-13（反向场景独立成条）：**族成员键也要参与判定**。
  //   上游清单里登记的是**折叠前的原始键**（`create.required.名称`），
  //   而本包产出的是**族键**（`exception.required`）⇒ 只比对族键会漏掉
  //   上游「显式待复核 / 已观测」的声明 ⇒ 语义漂移（把上游判定过的键重新放行）。
  //   ⇒ 判定集合 = 族键 ∪ 族成员原始键。
  const related = unique([coverageKey, ...relatedKeys]);
  const explicitlyUncertain = related.some((key) => [
    ...(manifest?.needsReviewKeys ?? []),
    ...(manifest?.missingKeys ?? []),
  ].includes(key));
  if (explicitlyUncertain) return 'needs_review';

  if (natureOfCoverageKey(coverageKey) === 'fact') {
    return observed ? 'observed' : 'needs_review';
  }

  // 「结果型」场景：只有**上游显式声明已观测**才算实测。
  // ⚠ 绝不把「字段存在 / 表单可达」当成「校验行为已观测」—— 那是把推导伪装成实测。
  if (related.some((key) => (manifest?.observedKeys ?? []).includes(key))) return 'observed';
  return supportsDerivedOutcome(coverageKey, structure) ? 'derived' : 'needs_review';
}

function draftFor(coverageKey: string, profile: FeatureProfile, evidence: FeatureEvidence | undefined, ctx: ActionScenarioContext, family?: CoverageKeyFamily): ScenarioDraft {
  const observed = isObserved(coverageKey, profile, evidence);
  const structure = extractStructuralEvidence(evidence);
  // ⚠ 2026-11-13：族成员原始键一并参与级别判定（见 resolveScenarioLevel 的说明）。
  const relatedKeys = family?.members.map((member) => member.key) ?? [];
  const level = resolveScenarioLevel(coverageKey, observed, evidence, structure, relatedKeys);
  const dialogReview = (coverageKey === 'exception.confirm' || coverageKey === 'exception.decline')
    && (evidence?.containers ?? []).some((container) => container.kind === 'dialog')
    && level === 'needs_review';
  const updateEchoReview = coverageKey.startsWith('update.echo.')
    && level === 'needs_review';
  const reason = dialogReview
    ? `已观察到删除弹窗，但未观察到${coverageKey.endsWith('.confirm') ? '确认' : '取消'}按钮`
    : updateEchoReview
      ? `未观察到字段【${displayName(coverageKey.slice('update.echo.'.length))}】的具体回显值`
    : reviewReason(evidence, `未观察到 ${coverageKey} 所需的安全页面或设计证据`);
  return {
    coverageKey,
    ...renderScenarioText(coverageKey, ctx, evidence, family),
    level,
    reason,
  };
}

/**
 * 族内成员蕴含的**动作类别**（按成员键的前缀段推导）。
 *
 * ⚠ 反向 / 边界族的族键**不再带动作前缀**（`exception.required` 而非 `create.required`），
 *   ⇒ 渲染层需要从**族成员**还原「这是新增还是修改」才能给出正确措辞
 *   （「数据未新增」vs「数据未修改」—— 断言对象不同，措辞不可混用）。
 *
 * ⚠ 判据是**键的结构形态**（成员键的第一段），零系统指纹（HARD RULE #0）。
 *
 * @param family 覆盖键族
 * @param preferred 证据声明的动作类别（族内出现**多个**类别时用于消歧）
 * @returns 动作类别；无法从成员还原时返回 undefined
 */
function actionKindOfFamily(
  family: CoverageKeyFamily | undefined,
  preferred?: ActionKind,
): ActionKind | undefined {
  const kinds: ActionKind[] = [];
  for (const member of family?.members ?? []) {
    const prefix = member.key.split('.')[0];
    if (
      (prefix === 'create' || prefix === 'update' || prefix === 'delete' || prefix === 'batch_delete')
      && !kinds.includes(prefix)
    ) {
      kinds.push(prefix);
    }
  }
  if (kinds.length === 0) return undefined;
  // ⚠ 族内只应有一个动作类别（一个功能点 = 一个动作类别）。
  //   出现多个（历史证据跨类别混合）⇒ 以证据声明的类别为准（仍取不到 ⇒ 取首个，确定性）。
  if (kinds.length === 1) return kinds[0];
  return preferred && kinds.includes(preferred) ? preferred : kinds[0];
}

/**
 * 族内成员对应的**证据字段**（按成员携带的实体名匹配证据里的原始字段名）。
 *
 * ⚠ 成员标签是**原始名**（`流程名称:`）⇒ 与证据字段按原始名匹配（与覆盖键的匹配口径一致）。
 *
 * @param family 覆盖键族
 * @param evidence 功能点证据
 */
function fieldsOfFamily(
  family: CoverageKeyFamily | undefined,
  evidence: FeatureEvidence | undefined,
): { name: string; field: FeatureEvidence['fields'][number] }[] {
  const fields = evidence?.fields ?? [];
  const result: { name: string; field: FeatureEvidence['fields'][number] }[] = [];
  for (const member of family?.members ?? []) {
    if (!member.label) continue;
    const field = fields.find((item) => item.name === member.label);
    if (!field) continue;
    // ⭐ R62：归一后为空的名字（纯「必填」标记 / DOM 路径标识符）不得作为文案实体，
    //   否则会写出 `保持[]为空` 这种占位符残留 ⇒ 整条反向场景被丢弃、步数凭空少一条。
    //   正确做法是**不把它当具名字段**，让渲染层回落到通用措辞
    //   （「保持表单中所有必填项为空」），场景仍然独立保留。
    const name = displayName(member.label);
    if (!name) continue;
    result.push({ name, field });
  }
  return result;
}

/**
 * 该覆盖键命名的字段**是否真的被采集到**。
 *
 * ⚠ 批7（T7-03）：形如 `create.required.<字段名>` 的键，其字段名来自采集到的字段；
 *   若证据里**根本没有**这个字段 ⇒ 该键是陈旧 / 臆造的 ⇒ **不进候选**
 *   （宁可少覆盖，不可产出假内容 —— 与批3/批5 的「诚实降级」口径一致）。
 * ⚠ 证据里**一个具名字段都没有**时不做判定（无法判断 ≠ 不存在）⇒ 保留，
 *   由渲染层改用通用措辞（不写占位符）。
 *
 * ⚠ 2026-11-13（反向场景独立成条）：反向 / 边界键**折叠成族**后，族键本身不再带字段名
 *   （`exception.required`）⇒ 本判据必须作用在**族成员**上 ——
 *   否则「陈旧字段名」（`create.required.不存在`）会随族一起混进产物。
 */
function keyNamesKnownField(coverageKey: string, evidence: FeatureEvidence | undefined): boolean {
  const fields = (evidence?.fields ?? []).filter((field) => field.name && field.name.trim().length > 0);
  if (fields.length === 0) return true;
  const named = fieldNameOfCoverageKey(coverageKey);
  if (!named) return true;
  return fields.some((field) => field.name === named);
}

/**
 * 从**已采集证据**派生流程 / 角色场景草稿（2026-11-27）。
 *
 * ⚠ 只消费 `collectFlowPermissionClues` 的结构线索；选项与列名全部来自证据原文，
 *   ⛔ 不新增场景概念、不臆造角色 / 状态 / 按钮。
 * ⚠ 选项组是实测界面事实 ⇒ `observed`；跨表格列轴是结构推导 ⇒ `derived`，
 *   绝不把「列存在」伪装成「权限拒绝已实测」。
 * ⚠ 结构化设计源（openapi / workflow）已有自己的 `api.*` / `workflow.*` 通道，不走这里。
 */
function deriveFlowPermissionDrafts(
  profile: FeatureProfile,
  evidence: FeatureEvidence | undefined,
  ctx: ActionScenarioContext,
): ScenarioDraft[] {
  const source = sourceOf(profile, evidence);
  if (source === 'openapi' || source === 'workflow') return [];
  const clues = collectFlowPermissionClues(evidence);
  const drafts: ScenarioDraft[] = [];
  const emitted = new Set<string>();
  const push = (coverageKey: string, level: ScenarioLevel, reason: string): void => {
    if (emitted.has(coverageKey)) return;
    emitted.add(coverageKey);
    drafts.push({ coverageKey, ...renderScenarioText(coverageKey, ctx, evidence), level, reason });
  };
  for (const group of clues.optionGroups) {
    push(`workflow.option_filter.${group.fieldName}`, 'observed', '');
  }
  for (const axis of clues.roleAxes) {
    const reason = `由跨表格列名结构推导（共享词根【${axis.token}】：${axis.columns.join('、')}），未观测实际拒绝行为`;
    push(`workflow.role_axis.${axis.token}`, 'derived', reason);
    push(`permission.role_axis.${axis.token}`, 'derived', reason);
  }
  return drafts;
}

/**
 * 场景草稿（**覆盖清单与用例产出的唯一口径**）。
 *
 * ⚠ 2026-11-11 批5（T5-02）：本函数是「清单要求什么」与「用例产出什么」的**同一份实现**。
 *   此前清单（buildCoverageManifest）与候选生成（generateActionScenarios）各算一遍，
 *   口径一旦漂移就会出现「清单要但没产出」的静默失败（S-01 / S-03 的根因）。
 *   现两者都消费本函数 ⇒ **required ⇔ 产出**由构造保证。
 */
function buildScenarioDrafts(
  profile: FeatureProfile,
  evidence: FeatureEvidence | undefined,
  ctx: ActionScenarioContext,
): { drafts: ScenarioDraft[]; rejected: ScenarioDraft[] } {
  const observedRaw = observedScenarioKeys(profile, evidence);
  const reviewRaw = reviewScenarioKeys(profile, evidence, observedRaw);
  // ⭐ 具名入口（零系统指纹）：测试点列文本与证据入口文本身份相等才取，见 boundTestPointEntry。
  const boundEntry = boundTestPointEntry(ctx, evidence);
  // ⚠ 2026-11-11 批2（T2-02）：**同族覆盖键必须在候选生成层折叠**。
  //   步数由「1 覆盖键 = 1 Step」决定 ⇒ 只在渲染层合并文案无效，
  //   产出仍是逐列的 N 步。折叠后每个族 = 1 Step，族内成员集合（列名等）
  //   作为元数据随族键传给渲染层 ⇒ 步数收敛且信息零丢失。
  const families = normalizeCoverageKeyFamilies([...observedRaw, ...reviewRaw], evidence);
  // ⚠ 2026-11-11 批3（T3-03）：**查询族展开为业务动作变体**（金标准形态）。
  //   查询族（`query.fields` 独立查询组 / `list.query` 并入列表组的查询）不再 1 族 1 步，
  //   而是按证据可支持的业务动作展开成多步（随机取值 / 用已有数据反查 / 查不存在的数据 / 清空条件）。
  const drafts: ScenarioDraft[] = [];
  // ⚠ 2026-11-13（反向场景独立成条）：**覆盖键去重** ——
  //   反向查询变体的覆盖键已脱离查询族（`boundary.empty_result`），
  //   若同一功能点的证据里同时存在 `query.field.*` 与 `list.query.field.*`
  //   （历史遗留 / 跨轮证据残留），两个族会产出**同一个**反向覆盖键
  //   ⇒ 重复覆盖键在质量门里是**阻断级**问题（coverageKey 重复）。
  //   ⇒ 此处按**首次出现**保留（族顺序 = 覆盖键首次出现顺序 ⇒ 确定性）。
  const emittedCoverageKeys = new Set<string>();
  for (const family of families) {
    // ⚠ 批7（T7-03）：覆盖键命名的字段**没被采集到** ⇒ 该键不进候选（不产出假内容）。
    //
    // ⚠ 2026-11-13（反向场景独立成条）：**成员级**判据 ——
    //   反向 / 边界族折叠后，族键不再带字段名（`exception.required`），
    //   只看族键会放过「陈旧字段名」（`create.required.不存在`）⇒ 必须在**成员**上判定。
    //   族内**全部**成员都指向未知字段 ⇒ 整个族不进候选（该族没有任何可断言的事实）。
    const usableMembers = family.members.filter((member) => keyNamesKnownField(member.key, evidence));
    if (usableMembers.length === 0 && family.members.length > 0) continue;
    const scopedFamily: CoverageKeyFamily = usableMembers.length === family.members.length
      ? family
      : { ...family, members: usableMembers, labels: usableMembers.map((m) => m.label).filter(Boolean) };
    const variants = isQueryFamily(scopedFamily) ? queryFamilyVariants(scopedFamily, evidence) : [];
    if (variants.length === 0) {
      if (emittedCoverageKeys.has(scopedFamily.familyKey)) continue;
      emittedCoverageKeys.add(scopedFamily.familyKey);
      const draft = draftFor(scopedFamily.familyKey, profile, evidence, ctx, scopedFamily);
      // ⭐ 2026-11-17（FR-09 r2）：功能点绑定了具名入口（如「跟踪」「撤回」「打印」），
      //   但 `actionKind` 被采成 list ⇒ 首步不能仍是「查看当前页面的列表数据内容」。
      //   **不新增 Step**（避免突破 AC-33 单条 ≤9 步），只把该步升级为「点击该入口」的真实动作；
      //   expected 保留族内的真实列名 ⇒ 列表信息零丢失，且不虚构任何业务概念。
      if (scopedFamily.familyKey === 'list.display' && boundEntry) {
        // R62：族标签里不得残留伪表头（数据行）列，否则 expected 会贴出整表真实数据。
        const trusted = trustedColumnNames(evidence);
        const columns = displayNames(scopedFamily.labels)
          .filter((name) => trusted.size === 0 || trusted.has(name));
        // ⭐ 2026-11-22 R58（FR-09 r2）：旧实现固定 `columns.slice(0, 3)`，
        //   同页不同视图的**前 3 列往往完全相同**（真机「列表/跟踪/撤回」分别是
        //   10 / 23 / 16 列，公共表头一致）⇒ 三组 Step 复述同一句
        //   「列表展示序号、流程名称、项目名称等字段」，各自视图的真实列信息全丢失。
        //   正解：除公共表头外补上**本视图自己的后段列名**与真实列数；
        //   两者都只是证据 `table.columns` 的结构事实，零系统名 / 零中文词表 / 零列名硬编码。
        //   ⚠ 只改文案：不新增 Step、不改覆盖键、不改编号（AC-33 / FR-12 冻结契约）。
        const head = columns.slice(0, 3).join('、');
        // 只从第 4 列起取末尾两列，避免列数少时与公共表头重复
        const tail = columns.slice(3).slice(-2).join('、');
        const columnText = columns.length === 0
          ? '页面展示该入口对应的内容区域'
          : tail
            ? `列表展示${head}等 ${columns.length} 列（含${tail}）`
            : `列表展示${head}等字段`;
        draft.operation = composeOperation(pageLabel(ctx), `点击[${boundEntry}]进入该入口对应的视图并核对页面内容`);
        draft.expected = stripTrailingPeriod(styleText(`进入[${boundEntry}]对应的视图，${columnText}，可返回原页面`));
      }
      drafts.push(draft);
      // ⭐ 2026-11-17 族策略（AC-33 平均 3~6 步）：列表列族原本「一族一步」，
      //   实测真机平均 2.77 步低于验收线。当证据里确实存在 ≥3 个真实列名时，
      //   用**族键派生的独立变体键**补一条「表头核对」Step。
      //   ⛔ 不能用 `list.headers`：它是列族的 **exactMember**（族成员），
      //      既有契约「族成员不得单独成步」会在质量门里判阻断（真回归已实测）。
      //      派生键不属于任何族 ⇒ 作为单成员族与覆盖清单同源，不破坏折叠语义。
      //   判据只用「族身份 + 列名数量 + 族已观测」三个结构事实，零系统名 / 中文词表。
      const headerKey = 'list.display.header_check';
      const columnLabels = scopedFamily.labels.filter(Boolean);
      if (isListColumnsFamily(scopedFamily)
        && columnLabels.length >= 3
        && isObserved(scopedFamily.familyKey, profile, evidence)
        && !emittedCoverageKeys.has(headerKey)) {
        const head = columnLabels.slice(0, 3).join('、');
        emittedCoverageKeys.add(headerKey);
        drafts.push({
          coverageKey: headerKey,
          scenarioName: '列表表头展示',
          priority: 'P1',
          operation: composeOperation(pageLabel(ctx), `观察并核对列表的表头字段信息（${head}…）`),
          expected: stripTrailingPeriod(styleText(`列表正确展示${head}等 ${columnLabels.length} 列`)),
          level: 'observed',
          reason: '',
        });
      }
      continue;
    }
    // 变体的观测态随**族**判定：族已观测 ⇒ 由它展开出的变体已观测（族继承规则）。
    const observed = isObserved(scopedFamily.familyKey, profile, evidence);
    const reason = observed
      ? ''
      : reviewReason(evidence, `未观察到 ${scopedFamily.familyKey} 所需的安全页面或设计证据`);
    const structure = extractStructuralEvidence(evidence);
    for (const variant of variants) {
      // ⚠ 变体键的级别**逐条判定**（不随族一刀切）：
      //   「查不存在的数据」断言的是**未达成的结果**（结果区为空）⇒ 由结构推导 ⇒ derived；
      //   其余变体断言的是「查询可执行」这一事实 ⇒ 随族保持 observed。
      const variantKey = variant.coverageKey;
      if (emittedCoverageKeys.has(variantKey)) continue;
      emittedCoverageKeys.add(variantKey);
      // ⚠ 2026-11-13：反向变体的覆盖键已脱离查询族（`boundary.empty_result`），
      //   但上游清单登记的仍是**变体原始键**（`query.fields.absent`）⇒ 一并参与判定。
      const level = resolveScenarioLevel(variantKey, observed, evidence, structure, [
        `${scopedFamily.familyKey}.${variant.variantId}`,
      ]);
      drafts.push({
        coverageKey: variantKey,
        scenarioName: variant.scenarioName,
        priority: variant.priority,
        operation: composeOperation(pageLabel(ctx), variant.action),
        expected: stripTrailingPeriod(styleText(variant.expected)),
        level,
        reason: level === 'needs_review' ? reason : '',
      });
    }
  }
  // ⭐ 2026-11-27：证据里已有的流程 / 权限结构线索**并入同一份草稿流**，
  //   保证 `buildCoverageManifest` 与 `generateActionScenarios` 仍共用单一口径。
  for (const draft of deriveFlowPermissionDrafts(profile, evidence, ctx)) {
    if (emittedCoverageKeys.has(draft.coverageKey)) continue;
    emittedCoverageKeys.add(draft.coverageKey);
    drafts.push(draft);
  }
  // ⚠ 2026-11-12 批7（T7-03）：**占位符残留的草稿不进产物**。
  //   渲染层若写出了未替换的占位符（空实体括号 / 未知字段 / 未采集到的值），
  //   该草稿**直接丢弃** —— 宁可少覆盖，不可产出没法执行的假内容。
  //   被丢弃的覆盖键由 `buildCoverageManifest` 记入 `needsReviewKeys` ⇒ **缺口可见**（不静默）。
  const usable: ScenarioDraft[] = [];
  const rejected: ScenarioDraft[] = [];
  for (const draft of drafts) {
    if (hasPlaceholderResidue(draft.operation) || hasPlaceholderResidue(draft.expected)) { rejected.push(draft); continue; }
    // ⚠️ 2026-11-15（PRD FR-15.1「失败或待复核功能点通过 featureResults 表达，
    //   **不生成空泛占位用例**」）：**证据缺失兜底场景不进产物**。
    //   旧实现把它当成一条真用例写进表格 ⇒ 双重危害：
    //     ① 它的 operation/expected 都以「。」结尾 ⇒ 被「句末不得带句号」强校验拦下
    //        ⇒ **整个功能点**被拉成 needs_review（真机 12 个功能点：角色/菜单/部门/在线用户/定时任务…）；
    //     ② 产物里出现「在【角色管理】页面，【列表】证据缺失：list.entry —— …」这种
    //        **没法执行的假用例**，交付给用户即失真。
    //   正解：按上面「占位符残留草稿不进产物」的**同款机制**丢弃 ⇒ 覆盖键由
    //   buildCoverageManifest 记入 requiredKeys / needsReviewKeys / missingKeys
    //   ⇒ **缺口可见、不静默**（PRD FR-15.5）。
    if (isEvidenceMissingPlaceholder(draft)) { rejected.push(draft); continue; }
    usable.push(draft);
  }
  return { drafts: usable, rejected };
}

/**
 * 「证据缺失占位场景」判据。
 *
 * ⛔ 判据只用**平台自己产生的结构化前缀**（`证据缺失·` / `证据缺失：`），
 *    不含任何系统名 / 页面名 / 控件名 ⇒ 对任意系统成立（HARD RULE #0）。
 */
function isEvidenceMissingPlaceholder(draft: ScenarioDraft): boolean {
  const name = String(draft.scenarioName ?? '');
  const operation = String(draft.operation ?? '');
  return name.startsWith('证据缺失·') && operation.includes('证据缺失：');
}

/**
 * 按**场景极性**排序草稿（正向/中性在前，反向 · 异常在后）。
 *
 * ## 为什么必须排序
 * 公司金标准实测：**反向 · 异常出现在 Step1 的用例 = 0/223 = 0%**。
 * 范式是 `Step1 中性/正向（建上下文） → Step2 正向（核心成功） → 中间 正向/中性 → 末尾 反向·异常`。
 * 旧实现按**覆盖键字典序**排列 ⇒ 反向步可能排在正向步之前 ⇒ 违反金标准铁律。
 *
 * ## 排序依据
 * 极性由**场景类别**决定（覆盖键的结构形态，见 `coverageApplicability.polarityOfCoverageKey`），
 * ⛔ **不是**文案关键词匹配 —— 文案会被 AI 润色改写，关键词匹配不稳定且不可测。
 *
 * ## 稳定性
 * `Array.prototype.sort` 自 ES2019 起**保证稳定** ⇒ 同极性内部的原有相对顺序保持不变。
 *
 * @param drafts 场景草稿
 * @returns 排序后的新数组（不修改入参）
 */
function orderDraftsByPolarity(drafts: readonly ScenarioDraft[]): ScenarioDraft[] {
  return [...drafts].sort((left, right) =>
    polarityRank(polarityOfCoverageKey(left.coverageKey))
    - polarityRank(polarityOfCoverageKey(right.coverageKey)));
}

/** 根据独立 required matrix 和同 featureId 证据生成确定性候选。
 * 契约修正（feature-driven §5.2 / §5.3）：一个功能点只有一个用例编号 = featureId，
 * 所有场景作为同一 caseNo 下的连续 Step1..N；scenarioId/coverageKey 仅作隐藏身份，不进入 caseNo。
 *
 * ⚠ 2026-11-10 金标准对齐（T1-01）：Step 文本为 **`Step` + 数字、无空格**（`Step1`…`Step10`）。
 *   旧实现产出 `Step 1`（带空格），与金标准 887/887 条实测形态不一致。
 * ⚠ 2026-11-11 批5（T5-04）：**先渲染 → 按极性排序 → 再编号**（反向 · 异常永不打头）。 */
export function generateActionScenarios(
  profile: FeatureProfile,
  evidence: FeatureEvidence | undefined,
  ctx: ActionScenarioContext,
): ScenarioCandidate[] {
  const { drafts } = buildScenarioDrafts(profile, evidence, ctx);
  // ⚠ 批5（T5-04）：**先渲染 → 按极性排序 → 再编号** ⇒ 反向 · 异常永不打头。
  const ordered = orderDraftsByPolarity(drafts);
  return ordered.map((draft, index) => {
    const needsReview = draft.level === 'needs_review';
    const stepIndex = index + 1;
    return {
      scenarioId: `${profile.featureId}__${draft.coverageKey}`,
      featureId: profile.featureId,
      actionKind: profile.actionKind,
      scenarioName: draft.scenarioName,
      coverageKey: draft.coverageKey,
      priority: draft.priority,
      caseNo: profile.featureId,
      step: `Step${stepIndex}`,
      operation: draft.operation,
      expected: draft.expected,
      evidenceLevel: draft.level,
      needsReview,
      ...(needsReview ? { reviewReason: draft.reason } : {}),
    };
  });
}

/**
 * 构造覆盖清单（**四个槽位齐全**）。
 *
 * ⚠ 2026-11-11 批5（T5-02）：此前本函数与 `generateActionScenarios` 各算一遍口径，
 *   而**下游（coveragePlanner / caseRows）消费的是 `evidence.coverageManifest`**，
 *   而该槽位在探索侧**从未被写入**（零生产点）⇒ 覆盖维度判定永远拿不到
 *   required / observed 集合 ⇒ `exception` / `permission` / `process` 三维恒为 `not_applicable`。
 *   现改为：**清单与用例产出共用同一份草稿**（buildScenarioDrafts），
 *   四个槽位由草稿的证据级别直接派生 ⇒
 *   - `requiredKeys` = 全部应当覆盖的键（= 全部产出键，**清单 ⇔ 产出由构造保证**）；
 *   - `observedKeys` = 由实测证据支撑的键；
 *   - `needsReviewKeys` = 无依据、必须人工补充的键；
 *   - `missingKeys` = required 中尚未被 observed 覆盖的键（契约定义）。
 */
export function buildCoverageManifest(
  profile: FeatureProfile,
  evidence: FeatureEvidence | undefined,
  _ctx: ActionScenarioContext,
): CoverageManifest {
  const { drafts, rejected } = buildScenarioDrafts(profile, evidence, _ctx);
  const ordered = orderDraftsByPolarity(drafts);
  // ⚠ 批7（T7-03）：被拦下的覆盖键**仍在 required 槽位**（它是「应当覆盖」的义务）
  //   ⇒ 覆盖清单不会把它当成「不需要覆盖」，缺口因此**可见**。
  const requiredKeys = unique([
    ...ordered.map((draft) => draft.coverageKey),
    ...rejected.map((draft) => draft.coverageKey),
  ]);
  const observedKeys = unique(ordered.filter((draft) => draft.level === 'observed').map((draft) => draft.coverageKey));
  const derivedKeys = unique(ordered.filter((draft) => draft.level === 'derived').map((draft) => draft.coverageKey));
  // ⚠ 批7（T7-03）：被占位符残留拦下的覆盖键**记入待复核槽位** ⇒ 覆盖缺口**可见**，不静默消失。
  const reviewKeys = unique([
    ...ordered.filter((draft) => draft.level === 'needs_review').map((draft) => draft.coverageKey),
    ...rejected.map((draft) => draft.coverageKey),
  ]);
  return {
    actionKind: profile.actionKind,
    requiredKeys,
    observedKeys,
    needsReviewKeys: reviewKeys,
    // 契约：missingKeys = requiredKeys 中**尚未被 observed 覆盖**的键
    // （含结构推导的 derived 键 —— 它们被覆盖了，但**不是实测**）。
    missingKeys: unique([...derivedKeys, ...reviewKeys]),
  };
}
