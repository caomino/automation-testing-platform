import type { ActionKind, CoverageManifest, FeatureEvidence, FeatureProfile, ScenarioCandidate } from '@test-platform/contracts';
import { normalizeCoverageKeyFamilies, familyOfKey, type CoverageKeyFamily } from './coverageKeyFamily';
import {
  extractStructuralEvidence,
  fieldNameOfCoverageKey,
  hasFormAbandonPath,
  natureOfCoverageKey,
  polarityOfCoverageKey,
  polarityRank,
  supportsDerivedOutcome,
  type StructuralEvidence,
} from './coverageApplicability';
// ⚠ 批7（T7-03）：占位符残留判定（形态谓词单一真源在 companyStyle）。
// ⚠ 批8（D-06b）：尾随装饰标点的**类**判据同样住在 companyStyle（文案形态单一真源）。
import { hasPlaceholderResidue, normalizeDisplayWhitespace, stripTrailingPunctuation } from './companyStyle';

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
  const named = fields.filter((field) => field.name && field.name.trim().length > 0);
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
  return unique([
    'list.display',
    ...(table.columns.length > 0 ? ['list.headers'] : []),
    ...(table.hasEmptyState ? ['list.empty'] : []),
    ...(table.hasPagination ? ['list.pagination'] : []),
    ...(table.hasSorting || (table.sortableColumns?.length ?? 0) > 0 ? ['list.sort'] : []),
    ...table.columns.map((column) => `list.column.${column}`),
    ...(table.sortableColumns ?? []).map((column) => `list.sort.${column}`),
    ...(table.filterFields ?? []).map((field) => `list.search.${field}`),
  ]);
}

/** Candidate keys are evidence-derived; no fixed action matrix is used. */
function observedScenarioKeys(profile: FeatureProfile, evidence: FeatureEvidence | undefined): string[] {
  if (!evidence) return [];
  const explicit = canonicalCoverageKeys([
    ...evidence.coverageKeys,
    ...(evidence.coverageManifest?.observedKeys ?? []),
  ]).filter((key) => key !== 'update.echo').filter((key) => !(key.startsWith('update.echo.')
    && !evidence.fields.some((field) => field.name === key.slice('update.echo.'.length) && field.defaultValue !== undefined))).filter((key) => !new Set(canonicalCoverageKeys([
    ...(evidence.coverageManifest?.needsReviewKeys ?? []),
    ...(evidence.coverageManifest?.missingKeys ?? []),
  ])).has(key));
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
  if (coverageKey === 'boundary.empty_result' || coverageKey === 'boundary.reset_conditions') {
    return evidence.fields.length > 0;
  }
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
  if (!field) return '页面已采集的字段约束';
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
  return '页面已采集的字段约束';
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
  return normalizeDisplayWhitespace(stripTrailingPunctuation(String(raw ?? '')));
}

