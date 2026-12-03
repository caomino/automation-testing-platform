/**
 * @file pipeline.ts
 * @description App ↔ Orchestrator 适配层
 *   通过 HTTP API 调用后端 orchestrator（真实 Playwright MCP 执行）
 *   后端地址: http://localhost:3001（Vite proxy: /api → localhost:3001）
 */

import type {
  LoginInput,
  LoginOutput,
  ExploreInput,
  ExploreOutput,
  FeatureInput,
  FeatureOutput,
  CaseInput,
  CaseOutput,
  CaseRow,
  ExecuteInput,
  ExecuteOutput,
  DefectInput,
  DefectOutput,
  ModuleNode,
  CaseSheet,
  ExecutionResult,
  FeatureRow,
  FeatureEvidence,
  FeatureProfile,
} from '@test-platform/contracts';

import type {
  FeatureRowView,
  CaseRowView,
  MetaHeader,
  DefectRowView,
  ModuleNodeView,
  ExecMatrixRow,
  ExecMatrixCell,
  ExecModuleState,
  CaseGroupView,
} from '../context';
import {
  buildFeatureBase,
  nextTestPointIdFor,
  toAbbrToken,
  toAbbrTokenWithLabel,
  tryParseBaseFromId,
} from './abbr';
import { normalizeDeliveryValue, resolveDeliveryValue } from './caseDelivery';
import { normalizeStepLabel } from './caseStepLabel';

// ===== 类型转换函数（contract → 前端 view） =====

export function toFeatureView(table: string[][] | string[][][]): FeatureRowView[] {
  const rows: FeatureRowView[] = [];
  const is3D = table.length > 0 && Array.isArray(table[0]) && Array.isArray((table as string[][][])[0]?.[0]);
  const flat: string[][] = is3D
    ? (table as string[][][]).flat()
    : (table as string[][]);
  for (const row of flat) {
    // state.featureRows 保存"原始 FeatureRow 九列原文"——normalizeDisplayLabel/父子去重
    // 只在 Feature.tsx 用 deriveDisplayRows 派生成显示态，不写回 state。
    // 保证 fromFeatureViewToTable 序列化时不会把 UI 层"去重空列""去括号名"误当成真实值。
    rows.push({
      seq: row[0] ?? '',
      type: row[1] ?? '',
      chapter: row[2] ?? '',
      system: row[3] ?? '',
      mainModule: row[4] ?? '',
      subModule: row[5] ?? '',
      feature: row[6] ?? '',
      testPoint: row[7] ?? '',
      testPointId: row[8] ?? '',
    });
  }
  return rows;
}

/**
 * 从一个用例块（sheet）推导它自己的 meta 头「测试点标识」与「测试点」。
 *
 * ⭐ 依据 `docs/自动化测试平台-主规格.md` §5.3（:128-131）与 §6（:192-195「口径裁决」）：
 *   - **meta 头「测试点标识」= base 3 段**（`系统缩写_父目录缩写_子系统缩写`，如 `QYYX_PZ_JCX`），
 *     **不是**功能点表的 4 段 `base_NN`（后者是行级唯一主键，存功能点表第 9 列）；
 *   - **meta 头「测试点」= 页面/功能点名**（如"检查室"），不是按钮名（按钮名映射到用例表「测试内容」列）。
 *
 * ⚠ 2026-11-13 真机事故：此前 meta 是**全局一份**并被灌进每个 sheet
 *   ⇒ 19 个 sheet 的「测试点标识/测试点」逐字相同（实测全是 `OA_WDBG_FKSQ` / "付款申请"），
 *   而各 sheet 的 featureId 完全不同 ⇒ 用户看到「测试点全部显示付款申请，与功能点审核表不对应」。
 *
 * 推导依据（**只用结构事实，不依赖任何系统名/文案清单**）：
 *   - 「测试点标识」← 该块任一行的 `featureId` 去掉 `_\d+$` 后缀（用 `tryParseBaseFromId`）；
 *   - 「测试点」← 该块的 `sheetName`（用例块以**页面**为单位划分，与功能点表第 7 列「功能点」同源）。
 *
 * ⚠ 取不到时**诚实留空**，不拿别的块的值顶替（宁可空，不可错）。
 */
