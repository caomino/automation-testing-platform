/**
 * @file featureWriteBack.ts
 * @description 功能点表**写回策略**：源头治理（空壳功能点不写回）+ 增量保留（已有好功能点不得清空）。
 *
 * ## 为什么需要它（2026-11-13 真机取证，批次 batch_2310cfaa / OA）
 *
 * 实测：功能点表 138 行、`featureEvidence` 0 条；批次结果 needs_review 81 / generated 57；
 * 屏②「本批空壳功能点（页面描述存不下）(49)」。
 *
 * 根因：二次探索在**未登录 / 会话失效**时仍把**导航残渣**当成功能点写回 ⇒
 * 一批**空壳**功能点（fields / tables / actionEntries / coverageKeys 全空）落进功能点表，
 * 稀释覆盖率分母，把本该生成用例的功能点一起拖成 needs_review。
 *
 * 更严重的形态：一轮失败的探索把 OA 的功能点表从 **10（证据完整）**变成 **138（84 空壳）**，
 * 旧的 10 个 featureId 仍在里面（被淹没在空壳中）⇒ 语义是**污染式扩写**，不是覆盖。
 *
 * ## 落点
 *
 * 功能点表只有**一个**落库入口：`ProjectStore.saveFeatureArtifact`（infra-store）。
 * 前端 `PUT /projects/:id/feature-artifact`（`app/src/context.tsx` → `dataApi.saveFeatureArtifact`
 * → `orchestrator/server.ts`）与编排器二次探索写回（`orchestrator/src/index.ts` case 分支）
 * **都经过它** ⇒ 策略只需实现一次，两条写回路径同时受管。
 *
 * ## 判据（零系统指纹，符合 HARD RULE #0）
 *
 * 只用**结构事实**，绝不看功能点名称 / 类名 / 中文文案：
 * - **可观测内容**：证据里有字段 / 表格 / 动作入口 / 页面状态 / 结构化设计；
 * - **入口定位成功**：证据里的 `pageUrl` 是**可导航地址**（绝对 http(s) / 站内相对路径 / SPA hash 路由）。
 *
 * 规则：
 * | 情形 | 判定 | 结果 |
 * |---|---|---|
 * | 有证据条目，但既无可观测内容、也不可进入 | **空壳功能点** | **不写回功能点表** |
 * | 本轮或库里任一侧有可观测内容 / 入口已定位 | 真实功能点 | 写回 |
 * | 没有任何证据条目 | 尚未评估（首次探索新发现） | 写回 |
 *
 * ## 增量保留
 *
 * - 库里已有、本次**没重新采到**的好功能点（证据有可观测内容）必须留下，不得被清空；
 * - 本次**明确提到过**的功能点（哪怕本轮把它删了）以本次为准 —— 否则用户在屏②手工删掉的行会「复活」。
 *
 * ## 证据合并：**有内容的证据优先**
 *
 * - 本轮采到的**好证据**覆盖库里的旧证据（否则「本轮采到了新内容」会被当成「没采到」，生成陈旧用例 ⇒ 串味）；
 * - 本轮采到的**空壳**不覆盖库里的**好证据**（否则一轮失败的探索会把上一轮采到的真证据抹掉 ⇒ 清空）。
 *
 * ## 空壳标记留存
 *
 * 被剔除的空壳行，其**证据条目仍留在 artifact 里**作为「已知空壳」标记：
 * 否则下一轮前端再次写回同一张表时（该轮没有证据），这行既无证据也无行 ⇒ 会被当成「尚未评估」重新写回 ⇒ 空壳复活。
 */
import type { FeatureArtifactV2, FeatureEvidence, FeatureProfile, FeatureProvenance, FeatureRow } from '@test-platform/contracts';
import { DEFAULT_FEATURE_COLUMNS } from '@test-platform/contracts';

/** 功能点标识列（九列表第 9 列）——行身份的唯一依据。 */
const TEST_POINT_ID = DEFAULT_FEATURE_COLUMNS.testPointId;

