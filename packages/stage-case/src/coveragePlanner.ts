/**
 * @file coveragePlanner.ts
 * @description 五类覆盖模型（spec §8）：五类是覆盖维度，不是五条用例。
 *              将细粒度 coverageKey 归类到 normal/boundary/exception/process/permission，
 *              对每类给出 covered / not_applicable / needs_review 结论。
 *
 * ⚠ 2026-11-11 批5（T5-02）：**归类与清单口径**双双改为单一真源：
 *   - 归类（classifyCoverageKey）委托给 `coverageApplicability.classifyCoverageDimension`
 *     （键的**结构形态** ⇒ 维度），本文件不再自带一份键清单。
 *     旧实现把「逐字段必填键」（`create.required.名称`）归到 boundary、
 *     把「族键必填」（`create.required`）归到 exception ⇒ 同一语义分裂在两个维度，
 *     导致 exception 维度实测恒为 0 覆盖（2703/2703 全部 not_applicable）。
 *   - 清单口径优先消费**生产端产出的 manifest**（stage-case 侧 buildCoverageManifest），
 *     无 manifest 的历史证据包才回落到动态派生。
 */
import type { ActionKind, CoverageManifest, FeatureEvidence } from '@test-platform/contracts';
import type { CoverageCategory, CoverageDecision } from '@test-platform/contracts';
import { foldCoverageKeys } from './coverageKeyFamily';
import { observedListCoverageKeys } from './actionScenarioEngine';
import { classifyCoverageDimension, judgeCoverageApplicability } from './coverageApplicability';
import { hasReadableEntityName } from './companyStyle';

/**
 * 将细粒度 coverageKey 归类到五类之一。
 *
 * ⚠ 判据只依赖**键的结构形态**（前缀 + 分隔符 + 任意后缀），
 *   ⛔ 不含任何系统名 / 页面名 / 控件名 ⇒ 对任意系统成立。
 *
 * @param key 覆盖键
 * @param _actionKind 动作类别（保留入参以兼容既有调用；分类不依赖它）
 */
export function classifyCoverageKey(key: string, _actionKind: ActionKind): CoverageCategory {
  return classifyCoverageDimension(key);
}

export interface CoveragePlan {
  decisions: Record<CoverageCategory, CoverageDecision>;
  reasons: string[];
}

/**
 * 基于证据 manifest 计算五类覆盖结论（spec §8）。
 *
 * @param actionKind 动作类别
 * @param evidence 功能点证据
 * @param manifest 覆盖清单（**生产端产出**：stage-case 侧 buildCoverageManifest）；
 *   省略时回落到按证据动态派生（历史证据包兼容路径）
 */