export function deriveSheetMeta(
  sheet: Pick<CaseSheet, 'sheetName' | 'rows'>,
  fallback: MetaHeader,
): MetaHeader {
  const base = sheet.rows
    .map((r) => tryParseBaseFromId(r.featureId ?? ''))
    .find((b): b is string => Boolean(b));
  const pageName = (sheet.sheetName ?? '').trim();
  return {
    ...fallback,
    testPointId: base ?? fallback.testPointId,
    testPoint: pageName || fallback.testPoint,
  };
}

export function toCaseView(sheets: CaseSheet[]): { rows: CaseRowView[]; groups: CaseGroupView[]; meta: MetaHeader } {
  const rows: CaseRowView[] = [];
  let meta: MetaHeader = { system: '', testPointId: '', testPoint: '', testers: '', clientStaff: '', developerStaff: '', firstTestDate: '', regressionDate: '', conclusionRule: '', precondition: '' };
  const visibleSheets = sheets.map((sheet) => ({
    ...sheet,
    rows: sheet.rows.filter(isCurrentCaseRow),
  }));

  for (const sheet of visibleSheets) {
    if (sheet.meta) {
      meta = {
        system: sheet.meta.systemName ?? meta.system,
        testPointId: sheet.meta.testPointId ?? meta.testPointId,
        testPoint: sheet.meta.testPoint ?? meta.testPoint,
        testers: sheet.meta.testers ?? meta.testers,
        clientStaff: sheet.meta.clientStaff ?? meta.clientStaff,
        developerStaff: sheet.meta.developerStaff ?? meta.developerStaff,
        firstTestDate: sheet.meta.firstTestDate ?? meta.firstTestDate,
        regressionDate: sheet.meta.regressionDate ?? meta.regressionDate,
        conclusionRule: sheet.meta.conclusionRule ?? meta.conclusionRule,
        precondition: sheet.meta.precondition ?? meta.precondition,
      };
      // ⭐ 2026-11-13：「测试点标识/测试点」**无条件**按块级结构推导：
      //   3 段 base（去行级 _NN）+ 页面名。
      //   ⚠ 库里的旧值是**历史错位值**（全局一份被灌进每个 sheet，实测全是 OA_WDBG_FKSQ/"付款申请"）
      //     ⇒ 不可作为兜底优先项，否则旧数据会继续显示错位值。
      //   ⚠ 取**第一个**能推出来的块（此前是最后一个覆盖 ⇒ 界面显示的也是别的块的值）。
      const derived = deriveSheetMeta(sheet, { ...meta, testPointId: '', testPoint: '' });
      if (derived.testPointId) meta.testPointId = derived.testPointId;
      if (derived.testPoint) meta.testPoint = derived.testPoint;
    }
    for (const r of sheet.rows) {
      rows.push({
        id: r.id,
        targetTestPoint: r.targetTestPoint,
        caseNo: r.caseNo,
        content: r.content,
        step: r.step,
        operation: r.operation,
        expected: r.expected,
        firstResult: normalizeDeliveryValue(r.firstResult),
        regressionResult: normalizeDeliveryValue(r.regressionResult),
        conclusion: normalizeDeliveryValue(r.conclusion),
        scenarioId: r.scenarioId,
        scenarioName: r.scenarioName,
        priority: r.priority,
        coverageKeys: r.coverageKeys,
        evidenceLevel: r.evidenceLevel,
        needsReview: r.needsReview,
        reviewReason: r.reviewReason,
        featureId: r.featureId,
        evidenceId: r.evidenceId,
        origin: r.origin,
        confidence: r.confidence,
        manualEdited: r.manualEdited,
        quality: r.quality,
        qualityGateStatus: r.qualityGateStatus,
        batchId: r.batchId,
      });
    }
  }

  const groupsMap = new Map<string, CaseGroupView>();
  for (const sheet of visibleSheets) {
    const moduleName = sheet.sheetName ?? '';
    for (const r of sheet.rows) {
      if (!groupsMap.has(r.caseNo)) {
        groupsMap.set(r.caseNo, {
          id: r.id,
          targetTestPoint: r.targetTestPoint,
          groupId: `grp-${r.caseNo}`,
          caseNo: r.caseNo,
          content: r.content,
          moduleName,
          precondition: sheet.meta?.precondition ?? '',
          // ⛔ 2026-11-10：把**块级**截图占位引用透传到视图模型（此前前端从不读 ⇒ 4 个 sheet 只显示 1 行占位）。
          screenshotRef: sheet.screenshotRef,
          scenarioId: r.scenarioId,
          scenarioName: r.scenarioName,
          priority: r.priority,
          coverageKeys: r.coverageKeys,
          evidenceLevel: r.evidenceLevel,
          needsReview: r.needsReview,
          reviewReason: r.reviewReason,
          featureId: r.featureId,
          evidenceId: r.evidenceId,
          origin: r.origin,
          confidence: r.confidence,
          manualEdited: r.manualEdited,
          quality: r.quality,
          qualityGateStatus: r.qualityGateStatus,
          batchId: r.batchId,
          steps: [],
        });
      }
      const group = groupsMap.get(r.caseNo)!;
      // ⭐ 2026-11-17：组级待复核 = **组内任一步**待复核。
      //   真机事故：某组首行 observed、第 7 步 needs_review ⇒ 旧实现只在建组时取首行，
      //   屏④「待复核 N」比真库少 1，人工复核入口被隐藏（数据层与页面对不上）。
      //   ⛔ 只升格为「有待复核」，绝不反向把待复核清成正常。
      if (r.needsReview && !group.needsReview) {
        group.needsReview = true;
        group.reviewReason = r.reviewReason || group.reviewReason;
        group.evidenceLevel = r.evidenceLevel ?? group.evidenceLevel;
      }
      const stepId = `step-${group.steps.length}`;
      group.steps.push({
        id: r.id,
        targetTestPoint: r.targetTestPoint,
        stepId,
        stepNumber: normalizeStepLabel(r.step, group.steps.length),
        operation: r.operation,
        expected: r.expected,
        // ⛔ 2026-11-10（D-28）：读取侧同样归一 —— 交付三列不得留空，
        //   空值一律回落为占位 `\`（与回写侧对称）。
        firstResult: normalizeDeliveryValue(r.firstResult),
        regressionResult: normalizeDeliveryValue(r.regressionResult),
        conclusion: normalizeDeliveryValue(r.conclusion),
        scenarioId: r.scenarioId,
        scenarioName: r.scenarioName,
        priority: r.priority,
        coverageKeys: r.coverageKeys,
        evidenceLevel: r.evidenceLevel,
        needsReview: r.needsReview,
        reviewReason: r.reviewReason,
        featureId: r.featureId,
        evidenceId: r.evidenceId,
        origin: r.origin,
        confidence: r.confidence,
        manualEdited: r.manualEdited,
        quality: r.quality,
        qualityGateStatus: r.qualityGateStatus,
        batchId: r.batchId,
      });
    }
  }
  const groups = Array.from(groupsMap.values());

  return { rows, groups, meta };
}

