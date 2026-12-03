/**
 * @file caseXlsImport.ts
 * @description 屏④「导入 Excel」的解析真源：把金标准四级结构 .xls/.xlsx 读回 `CaseSheet[]`。
 *
 * AC-68 六项兼容：
 *   ① meta 布局 A / B（`测试点标识` 标签在第 2 或第 3 列都认）；
 *   ② sheet 首块前的 R0 备注行跳过；
 *   ③ 「测试结论判定规则」跨 2 行时合并；
 *   ④ 截图行 1 行 / 2 行且位置动态，原样保留（不强刷、不截断）；
 *   ⑤ 交付三列已填值原样保留，空值才补占位 `\`；
 *   ⑥ 重复「用例编号」不丢行（按块独立成组）。
 *
 * ⛔ 不写死系统名 / 文案清单：只按「列头 + 标签 + 结构位置」识别，
 *    标签集合是金标准模板固有的字段定义，不是某个系统的界面文案。
 */
import * as XLSX from 'xlsx';
import type { CaseBlock, CaseBlockGroup, CaseRow, CaseSheet, MetaHeader } from '@test-platform/contracts';

export const CASE_IMPORT_HEADERS: readonly string[] = [
  '用例编号', '测试内容', '步骤', '输入及操作说明', '预期结果',
  '初次测试结果', '回归测试结果', '测试结论',
];
const DELIVERY_PLACEHOLDER = '\\';
const SCREENSHOT_MARKERS: readonly string[] = ['软件截图', '[请在此处粘贴截图]'];
const META_LABELS: readonly string[] = [
  '系统名称', '测试点标识', '测试点', '测试人员', '委托单位人员', '开发单位人员',
  '初次测试时间', '回归测试时间', '测试结论判定规则', '预置条件',
];

export interface ImportFailure {
  sheetName: string;
  reason: string;
}
export interface ImportResult {
  sheets: CaseSheet[];
  failures: ImportFailure[];
}

const txt = (v: unknown): string => (v === undefined || v === null ? '' : String(v).trim());

function sheetRows(ws: XLSX.WorkSheet): string[][] {
  const rows = XLSX.utils.sheet_to_json<unknown[]>(ws, { header: 1, raw: false, defval: '' });
  return rows.map((r) => (Array.isArray(r) ? r : []).map(txt));
}

/** 元信息区（列头之前的若干行）→ 10 个字段；兼容双布局与跨行判定规则。 */
function parseMeta(rows: string[][]): MetaHeader {
  const found: Record<string, string> = {};
  let ruleContinuation = '';
  for (let r = 0; r < rows.length; r += 1) {
    const row = rows[r];
    let hasLabel = false;
    for (let c = 0; c < row.length; c += 1) {
      const label = row[c];
      if (!META_LABELS.includes(label)) continue;
      hasLabel = true;
      let value = '';
      for (let k = c + 1; k < row.length; k += 1) {
        const candidate = row[k];
        if (candidate && !META_LABELS.includes(candidate)) { value = candidate; break; }
      }
      found[label] = found[label] ? `${found[label]} ${value}`.trim() : value;
    }
    // 判定规则的第二行：无标签、有正文 ⇒ 接到规则末尾
    if (!hasLabel && ruleContinuation === '' && rows.length > 0) {
      const first = row[0] ?? '';
      const second = row[1] ?? '';
      if (!first && second) ruleContinuation = second;
    }
  }
  if (ruleContinuation) {
    found['测试结论判定规则'] = `${found['测试结论判定规则'] ?? ''} ${ruleContinuation}`.trim();
  }
  return {
    systemName: found['系统名称'] ?? '',
    testPointId: found['测试点标识'] ?? '',
    testPoint: found['测试点'] ?? '',
    testers: found['测试人员'] ?? '',
    clientStaff: found['委托单位人员'] ?? '',
    developerStaff: found['开发单位人员'] ?? '',
    firstTestDate: found['初次测试时间'] ?? '',
    regressionDate: found['回归测试时间'] ?? '',
    conclusionRule: found['测试结论判定规则'] ?? '',
    precondition: found['预置条件'] ?? '',
  };
}

function isHeaderRow(row: string[]): boolean {
  return CASE_IMPORT_HEADERS.every((h, i) => row[i] === h);
}

/** 合并单元格导致列 0/1 为空 ⇒ 向下填充，但不跨「用例编号」块边界。 */
function fillMerged(row: string[], carry: { caseNo: string; content: string }): void {
  if (row[0]) carry.caseNo = row[0];
  else if (!row[0] && carry.caseNo) row[0] = carry.caseNo;
  if (row[1]) carry.content = row[1];
  else if (!row[1] && carry.content) row[1] = carry.content;
}

