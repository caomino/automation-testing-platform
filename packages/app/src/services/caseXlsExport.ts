/**
 * @file caseXlsExport.ts
 * @description 用例导出 —— 对齐公司金标准 **.xls** 交付件（2026-11-10）
 *
 * 旧实现（screens/Case.tsx 的 handleExportCsv）的三个问题：
 *   ① **全局拍平**：多 sheet 混进同一个文件，丢失「每块」结构；
 *   ② **无 meta 头**：交付件少了「系统名称/测试人员/…」10 个标签；
 *   ③ **截图位只追加 1 次**到文件末尾，而金标准是**每块末尾各 2 行**。
 *
 * 本模块产出两套结构：
 *   - `buildGoldenCaseWorkbook`（屏④ 导出走这里）：金标准**四级结构**
 *     工作簿 → sheet（功能点表列 5 子模块）→ 页面块 × N → 用例组 × M；
 *     每块 9 行 meta + 八列表头 + 用例组 + 1 行截图位，块间不空行。
 *   - `buildCaseWorkbook`（兼容既有调用/测试）：每个用例块一个工作表、10 行竖排 meta。
 *
 * ⛔ 硬约束：
 *   · **不引入新依赖** —— 复用应用已有的 `xlsx`（SheetJS）写 `biff8`（真 .xls，Excel 可直接打开）；
 *   · **meta 头的值一律来自用户/项目配置**，缺什么留空（或用默认判定规则），**不写死任何具体值**；
 *   · `packages/contracts` 是 @frozen ⇒ 本模块只**读**契约类型，不改契约。
 */
import * as XLSX from 'xlsx';
import { CASE_COLUMN_WIDTHS, type CaseSheet } from '@test-platform/contracts';
import type { CaseGroupView, FeatureRowView, MetaHeader } from '../context';
import { tryParseBaseFromId } from './abbr';
import { resolveScreenshotRows } from './caseScreenshot';
import { DEFAULT_CONCLUSION_RULE } from './caseDelivery';
import { normalizeStepLabel } from './caseStepLabel';

// 屏④ 读取侧（pipeline.toCaseView）与导出侧共用同一归一真源，避免两屏口径分叉。
export { normalizeStepLabel } from './caseStepLabel';

/**
 * 金标准八列表头（逐字对齐，顺序固定）。
 *
 * ⚠ 这是**交付格式的列定义**（金标准模板固有），不是某个系统的界面文案。
 */
export const CASE_EXPORT_HEADERS: readonly string[] = [
  '用例编号',
  '测试内容',
  '步骤',
  '输入及操作说明',
  '预期结果',
  '初次测试结果',
  '回归测试结果',
  '测试结论',
];

/**
 * 金标准 meta 头的 10 个标签及其取值字段（标签与字段**结构化绑定**，避免顺序错位）。
 *
 * ⚠ 标签是交付格式固有；**值**一律来自用户/项目配置，绝不写死。
 */
export const META_HEADER_FIELDS: ReadonlyArray<{ label: string; key: keyof MetaHeader }> = [
  { label: '系统名称', key: 'system' },
  { label: '测试点标识', key: 'testPointId' },
  { label: '测试点', key: 'testPoint' },
  { label: '测试人员', key: 'testers' },
  { label: '委托单位人员', key: 'clientStaff' },
  { label: '开发单位人员', key: 'developerStaff' },
  { label: '初次测试时间', key: 'firstTestDate' },
  { label: '回归测试时间', key: 'regressionDate' },
  { label: '测试结论判定规则', key: 'conclusionRule' },
  { label: '预置条件', key: 'precondition' },
];

/** meta 头的标签序列（便于测试与调用方直接引用）。 */
export const META_HEADER_LABELS: readonly string[] = META_HEADER_FIELDS.map((field) => field.label);

/** 交付态三列在交付件里的固定占位：单反斜杠（不得留空、不得填「通过」等结论词）。 */
export const DELIVERY_EXPORT_PLACEHOLDER = '\\';

/** 导出的单行（八列）。 */
export interface CaseExportRow {
  caseNo: string;
  content: string;
  operation: string;
  expected: string;
  step: string;
  firstResult: string;
  regressionResult: string;
  conclusion: string;
}

/** 导出的一个用例块（= 金标准里的一个 sheet）。 */
export interface CaseExportSheet {
  sheetName: string;
  meta: MetaHeader;
  rows: CaseExportRow[];
  screenshotRef?: string;
  /** 金标准截图占位行：新导出件 1 行；导入件可 2 行原样保留。 */
  screenshotRows?: string[];
  /** R0 备注行，仅工作表第一块可有。 */
  remarkRow?: string;
  /**
   * 工作表分组键 = 功能点表列 5「子模块」（空则逐级回退列 4/3）。
   * 由 `buildExportSheets` 从功能点行按 `testPointId` 结构回填，⛔ 不含任何系统名/文案清单。
   */
  sheetGroup?: string;
}