/** 将功能点前端视图数据转为 contracts 要求的 FeatureRow[][] 格式（外层=分组/模块，内层=行） */
export function fromFeatureViewToTable(rows: FeatureRowView[]): FeatureRow[][] {
  return [rows.map((r) => [
    r.seq,
    r.type,
    r.chapter,
    r.system,
    r.mainModule,
    r.subModule,
    r.feature,
    r.testPoint,
    r.testPointId,
  ])];
}

/**
 * 构造生成测试用例所需的 CaseInput。
 * 关键契约：featureTable 必须是 FeatureRow[][]（外层=分组/模块，内层=行）。
 * 必须经由 fromFeatureViewToTable 转换，绝不能自己拍平成单层数组——
 * 旧 bug 正是少了外层分组，导致 stage-case 的 .flat() 把整行拍平成字符、用例编号/内容全乱。
 */
export function buildCaseInput(
  featureRows: FeatureRowView[],
  caseSelectedModules: string[],
  metaHeader: MetaHeader,
  scope: 'selected_modules' | 'all',
  featurePaths?: Record<string, string>,
  aiEnabled?: boolean,
  featureProfiles?: FeatureProfile[],
  featureEvidence?: Record<string, FeatureEvidence>,
  regenerateSelected?: boolean,
  currentCaseWorkbook?: CaseSheet[],
  aiConfigId?: string,
): CaseInput {
  const selectedModuleIds = scope === 'selected_modules' ? caseSelectedModules : undefined;
  return {
    scope,
    selectedModuleIds,
    featureTable: fromFeatureViewToTable(featureRows),
    featurePaths,
    featureProfiles,
    featureEvidence,
    currentCaseWorkbook,
    aiConfig: aiEnabled
      ? { configId: aiConfigId || 'default', enabled: true as const }
      : { enabled: false as const },
    metaConfig: {
      systemName: metaHeader.system || '',
      testPointId: metaHeader.testPointId || '',
      testPoint: metaHeader.testPoint || '',
      testers: metaHeader.testers || '',
      clientStaff: metaHeader.clientStaff || '',
      developerStaff: metaHeader.developerStaff || '',
      firstTestDate: metaHeader.firstTestDate || '',
      regressionDate: metaHeader.regressionDate || '',
      conclusionRule: metaHeader.conclusionRule || '',
      precondition: metaHeader.precondition || '',
    },
    ...(regenerateSelected ? { regenerateSelected: true } : {}),
  } as CaseInput;
}