function parseBlock(
  sheetName: string,
  metaRows: string[][],
  dataRows: string[][],
  remarkRow?: string,
): {
  block: CaseBlock | null;
  rows: CaseRow[];
  reason?: string;
} {
  if (!metaRows.some((r) => r.includes('系统名称'))) {
    return { block: null, rows: [], reason: '缺少 meta 头（未找到「系统名称」行）' };
  }
  const meta = parseMeta(metaRows);
  const screenshotRows: string[] = [];
  const raw: string[][] = [];
  for (const row of dataRows) {
    if (SCREENSHOT_MARKERS.includes(row[0] ?? '')) { screenshotRows.push(row[0]!); continue; }
    raw.push(row);
  }
  const carry = { caseNo: '', content: '' };
  const groups: CaseBlockGroup[] = [];
  const rows: CaseRow[] = [];
  for (const row of raw) {
    fillMerged(row, carry);
    const caseNo = row[0] ?? '';
    const content = row[1] ?? '';
    if (!caseNo) continue;
    let group = groups[groups.length - 1];
    // 重复编号重新出现 ⇒ 独立成组，不丢行（AC-68 ⑥）
    if (!group || group.caseNo !== caseNo) {
      group = { caseNo, content, rows: [] };
      groups.push(group);
    }
    const step = {
      caseNo, content,
      step: row[2] ?? '',
      operation: row[3] ?? '',
      expected: row[4] ?? '',
      firstResult: row[5] || DELIVERY_PLACEHOLDER,
      regressionResult: row[6] || DELIVERY_PLACEHOLDER,
      conclusion: row[7] || DELIVERY_PLACEHOLDER,
      featureId: caseNo,
      // ⭐ 2026-11-14 R11：冻结契约 `CaseRowSchema.targetTestPoint` 是**必填**字段。
      //   导入件只有可见八列 ⇒ 取「测试内容」列（其语义 = 功能点表「测试点」）。
      //   缺这一项时 `CaseSheetSchema.parse` 会在 rows / blocks.groups.rows 两处抛 Required。
      targetTestPoint: content,
      // 如实标注来源：这是用户导入的行，不是系统生成行。
      // ⛔ 不编造 scenarioId / coverageKeys / evidenceLevel —— 导入件没有探索证据，
      //   质量门应该如实报「缺证据」，而不是靠造字段把数字做绿。
      origin: 'imported',
      id: `import-${groups.length}-${group.rows.length}`,
    } satisfies CaseRow;
    group.rows.push(step);
    rows.push(step);
  }
  if (groups.length === 0) {
    return { block: null, rows: [], reason: '列头后没有任何用例数据行' };
  }
  return {
    block: {
      blockKey: meta.testPoint || sheetName,
      meta,
      groups,
      screenshotRows: screenshotRows.length > 0 ? screenshotRows : ['软件截图'],
      ...(remarkRow ? { remarkRow } : {}),
    },
    rows,
  };
}

/**
 * 解析整本工作簿。返回 `CaseSheet[]`（可直接 `saveCaseTable` 落库 + `toCaseView` 显示）。
 * 单个块不兼容时只记入 `failures`，不影响其他块（FR-19「明确列出失败的块与原因」）。
 */
export function parseCaseWorkbook(data: ArrayBuffer | Uint8Array): ImportResult {
  const book = XLSX.read(data, { type: 'array' });
  const sheets: CaseSheet[] = [];
  const failures: ImportFailure[] = [];
  for (const sheetName of book.SheetNames) {
    const rows = sheetRows(book.Sheets[sheetName]);
    const headerIdx: number[] = [];
    rows.forEach((r, i) => { if (isHeaderRow(r)) headerIdx.push(i); });
    if (headerIdx.length === 0) {
      failures.push({ sheetName, reason: '未找到八列表头（用例编号/测试内容/步骤/…）' });
      continue;
    }
    const blocks: CaseBlock[] = [];
    const allRows: CaseRow[] = [];
    // ⭐ 一个 sheet 内可连续多个块，块间不空行。每块的 meta 起点 = 该块列头前
    //    最近的「系统名称」行；用「下一个 meta 起点」截断本块数据区，
    //    否则下一块的 9 行 meta 会被当成上一块的用例数据（真机 round-trip 实测事故）。
    const metaStarts = headerIdx.map((h, b) => {
      const from = b === 0 ? 0 : headerIdx[b - 1] + 1;
      for (let r = from; r < h; r += 1) {
        if (rows[r].includes('系统名称')) return r;
      }
      return from;
    });
    const firstRemark = metaStarts[0] > 0
      ? rows.slice(0, metaStarts[0]).map((r) => r[0]).filter(Boolean).join(' ') || undefined
      : undefined;
    for (let b = 0; b < headerIdx.length; b += 1) {
      const h = headerIdx[b];
      const metaRows = rows.slice(metaStarts[b], h);
      const dataEnd = metaStarts[b + 1] ?? rows.length;
      const dataRows = rows.slice(h + 1, dataEnd);
      const parsed = parseBlock(sheetName, metaRows, dataRows, b === 0 ? firstRemark : undefined);
      if (parsed.block) {
        blocks.push(parsed.block);
        allRows.push(...parsed.rows);
      } else {
        failures.push({ sheetName, reason: `第 ${b + 1} 块：${parsed.reason}` });
      }
    }
    if (blocks.length === 0) continue;
    sheets.push({
      sheetName,
      meta: blocks[0].meta,
      rows: allRows,
      screenshotRef: blocks[0].screenshotRows.join('\n'),
      ...(blocks[0].remarkRow ? { remarkRow: blocks[0].remarkRow } : {}),
      // ⭐ 导入链路真正产出显式块结构（CaseSheet.blocks 的预定用途）
      blocks,
    });
  }
  return { sheets, failures };
}

/** 把 File 读成 ArrayBuffer 再交给纯解析函数（UI 侧唯一入口）。 */
export async function parseCaseFile(file: File): Promise<ImportResult> {
  const buffer = await file.arrayBuffer();
  return parseCaseWorkbook(buffer);
}
