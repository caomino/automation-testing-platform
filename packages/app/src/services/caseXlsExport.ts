/**
 * @file caseXlsExport.ts
 * @description 用例导出 —— 对齐公司金标准 **.xls** 交付件（2026-11-10）
 *
 * 旧实现（screens/Case.tsx 的 handleExportCsv）的三个问题：
 *   ① **全局拍平**：多 sheet 混进同一个文件，丢失「每块」结构；
 *   ② **无 meta 头**：交付件少了「系统名称/测试人员/…」10 个标签；
 *   ③ **截图位只追加 1 次**到文件末尾，而金标准是**每块末尾各 2 行**。
 *
 * 本模块产出的结构（每个用例块 = 一个工作表）：
 *   meta 头（10 个标签 + 值） → 空行 → 八列表头 → 数据区 → 末尾 2 行截图位
 *
 * ⛔ 硬约束：
 *   · **不引入新依赖** —— 复用应用已有的 `xlsx`（SheetJS）写 `biff8`（真 .xls，Excel 可直接打开）；
 *   · **meta 头的值一律来自用户/项目配置**，缺什么留空（或用默认判定规则），**不写死任何具体值**；
 *   · `packages/contracts` 是 @frozen ⇒ 本模块只**读**契约类型，不改契约。
 */
import * as XLSX from 'xlsx';
import { CASE_COLUMN_WIDTHS, type CaseSheet } from '@test-platform/contracts';
import type { CaseGroupView, MetaHeader } from '../context';
import { tryParseBaseFromId } from './abbr';
import { resolveScreenshotRows } from './caseScreenshot';
import { DEFAULT_CONCLUSION_RULE } from './caseDelivery';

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

/** 步骤标签形态：`Step`/`步骤` + 数字（允许空格/下划线/连字符），用于归一为无空格的 `StepN`。 */
const STEP_LABEL_PATTERN = /^(?:step|步骤)[\s_-]*(\d+)$/i;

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
}

/**
 * 归一化步骤标签：统一为 **`Step` + 数字、无空格**（批1 已统一的后端形态）。
 *
 * 规则：
 *   - 空 ⇒ 用位置序号补 `Step{n}`；
 *   - 形如 `Step 1` / `Step_1` / `步骤1` ⇒ 归一为 `Step1`；
 *   - 其余（用户自定义文案）⇒ 原样保留，不臆造。
 *
 * @param raw 原始步骤文本
 * @param index 该步骤在用例内的序号（从 0 起）
 */
export function normalizeStepLabel(raw: string | undefined, index: number): string {
  const text = String(raw ?? '').trim();
  if (!text) return `Step${index + 1}`;
  const matched = STEP_LABEL_PATTERN.exec(text);
  if (matched) return `Step${matched[1]}`;
  return text;
}

/**
 * 把屏④视图（分组 + 步骤）整理成「每块一个 sheet」的导出结构。
 *
 * @param groups 屏④的用例分组（已含用户的最新编辑）
 * @param meta 用户/项目配置的 meta 头（屏幕展示的那一份 ⇒ 屏幕与导出天然一致）
 * @param workbook 后端已落库的工作簿（用于补每块自己的 meta 与 screenshotRef）
 */
export function buildExportSheets(
  groups: CaseGroupView[],
  meta: MetaHeader,
  workbook: CaseSheet[] = [],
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
      screenshotRef: source?.screenshotRef ?? moduleGroups.find((group) => group.screenshotRef)?.screenshotRef,
    };
  });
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
export function exportCaseXls(sheets: CaseExportSheet[], fileName?: string, now: number = Date.now()): string {
  const workbook = buildCaseWorkbook(sheets);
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
