/**
 * @file merge.ts
 * @description 产物合并策略（spec §12）：all 整体替换 / selected_modules 追加缺失 / regenerate_selected 定点替换。
 *              合并后再由强校验把关。普通选中生成遇到已存在 testPointId 必须跳过（由快照器处理）。
 */
import { CASE_COLUMN_WIDTHS, type CaseBlock, type CaseBlockGroup, type CaseRow, type CaseSheet, type MetaHeader } from '@test-platform/contracts';
import { baseOfTestPointId } from './featureScope';

export function extractCaseRows(workbook: CaseSheet[] | undefined): CaseRow[] {
  return (workbook ?? []).flatMap((s) => s.rows);
}

/** 人工劳动成果：任何合并/替换策略下都不得丢失（与 index.ts 的 isManualRow 同口径）。 */
const isManualRow = (row: CaseRow): boolean => row.manualEdited === true || row.origin === 'user_edited';

/**
 * 全量替换时保留人工编辑行。
 *
 * ⚠ 2026-11-16 真机事故：全量 142 点批次 78 个功能点已成功产出用例，
 *   但部分失败触发「保留历史产物」分支 ⇒ 本批成果整批不可见。
 *   修正回退语义后，全量替换会真正落地，此时若不保留人工行，
 *   用户手工编辑过的用例就会被静默覆盖 ⇒ 必须在这里兜住。
 *
 * 同 caseNo 时**人工行胜出**（剔除本批对应系统行），避免用例编号重复（T5 强校验）。
 */
function preserveManualRowsInAllScope(workbook: CaseSheet[], current: CaseSheet[]): CaseSheet[] {
  const manualSheets = structuredClone(current)
    .map((sheet) => ({ ...sheet, rows: sheet.rows.filter(isManualRow) }))
    .filter((sheet) => sheet.rows.length > 0);
  if (manualSheets.length === 0) return workbook;

  const manualCaseNos = new Set(manualSheets.flatMap((sheet) => sheet.rows.map((row) => row.caseNo)));
  const cleaned = workbook.map((sheet) => ({
    ...sheet,
    rows: sheet.rows.filter((row) => !manualCaseNos.has(row.caseNo)),
  }));
  for (const manual of manualSheets) {
    const index = cleaned.findIndex((sheet) => sheet.sheetName === manual.sheetName);
    if (index === -1) {
      cleaned.push(manual);
      continue;
    }
    const target = cleaned[index];
    if (target) cleaned[index] = { ...target, rows: [...target.rows, ...manual.rows] };
  }
  return cleaned.filter((sheet) => sheet.rows.length > 0);
}

export interface MergeOptions {
  current: CaseSheet[];
  batchGenerated: CaseRow[];
  scope: 'all' | 'selected_modules';
  regenerateSelected: boolean;
  /** featureId -> 子系统（sheet 键），用于分组 */
  featureIdModuleMap: Record<string, string>;
  meta: MetaHeader;
  colWidths?: number[];
  /** 当前已确认功能点 ID；历史 workbook 中不属于此快照的行不得继续流入产物。 */
  allowedFeatureIds?: Set<string>;
  /** 功能点表第 4 列「系统名称」：全局 metaConfig 为空时按块回填（T3）。 */
  systemNameFallback?: string;
}

/**
 * 将 CaseRow 列表按 featureIdModuleMap 分组为 CaseSheet（保持出现顺序，sheet 按首次出现排序）。
 *
 * 每块（= 一个页面）的 meta 头按金标准补齐两项（用户 2026-10-26 拍板 Q4）：
 *   - `testPoint`：块名 = 页面身份（功能点 → 子模块 → 主模块 → 系统名称 逐级回退）；
 *   - `testPointId`：**3 段 base**（如 `QYYX_PZ_JCX`，不含 `_NN`）——
 *     金标准 meta 头「测试点标识」存 3 段 base，用例编号才是 `{base}_{NN}`。
 *     从本块首个功能点的测试点标识列反解 base（去掉末尾 `_NN`）。
 *
 * 兼容性：用户手工编辑过的 meta 优先（`meta.testPointId` / `meta.testPoint` 非空则不覆盖），
 * 避免覆盖人工填写的人员/时间/规则等字段。
 */
/**
 * 金标准每块末尾的「软件截图」占位行（对齐公司金标准 `区域影像测试用例.xls` 实解析）。
 *
 * ⭐ 2026-11-14 校准：原件 58 块中 **57 块只有 1 行**「软件截图」，仅 Sheet1 首块 2 行。
 *   ⇒ 新产物统一写 1 行；旧库已存在的 2 行由前端 `resolveScreenshotRows` 原样保留
 *     （不截断、不补齐），因此换代不需要迁移数据。
 *
 *   正解：复用 `CaseSheet.screenshotRef`（contracts 已预留的**可选**字段，@frozen 契约不动），
 *   在分块时写入占位文案。
 */
export const SCREENSHOT_PLACEHOLDER = '软件截图';

