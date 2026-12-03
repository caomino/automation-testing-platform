/**
 * 功能点表**换代**时，旧代派生元数据必须原子失效。
 *
 * ⛔ 2026-11-14 真机取证（ruoyi 重建）：
 *   真实事故：ruoyi 功能点表换代（25 行旧 ID → 26 行新 ID）后，
 *   `featurePaths` / `featureEvidence` 仍保留**上一代**的 4 条旧记录，
 *   而新表有 22 行没有 path ⇒ 屏④ 生成用例时 22/26 功能点「未定位到入口」
 *   ⇒ 全量 needs_review。
 *
 * 根因：`mergeFeatureArtifact` 的每一项都是「旧 + 新」的**无条件叠加**，
 *   没有任何「换代」判定 ⇒ 旧代派生元数据**永不清理**。
 *   （`infra-store.saveFeatureTable` 早已实现同一判据：ID 集合变化 ⇒ 清空派生元数据；
 *     但 orchestrator 走的 `mergeFeatureArtifact` 绕过了它。）
 *
 * ✅ 正确语义（与 `saveFeatureTable` 对齐，零系统名、零中文清单）：
 *   **功能点 ID 集合真变了（换代）⇒ 派生元数据整体失效，只保留 incoming**；
 *   **ID 集合未变（同代更新）⇒ 仍按 ID 合并**（保留已采到的证据，避免白丢）。
 *
 * 判据只看 ID 集合（行为层），符合 HARD RULE #0。
 */
import type { FeatureArtifactV2, FeatureEvidence, FeatureProfile, FeatureRow } from '@test-platform/contracts';
import { DEFAULT_FEATURE_COLUMNS } from '@test-platform/contracts';
import { hasObservableContent } from '@test-platform/infra-store';

type ArtifactInput = Pick<
  FeatureArtifactV2,
  'table' | 'featurePaths' | 'featureProfiles' | 'featureEvidence' | 'provenance' | 'designSources'
>;

function id(row: FeatureRow): string {
  return row[DEFAULT_FEATURE_COLUMNS.testPointId] ?? '';
}

/** 取功能点 ID 集合（换代判据的唯一输入）。 */
export function featureIdSet(table: FeatureRow[][] | undefined): Set<string> {
  return new Set((table ?? []).flat().map(id).filter(Boolean));
}

/** 判据：ID 集合是否真变了（换代）。空表不视为换代，避免「清空表」误伤。 */
export function isFeatureGenerationChanged(
  existingTable: FeatureRow[][] | undefined,
  incomingTable: FeatureRow[][] | undefined,
): boolean {
  const existing = featureIdSet(existingTable);
  const incoming = featureIdSet(incomingTable);
  if (incoming.size === 0) return false;
  if (existing.size !== incoming.size) return true;
  for (const featureId of incoming) {
    if (!existing.has(featureId)) return true;
  }
  return false;
}

function mergeFeatureRows(existing: FeatureRow[][], incoming: FeatureRow[][], retainExistingIds: Set<string>): FeatureRow[][] {
  const replacements = new Map(incoming.flat().filter((row) => id(row) && !retainExistingIds.has(id(row))).map((row) => [id(row), row]));
  const existingIds = new Set(existing.flat().map(id));
  const merged = existing.map((group) => group.map((row) => replacements.get(id(row)) ?? row));
  const additions = incoming.flat().filter((row) => !existingIds.has(id(row)));
  if (additions.length) merged.push(additions);
  return merged;
}

function mergeByFeatureId<T extends { featureId: string }>(existing: T[] | undefined, incoming: T[] | undefined, retainExistingIds: Set<string>): T[] | undefined {
  if (!existing?.length && !incoming?.length) return undefined;
  return [...new Map([...(existing ?? []), ...(incoming ?? []).filter((item) => !retainExistingIds.has(item.featureId))].map((item) => [item.featureId, item])).values()];
}