/** 取一行的功能点标识（空串表示该行没有身份）。 */
export function featureRowId(row: FeatureRow | undefined): string {
  return (row?.[TEST_POINT_ID] ?? '').trim();
}

/**
 * 结构事实①：**有可观测内容**。
 *
 * 证据里只要有字段 / 表格 / 动作入口 / 页面状态 / 结构化设计中的任意一项，
 * 说明这个功能点确实被观察到了内容（哪怕只是一次页面状态跃迁）。
 */
export function hasObservableContent(evidence: FeatureEvidence | undefined): boolean {
  if (!evidence) return false;
  return (evidence.fields?.length ?? 0) > 0
    || (evidence.tables?.length ?? 0) > 0
    || (evidence.actionEntries?.length ?? 0) > 0
    || (evidence.states?.length ?? 0) > 0
    || !!evidence.structuredDesign;
}

/**
 * 结构事实②：**入口定位成功**。
 *
 * 证据里已经落到某个**可导航页面**（`pageUrl` 是可导航地址）⇒ 这个功能点确实进入过，
 * 不能当成「导航残渣」丢掉。
 *
 * ⚠ 判「可导航」而不是「有 pageUrl 字样」：实测库里 8 条空壳证据带着
 *   `pageUrl = "logout"` / `"javascript:void(0)"` —— 那是**动作自身的伪地址**，
 *   根本不是页面（证据自己的 reviewReason 也写着「功能点 URL 无法解析为可导航地址」）。
 *   若只看「pageUrl 非空」，这批导航残渣就会被当成「入口已定位」而写回功能点表 ⇒ 治理失效。
 *
 * ⚠ 不看 `pageEntry`：实测 23 条空壳证据的 `pageEntry` 是**真实页面地址**
 *   （探索失败时平台把系统入口 URL 写进 pageEntry），它表示「尝试去哪」，
 *   不表示「成功进了哪个页面」⇒ 用它当判据会把失败样本判成真功能点。
 *
 * 可导航口径与平台既有约定一致（`stage-feature/src/featureTable.ts` 的 `resolvePageUrl`、
 * `orchestrator/src/index.ts` 的 `hasUsablePaths`）：绝对 http(s) 地址或站内相对路径（`/` 开头）。
 */
export function hasLocatedEntry(evidence: FeatureEvidence | undefined): boolean {
  return isNavigableAddress(evidence?.pageUrl);
}

/**
 * 地址是否**可导航**（平台既有口径）：绝对 http(s)、站内相对路径或 SPA hash 路由。
 *
 * 显式排除动作自身的伪地址（`javascript:` / `mailto:` / `tel:` / `data:` / `about:`）
 * —— 它们不是页面。hash 路由（`#/system/user`）是单页应用的真实页面地址，
 * 与平台 `stage-feature/src/featureTable.ts` 的 `resolvePageUrl` 口径一致（保留 hash 形式）。
 */
function isNavigableAddress(url: string | undefined): boolean {
  const value = (url ?? '').trim();
  if (!value) return false;
  if (/^(javascript|mailto|tel|data|about):/i.test(value)) return false;
  if (value.startsWith('#')) return value.length > 1;
  if (value.startsWith('click:')) return true;
  return /^https?:\/\//i.test(value) || value.startsWith('/');
}

/**
 * **空壳功能点**判定：有证据条目，但既无可观测内容、也不可进入。
 *
 * ⚠ 只有「存在证据条目」时才可能是空壳 —— 没有任何证据的功能点属于「尚未评估」，
 * 必须照常写回（首次探索新增功能点）。
 */
export function isShellFeaturePoint(evidence: FeatureEvidence | undefined): boolean {
  if (!evidence) return false;
  return !hasObservableContent(evidence) && !hasLocatedEntry(evidence);
}