export function toExecView(
  report: ExecutionResult[],
  browsers: string[],
): ExecMatrixRow[] {
  const grouped = new Map<string, ExecMatrixRow>();

  for (const r of report) {
    const row = grouped.get(r.caseNo) ?? { caseNo: r.caseNo, steps: r.steps?.length ?? 0, cells: [] };
    grouped.set(r.caseNo, row);

    const browserLabel = `${r.env.os}·${r.env.browser}`;
    const cell: ExecMatrixCell = {
      browser: browserLabel,
      status: r.status === 'passed' ? 'pass' : r.status === 'running' ? 'running' : 'pending',
    };
    row.cells.push(cell);
  }

  for (const row of grouped.values()) {
    for (const b of browsers) {
      if (!row.cells.find((c) => c.browser === b)) {
        row.cells.push({ browser: b, status: 'pending' });
      }
    }
  }

  return Array.from(grouped.values());
}

export function toDefectView(defectOutput: DefectOutput): DefectRowView[] {
  const rows: DefectRowView[] = [];
  let seq = 0;
  for (const group of defectOutput.defectTable) {
    for (const defect of group) {
      seq++;
      rows.push({
        seq,
        description: defect.description ?? '未命名缺陷',
        screenshot: defect.screenshotRef,
        level: defect.level ?? '中',
        qualityAttribute: defect.qualityAttribute ?? '功能正确性',
        environment: defect.environment ?? '',
      });
    }
  }
  return rows;
}