/**
 * 归一化步骤标签由 `caseStepLabel.ts` 提供（屏④ 读取侧与导出侧共用）。
 * 规则：`Step 1` / `Step_1` / `步骤1` ⇒ `Step1`；空 ⇒ 按位置补 `StepN`；
 * 用户自定义文案原样保留。此处仅 re-export，不再复制实现。
 */

/**
 * 把屏④视图（分组 + 步骤）整理成「每块一个 sheet」的导出结构。
 *
 * @param groups 屏④的用例分组（已含用户的最新编辑）
 * @param meta 用户/项目配置的 meta 头（屏幕展示的那一份 ⇒ 屏幕与导出天然一致）
 * @param workbook 后端已落库的工作簿（用于补每块自己的 meta 与 screenshotRef）
 * @param featureRows 当前代功能点表（用于按列 5/4/3 求工作表分组键）
 */
export function buildExportSheets(
  groups: CaseGroupView[],
  meta: MetaHeader,
  workbook: CaseSheet[] = [],
  featureRows: FeatureRowView[] = [],
): CaseExportSheet[] {
  const byModule = new Map<string, CaseGroupView[]>();
  for (const group of groups) {
    const key = group.moduleName ?? '';
    const bucket = byModule.get(key);
    if (bucket) bucket.push(group);
    else byModule.set(key, [group]);
  }

  return Array.from(byModule.entries()).map(([moduleName, moduleGroups]) => {
    const source = workbook.find((sheet) => (sheet.sheetName ?? '') === moduleName);
    const screenshotRef = source?.screenshotRef ?? moduleGroups.find((group) => group.screenshotRef)?.screenshotRef;
    const rows: CaseExportRow[] = [];
    for (const group of moduleGroups) {
      group.steps.forEach((step, index) => {
        rows.push({
          caseNo: group.caseNo,
          content: group.content,
          step: normalizeStepLabel(step.stepNumber, index),
          operation: step.operation,
          expected: step.expected,
          // 交付态三列：交付件里一律占位 `\`（测试人员手工填结论）
          firstResult: DELIVERY_EXPORT_PLACEHOLDER,
          regressionResult: DELIVERY_EXPORT_PLACEHOLDER,
          conclusion: DELIVERY_EXPORT_PLACEHOLDER,
        });
      });
    }
    return {
      sheetName: moduleName,
      meta: mergeExportMeta(meta, source?.meta, moduleGroups),
      rows,
      screenshotRef,
      screenshotRows: resolveScreenshotRows(screenshotRef),
      remarkRow: source?.remarkRow,
      sheetGroup: sheetGroupFromFeatureRows(moduleGroups, featureRows),
    };
  });
}

/**
 * 工作表分组键：按**功能点表的列位事实**取，⛔ 不写死任何系统名/类名/文案清单（HARD RULE #0）。
 *
 * ⭐ 2026-11-17：**主模块优先**（而非子模块），让同一业务域的多个页面块落到同一张表，
 *    对齐金标准「一张表多个用例块」形态（原件 Sheet1 15 块、妇幼 43 块）。
 * ⛔ 绝不回退到「系统名称」：真机上子模块为空的功能点会回退成表名 `oa`
 *    （系统名当表名，既无业务含义又与 HARD RULE #0 的字面精神相悖）。
 * 回退链：列 4「主模块」→ 列 5「子模块」→ 空（由 sheetGroupOf 回落到编号首段）。
 * 匹配用功能点表列 9「测试点标识」与用例分组的 `featureId` 逐字相等，不做前缀猜测。
 */
function sheetGroupFromFeatureRows(groups: CaseGroupView[], featureRows: FeatureRowView[]): string {
  if (featureRows.length === 0) return '';
  const ids = new Set<string>();
  for (const group of groups) {
    if (group.featureId) ids.add(group.featureId);
    for (const step of group.steps) if (step.featureId) ids.add(step.featureId);
  }
  const matched = featureRows.find((row) => ids.has(row.testPointId ?? ''));
  if (!matched) return '';
  return String(matched.mainModule || matched.subModule || '').trim();
}