/** 展示名列表：逐个归一，并丢掉归一后为空的空名。 */
function displayNames(names: readonly (string | undefined)[]): string[] {
  return names.map((name) => displayName(name)).filter((name) => name.length > 0);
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
  const reviewOnlyKeys = [
    ...(evidence?.actionEntries.filter((entry) => !entry.observed).map((entry) => `${entry.actionKind}.entry`) ?? []),
    // ⚠ `evidence?.containers.some(...)` 的可选链只覆盖到 `containers`，
    // containers 缺失时 `.some` 仍会抛 TypeError（实测遗留证据包缺该字段即崩）。
    // 必须写成 `(evidence?.containers ?? []).some(...)`。
    // ⚠ 批5（T5-03）：**弹窗容器是结构证据** ⇒ 确认 / 取消两个反向分支由此**结构推导**得出，
    //   以 `derived` 放行（不再一律进 review），⛔ 不得标成 observed。
    ...((evidence?.containers ?? []).some((container) => container.kind === 'dialog')
      && (profile.actionKind === 'delete' || profile.actionKind === 'batch_delete')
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

/** 具名控件（无名字段不参与查询文案与变体判定）。 */
function namedEvidenceFields(evidence: FeatureEvidence | undefined): FeatureEvidence['fields'] {
  return (evidence?.fields ?? []).filter((field) => field.name && field.name.trim().length > 0);
}

/** 结果区称谓：有表格证据 ⇒「列表」；无表格证据 ⇒「结果区」（不臆造列表）。 */
function resultAreaWord(evidence: FeatureEvidence | undefined): string {
  return (evidence?.tables?.length ?? 0) > 0 ? '列表' : '结果区';
}

/**
 * 生成查询族的业务动作变体（判据见上方说明）。
 *
 * @param family 查询族（族内标签 = 筛选字段名清单）
 * @param evidence 功能点证据（字段元数据 + 表格行数）
 */
function queryFamilyVariants(family: CoverageKeyFamily, evidence: FeatureEvidence | undefined): QueryVariantDraft[] {
  const fields = namedEvidenceFields(evidence);
  // 字段名清单：优先用族内成员携带的（= 已观测到的），否则取证据里的具名控件。
  // ⚠ 批8（D-06b）：展示前去掉**尾随**装饰标点（`流程名称:` → `流程名称`）。
  const labels = displayNames(family.labels.length > 0 ? family.labels : fields.map((field) => field.name));
  // 可枚举控件（带可选项）⇒ 支撑「随机取一条」。
  const enumField = fields.find((field) => (field.options?.length ?? 0) > 0);
  // 可录入控件（无枚举项、非只读、非禁用）⇒ 支撑「录入值」。
  const inputField = fields.find((field) => (field.options?.length ?? 0) === 0
    && field.readonly !== true && field.disabled !== true);
  // ⚠ 批8（D-06b）：**展示名**为空（原始名是纯标点）⇒ 该控件没法在文案里被指名
  //   ⇒ 对应变体**不产出**（诚实降级，不写出空括号 `【】` 这种没法执行的文案）。
  const enumName = displayName(enumField?.name);
  const inputName = displayName(inputField?.name);
  // 列表数据 ⇒ 支撑「用已有数据反查」。
  const hasListData = (evidence?.tables?.[0]?.rowCount ?? 0) > 0;
  const area = resultAreaWord(evidence);
  // 场景名前缀区分落位：并入列表组 vs 独立查询组。
  const prefix = family.familyId === 'list.query' ? '列表内查询' : '查询';
  const variants: QueryVariantDraft[] = [];

  if (enumField && enumName) {
    const action = inputField && inputName && inputName !== enumName
      ? `随机在【${enumName}】下拉框选择一条数据，并录入【${inputName}】等有效查询条件，执行查询`
      : `随机在【${enumName}】下拉框选择一条数据，执行查询`;
    variants.push({
      variantId: QUERY_VARIANT_RANDOM,
      coverageKey: `${family.familyKey}.${QUERY_VARIANT_RANDOM}`,
      scenarioName: `${prefix}-随机条件`,
      action,
      expected: `查询成功，${area}显示匹配的数据`,
      priority: 'P0',
    });
  }

  if (hasListData && inputField && inputName) {
    variants.push({
      variantId: QUERY_VARIANT_EXISTING,
      coverageKey: `${family.familyKey}.${QUERY_VARIANT_EXISTING}`,
      scenarioName: `${prefix}-已有数据`,
      action: `从列表数据中选择一条已存在的【${inputName}】值，在【${inputName}】查询条件中录入该值并执行查询`,
      expected: `查询成功，${area}显示匹配的数据`,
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
      expected: `查询成功，${area}显示为空`,
      priority: 'P0',
    });
  }

  if (labels.length > 0) {
    variants.push({
      variantId: QUERY_VARIANT_RESET,
      // ⚠ 反向变体 ⇒ 归入**边界族**（清空条件 = 取值落在「空值」边界上）。
      coverageKey: 'boundary.reset_conditions',
      scenarioName: `${prefix}-重置条件`,
      action: `清空【${labels[0]}】等查询条件后执行查询`,
      expected: `查询成功，${area}返回全量数据记录`,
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
 *   ⇒ 拿不到名字时改用通用措辞（页面带该约束的字段），**绝不写占位符**。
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
  if (coverageKey === 'list.selection') return simple('列表选择', '查看列表行选择按钮及已选数量提示，不执行批量操作', '选择按钮状态和批量操作前置条件清晰可见。');
  if (coverageKey === 'list.large_data') return simple('列表大数据量', '查看列表在较多数据或虚拟滚动状态下的加载与定位提示', '列表加载状态可观察，页面保持可用。');
  if (coverageKey === 'list.refresh') return simple('列表刷新', '查看列表刷新入口及刷新前后的加载提示，不提交业务数据', '刷新过程和结果提示清晰，列表结构保持完整。');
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
  if (coverageKey === 'query.combination') return simple('组合查询', '填写两个已采集查询字段并执行查询', '查询结果同时满足已填写条件。');
  if (coverageKey === 'query.date_range') return simple('日期范围查询', '使用页面已采集的日期按钮设置合法日期范围并执行查询', '日期范围条件被正确应用到查询结果。');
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

  if (coverageKey === 'create.ready') return simple('新增表单准备', '打开新增视图并查看表单字段和操作按钮', '新增表单结构可读取，字段状态符合页面定义。', 'P0');
  if (coverageKey === 'update.ready') return simple('修改表单准备', '在安全样例条件下打开修改视图并查看表单字段', '修改表单结构可读取，未执行保存。', 'P0');
  if (coverageKey === 'update.echo') return simple('修改数据回显', '打开修改视图并查看已采集字段的回显值', `[${ctx.testPoint}] 字段回显与当前记录展示一致。`, 'P0');
  if (coverageKey.startsWith('update.echo.')) {
    const echoField = displayName(coverageKey.slice('update.echo.'.length));
    // ⚠ 批7（T7-03）：**回显值没采到就不写值** —— 旧实现写死「未采集」，
    //   那三个字会**直接进入交付文案**（实测存在「回显值[未采集]」这种没法执行的用例）。
    const rawValue = fieldForKey(coverageKey, evidence)?.defaultValue;
    const hasValue = rawValue !== undefined && String(rawValue).trim().length > 0;
    const value = hasValue ? `[${String(rawValue).trim()}]` : '';
    const target = entityRef(echoField, '页面已采集字段');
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
  if (coverageKey === 'update.no_safe_sample') return simple('修改安全样例前置', '确认是否存在只读安全样例及独立修改入口，不点击任意行内操作', '缺少安全样例时保留待复核原因，不执行修改。');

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
      : '页面带必填约束的字段';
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
      '在表单中录入部分内容后放弃本次录入，不执行提交',
      isCreate ? '放弃录入后返回原列表页面，数据未新增。' : '放弃录入后返回原列表页面，数据未修改。',
    );
  }
  if (coverageKey === 'exception.confirm') {
    const trigger = deleteTriggerText(evidence, actionKindOfFamily(family, evidence?.actionKind) === 'batch_delete' ? 'batch_delete' : 'delete');
    return simple(
      '删除确认提示',
      `${trigger}后查看系统弹出的删除确认弹窗与确认按钮，本次不执行确认`,
      '系统弹出删除确认提示框，展示本次删除的影响范围，本次不执行确认。',
    );
  }
  if (coverageKey === 'exception.decline') {
    const trigger = deleteTriggerText(evidence, actionKindOfFamily(family, evidence?.actionKind) === 'batch_delete' ? 'batch_delete' : 'delete');
    return simple(
      '删除取消',
      `${trigger}后在删除确认弹窗中走取消按钮，不执行删除`,
      '操作取消，数据保留在列表中。',
    );
  }
  if (coverageKey === 'boundary.format') {
    // ⚠ 约束文案取**族内字段**（证据里真实采集到的字段）⇒ 不虚构约束。
    const constrained = fieldsOfFamily(family, evidence).filter((item) => !!item.field.pattern);
    if (constrained.length === 0) {
      return simple('表单格式校验', '对页面带格式约束的字段输入不符合约束的值', '字段展示格式校验提示。');
    }
    const actions = constrained.map((item) => `在[${item.name}]输入不符合 ${fieldConstraint(item.field)} 的值`);
    const expected = constrained.map((item) => `[${item.name}] 按 ${fieldConstraint(item.field)} 展示校验提示`);
    return simple('表单格式校验', `${actions.join('；')}并查看校验提示`, `${expected.join('；')}。`);
  }
  if (coverageKey === 'boundary.length') {
    const constrained = fieldsOfFamily(family, evidence)
      .filter((item) => item.field.minLength !== undefined || item.field.maxLength !== undefined);
    if (constrained.length === 0) {
      return simple('表单长度校验', '对页面带长度约束的字段输入边界长度值', '字段长度限制按页面定义生效。');
    }
    const actions = constrained.map((item) => `在[${item.name}]输入 ${fieldConstraint(item.field)} 的边界值`);
    const expected = constrained.map((item) => `[${item.name}] 的 ${fieldConstraint(item.field)} 生效`);
    return simple('表单长度校验', `${actions.join('；')}并查看校验提示`, `${expected.join('；')}。`);
  }
  if (coverageKey === 'boundary.range') {
    const constrained = fieldsOfFamily(family, evidence)
      .filter((item) => item.field.minimum !== undefined || item.field.maximum !== undefined);
    if (constrained.length === 0) {
      return simple('表单数值范围', '对页面带数值范围的字段输入边界值', '字段数值范围按页面定义生效。');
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
        : '在页面已采集的查询条件中录入系统中不存在的值，执行查询',
      `查询成功，${area}显示为空`,
    );
  }
  if (coverageKey === 'boundary.reset_conditions') {
    const labels = displayNames(family?.labels ?? []);
    const target = labels.length > 0 ? `【${labels.join('】【')}】` : '页面已采集的查询条件';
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
      '在表单中录入部分内容后放弃本次录入，不执行提交',
      // ⚠ 批6（T6-01）：预期结果按动作类别区分「未新增 / 未修改」——
      //   修改表单放弃后断言的是「数据未修改」，写成「未新增」与断言对象不符（预期不可判定）。
      isCreate ? '放弃录入后返回原列表页面，数据未新增。' : '放弃录入后返回原列表页面，数据未修改。',
    );
  }
  if (coverageKey === 'create.uniqueness') return simple('新增唯一性', '使用页面已采集字段准备可能重复的输入条件，不提交数据', '系统对重复数据的规则或提示可观察。');
  if (coverageKey === 'create.permission' || coverageKey === 'update.permission') return simple('表单操作权限', '以无操作权限角色查看对应表单入口', '系统限制操作或展示明确权限提示。');
  if (coverageKey === 'create.server_rule') return simple('服务端规则', '查看表单提交前可见的规则提示和校验信息，不执行提交', '已采集的服务端或业务规则提示可追溯。');
  if (coverageKey === 'update.concurrency') return simple('修改并发控制', '查看页面展示的版本、锁定或并发提示信息，不提交修改', '并发控制条件或待复核原因清晰可见。');
  if (coverageKey === 'update.constraints') return simple('修改字段约束', '查看修改表单中已采集字段的格式、范围或枚举约束', '字段约束与页面采集结果一致。');
  if (coverageKey === 'update.readonly') return simple('修改只读字段', '查看修改表单中不可编辑字段的按钮状态', '只读字段不可编辑或有明确提示。');
  if (coverageKey === 'create.required' || coverageKey === 'update.required') {
    const kind = coverageKey.startsWith('create') ? 'create' : 'update';
    const submit = observedActionText(evidence, kind);
    // ⚠ 批5（T5-05）：证据里没有该动作入口 ⇒ **不虚构按钮名**（「点击【保存】按钮」），
    //   改用动作类别措辞（「执行提交」）—— 在从未见过的系统上，那个控件未必叫「保存」。
    // ⚠ 批7（T7-03）：字段名未知 ⇒ **通用措辞**，不写「【页面字段】」占位。
    const target = entityRef(fieldName, '页面带必填约束的字段');
    return simple(
      '表单必填校验',
      submit
        ? `保持${target}为空并点击[${submit}]按钮提交`
        : `保持${target}为空后执行提交`,
      '必填字段展示明确校验提示，本次提交未生效。',
    );
  }
  if (coverageKey === 'create.format') return simple('表单格式校验', '对页面带格式约束的字段输入不符合约束的值', '字段展示格式校验提示。');
  if (coverageKey === 'create.length') return simple('表单长度校验', '对页面带长度约束的字段输入边界长度值', '字段长度限制按页面定义生效。');
  if (coverageKey === 'create.range') return simple('表单数值范围', '对页面带数值范围的字段输入边界值', '字段数值范围按页面定义生效。');
  if (coverageKey === 'create.enum') return simple('表单枚举选项', '查看枚举字段的已采集可选项', '枚举字段仅展示页面定义的可选项。');
  if (coverageKey.startsWith('create.') || coverageKey.startsWith('update.')) {
    const [kind, rule] = coverageKey.split('.');
    const action = kind === 'create' ? '新增' : '修改';
    // ⚠ 批7（T7-03）：字段名未知 ⇒ 通用措辞 + 场景名不带空后缀（不留「…必填-」这种残缺名）。
    const target = entityRef(fieldName, '页面带该约束的字段');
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
    if (rule === 'enum') return simple(`${action}枚举${suffix}`, `查看 ${target} 的 ${fieldConstraint(field)}`, `${target} 仅展示已采集的可选项。`);
    if (rule === 'readonly') return simple(`修改只读${suffix}`, `查看 ${target} 的只读或禁用状态`, `${target} 不允许编辑或有明确说明。`);
  }

  if (coverageKey === 'delete.entry' || coverageKey === 'batch_delete.entry') return simple(coverageKey.startsWith('batch') ? '批量删除入口' : '删除入口', '查看删除入口、影响范围和风险提示，不执行删除', '删除入口和风险提示可读取。', 'P0');
  // create.entry / update.entry / detail.entry（2026-10-26 补齐）：
  // 这三个键在 isObserved 侧可判定为 true（表单/详情视图已打开、字段可读），
  // 但渲染侧原本没有专属分支 → 掉进末尾「证据缺失」兜底，产出与 evidenceLevel='observed'
  // 自相矛盾的「标记为待人工复核」畸形文案。实测真实系统必现。
  if (coverageKey === 'create.entry') {
    const submit = observedActionText(evidence, 'create');
    // ⚠ 批5（T5-05）：无证据支撑的控件名不写（不出现「（保存按钮：【保存】）」这类虚构名）。
    return simple(
      '新增入口',
      submit
        ? `打开新增视图，查看表单字段与操作按钮（保存按钮：[${submit}]），不提交数据`
        : '打开新增视图，查看表单字段与操作按钮，不提交数据',
      '新增表单可打开，字段与操作按钮结构可读取。',
      'P0',
    );
  }
  if (coverageKey === 'update.entry') {
    const submit = observedActionText(evidence, 'update');
    return simple(
      '修改入口',
      submit
        ? `在安全样例条件下打开修改视图，查看表单字段与操作按钮（保存按钮：[${submit}]），不执行保存`
        : '在安全样例条件下打开修改视图，查看表单字段与操作按钮，不执行保存',
      '修改表单可打开，字段与操作按钮结构可读取。',
      'P0',
    );
  }
  if (coverageKey === 'detail.entry') {
    return simple('详情入口', '打开只读详情视图，查看字段展示与返回入口', '详情字段与页面展示一致，可返回列表页面。', 'P0');
  }
  if (coverageKey === 'import.file_type') {
    return simple('导入文件类型', '查看导入入口的文件类型要求与模板说明，不上传文件', '导入文件类型限制清晰可见。');
  }
  if (coverageKey.endsWith('.confirm') && (coverageKey.startsWith('delete') || coverageKey.startsWith('batch_delete'))) {
    // ⚠ 批5（T5-05）：删除入口名**只在证据里存在时**才写；否则用动作类别措辞
    //   （「触发删除操作」）—— ⛔ 不虚构控件名。
    // ⚠ 2026-11-13：删除类反向键已折叠进 `exception.confirm` 族 ⇒ 本分支仅作兜底。
    const trigger = deleteTriggerText(evidence, coverageKey.startsWith('batch_delete') ? 'batch_delete' : 'delete');
    return simple(
      '删除确认提示',
      `${trigger}后查看系统弹出的删除确认弹窗与确认按钮，本次不执行确认`,
      '系统弹出删除确认提示框，展示本次删除的影响范围，本次不执行确认。',
    );
  }
  if (coverageKey.endsWith('.cancel') && (coverageKey.startsWith('delete') || coverageKey.startsWith('batch_delete'))) {
    // ⚠ 2026-11-13：删除类反向键已折叠进 `exception.decline` 族 ⇒ 本分支仅作兜底。
    const trigger = deleteTriggerText(evidence, coverageKey.startsWith('batch_delete') ? 'batch_delete' : 'delete');
    return simple(
      '删除取消',
      `${trigger}后在删除确认弹窗中走取消按钮，不执行删除`,
      '操作取消，数据保留在列表中。',
    );
  }
  if (coverageKey.includes('.relation')) return simple('删除关联限制', '查看删除前的关联数据提示或限制说明，不执行删除', '关联限制和待复核条件清晰可见。');
  if (coverageKey.includes('.soft_delete')) return simple('删除保留策略', '查看页面或结构化证据中的软删除/保留说明，不执行删除', '删除后的保留策略或待复核原因可追溯。');
  if (coverageKey.endsWith('.permission') && (coverageKey.startsWith('delete') || coverageKey.startsWith('batch_delete'))) return simple('删除权限', '以无删除权限角色查看删除入口', '系统限制删除操作或展示明确权限提示。');

  if (coverageKey.endsWith('.entry')) {
    const kind = coverageKey.slice(0, -'.entry'.length);
    const entry = displayName(evidence?.actionEntries.find((item) => item.observed && item.actionKind === kind)?.text);
    if (entry) return simple(`${entry}入口`, `查看[${entry}]入口及其影响范围，不执行写入操作`, `[${entry}]入口可见，操作范围与当前功能证据一致。`, 'P0');
  }

  if (coverageKey === 'detail.view') return simple('详情展示', '打开只读详情视图并查看字段展示', '详情字段和页面展示一致。', 'P0');
  if (coverageKey === 'detail.readonly') return simple('详情只读', '查看详情视图字段的只读状态', '详情字段不可编辑或有明确只读提示。');
  if (coverageKey === 'detail.back') return simple('详情返回', '关闭详情视图或返回列表页面', '返回后列表页面结构保持完整。');
  if (coverageKey === 'detail.related') return simple('详情关联信息', '查看详情中的关联区域或页签，不修改关联数据', '关联信息结构可读取或保留待复核原因。');
  if (coverageKey === 'detail.permission') return simple('详情权限', '以无详情权限角色进入详情入口', '系统限制访问或展示明确权限提示。');
  if (coverageKey === 'detail.missing_data') return simple('详情缺失数据', '查看缺失或空字段在详情中的展示方式', '页面展示明确的缺失数据提示。');

  if (coverageKey.startsWith('import.')) return simple(`导入-${coverageKey.slice('import.'.length)}`, '查看导入入口、文件说明或校验提示，不上传文件', '导入限制、模板或待复核原因清晰可见。', coverageKey === 'import.entry' ? 'P0' : 'P1');
  if (coverageKey.startsWith('export.')) return simple(`导出-${coverageKey.slice('export.'.length)}`, '查看导出入口、格式或范围说明，不执行导出', '导出格式、范围或待复核原因清晰可见。', coverageKey === 'export.entry' ? 'P0' : 'P1');
  if (coverageKey === 'auth.allow' || coverageKey === 'permission.allow') return simple('角色许可', '以已授权角色查看操作入口和可见范围', '授权角色可见的操作范围与页面证据一致。');
  if (coverageKey === 'auth.deny' || coverageKey === 'permission.deny') return simple('角色拒绝', '以无权限角色访问对应入口', '系统拒绝访问或展示明确权限提示。');
  if (coverageKey === 'workflow.entry') return simple('流程入口', '查看流程状态和可执行转换入口，不执行状态变更', '流程入口和当前状态可读取。', 'P0');
  if (coverageKey === 'workflow.transition') return simple('流程状态转换', '查看流程转换入口及前后置条件说明，不执行转换', '转换条件和结果可追溯。');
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
    result.push({ name: displayName(member.label), field });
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
      drafts.push(draftFor(scopedFamily.familyKey, profile, evidence, ctx, scopedFamily));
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
  // ⚠ 2026-11-12 批7（T7-03）：**占位符残留的草稿不进产物**。
  //   渲染层若写出了未替换的占位符（空实体括号 / 未知字段 / 未采集到的值），
  //   该草稿**直接丢弃** —— 宁可少覆盖，不可产出没法执行的假内容。
  //   被丢弃的覆盖键由 `buildCoverageManifest` 记入 `needsReviewKeys` ⇒ **缺口可见**（不静默）。
  const usable: ScenarioDraft[] = [];
  const rejected: ScenarioDraft[] = [];
  for (const draft of drafts) {
    if (hasPlaceholderResidue(draft.operation) || hasPlaceholderResidue(draft.expected)) rejected.push(draft);
    else usable.push(draft);
  }
  return { drafts: usable, rejected };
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