export function toModuleView(nodes: ModuleNode[]): ModuleNodeView[] {
  return nodes.map((n) => ({
    id: n.id,
    // ⚠ action 节点的显示名取「按钮原文」而非归一化类别名（2026-11-12 用户裁定）。
    //   兼容历史落库树：旧数据 label=「修改」、actionText=「重置」⇒ 这里显示「重置」。
    //   moduleTreeToFeatureTable 的「测试点」列取 n.name，因此功能点表同步显示真实按钮。
    name: n.type === 'action' ? (n.actionText || n.label || n.id) : (n.label || n.id),
    actionText: n.actionText,
    type: n.type,
    // 根因修复：必须把 url / pageTitle / actionKind / manuallyAdded 一并透传到视图。
    // 否则 UI 拿到的树无 url → 后续 feature / case 阶段无法按真实页面 URL 精准取证（全部退化按名点击）。
    url: n.url,
    pageTitle: n.pageTitle,
    actionKind: n.actionKind,
    // ⚠ 2026-11-12 真机取证：actionSelector 同样必须透传。
    //   漏拷 ⇒ 功能点档案 clickSelector 恒空 ⇒ 用例阶段点不进「新增」表单 ⇒ 采不到表单态
    //   ⇒ 「取消/放弃」（create.cancel / update.cancel）分支永远派生不出来。
    actionSelector: n.actionSelector,
    manuallyAdded: n.manuallyAdded,
    status: n.status === 'covered' ? '已覆盖' : n.status === 'needs_review' ? 'needs_review' : '未探索',
    children: n.children ? toModuleView(n.children) : undefined,
  }));
}

/**
 * 将结构化模块树转换为九列功能表（FeatureRowView[]）。
 *
 * 业务规则（与 docs/自动化测试平台-主规格.md §5.3、问题分析与补充定义.md §1.4 一致）：
 *   - 仅对 type==='action' 的叶子节点生成一行（按钮级颗粒度）
 *   - 主模块 = 最近的 type==='module' 祖先标签（=父目录）
 *   - 子模块 = 最近的 type==='page' 祖先标签（=子系统）
 *   - 功能点 = 所在 page 标签；无 page 时回退为 module 标签
 *   - 测试点 = action 标签（具体按钮）
 *   - 测试点标识（4 段） = base_NN
 *       base（3 段）= 系统缩写_主模块缩写_子模块缩写；中文取拼音首字母大写
 *       NN 递增维度 = 子系统（同一子系统内从 01 起；不同子系统各自 01）
 *   - 测试类型固定 '功能性测试'；需求章节留空
 *
 * 该转换器让「人工结构化补录的树」可直接刷新生成功能表，闭环了此前断开的链路。
 */
export function moduleTreeToFeatureTable(tree: ModuleNodeView[], systemName: string): FeatureRowView[] {
  const rows: FeatureRowView[] = [];
  /** 子系统维度计数器：key = 3 段 base（SYS_MAIN_SUB） */
  const counters = new Map<string, number>();
  let index = 0;
  const sysAbbr = toAbbrTokenWithLabel('', systemName);

  const walk = (nodes: ModuleNodeView[], path: string[]): void => {
    for (const n of nodes) {
      if (n.type === 'action') {
        index += 1;
        const mainLabel = path[0] || '';
        const subLabel = path[1] || '';
        const featureLabel = path[2] || '';
        
        const mainAbbr = toAbbrTokenWithLabel('', mainLabel);
        const subAbbr = toAbbrTokenWithLabel('', subLabel || 'X');
        const base = buildFeatureBase(sysAbbr, mainAbbr, subAbbr);
        
        const next = (counters.get(base) ?? 0) + 1;
        counters.set(base, next);
        const nn = String(next).padStart(2, '0');
        
        rows.push({
          seq: String(index),
          type: '功能性测试',
          chapter: '',
          system: systemName,
          mainModule: mainLabel,
          subModule: subLabel,
          feature: featureLabel,
          testPoint: n.name,
          testPointId: `${base}_${nn}`,
        });
      } else if (n.type === 'module' || n.type === 'page') {
        walk(n.children || [], [...path, n.name]);
      } else {
        walk(n.children || [], path);
      }
    }
  };

  walk(tree, []);
  return rows;
}

export { toAbbrToken, toAbbrTokenWithLabel, buildFeatureBase, tryParseBaseFromId, nextTestPointIdFor };

// ===== 反向转换函数（前端 view → contract） =====