/**
 * 合并 meta 头：**该块自己的** meta 优先，全局 meta 兜底。
 *
 * ⚠ 2026-11-13 真机事故：此前是**全局 meta 优先**（`pick(live, stored)` 里 live=全局那份），
 *   而全局那份来自 `toCaseView` 的**最后一次覆盖**（遍历 sheet 时被最后一块的 meta 顶掉）
 *   ⇒ 19 个 sheet 的「测试点标识/测试点」逐字相同（实测全是 `OA_WDBG_FKSQ` / "付款申请"），
 *   与各块自己的功能点完全不对应。
 *
 * ⭐ 现在改为**块级优先**（主规格 §5.3：meta 头是 Excel 内顶部可编辑行，**每个用例块自带**）：
 *   1. 「测试点标识」← 该块任一行的 `featureId` 去掉 `_\d+$`（3 段 base，如 `QYYX_PZ_JCX`）；
 *   2. 「测试点」← 该块的 `moduleName`（页面名，如"回款明细"）；
 *   3. 其余字段（人员/时间/规则/预置条件）仍取全局（那些本来就是全局配置）；
 *   4. 取不到 ⇒ 回落全局值（诚实兜底，不留空）。
 */
function mergeExportMeta(
  meta: MetaHeader,
  sheetMeta?: CaseSheet['meta'],
  groups?: CaseGroupView[],
): MetaHeader {
  const pick = (live: string, stored?: string): string => live || stored || '';
  // 块级「测试点标识」：3 段 base（去行级 _NN 后缀）
  const blockBase = groups
    ?.map((g) => tryParseBaseFromId(g.featureId ?? ''))
    .find((b): b is string => Boolean(b));
  // 块级「测试点」：页面名（用例块以页面划分）
  const blockPage = groups?.map((g) => (g.moduleName ?? '').trim()).find((n) => Boolean(n));
  return {
    system: pick(meta.system, sheetMeta?.systemName),
    testPointId: blockBase ?? pick(sheetMeta?.testPointId ?? '', meta.testPointId),
    testPoint: blockPage ?? pick(sheetMeta?.testPoint ?? '', meta.testPoint),
    testers: pick(meta.testers, sheetMeta?.testers),
    clientStaff: pick(meta.clientStaff, sheetMeta?.clientStaff),
    developerStaff: pick(meta.developerStaff, sheetMeta?.developerStaff),
    firstTestDate: pick(meta.firstTestDate, sheetMeta?.firstTestDate),
    regressionDate: pick(meta.regressionDate, sheetMeta?.regressionDate),
    conclusionRule: pick(meta.conclusionRule, sheetMeta?.conclusionRule) || DEFAULT_CONCLUSION_RULE,
    precondition: pick(meta.precondition, sheetMeta?.precondition),
  };
}

/** 工作表名合法化：去掉 xls 不允许的字符、限长 31，并保证唯一。 */
function uniqueSheetName(rawName: string, index: number, used: Set<string>): string {
  const cleaned = String(rawName ?? '')
    .replace(/[[\]:*?/\\]/g, '_')
    .trim()
    .slice(0, 31);
  let name = cleaned || `Sheet${index + 1}`;
  let suffix = 2;
  while (used.has(name)) {
    const tail = `_${suffix}`;
    name = `${(cleaned || `Sheet${index + 1}`).slice(0, 31 - tail.length)}${tail}`;
    suffix += 1;
  }
  used.add(name);
  return name;
}

/**
 * 生成导出用的工作簿（每个用例块一个工作表）。
 *
 * 每表结构：meta 头 10 行 → 空行 → 八列表头 → 数据区 → 末尾 2 行截图位。
 */
export function buildCaseWorkbook(sheets: CaseExportSheet[]): XLSX.WorkBook {
  const workbook = XLSX.utils.book_new();
  const usedNames = new Set<string>();

  sheets.forEach((sheet, index) => {
    const aoa: string[][] = [];
    for (const field of META_HEADER_FIELDS) {
      aoa.push([field.label, sheet.meta[field.key] ?? '']);
    }
    aoa.push([]);
    aoa.push([...CASE_EXPORT_HEADERS]);
    for (const row of sheet.rows) {
      aoa.push([
        row.caseNo,
        row.content,
        row.step,
        row.operation,
        row.expected,
        row.firstResult,
        row.regressionResult,
        row.conclusion,
      ]);
    }
    for (const line of resolveScreenshotRows(sheet.screenshotRef)) {
      aoa.push([line]);
    }

    const worksheet = XLSX.utils.aoa_to_sheet(aoa);
    worksheet['!cols'] = CASE_COLUMN_WIDTHS.map((width) => ({ wch: width }));
    XLSX.utils.book_append_sheet(workbook, worksheet, uniqueSheetName(sheet.sheetName, index, usedNames));
  });

  return workbook;
}

/** 默认导出文件名（时间戳，避免重名）。 */
export function defaultExportFileName(now: number = Date.now()): string {
  return `测试用例_${now}.xls`;
}

/**
 * 导出 .xls（BIFF8）并触发浏览器下载。
 *
 * @returns 实际使用的文件名（便于调用方提示与测试断言）
 */
