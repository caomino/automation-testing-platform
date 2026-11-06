/**
 * @file merge.ts
 * @description 产物合并策略（spec §12）：all 整体替换 / selected_modules 追加缺失 / regenerate_selected 定点替换。
 *              合并后再由强校验把关。普通选中生成遇到已存在 testPointId 必须跳过（由快照器处理）。
 */
import { CASE_COLUMN_WIDTHS, type CaseRow, type CaseSheet, type MetaHeader } from '@test-platform/contracts';
import { baseOfTestPointId } from './featureScope';

export function extractCaseRows(workbook: CaseSheet[] | undefined): CaseRow[] {
  return (workbook ?? []).flatMap((s) => s.rows);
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
 * ⛔ 2026-11-06 真机取证：实测金标准 Sheet1 的每个用例块末尾都有两行：
 *     软件截图
 *     [请在此处粘贴截图]
 *   当前实现**完全没有** ⇒ 导出的用例表缺截图位，测试人员无处贴图。
 *
 *   正解：复用 `CaseSheet.screenshotRef`（contracts 已预留的**可选**字段，@frozen 契约不动），
 *   在分块时写入占位文案；已有值（人工填了截图引用）时不覆盖。
 */
export const SCREENSHOT_PLACEHOLDER = '软件截图\n[请在此处粘贴截图]';

export function groupIntoWorkbook(
  rows: CaseRow[],
  featureIdModuleMap: Record<string, string>,
  meta: MetaHeader,
  colWidths?: number[],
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
  return order.map((sheetName) => {
    const bucket = buckets.get(sheetName)!;
    const blockMeta = { ...meta };
    // meta 头「测试点」= 块名（页面身份）；已有值时不覆盖（尊重人工填写）。
    if (!blockMeta.testPoint.trim()) blockMeta.testPoint = sheetName === 'DEFAULT' ? '' : sheetName;
    // meta 头「测试点标识」= 3 段 base（去掉 `_NN` 后缀）；已有值时不覆盖。
    if (!blockMeta.testPointId.trim()) {
      const firstId = bucket[0]?.featureId ?? '';
      const base = firstId ? baseOfTestPointId(firstId) : '';
      if (base) blockMeta.testPointId = base;
    }
    return {
      sheetName,
      meta: blockMeta,
      rows: bucket,
      colWidths: colWidths ?? CASE_COLUMN_WIDTHS,
      // 金标准：每块末尾留「软件截图」占位行；已有值时不覆盖（尊重人工填写）。
      screenshotRef: SCREENSHOT_PLACEHOLDER,
    };
  });
}

export function mergeCaseProducts(opts: MergeOptions): CaseSheet[] {
  const { current, batchGenerated, scope, regenerateSelected, featureIdModuleMap, meta, colWidths, allowedFeatureIds } = opts;
  const batchFeatureIds = new Set(batchGenerated.map((r) => r.featureId));

  if (scope === 'all') {
    // 全量：整体替换当前完整产物
    return groupIntoWorkbook(batchGenerated, featureIdModuleMap, meta, colWidths);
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

  for (const generatedSheet of groupIntoWorkbook(batchGenerated, featureIdModuleMap, meta, colWidths)) {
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