export function groupIntoWorkbook(
  rows: CaseRow[],
  featureIdModuleMap: Record<string, string>,
  meta: MetaHeader,
  colWidths?: number[],
  options?: { systemNameFallback?: string },
): CaseSheet[] {
  const order: string[] = [];
  const buckets = new Map<string, CaseRow[]>();
  for (const row of rows) {
    const key = featureIdModuleMap[row.featureId] ?? 'DEFAULT';
    if (!buckets.has(key)) {
      buckets.set(key, []);
      order.push(key);
    }
    buckets.get(key)!.push(row);
  }
  const baseOf = (sheetName: string): string => {
    const firstId = buckets.get(sheetName)?.[0]?.featureId ?? '';
    return firstId ? baseOfTestPointId(firstId) : '';
  };
  const bases = order.map(baseOf);
  /**
   * ⭐ 2026-11-17（T1 / T3）：`meta` 是**全局一份**的 metaConfig，真机 R33 实测
   * 27 个 sheet 因此逐字都是 `{testPointId:'OA_LXR_X', testPoint:'联系人'}`。
   * 判据只用结构事实：多块且各块 3 段 base 不全相同 ⇒ 这一个全局值**不可能**
   * 对每个块都正确 ⇒ 按块重算。单块或所有块同 base 时保持「尊重人工填写」原语义。
   */
  const metaIsGlobalResidue = order.length > 1 && new Set(bases).size > 1;
  return order.map((sheetName) => {
    const bucket = buckets.get(sheetName)!;
    const blockMeta = { ...meta };
    // 系统名称：功能点表第 4 列（数据，零系统名硬编码）兜底，修交付件「系统名称」空白。
    if (!blockMeta.systemName.trim() && options?.systemNameFallback) {
      blockMeta.systemName = options.systemNameFallback;
    }
    // meta 头「测试点」= 块名（页面身份）；空值或全局残留时按块覆盖。
    if (!blockMeta.testPoint.trim() || metaIsGlobalResidue) {
      blockMeta.testPoint = sheetName === 'DEFAULT' ? '' : sheetName;
    }
    // meta 头「测试点标识」= 3 段 base（去掉 `_NN` 后缀）；空值或全局残留时按块覆盖。
    if (!blockMeta.testPointId.trim() || metaIsGlobalResidue) {
      const base = baseOf(sheetName);
      if (base) blockMeta.testPointId = base;
    }
    // ⭐ T1：块级结构真正落库（契约 CaseSheet.blocks 早已存在，之前从未写入）。
    //   一块 = 一个页面；块内 groups = 该页面下各功能点（各一条用例）及其 Step 行。
    const groups: CaseBlockGroup[] = [];
    for (const row of bucket) {
      let group = groups.find((item) => item.caseNo === row.caseNo);
      if (!group) {
        group = { caseNo: row.caseNo, content: row.content, rows: [] };
        groups.push(group);
      }
      group.rows.push(row);
    }
    const block: CaseBlock = {
      blockKey: sheetName === 'DEFAULT' ? '' : sheetName,
      meta: blockMeta,
      groups,
      screenshotRows: [SCREENSHOT_PLACEHOLDER],
    };
    return {
      sheetName,
      meta: blockMeta,
      rows: bucket,
      colWidths: colWidths ?? CASE_COLUMN_WIDTHS,
      // 金标准：每块末尾留「软件截图」占位行；已有值时不覆盖（尊重人工填写）。
      screenshotRef: SCREENSHOT_PLACEHOLDER,
      blocks: [block],
    };
  });
}

export function mergeCaseProducts(opts: MergeOptions): CaseSheet[] {
  const { current, batchGenerated, scope, regenerateSelected, featureIdModuleMap, meta, colWidths, allowedFeatureIds, systemNameFallback } = opts;
  const groupOptions = { systemNameFallback };
  const batchFeatureIds = new Set(batchGenerated.map((r) => r.featureId));

  if (scope === 'all') {
    // 全量：整体替换当前完整产物，但人工编辑行必须留下（同编号人工行胜出）。
    return preserveManualRowsInAllScope(
      groupIntoWorkbook(batchGenerated, featureIdModuleMap, meta, colWidths, groupOptions),
      current,
    );
  }

  const selectedSheetNames = new Set(Object.values(featureIdModuleMap));
  const isCanonicalRow = (row: CaseRow, sheetName: string): boolean => {
    if (allowedFeatureIds && !allowedFeatureIds.has(row.featureId) && selectedSheetNames.has(sheetName)
      && row.manualEdited !== true && row.origin !== 'user_edited') return false;
    if (row.caseNo !== row.featureId) return false;
    if (/_(?:N[1-5]|A\d{2})$/.test(row.caseNo)) return false;
    return true;
  };
  const merged = structuredClone(current).map((sheet) => ({
    ...sheet,
    rows: sheet.rows.filter((row) => isCanonicalRow(row, sheet.sheetName)),
  })).filter((sheet) => sheet.rows.length > 0);
  if (regenerateSelected) {
    for (const sheet of merged) {
      sheet.rows = sheet.rows.filter((row) => !batchFeatureIds.has(row.featureId));
    }
  }

  for (const generatedSheet of groupIntoWorkbook(batchGenerated, featureIdModuleMap, meta, colWidths, groupOptions)) {
    const existingIndex = merged.findIndex((sheet) => sheet.sheetName === generatedSheet.sheetName);
    if (existingIndex === -1) {
      merged.push(generatedSheet);
      continue;
    }
    const existing = merged[existingIndex];
    if (existing) {
      merged[existingIndex] = { ...existing, rows: [...existing.rows, ...generatedSheet.rows] };
    }
  }
  return merged;
}