export function planCoverage(
  actionKind: ActionKind,
  evidence: FeatureEvidence | undefined,
  manifest?: CoverageManifest,
): CoveragePlan {
  // ⚠ 无名字段不参与覆盖键生成（2026-10-26）：name 为空的控件会拼出 `query.field.` /
  //   `create.required.` 这类空后缀键，污染覆盖结论与用例文案（「在 [] 输入…」）。
  //   字段名是覆盖键的身份部分，无名即无法定位 → 跳过。
  // ⭐ R65：归一后不可读的名字（纯「必填」标记 / DOM 路径 / placeholder 格式串）同样跳过。
  //   判据与生成侧 fieldKeys 共用 companyStyle.hasReadableEntityName ⇒ 清单与产物同源，
  //   不出现「清单要求 required 场景但产物诚实降级」的口径漂移。
  const namedFields = (evidence?.fields ?? []).filter((field) => hasReadableEntityName(field.name));
  const dynamicKeys = evidence ? [
    ...evidence.coverageKeys,
    ...evidence.actionEntries
      .filter((entry) => entry.observed && !evidence.coverageKeys.some((key) => key.startsWith(`${entry.actionKind}.`)))
      .map((entry) => `${entry.actionKind}.entry`),
    ...(actionKind === 'create' && evidence.states.includes('create') ? ['create.ready'] : []),
    ...(actionKind === 'update' && evidence.states.includes('update') ? ['update.ready'] : []),
    ...(actionKind === 'detail' && evidence.states.includes('detail') ? ['detail.view'] : []),
    ...(actionKind === 'query' || actionKind === 'reset'
      ? namedFields.map((field) => `query.field.${field.name}`)
      : []),
    ...(actionKind === 'list' ? observedListCoverageKeys(evidence) : []),
    ...namedFields.flatMap((field) => [
      ...(field.required ? [`${actionKind}.required.${field.name}`] : []),
      ...(field.pattern ? [`${actionKind}.pattern.${field.name}`] : []),
      ...(field.minLength !== undefined || field.maxLength !== undefined ? [`${actionKind}.length.${field.name}`] : []),
      ...(field.minimum !== undefined || field.maximum !== undefined ? [`${actionKind}.range.${field.name}`] : []),
      ...(field.options?.length ? [`${actionKind}.enum.${field.name}`] : []),
      ...(actionKind === 'update' && field.readonly ? [`update.readonly.${field.name}`] : []),
    ]),
  ] : [];

  // ⚠ 2026-11-11 批2（T2-03）：覆盖键**族归一**必须走单一真源（coverageKeyFamily），
  //   与候选生成层（actionScenarioEngine）完全一致。
  //   ⚠ 统计口径变化（预期内）：normal 类的**分母从「列数级」变为「族级」** ——
  //     一个 10 列列表原先占 12 个分母位，折叠后只占 1 个。分母变小 ⇒ 覆盖率更真实。
  // ⚠ 2026-11-11 批5（T5-02）：清单口径优先用**生产端产出的 manifest**；
  //   无 manifest 的历史证据包才回落到动态派生（避免「清单从未被生产 ⇒ 维度判定失真」）。
  const requiredSource = manifest?.requiredKeys ?? [...new Set(dynamicKeys)];
  const observedSource = manifest?.observedKeys ?? dynamicKeys;
  const reviewSource = manifest?.needsReviewKeys ?? [];
  const requiredKeys = foldCoverageKeys(requiredSource, evidence);
  const observedKeys = new Set(foldCoverageKeys(observedSource, evidence));
  const reviewKeys = new Set(foldCoverageKeys(reviewSource, evidence));

  const decisions = {} as Record<CoverageCategory, CoverageDecision>;
  const reasons: string[] = [];
  // ⭐ R63（PRD §4.7 / FR-08 r3）：`not_applicable` 必须有「明确、可审核的依据」。
  //   R62 真机批次 74/74 的 process / permission 全是 not_applicable，
  //   但旧实现在这个分支直接 return ⇒ 产物 reasons 里一条说明都没有 ⇒ 结论不可审核。
  //   依据来自本包已有的适用性判定（单一真源），不改决策值、不新增场景、不改用例。
  const applicability = judgeCoverageApplicability(evidence);

  (['normal', 'boundary', 'exception', 'process', 'permission'] as CoverageCategory[]).forEach((category) => {
    const inCat = requiredKeys.filter((k) => classifyCoverageKey(k, actionKind) === category);
    if (inCat.length === 0) {
      const basis = applicability[category];
      // ⭐ R65（PRD §4.7）：`not_applicable` 的依据必须**证明不适用**。
      //   R64 真机 31 条 reason 自相矛盾：「不适用（依据=required_field）：存在必填字段
      //   ⇒ 必填校验分支成立」「不适用（依据=always）：任何功能点都适用」。
      //   ⇒ 结构判据说「适用」却没有覆盖点 ⇒ 诚实判 `needs_review`（业务适用但证据不足），
      //     把采集侧缺口显式落账；只有结构判据也判「不适用」时才写 `not_applicable`。
      //   ⚠ 不改 status 语义：五类覆盖结论只是审计维度，status 仍由证据门决定。
      if (basis.applicable) {
        decisions[category] = 'needs_review';
        reasons.push(`[${category}] 业务适用但该维度未产出覆盖点（依据=${basis.basis}）：${basis.reason}`);
      } else {
        decisions[category] = 'not_applicable';
        reasons.push(`[${category}] 不适用（依据=${basis.basis}）：${basis.reason}`);
      }
      return;
    }
    // 「已覆盖」= 该维度存在**对应用例**（实测支撑 或 结构推导）；
    // 落在 needsReview 里的键表示**无任何依据** ⇒ 该维度判为 needs_review（不硬凑覆盖）。
    const covered = inCat.filter((k) => !reviewKeys.has(k));
    if (covered.length > 0) {
      decisions[category] = 'covered';
      const observedInCat = covered.filter((k) => observedKeys.has(k)).length;
      const derivedCount = covered.length - observedInCat;
      reasons.push(
        `[${category}] 已覆盖：${covered.join('、')}`
        + (derivedCount > 0 ? `（其中 ${derivedCount} 项由结构推导，非实测）` : ''),
      );
    } else {
      decisions[category] = 'needs_review';
      reasons.push(`[${category}] 业务适用但证据不足：${inCat.join('、')}`);
    }
  });

  return { decisions, reasons };
}