export interface FeatureWriteBackPlan {
  /** 应当落库的功能点 artifact。 */
  artifact: FeatureArtifactV2;
  /** 因证据为空壳而**未写回**的功能点 ID。 */
  droppedShellIds: string[];
  /** 增量保留（库里已有、本次没重新采到）的好功能点 ID。 */
  retainedIds: string[];
}

/**
 * 计算一次功能点写回的落库内容。
 *
 * @param existing 库里当前的功能点 artifact（没有则传 null/undefined）。
 * @param incoming 本次要写回的 artifact（权威输入）。
 */
export function planFeatureWriteBack(
  existing: FeatureArtifactV2 | null | undefined,
  incoming: FeatureArtifactV2,
): FeatureWriteBackPlan {
  const incomingRows = incoming.table.flat();
  const existingRows = (existing?.table ?? []).flat();

  const incomingIds = new Set(incomingRows.map(featureRowId).filter(Boolean));
  const existingIds = new Set(existingRows.map(featureRowId).filter(Boolean));

  // ⭐ 2026-11-15 真机事故修复：**空壳写回不得清空当前代产物**。
  //   实测：R27 之后 feature_tables 当前行一度被写成 477 字节空壳（table 只剩 1 行、
  //   featureEvidence / featurePaths 全为 0）⇒ 写用例阶段再从库读就是「一条证据都没有」。
  //   触发形态是前端在空/未加载状态下把一张表头回写，旧策略把它当成权威输入整代替换。
  //   判据只看结构（无系统名、无中文清单、无绝对行数阈值）：
  //     本轮 ID 与当前代**零交集**（含全空 / 只有表头）且**不带任何派生元数据**，
  //     而库里确实存在一代有效功能点 ⇒ 拒绝这次写回，原样保留现有产物（不删用户数据）。
  //   ⚠ 真实换代一定带 featureProfiles / featurePaths（新功能点由探索产出），
  //     所以「换代」不会被拦；首次落库也不会被拦。
  const incomingHasDerivedMeta = Object.keys(incoming.featureEvidence ?? {}).length > 0
    || Object.keys(incoming.featurePaths ?? {}).length > 0
    || (incoming.featureProfiles ?? []).length > 0
    || (incoming.provenance ?? []).length > 0;
  const sharesCurrentGeneration = [...incomingIds].some((id) => existingIds.has(id));
  if (existing && existingIds.size > 0 && !sharesCurrentGeneration && !incomingHasDerivedMeta) {
    return { artifact: existing, droppedShellIds: [], retainedIds: [] };
  }
  // 同代判定：两代都有 ID 且有交集 ⇒ 同一代（换代时旧代行不保留，交给 infra-store 的换代失效逻辑）。
  const sameGeneration = existingIds.size > 0
    && incomingIds.size > 0
    && [...incomingIds].some((id) => existingIds.has(id));

  // ── 证据合并：**有内容的证据优先**（见文件头「证据合并」小节） ──
  //   incoming 有内容 ⇒ incoming 赢（本轮采到新内容 ⇒ 不得生成陈旧用例）；
  //   incoming 是空壳、库里有内容 ⇒ 保留库里的（空壳只说明「本轮没观察到」，
  //     不说明「这个功能点不存在」⇒ 不得清空已采到的好证据）；
  //   两边都没内容 ⇒ incoming 赢（保留本轮的失败结论）。
  const incomingEvidence = incoming.featureEvidence ?? {};
  const existingEvidence = existing?.featureEvidence ?? {};
  const mergedEvidence: Record<string, FeatureEvidence> = { ...existingEvidence };
  for (const [id, evidence] of Object.entries(incomingEvidence)) {
    const exc = existingEvidence[id];
    if (hasObservableContent(evidence) || !hasObservableContent(exc)) mergedEvidence[id] = evidence;
  }

  // ── 用户明确确认过的行是权威输入（2026-11-14 真机事故修复） ──
  //   屏③「✓ 整体确认」经 `PUT /feature-artifact` 走到这里，provenance 里每行
  //   `confirmed: true` 是**用户逐行确认过的表**。若仍按下面的空壳治理剔行，
  //   实测会把 ruoyi 25 行删成 4 行、OA 85 行删成 0 行，随后「全部生成」只产出残缺用例。
  //   ⛔ 精确到行：只有 provenance 明确 confirmed 的行豁免，其余（二次探索写回）
  //   仍完整走空壳治理，不放松源头治理策略。
  const incomingIdByIndex = incomingRows.map(featureRowId);
  const confirmedIds = new Set<string>();
  for (const item of incoming.provenance ?? []) {
    if (item.confirmed !== true) continue;
    const id = incomingIdByIndex[item.featureRowIndex];
    if (id) confirmedIds.add(id);
  }

  // ── 行是否写回：先看用户确认，再看有效证据（合并后的证据） ──
  //   用户已确认 ⇒ 一律写回；
  //   有内容 / 已定位入口 ⇒ 真实功能点 ⇒ 写回；
  //   有证据条目但空 ⇒ 空壳 ⇒ 不写回；
  //   完全没有证据条目 ⇒ 尚未评估（首次探索新发现）⇒ 写回。
  const isWriteBackable = (id: string): boolean => {
    if (confirmedIds.has(id)) return true;                        // 用户确认 ⇒ 权威输入
    const evidence = mergedEvidence[id];
    if (!evidence) return true;                                   // 尚未评估 ⇒ 写回
    return !isShellFeaturePoint(evidence);                         // 空壳 ⇒ 不写回；真实 ⇒ 写回
  };

  // keptIncomingIndices 记 incomingRows（扁平序）里的下标，用来还原分组结构。
  const keptIncomingIndices = new Set<number>();
  const droppedShellIds: string[] = [];
  incomingRows.forEach((row, index) => {
    const id = featureRowId(row);
    if (id && !isWriteBackable(id)) {
      droppedShellIds.push(id);
      return;
    }
    keptIncomingIndices.add(index);
  });

  // ── 增量保留：库里已有、本次没重新采到的好功能点 ──
  const incomingProfileIds = new Set((incoming.featureProfiles ?? []).map((p) => p.featureId));
  const incomingPathIds = new Set(Object.keys(incoming.featurePaths ?? {}));
  const mentionedInIncoming = (id: string): boolean =>
    Object.prototype.hasOwnProperty.call(incomingEvidence, id)
    || incomingProfileIds.has(id)
    || incomingPathIds.has(id);

  const retainedIds = new Set<string>();
  if (sameGeneration) {
    for (const row of existingRows) {
      const id = featureRowId(row);
      if (!id || incomingIds.has(id)) continue;
      if (!hasObservableContent(existingEvidence[id])) continue; // 只保留「好」功能点
      if (mentionedInIncoming(id)) continue;                    // 本次明确提到过 ⇒ 以本次为准
      retainedIds.add(id);
    }
  }

  // ── 组装落库的表（保留分组结构） ──
  const plannedGroups: FeatureRow[][] = [];
  const plannedIndexById = new Map<string, number>();
  const pushRows = (rows: FeatureRow[]): void => {
    if (!rows.length) return;
    const group: FeatureRow[] = [];
    for (const row of rows) {
      const id = featureRowId(row);
      if (id) plannedIndexById.set(id, plannedIndexById.size);
      group.push(row);
    }
    plannedGroups.push(group);
  };
  let cursor = 0;
  for (const group of incoming.table) {
    const kept: FeatureRow[] = [];
    for (const row of group) {
      const index = cursor++;
      if (!keptIncomingIndices.has(index)) continue; // 空壳行已剔除
      kept.push(row);
    }
    pushRows(kept);
  }
  // 保留行按库里原有的分组结构追加。
  cursor = 0;
  for (const group of existing?.table ?? []) {
    const kept: FeatureRow[] = [];
    for (const row of group) {
      const id = featureRowId(row);
      cursor++;
      if (!id || !retainedIds.has(id)) continue;
      kept.push(row);
    }
    pushRows(kept);
  }

  const persistedIds = new Set(plannedIndexById.keys());

  // ── 入口 / 档案：按落库行对齐（本次优先，库里补齐） ──
  const mergedPaths: Record<string, string> = {};
  for (const [id, url] of Object.entries(existing?.featurePaths ?? {})) {
    if (persistedIds.has(id)) mergedPaths[id] = url;
  }
  for (const [id, url] of Object.entries(incoming.featurePaths ?? {})) {
    if (persistedIds.has(id)) mergedPaths[id] = url;
  }
  const profileById = new Map<string, FeatureProfile>();
  for (const profile of existing?.featureProfiles ?? []) {
    if (persistedIds.has(profile.featureId)) profileById.set(profile.featureId, profile);
  }
  for (const profile of incoming.featureProfiles ?? []) {
    if (persistedIds.has(profile.featureId)) profileById.set(profile.featureId, profile);
  }
  const mergedProfiles: FeatureProfile[] = [];
  for (const id of persistedIds) {
    const profile = profileById.get(id);
    if (profile) mergedProfiles.push(profile);
  }

  // ── 证据落库范围 ──
  //   落库行 ⇒ 保留其有效证据；
  //   本轮被剔除的空壳行 ⇒ **保留证据条目**作为「已知空壳」标记（空壳不复活）；
  //   增量保留的行 ⇒ 保留其证据；
  //   其余历史孤儿证据（本轮既没提到、也没落库的行）⇒ 清理（污染式扩写的残留）。
  const persistedEvidence: Record<string, FeatureEvidence> = {};
  for (const id of persistedIds) {
    const evidence = mergedEvidence[id];
    if (evidence) persistedEvidence[id] = evidence;
  }
  for (const id of droppedShellIds) {
    const evidence = mergedEvidence[id];
    if (evidence) persistedEvidence[id] = evidence;
  }
  for (const id of retainedIds) {
    const evidence = mergedEvidence[id];
    if (evidence) persistedEvidence[id] = evidence;
  }

  // ── 溯源：行号重映射（丢弃被剔除行的溯源；保留行的溯源按新行序对齐） ──
  const existingIdByIndex = existingRows.map(featureRowId);
  const mergedProvenance: FeatureProvenance[] = [];
  for (const item of incoming.provenance ?? []) {
    const id = incomingIdByIndex[item.featureRowIndex];
    if (!id) continue;
    const newIndex = plannedIndexById.get(id);
    if (newIndex === undefined) continue; // 该行已被剔除（空壳）
    mergedProvenance.push({ ...item, featureRowIndex: newIndex });
  }
  for (const item of existing?.provenance ?? []) {
    const id = existingIdByIndex[item.featureRowIndex];
    if (!id || !retainedIds.has(id)) continue;
    const newIndex = plannedIndexById.get(id);
    if (newIndex === undefined) continue;
    mergedProvenance.push({ ...item, featureRowIndex: newIndex });
  }

  // ── 组装落库 artifact（保持入参字段形态，避免凭空多出空集合） ──
  const artifact: FeatureArtifactV2 = { ...incoming, table: plannedGroups };
  if (incoming.featureEvidence || Object.keys(persistedEvidence).length > 0) {
    artifact.featureEvidence = persistedEvidence;
  }
  if (incoming.featurePaths || Object.keys(mergedPaths).length > 0) {
    artifact.featurePaths = mergedPaths;
  }
  if (incoming.featureProfiles || mergedProfiles.length > 0) {
    artifact.featureProfiles = mergedProfiles;
  }
  if (incoming.provenance || mergedProvenance.length > 0) {
    artifact.provenance = mergedProvenance;
  }
  const designSources = incoming.designSources ?? existing?.designSources;
  if (designSources) artifact.designSources = designSources;

  return { artifact, droppedShellIds, retainedIds: [...retainedIds] };
}