export function fromModuleView(nodes: ModuleNodeView[], parentId: string | null = null, subsystemId: string = '', depth: number = 0): ModuleNode[] {
  return nodes.map((n) => ({
    id: n.id,
    label: n.name,
    parentId,
    subsystemId,
    // 根因修复：回传时须保留 url / pageTitle / actionKind，并让 manuallyAdded 反映真实来源
    //（探索产物应为 false，人工补录才为 true）。硬编码 true 会让所有功能点被误判 source:'manual'。
    url: n.url,
    pageTitle: n.pageTitle,
    actionKind: n.actionKind as ModuleNode['actionKind'],
    // ⚠ 2026-11-12：与 toModuleView 对称，必须回传 actionSelector（否则往返丢字段）。
    actionSelector: n.actionSelector,
    // 按钮原文往返保真；历史 view 无该字段时用 name 兜底（name 此时已是原文）。
    actionText: n.actionText || n.name,
    manuallyAdded: n.manuallyAdded ?? false,
    status: n.status === '已覆盖' ? 'covered' : n.status === 'needs_review' ? 'needs_review' : 'unexplored',
    children: n.children ? fromModuleView(n.children, n.id, subsystemId, depth + 1) : [],
    depth,
    type: (n.type ?? 'module') as 'system' | 'module' | 'page' | 'action',
  }));
}

export function fromFeatureView(rows: FeatureRowView[]): string[][][] {
  return [rows.map((r) => [
    r.seq,
    r.type,
    r.chapter,
    r.system,
    r.mainModule,
    r.subModule,
    r.feature,
    r.testPoint,
    r.testPointId,
  ])];
}

function isLegacyCaseNo(caseNo: string): boolean {
  return /_(?:N[1-5]|A\d{2})$/.test(caseNo);
}

function isCurrentCaseRow(row: Pick<CaseRow, 'caseNo' | 'featureId'>): boolean {
  return Boolean(row.caseNo && !isLegacyCaseNo(row.caseNo));
}

function legacyFeatureId(caseNo: string, scenarioId?: string): string {
  if (scenarioId) {
    const dot = scenarioId.indexOf('.');
    if (dot > 0) return scenarioId.slice(0, dot);
  }
  // 仅作为旧工作簿的兼容回退：新记录必须携带 featureId。
  return caseNo.replace(/_(?:(?:A|N)?\d+)$/, '');
}