/**
 * 显式失败标注：生产侧「入口未定位」写的证据。
 * ⚠ `needsReview` 只是软标记（真机 33/85 条带它却仍产出用例）⇒ **不得**据此判坏；
 *   只有 entryLocated=false 或「既无内容又声明 needsReview」才是真失败标注。
 */
function isFailureMarker(evidence: FeatureEvidence | undefined): boolean {
  if (!evidence) return false;
  return evidence.entryLocated === false
    || (evidence.needsReview === true && !hasObservableContent(evidence));
}

function mergeFeatureEvidence(
  existing: Record<string, FeatureEvidence> | undefined,
  incoming: Record<string, FeatureEvidence> | undefined,
  /** 换代时为 true ⇒ 丢弃全部旧代证据；同代时为 false ⇒ 保留旧证据（incoming 同 ID 覆盖）。 */
  dropExisting: boolean,
): Record<string, FeatureEvidence> | undefined {
  const merged: Record<string, FeatureEvidence> = dropExisting ? {} : { ...(existing ?? {}) };
  for (const [featureId, evidence] of Object.entries(incoming ?? {})) {
    // ⭐ 2026-11-15 真机根因修复：**空壳 / 失败标注不得覆盖库里已采到的好证据**。
    //   屏④ 生成后不刷新内存 featureEvidence ⇒ 下一轮会带回上一代的失败标注；
    //   旧实现无条件让 incoming 覆盖 ⇒ 库里刚采到的真证据被抹掉 ⇒ 又得重采一轮。
    //   判据与 infra-store 落库写回策略同源（`hasObservableContent`，结构事实、零系统名）。
    //   ⚠ 若本轮确实采到了新内容，incoming 有内容 ⇒ 仍优先本轮（不产生陈旧用例）。
    const current = merged[featureId];
    const incomingIsBad = !hasObservableContent(evidence) || isFailureMarker(evidence);
    if (!dropExisting && incomingIsBad && hasObservableContent(current) && !isFailureMarker(current)) continue;
    merged[featureId] = evidence;
  }
  return Object.keys(merged).length > 0 ? merged : undefined;
}

/**
 * 合并功能点产物。
 *
 * @param existing 库中已有产物（上一代或同代）
 * @param incoming 本次输入（新的功能点表 + 派生元数据）
 */
export function mergeFeatureArtifact(
  existing: FeatureArtifactV2 | undefined,
  incoming: ArtifactInput,
): FeatureArtifactV2 {
  // 换代 ⇒ 旧代派生元数据整体失效（只留 incoming）。
  const changed = isFeatureGenerationChanged(existing?.table, incoming.table);

  const incomingPaths = incoming.featurePaths ?? {};
  // 同代：旧 path 保留（未被本轮覆盖的），本轮 incoming 同 ID 覆盖旧的。
  const featurePaths = changed
    ? { ...incomingPaths }
    : { ...(existing?.featurePaths ?? {}), ...incomingPaths };

  // 同代：档案按 featureId 合并，incoming 覆盖旧档案；未被本轮覆盖的旧档案保留。
  const featureProfiles = changed
    ? incoming.featureProfiles
    : mergeByFeatureId(existing?.featureProfiles, incoming.featureProfiles, new Set<string>());

  const featureEvidence = changed
    ? incoming.featureEvidence
    : mergeFeatureEvidence(existing?.featureEvidence, incoming.featureEvidence, false);

  return {
    version: 2,
    table: existing ? mergeFeatureRows(existing.table, incoming.table, new Set<string>()) : incoming.table,
    featurePaths,
    featureProfiles,
    featureEvidence,
    // provenance 的对齐在调用方完成（`alignProvenanceToTable`）。
    provenance: [...(existing?.provenance ?? []), ...(incoming.provenance ?? [])],
    designSources: [...new Set([...(existing?.designSources ?? []), ...(incoming.designSources ?? [])])],
  };
}

/** 仅用于类型收敛：FeatureProfile 引用，避免未使用导入告警。 */
export type { FeatureProfile };