/**
 * 工作表分组键：优先功能点表列 5→4→3 的结构值；查不到功能点行时回落编号首段。
 * 只用编号结构，不含任何系统名/文案清单（HARD RULE #0）。
 */
function sheetGroupOf(sheet: CaseExportSheet): string {
  if (sheet.sheetGroup?.trim()) return sheet.sheetGroup.trim();
  const first = sheet.rows.find((row) => row.caseNo)?.caseNo ?? '';
  return first.split('_')[0] || 'DEFAULT';
}

/** 金标准 9 行 meta 头，布局 B（「测试点标识」标签 c3 / 值 c4）；判定规则占 2 行。 */
/** 9 行 meta 头（布局 B）；导出件与剪贴板 HTML 共用，避免两处口径分叉。 */
export function goldenMetaRows(meta: MetaHeader): string[][] {
  const rules = String(meta.conclusionRule || DEFAULT_CONCLUSION_RULE).split('\n');
  return [
    ['系统名称', meta.system, '', '测试点标识', meta.testPointId],
    ['测试点', meta.testPoint],
    ['测试人员', meta.testers],
    ['委托单位人员', meta.clientStaff],
    ['开发单位人员', meta.developerStaff],
    ['初次测试时间', meta.firstTestDate, '', '回归测试时间', meta.regressionDate],
    ['测试结论判定规则', rules[0] ?? ''],
    ['', rules[1] ?? ''],
    ['预置条件', meta.precondition],
  ];
}

/**
 * 按金标准四级结构生成工作簿：一张工作表内连续放多个页面块，每块自带 9 行 meta。
 * 旧的 buildCaseWorkbook 保留（兼容既有调用与测试），屏④「导出」走这里。
 */
export function buildGoldenCaseWorkbook(sheets: CaseExportSheet[]): XLSX.WorkBook {
  const workbook = XLSX.utils.book_new();
  const grouped = new Map<string, CaseExportSheet[]>();
  for (const sheet of sheets) {
    const key = sheetGroupOf(sheet);
    const bucket = grouped.get(key);
    if (bucket) bucket.push(sheet);
    else grouped.set(key, [sheet]);
  }

  const usedNames = new Set<string>();
  let index = 0;
  for (const [groupKey, blocks] of grouped.entries()) {
    const aoa: string[][] = [];
    const merges: XLSX.Range[] = [];

    blocks.forEach((block, blockIndex) => {
      if (blockIndex === 0 && block.remarkRow) {
        const r = aoa.length;
        aoa.push([block.remarkRow]);
        merges.push({ s: { r, c: 0 }, e: { r, c: 7 } });
      }
      for (const row of goldenMetaRows(block.meta)) aoa.push(row);
      aoa.push([...CASE_EXPORT_HEADERS]);

      let i = 0;
      while (i < block.rows.length) {
        const caseNo = block.rows[i].caseNo;
        const start = aoa.length;
        let end = i;
        while (end + 1 < block.rows.length && block.rows[end + 1].caseNo === caseNo) end += 1;
        for (let j = i; j <= end; j += 1) {
          const row = block.rows[j];
          aoa.push([
            j === i ? row.caseNo : '',
            j === i ? row.content : '',
            row.step,
            row.operation,
            row.expected,
            row.firstResult,
            row.regressionResult,
            row.conclusion,
          ]);
        }
        if (end > i) {
          merges.push({ s: { r: start, c: 0 }, e: { r: start + (end - i), c: 0 } });
          merges.push({ s: { r: start, c: 1 }, e: { r: start + (end - i), c: 1 } });
        }
        i = end + 1;
      }

      const shotRows = block.screenshotRows?.length ? block.screenshotRows : ['软件截图'];
      for (const line of shotRows) {
        const r = aoa.length;
        aoa.push([line]);
        merges.push({ s: { r, c: 0 }, e: { r, c: 7 } });
      }
      // 块间不插空行
    });

    const worksheet = XLSX.utils.aoa_to_sheet(aoa);
    worksheet['!merges'] = merges;
    worksheet['!cols'] = CASE_COLUMN_WIDTHS.map((width) => ({ wch: width }));
    XLSX.utils.book_append_sheet(workbook, worksheet, uniqueSheetName(groupKey, index, usedNames));
    index += 1;
  }
  return workbook;
}

export function exportCaseXls(sheets: CaseExportSheet[], fileName?: string, now: number = Date.now()): string {
  const workbook = buildGoldenCaseWorkbook(sheets);
  const data = XLSX.write(workbook, { bookType: 'biff8', type: 'array' });
  const name = fileName ?? defaultExportFileName(now);
  const blob = new Blob([data], { type: 'application/vnd.ms-excel' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = name;
  anchor.click();
  URL.revokeObjectURL(url);
  return name;
}