export function fromCaseView(groups: CaseGroupView[], meta: MetaHeader): CaseSheet[] {
  const flatRows: CaseRowView[] = [];
  for (const group of groups) {
    const groupFeatureId = group.featureId ?? group.steps.find((step) => step.featureId)?.featureId;
    if (!groupFeatureId || group.caseNo !== groupFeatureId || isLegacyCaseNo(group.caseNo)) continue;
    for (const step of group.steps) {
      // ⛔ 2026-11-10（D-28）：交付三列在**回写**时不得被改成空串。
      //   旧实现是 `r.firstResult === '\\' ? '' : ...` —— 把金标准要求的占位抹掉，
      //   用户在前端保存一次，交付约定就没了。
      //   现在：用户**显式编辑过**的列原样保留（哪怕是空串，那是显式意图）；
      //   未编辑的列保持/补回占位 `\`。
      const edited = step.deliveryEdited;
      flatRows.push({
        id: step.id ?? group.id,
        targetTestPoint: step.targetTestPoint ?? group.targetTestPoint,
        caseNo: group.caseNo,
        content: group.content,
        step: step.stepNumber,
        operation: step.operation,
        expected: step.expected,
        firstResult: resolveDeliveryValue(step.firstResult, edited?.firstResult),
        regressionResult: resolveDeliveryValue(step.regressionResult, edited?.regressionResult),
        conclusion: resolveDeliveryValue(step.conclusion, edited?.conclusion),
        scenarioId: step.scenarioId ?? group.scenarioId,
        scenarioName: step.scenarioName ?? group.scenarioName,
        priority: step.priority ?? group.priority,
        coverageKeys: step.coverageKeys ?? group.coverageKeys,
        evidenceLevel: step.evidenceLevel ?? group.evidenceLevel,
        needsReview: step.needsReview ?? group.needsReview,
        reviewReason: step.reviewReason ?? group.reviewReason,
        featureId: step.featureId ?? group.featureId,
        evidenceId: step.evidenceId ?? group.evidenceId,
        origin: step.origin ?? group.origin,
        confidence: step.confidence ?? group.confidence,
        manualEdited: step.manualEdited ?? group.manualEdited,
        quality: step.quality ?? group.quality,
        qualityGateStatus: step.qualityGateStatus ?? group.qualityGateStatus,
      });
    }
  }
  if (flatRows.length === 0) return [];
  const sheet: CaseSheet = {
    sheetName: meta.system || 'System',
    meta: {
      systemName: meta.system,
      testPointId: meta.testPointId,
      testPoint: meta.testPoint,
      testers: meta.testers,
      clientStaff: meta.clientStaff,
      developerStaff: meta.developerStaff,
      firstTestDate: meta.firstTestDate,
      regressionDate: meta.regressionDate,
      conclusionRule: meta.conclusionRule,
      precondition: meta.precondition,
    },
    rows: flatRows.map((r) => ({
      caseNo: r.caseNo,
      content: r.content,
      step: r.step,
      operation: r.operation,
      expected: r.expected,
      firstResult: r.firstResult,
      regressionResult: r.regressionResult,
      conclusion: r.conclusion,
      scenarioId: r.scenarioId,
      scenarioName: r.scenarioName,
      priority: r.priority,
      coverageKeys: r.coverageKeys,
      evidenceLevel: r.evidenceLevel,
      needsReview: r.needsReview,
      reviewReason: r.reviewReason,
      evidenceId: r.evidenceId,
      origin: r.origin,
      confidence: r.confidence,
      manualEdited: r.manualEdited,
      quality: r.quality,
      qualityGateStatus: r.qualityGateStatus,
      id: r.id ?? r.scenarioId ?? `${r.caseNo}__${r.step}`,
      featureId: r.featureId ?? legacyFeatureId(r.caseNo, r.scenarioId),
      targetTestPoint: r.targetTestPoint ?? r.content,
    })),
  };
  return [sheet];
}

export function fromExecView(matrix: ExecMatrixRow[], _modules: ExecModuleState[]): ExecutionResult[] {
  const results: ExecutionResult[] = [];
  for (const row of matrix) {
    for (const cell of row.cells) {
      results.push({
        caseNo: row.caseNo,
        caseRowId: row.caseNo,
        env: {
          os: cell.browser.split('·')[0] ?? 'Unknown',
          browser: cell.browser.split('·')[1] ?? 'Unknown',
          version: '',
        },
        status: cell.status === 'pass' ? 'passed' : cell.status === 'running' ? 'running' : 'failed',
        steps: [],
      });
    }
  }
  return results;
}

// ===== 后端通信 =====

const BACKEND_API = '/api';

/**
 * 单阶段请求超时（毫秒）。
 *
 * 真实事故（2026-10-28 真机取证）：后端二次探索在浏览器不可用时**逐功能点无限重试**
 * （24 个功能点 × 多次导航 × ~15s ≈ 14 分钟），前端 `fetch` 无超时 ⇒
 * 界面永远显示「生成中」，用户既看不到错误也等不到结果。
 *
 * 前端必须有兜底超时：到点即中止等待并给出明确提示（后端仍在后台跑完，
 * 刷新后可看到最终产物）。超时长短按阶段区分：
 * - case（含二次探索，真实浏览器交互）需要较长预算；
 * - 其余阶段是纯数据处理，给较短预算。
 */
/**
 * ⚠ 2026-11-16 真机事故修正：case 阶段超时**必须大于后端二次探索总预算**。
 *   后端 `adaptiveExplorationBudgetMs()` 按实测 120s/点估算 134 个缺失功能点约需 270 分钟，
 *   上限 `EXPLORATION_BUDGET_CAP_MS` = 5 小时；旧值 30 分钟 ⇒ 前端先 AbortController 断开请求，
 *   ⇒ 后端跑完并落库，但 HTTP 响应无人接收 ⇒ 屏④ 永远停在上一代用例（真机等 150 分钟零响应）。
 *   正解：前端给足「后端最大预算 + 生成内核/落库余量」，不主动放弃仍在服务端执行的任务。
 */
export const STAGE_TIMEOUT_MS: Record<string, number> = {
  login: 5 * 60_000,
  explore: 20 * 60_000,
  feature: 10 * 60_000,
  case: 360 * 60_000,
  execute: 30 * 60_000,
  defect: 10 * 60_000,
};
const DEFAULT_STAGE_TIMEOUT_MS = 15 * 60_000;

async function callBackend<T>(stage: string, input: Record<string, any>): Promise<T> {
  const timeoutMs = STAGE_TIMEOUT_MS[stage] ?? DEFAULT_STAGE_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new Error(`请求超时（${Math.round(timeoutMs / 60_000)} 分钟未完成）`));
  }, timeoutMs);
  try {
    const res = await fetch(`${BACKEND_API}/stage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ stage, input }),
      signal: controller.signal,
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: res.statusText }));
      throw new Error(err.error || `HTTP ${res.status}`);
    }
    const json = await res.json();
    if (!json.ok) throw new Error(json.error || 'Unknown error');
    return json.data as T;
  } catch (e: any) {
    if (e?.name === 'AbortError') {
      throw new Error(
        `「${stage}」阶段请求超时（${Math.round(timeoutMs / 60_000)} 分钟未完成，已中止等待）。`
        + '常见原因：浏览器被其他窗口占用导致二次探索反复失败；关闭占用该浏览器的窗口后重试。',
      );
    }
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

// ===== PipelineService =====

export interface PipelineService {
  launchEngine(): Promise<void>;
  closeEngine(): Promise<void>;
  runStageLogin(input: LoginInput): Promise<LoginOutput>;
  runStageExplore(input: ExploreInput): Promise<ExploreOutput>;
  runStageFeature(input: FeatureInput): Promise<FeatureOutput>;
  runStageCase(input: CaseInput): Promise<CaseOutput>;
  runStageExecute(input: ExecuteInput): Promise<ExecuteOutput>;
  runStageDefect(input: DefectInput): Promise<DefectOutput>;
  runFullPipeline(input: any): Promise<any>;
}

export function createPipelineService(): PipelineService {
  return {
    launchEngine: async (): Promise<void> => {
      try {
        const res = await fetch('/health');
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
      } catch {
        throw new Error('后端服务未启动，请先运行: pnpm server（端口 3001）');
      }
    },

    closeEngine: async (): Promise<void> => {
      // noop: 后端由独立进程管理
    },

    runStageLogin: async (input: LoginInput): Promise<LoginOutput> => {
      return callBackend<LoginOutput>('login', input);
    },

    runStageExplore: async (input: ExploreInput): Promise<ExploreOutput> => {
      return callBackend<ExploreOutput>('explore', input);
    },

    runStageFeature: async (input: FeatureInput): Promise<FeatureOutput> => {
      return callBackend<FeatureOutput>('feature', input);
    },

    runStageCase: async (input: CaseInput): Promise<CaseOutput> => {
      return callBackend<CaseOutput>('case', input);
    },

    runStageExecute: async (input: ExecuteInput): Promise<ExecuteOutput> => {
      return callBackend<ExecuteOutput>('execute', input);
    },

    runStageDefect: async (input: DefectInput): Promise<DefectOutput> => {
      return callBackend<DefectOutput>('defect', input);
    },

    runFullPipeline: async (input: any): Promise<any> => {
      const res = await fetch(`${BACKEND_API}/full-pipeline`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(input),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({ error: res.statusText }));
        throw new Error(err.error || `HTTP ${res.status}`);
      }
      const json = await res.json();
      if (!json.ok) throw new Error(json.error || 'Unknown error');
      return json.data;
    },
  };
}
