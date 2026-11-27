import { useState, useMemo, useRef, useEffect, type ChangeEvent } from "react";
import { Button, Card, Modal, Tag, Toggle, ConfirmDialog, SearchableSelect } from "../components";
import { useApp } from "../context";
import { useModalManager } from "../hooks/useModalManager";
import { buildCaseInput } from "../services/pipeline";
import { resolveScreenshotRows } from "../services/caseScreenshot";
import { tryParseBaseFromId } from "../services/abbr";
import { DEFAULT_CONCLUSION_RULE } from "../services/caseDelivery";
import { diffMetaPatch } from "../services/caseMetaPatch";
import { aggregateBlockingReasons, summarizeBlockingReasons } from "./blockingSummary";
import { summarizeUncoveredFeatures, summarizeUncoveredText } from "./uncoveredFeatures";
import { summarizeCoverageDecisions, formatCoverageCategoryLine } from "./coverageVisibility";
import type { CaseGroupView, CaseStepView, MetaHeader } from "../context";

// ⭐ 2026-11-17：末三列 + 操作列原先只有 6/6/4/4%，在屏④实际内容区宽度下
//   中文表头必然换行并与「操作」列的 +/× 按钮重叠（真机截图可见）。
//   ⇒ 表格给固定最小宽度、外层横向滚动，列宽按内容重分配（合计 100%）。
const COL_WIDTHS = [11, 18, 6, 20, 20, 8, 8, 5, 4];
const CASE_TABLE_MIN_WIDTH = 1080;

/**
 * meta 在线编辑的块级身份。
 * ⛔ 屏④ 现在一个页面块一张 meta 表（真机实测同屏 8 张），若所有块共用同一个
 *    `editingCell` 判断，点任一格会同时插入 8 个 autoFocus 输入框，互相抢焦点
 *    ⇒ 立刻触发 blur ⇒ 编辑态瞬间被清空（点击看似「点了没反应」）。
 *    用 groupId 承载块标识，只有被点中的那一块进入编辑态。
 */
const metaEditKey = (blockKey: string): string => `meta::${blockKey}`;

function coverageId(featureId: string | undefined, coverageKey: string): string {
  return `${featureId ?? ''}:${coverageKey}`;
}

function groupFeatureId(group: CaseGroupView): string | undefined {
  return group.featureId ?? group.steps[0]?.featureId;
}

function localCaseBlockingMessages(groups: CaseGroupView[]): string[] {
  const messages: string[] = [];
  for (const group of groups) {
    const groupLabel = group.caseNo || group.groupId;
    if (group.steps.length === 0) messages.push(`${groupLabel} 缺少测试步骤`);
    for (const step of group.steps) {
      const prefix = `${groupLabel}/${step.stepNumber || step.stepId}`;
      const visibleColumns = [group.caseNo, group.content, step.stepNumber, step.operation, step.expected, step.firstResult, step.regressionResult, step.conclusion];
      if (visibleColumns.some((value) => !String(value ?? '').trim())) messages.push(`${prefix} 存在空白的八列用例字段`);
      const featureId = step.featureId ?? group.featureId;
      const scenarioId = step.scenarioId ?? group.scenarioId;
      const coverageKeys = step.coverageKeys ?? group.coverageKeys;
      const needsReview = step.needsReview ?? group.needsReview;
      const reviewReason = step.reviewReason ?? group.reviewReason;
      if (!featureId) messages.push(`${prefix} 缺少功能点标识`);
      if (!scenarioId) messages.push(`${prefix} 缺少场景标识`);
      if (!coverageKeys?.length) messages.push(`${prefix} 缺少覆盖键`);
      if (needsReview && !reviewReason?.trim()) messages.push(`${prefix} 待复核但缺少原因`);
    }
  }
  return messages;
}

export function Case() {
  const {
    metaHeader,
    caseGroups,
    currentCaseWorkbook,
    caseSelectedModules,
    caseAiOn,
    aiCurrentDefault,
    featureRows,
    featureConfirmed,
    featurePaths,
    featureProfiles,
    featureEvidence,
    caseQualityGateIssues,
    caseGenerations,
    runPipelineCase,
    clearCaseData,
    getFeatureModules,
    caseGroupAdd,
    caseGroupRemove,
    caseStepAdd,
    caseStepRemove,
    caseStepUpdate,
    caseGroupUpdate,
    caseUpdateMeta,
    caseImportWorkbook,
    caseSetSelection,
    caseToggleAi,
    readOnlyClickPolicy,
    setReadOnlyClickPolicy,
    toast,
    addActivity,
    pipelineLoading,
  } = useApp();

  const { openModal, closeModal, isModalOpen } = useModalManager();
  /** 屏④「导入 Excel」的隐藏文件选择器（按钮只负责触发 click）。 */
  const importFileRef = useRef<HTMLInputElement>(null);
  const [confirmDelete, setConfirmDelete] = useState<{
    open: boolean;
    groupId: string;
    stepId?: string;
  } | null>(null);
  const [confirmClear, setConfirmClear] = useState<{ open: boolean } | null>(null);
  const [editingCell, setEditingCell] = useState<{
    groupId: string;
    stepId?: string;
    field: string;
  } | null>(null);
  const [cellValue, setCellValue] = useState("");
  const [metaForm, setMetaForm] = useState(metaHeader);
  /**
   * ⛔ 2026-11-14 真机补齐三按钮时发现的缺陷：metaForm 原先用 useState(metaHeader)
   *    初始化后从不回同步 ⇒ 切换系统 / 导入 Excel / 在线编辑 meta 之后，点
   *    「应用配置到 Excel」会把上一个系统的旧值（含空值）写回当前系统，属数据污染。
   *    metaHeader 变化即重置表单；弹窗打开期间 metaHeader 不变，不会打断用户编辑。
   */
  useEffect(() => { setMetaForm(metaHeader); setTouchedMetaFields(new Set()); }, [metaHeader]);
  /** 用户在配置弹窗里亲手编辑过的字段：只有这些字段允许被清空（PRD §6.3）。 */
  const [touchedMetaFields, setTouchedMetaFields] = useState<ReadonlySet<string>>(new Set());
  const editMetaField = (field: keyof MetaHeader, value: string) => {
    setMetaForm((prev) => ({ ...prev, [field]: value }));
    setTouchedMetaFields((prev) => new Set(prev).add(field));
  };
  const [showGenHistory, setShowGenHistory] = useState(false);
  /** ⛔ 2026-11-06：失败明细默认折叠（展开态），避免首屏被逐条红字占满。 */
  const [showBlockingDetail, setShowBlockingDetail] = useState(false);
  // ⚠️ AC-49：族内明细默认折叠（每族只显示前 3 条），避免展开后仍是 N 条红字平铺。
  const [expandedBlockingGroups, setExpandedBlockingGroups] = useState<string[]>([]);
  const [moduleSearchQuery, setModuleSearchQuery] = useState("");

  // batchId -> 生成批次元数据（spec §6.5 / §17.7：每组用例可追溯来源）
  const genMap = useMemo(() => {
    const m = new Map<string, typeof caseGenerations[number]>();
    for (const g of caseGenerations) m.set(g.batchId, g);
    return m;
  }, [caseGenerations]);

  const buildSourceTitle = (batchId?: string): string | undefined => {
    if (!batchId) return undefined;
    const gen = genMap.get(batchId);
    if (!gen) return `批次: ${batchId}`;
    return `批次: ${gen.batchId}\n模式: ${gen.mode === 'ai' ? 'AI 辅助' : '无 AI'}\nAI 配置: ${gen.aiConfigId ?? '无'}\nscope: ${gen.scope}${gen.regenerateSelected ? ' · 定点重生成' : ''}`;
  };

  // ⛔ 2026-11-03 真机取证修正：**用例产物与当前功能点表「不同代」必须显式提示**。
  //   真实事故：功能点表换代（78 → 32 行，ID 全变）后，旧代用例产物与旧代明细滞留库中
  //   ⇒ 屏③显示上一代用例 + 上一代阻塞问题，屏②显示当前代功能点 ⇒ **两屏完全对不上**。
  //   判据是**行 ID 集合比对**（零系统指纹，符合 HARD RULE #0）：
  //   当前功能点 ID 集合与用例 caseNo 集合**无交集** ⇒ 判定为不同代。
  const currentFeatureIds = useMemo(
    () => new Set(featureRows.map((r) => String(r.testPointId ?? "")).filter(Boolean)),
    [featureRows],
  );
  const staleCaseCount = useMemo(() => {
    if (currentFeatureIds.size === 0) return 0;
    let stale = 0;
    for (const group of caseGroups) {
      const no = String(group.caseNo ?? "");
      if (no && !currentFeatureIds.has(no)) stale += 1;
    }
    return stale;
  }, [caseGroups, currentFeatureIds]);
  const isStaleGeneration = staleCaseCount > 0 && caseGroups.length > 0;

  const moduleTreeData = useMemo(() => {
    const mainMap = new Map<string, { mainName: string; subModules: { name: string; count: number }[] }>();
    for (const row of featureRows) {
      const main = row.mainModule || "默认模块";
      const sub = row.subModule || "未分类";
      if (!mainMap.has(main)) {
        mainMap.set(main, { mainName: main, subModules: [] });
      }
      const subs = mainMap.get(main)!.subModules;
      const existing = subs.find((s) => s.name === sub);
      if (existing) {
        existing.count += 1;
      } else {
        subs.push({ name: sub, count: 1 });
      }
    }
    return Array.from(mainMap.values());
  }, [featureRows]);

  const allSubModuleNames = useMemo(() => {
    return Array.from(new Set(featureRows.map((r) => r.subModule).filter(Boolean)));
  }, [featureRows]);

  const filteredModuleTree = useMemo(() => {
    const q = moduleSearchQuery.trim().toLowerCase();
    if (!q) return moduleTreeData;
    return moduleTreeData
      .map((main) => {
        const matchMain = main.mainName.toLowerCase().includes(q);
        const filteredSubs = main.subModules.filter(
          (sub) => matchMain || sub.name.toLowerCase().includes(q)
        );
        return {
          ...main,
          subModules: filteredSubs,
        };
      })
      .filter((main) => main.subModules.length > 0);
  }, [moduleTreeData, moduleSearchQuery]);

  const selectedFeaturePointsCount = useMemo(() => {
    const selectedSet = new Set(caseSelectedModules);
    return featureRows.filter((r) => selectedSet.has(r.subModule)).length;
  }, [featureRows, caseSelectedModules]);

  const handleSelectAllModules = () => {
    caseSetSelection(allSubModuleNames);
  };

  const handleClearModuleSelection = () => {
    caseSetSelection([]);
  };

  const handleInvertModuleSelection = () => {
    const currentSet = new Set(caseSelectedModules);
    const inverted = allSubModuleNames.filter((name) => !currentSet.has(name));
    caseSetSelection(inverted);
  };

  const handleToggleMainModule = (subNames: string[]) => {
    const currentSet = new Set(caseSelectedModules);
    const allSelected = subNames.every((n) => currentSet.has(n));
    if (allSelected) {
      caseSetSelection(caseSelectedModules.filter((n) => !subNames.includes(n)));
    } else {
      const merged = Array.from(new Set([...caseSelectedModules, ...subNames]));
      caseSetSelection(merged);
    }
  };

  const handleToggleSubModule = (name: string) => {
    if (caseSelectedModules.includes(name)) {
      caseSetSelection(caseSelectedModules.filter((s) => s !== name));
    } else {
      caseSetSelection([...caseSelectedModules, name]);
    }
  };


  const handleGenerateSelected = async () => {
    if (!featureRows || featureRows.length === 0) {
      toast("请先在功能点阶段生成功能点数据");
      return;
    }
    if (!featureConfirmed) {
      toast("请先在功能点阶段确认功能点");
      return;
    }
    if (caseSelectedModules.length === 0) {
      toast("请先选择要测试的模块");
      return;
    }
    toast("正在生成选中模块测试用例，请稍候...");
    const input = buildCaseInput(featureRows, caseSelectedModules, metaHeader, 'selected_modules', featurePaths, caseAiOn, featureProfiles, featureEvidence, undefined, currentCaseWorkbook, aiCurrentDefault);
    const result = await runPipelineCase(input);
    if (!result) return;
    addActivity({ id: `act-${Date.now()}`, time: new Date().toLocaleTimeString().slice(0, 5), text: `生成选中模块用例: ${caseSelectedModules.join(', ')}` });
    toast("选中模块用例已生成");
  };

  const handleRegenerateSelected = async () => {
    if (!featureRows || featureRows.length === 0) {
      toast("请先在功能点阶段生成功能点数据");
      return;
    }
    if (!featureConfirmed) {
      toast("请先在功能点阶段确认功能点");
      return;
    }
    if (caseSelectedModules.length === 0) {
      toast("请先选择要重新生成的模块");
      return;
    }
    toast("正在重新生成选中模块测试用例，请稍候...");
    const input = buildCaseInput(featureRows, caseSelectedModules, metaHeader, 'selected_modules', featurePaths, caseAiOn, featureProfiles, featureEvidence, true, currentCaseWorkbook, aiCurrentDefault);
    const result = await runPipelineCase(input);
    if (!result) return;
    addActivity({ id: `act-${Date.now()}`, time: new Date().toLocaleTimeString().slice(0, 5), text: `重新生成选中模块用例: ${caseSelectedModules.join(', ')}` });
    toast("选中模块用例已重新生成");
  };

  const handleGenerateAll = async () => {
    if (!featureRows || featureRows.length === 0) {
      toast("请先在功能点阶段生成功能点数据");
      return;
    }
    if (!featureConfirmed) {
      toast("请先在功能点阶段确认功能点");
      return;
    }
    toast("正在生成全部测试用例，请稍候...");
    const input = buildCaseInput(featureRows, caseSelectedModules, metaHeader, 'all', featurePaths, caseAiOn, featureProfiles, featureEvidence, undefined, currentCaseWorkbook, aiCurrentDefault);
    const result = await runPipelineCase(input);
    if (!result) return;
    addActivity({ id: `act-${Date.now()}`, time: new Date().toLocaleTimeString().slice(0, 5), text: "全部用例已生成" });
    toast("全部用例已生成");
  };

  const groupedByModule = useMemo(() => {
    const map = new Map<string, CaseGroupView[]>();
    for (const g of caseGroups) {
      const key = g.moduleName || "默认";
      if (!map.has(key)) map.set(key, []);
      map.get(key)!.push(g);
    }
    return map;
  }, [caseGroups]);

  /**
   * 屏④ 每个页面块自己的 meta 头（金标准：一块一份，不是全表一份）。
   *
   * ⭐ 主规格 §5.3 / §6：
   *   「测试点标识」= 该块 featureId 去掉 `_NN` 的 **3 段 base**；
   *   「测试点」  = **页面名**（moduleName），不是按钮名；
   *   其余人员/时间/规则/预置条件是全局配置，仍取 metaHeader。
   *
   * 这两项由功能点表结构推导 ⇒ 在表里只读展示；可编辑的全局字段走 caseUpdateMeta。
   * 这样「每块显示自己的 meta」与「在线编辑只改全局配置」互不污染。
   */
  const blockMetaOf = (moduleName: string, groups: CaseGroupView[]): MetaHeader => {
    const base = groups
      .flatMap((g) => [g.featureId, ...g.steps.map((s) => s.featureId)])
      .map((id) => tryParseBaseFromId(String(id ?? "")))
      .find((b): b is string => Boolean(b));
    return {
      ...metaHeader,
      testPointId: base ?? metaHeader.testPointId,
      testPoint: moduleName || metaHeader.testPoint,
    };
  };

  const filteredModules = useMemo(() => {
    const modules = Array.from(groupedByModule.keys());
    if (caseSelectedModules.length === 0) return modules;
    return modules.filter((m) => caseSelectedModules.includes(m));
  }, [groupedByModule, caseSelectedModules]);
  // ⭐ 2026-11-17：**分子分母同源**。旧实现把 `featureEvidence.requiredKeys` 塞进分母，
  //   真机实测其中 837 个是**未折叠的逐列** `list.column.*` 计划键，而分子只统计
  //   折叠后的族键 ⇒ 屏④ 显示「覆盖 73/890」，看似覆盖率仅 8%，实为口径错配，
  //   且它根本不是 PRD 的 G-1 功能点覆盖率（G-1 由生成批次记录独立追溯）。
  //   ⇒ 分母只取**当前产物自身**的覆盖键；计划缺口由「未产出用例」独立呈现。
  const requiredCoverageKeys = useMemo(() => new Set(
    caseGroups.flatMap((group) => (group.coverageKeys ?? []).map((key) => coverageId(groupFeatureId(group), key))),
  ), [caseGroups]);
  const observedCoverageKeys = useMemo(() => new Set(
    caseGroups
      .filter((group) => !group.needsReview && group.evidenceLevel === 'observed')
      .flatMap((group) => (group.coverageKeys ?? []).map((key) => coverageId(groupFeatureId(group), key)))
      .filter((key) => requiredCoverageKeys.size === 0 || requiredCoverageKeys.has(key)),
  ), [caseGroups, requiredCoverageKeys]);
  const needsReviewCount = useMemo(() => caseGroups.filter((group) => group.needsReview).length, [caseGroups]);
  // ⚠ 2026-11-12 批7（T7-02）：**功能点级未覆盖可见**。
  //   真实事故：功能点表 10 条、实际有用例的只有 6 条 —— 另外 4 个功能点**一条用例都没有**，
  //   而用例表内没有任何「此处应有却为空」的痕迹 ⇒ 用户以为「一切正常」。
  //   数据来源：批次记录上的**功能点级明细**（后端已透传 `featureResults`，见 case-generation 接口）。
  //   ⚠ 同一功能点只认**最新批次**的结果；只统计当前功能点表里的功能点（换代后不残留旧代提示）。
  const uncoveredSummary = useMemo(
    () => summarizeUncoveredFeatures(caseGenerations, { currentFeatureIds }),
    [caseGenerations, currentFeatureIds],
  );
  // ⭐ 2026-11-27「五类决策可见性」：把后端已落库的 coverageDecisions + reasons 汇总成
  //   「为什么某类没覆盖」的可审核信息。零改生成逻辑、零伪造场景（PRD O-9）。
  const coverageDecisionSummary = useMemo(
    () => summarizeCoverageDecisions(caseGenerations, { currentFeatureIds }),
    [caseGenerations, currentFeatureIds],
  );
  const blockingMessages = useMemo(() => [
    ...caseQualityGateIssues.filter((issue) => issue.blocking).map((issue) => issue.message),
    ...Object.values(featureEvidence).flatMap((evidence: any) => (evidence?.coverageManifest?.missingKeys ?? []).map((key: string) => `${evidence?.featureId} 缺少已观测覆盖：${key}`)),
    ...localCaseBlockingMessages(caseGroups),
    // ⛔ 2026-11-15 真机取证修正（PRD FR-15.8「阻塞问题列表改读**落库**的 featureResults，
    //   不从内存临时状态拼装」）：
    //   旧实现从**内存 featureEvidence** 挑 needsReview 项 ⇒ 把「屏②落库的**旧代证据**」
    //   与本批结果混在一起累计 ⇒ 屏上两个数字互相矛盾（真机：落库明细 34 / 内存 90），
    //   用户看到的报错既不可信也不可行动。
    //   正解：改读**落库的批次明细**（`uncoveredSummary.items` = 最新批次、当前代口径）。
    ...uncoveredSummary.items.map((item) => item),
  ].filter((message, index, all) => all.indexOf(message) === index), [caseGroups, caseQualityGateIssues, uncoveredSummary]);
  // ⛔ 2026-11-06：失败明细按**原因归类聚合**，避免 90 条红字平铺刷屏（真机事故）。
  const blockingReasonGroups = useMemo(() => aggregateBlockingReasons(blockingMessages), [blockingMessages]);
  const isExecutable = caseGroups.length > 0 && needsReviewCount < caseGroups.length && blockingMessages.length === 0;

  const startEditCell = (groupId: string, stepId: string | undefined, field: string, value: string) => {
    setEditingCell({ groupId, stepId, field });
    setCellValue(value);
  };

  const commitEditCell = () => {
    if (!editingCell) return;
    const { groupId, stepId, field } = editingCell;
    if (stepId) {
      caseStepUpdate(groupId, stepId, { [field]: cellValue } as Partial<CaseStepView>);
    } else if (groupId.startsWith("meta::")) {
      // ⛔ 真机验收修复（2026-11-14）：meta 单元格此前走 caseGroupUpdate("meta", …)，
      //    而不存在 id 为 "meta" 的用例分组 ⇒ 编辑既不生效也不落库。
      //    正解：写全局 meta 配置（caseUpdateMeta 会同步 saveMetaConfig）。
      //    块标识只用于「哪一块进入编辑态」，不用于「存到哪一块」——人员/时间等是全局配置。
      caseUpdateMeta({ [field]: cellValue } as Partial<MetaHeader>);
    } else {
      caseGroupUpdate(groupId, { [field]: cellValue } as Partial<CaseGroupView>);
    }
    setEditingCell(null);
    setCellValue("");
  };

  /** PRD §6.3：写入 Excel 顶部可编辑行；空值不得覆盖已有值（除非用户在弹窗里亲手清空）。 */
  const handleSaveMeta = () => {
    const patch = diffMetaPatch(metaHeader, metaForm, touchedMetaFields);
    const count = Object.keys(patch).length;
    if (count > 0) caseUpdateMeta(patch);
    toast(count > 0 ? `配置已同步（${count} 个字段）` : "配置无变更");
    closeModal();
  };

  const handleApplySelection = () => {
    caseSetSelection(caseSelectedModules);
    toast(`已选 ${caseSelectedModules.length} 个模块`);
    closeModal();
  };

  const handleExportXls = async () => {
    // ⛔ 2026-11-14：导出件改为金标准四级结构 —— 一张工作表内连续放多个页面块，
    //   每块 9 行 meta + 八列表头 + 用例组（列 0/1 按组合并）+ 1 行截图位，块间不空行。
    //   工作表分组键取功能点表列 5「子模块」（空则回退列 4/3），⛔ 不写死系统名。
    // ⚠ 导出模块**动态载入**：xlsx（SheetJS）体积大且不可摇树，
    //   静态引入会把首屏包体从 560KB 抬到 916KB ⇒ 只在用户真的点导出时才加载该 chunk。
    if (caseGroups.length === 0) {
      toast("暂无可导出的测试用例");
      return;
    }
    const { buildExportSheets, exportCaseXls } = await import("../services/caseXlsExport");
    const sheets = buildExportSheets(caseGroups, metaHeader, currentCaseWorkbook, featureRows);
    if (sheets.length === 0) {
      toast("暂无可导出的测试用例");
      return;
    }
    const fileName = exportCaseXls(sheets);
    toast(`已导出 ${fileName}`);
  };

  /** 屏④「导入 Excel」：解析 → 明确列出不兼容块 → 整体替换当前产物并落库。 */
  const handleImportFile = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = ""; // 允许连续导入同一个文件
    if (!file) return;
    try {
      const { parseCaseFile } = await import("../services/caseXlsImport");
      const { sheets, failures } = await parseCaseFile(file);
      if (sheets.length === 0) {
        toast(`导入失败：${failures[0]?.reason ?? "未识别到用例块"}`);
        return;
      }
      await caseImportWorkbook(sheets);
      const warning = failures.length > 0 ? `，另有 ${failures.length} 块不兼容（${failures[0].reason}）` : "";
      toast(`已导入 ${sheets.length} 张工作表 / ${sheets.reduce((n, s) => n + s.rows.length, 0)} 行${warning}`);
    } catch (error) {
      toast(`导入失败：${error instanceof Error ? error.message : "文件无法解析"}`);
    }
  };

  /** 屏④「📋 复制到 Excel」：HTML + TSV 双格式，权限受限时降级纯 TSV。 */
  const handleCopyToExcel = async () => {
    if (caseGroups.length === 0) {
      toast("暂无可复制的测试用例");
      return;
    }
    const { buildExportSheets } = await import("../services/caseXlsExport");
    const { copyCaseToExcel } = await import("../services/caseClipboard");
    const sheets = buildExportSheets(caseGroups, metaHeader, currentCaseWorkbook, featureRows);
    const result = await copyCaseToExcel(sheets);
    if (result === "full") toast("已复制到 Excel（HTML + TSV，保留合并与列结构）");
    else if (result === "tsv") toast("剪贴板不支持富文本，已降级为 TSV（列结构保留）");
    else toast("复制失败：剪贴板 API 不可用，请先手动导出 Excel");
  };

  /**
   * 屏④ 顶部「应用配置到 Excel」：把配置面板当前值写入顶部可编辑行。
   * ⛔ 不传 touched ⇒ 顶部快捷入口默认是「只补非空值」，绝不用表单空值抹掉已有 meta
   *    （PRD §6.3「空值不得覆盖已有值」）；需要清空请走 ⚙ 配置弹窗。
   */
  const handleApplyMetaToExcel = () => {
    const patch = diffMetaPatch(metaHeader, metaForm);
    const count = Object.keys(patch).length;
    if (count === 0) {
      toast("配置已是最新，无需写入（空值不覆盖已有值）");
      return;
    }
    caseUpdateMeta(patch);
    toast(`已写入 Excel 顶部行：${count} 个字段`);
  };

  const handleAddStep = (groupId: string, afterStepId?: string) => {
    caseStepAdd(groupId, afterStepId);
    toast("已在下方插入新步骤");
  };

  const handleDeleteStep = (groupId: string, stepId: string) => {
    setConfirmDelete({ open: true, groupId, stepId });
  };

  const handleClearCaseData = () => {
    setConfirmClear({ open: true });
  };

  const confirmClearAction = async () => {
    setConfirmClear(null);
    await clearCaseData();
  };

  const confirmDeleteAction = () => {
    if (!confirmDelete) return;
    const { groupId, stepId } = confirmDelete;
    if (stepId) {
      const group = caseGroups.find((g) => g.groupId === groupId);
      if (group && group.steps.length <= 1) {
        caseGroupRemove(groupId);
      } else {
        caseStepRemove(groupId, stepId);
      }
    }
    setConfirmDelete(null);
  };

  const renderMetaTable = (blockMeta: MetaHeader, blockKey: string) => {
    const editKey = metaEditKey(blockKey);
    const tdStyle = (bold = false, center = true) => ({
      border: "1px solid #000",
      padding: "4px",
      fontWeight: bold ? "bold" : "normal",
      textAlign: center ? ("center" as const) : ("left" as const),
      verticalAlign: "middle" as const,
    });
    const editableStyle = {
      border: "1px solid #000",
      padding: "4px",
      wordWrap: "break-word" as const,
      outline: "none",
      cursor: "text",
    };
    const labelStyle = { ...tdStyle(true), width: "15%" };
    const span2Style = { ...editableStyle, width: "35%" };
    const span4Style = { ...editableStyle, width: "35%" };
    const span7Style = { ...editableStyle, width: "85%" };
    const span2LabelStyle = { ...tdStyle(true), width: "15%" };
    const span4LabelStyle = { ...tdStyle(true), width: "15%" };

    return (
      <table className="w-full" style={{ borderCollapse: "collapse", marginBottom: 8, tableLayout: "fixed" }}>
        <tbody>
          <tr>
            <td style={labelStyle}>系统名称</td>
            <td colSpan={2} style={span2Style} onClick={() => startEditCell(editKey, undefined, "system", blockMeta.system)}>
              {editingCell?.groupId === editKey && editingCell?.field === "system" ? (
                <input className="cell-edit" value={cellValue} onChange={(e) => setCellValue(e.target.value)} onBlur={commitEditCell} autoFocus />
              ) : blockMeta.system || ""}
            </td>
            <td style={labelStyle}>测试点标识</td>
            <td colSpan={4} style={{ ...span4Style, cursor: "default" }} title="由该块功能点标识推导（3 段 base），不在此编辑">
              {blockMeta.testPointId || ""}
            </td>
          </tr>
          <tr>
            <td style={labelStyle}>测试点</td>
            <td colSpan={7} style={{ ...span7Style, cursor: "default" }} title="该块页面名，由功能点表列 7 推导，不在此编辑">
              {blockMeta.testPoint || ""}
            </td>
          </tr>
          <tr>
            <td style={labelStyle}>测试人员</td>
            <td colSpan={7} style={span7Style} onClick={() => startEditCell(editKey, undefined, "testers", blockMeta.testers)}>
              {editingCell?.groupId === editKey && editingCell?.field === "testers" ? (
                <input className="cell-edit" value={cellValue} onChange={(e) => setCellValue(e.target.value)} onBlur={commitEditCell} autoFocus />
              ) : blockMeta.testers || ""}
            </td>
          </tr>
          <tr>
            <td style={labelStyle}>委托单位人员</td>
            <td colSpan={7} style={span7Style} onClick={() => startEditCell(editKey, undefined, "clientStaff", blockMeta.clientStaff)}>
              {editingCell?.groupId === editKey && editingCell?.field === "clientStaff" ? (
                <input className="cell-edit" value={cellValue} onChange={(e) => setCellValue(e.target.value)} onBlur={commitEditCell} autoFocus />
              ) : blockMeta.clientStaff || ""}
            </td>
          </tr>
          <tr>
            <td style={labelStyle}>开发单位人员</td>
            <td colSpan={7} style={span7Style} onClick={() => startEditCell(editKey, undefined, "developerStaff", blockMeta.developerStaff)}>
              {editingCell?.groupId === editKey && editingCell?.field === "developerStaff" ? (
                <input className="cell-edit" value={cellValue} onChange={(e) => setCellValue(e.target.value)} onBlur={commitEditCell} autoFocus />
              ) : blockMeta.developerStaff || ""}
            </td>
          </tr>
          <tr>
            <td style={span2LabelStyle}>初次测试时间</td>
            <td colSpan={2} style={span2Style} onClick={() => startEditCell(editKey, undefined, "firstTestDate", blockMeta.firstTestDate)}>
              {editingCell?.groupId === editKey && editingCell?.field === "firstTestDate" ? (
                <input className="cell-edit" value={cellValue} onChange={(e) => setCellValue(e.target.value)} onBlur={commitEditCell} autoFocus />
              ) : blockMeta.firstTestDate || ""}
            </td>
            <td style={span4LabelStyle}>回归测试时间</td>
            <td colSpan={4} style={span4Style} onClick={() => startEditCell(editKey, undefined, "regressionDate", blockMeta.regressionDate)}>
              {editingCell?.groupId === editKey && editingCell?.field === "regressionDate" ? (
                <input className="cell-edit" value={cellValue} onChange={(e) => setCellValue(e.target.value)} onBlur={commitEditCell} autoFocus />
              ) : blockMeta.regressionDate || ""}
            </td>
          </tr>
          <tr>
            <td style={labelStyle}>测试结论判定规则</td>
            <td colSpan={7} style={{ ...span7Style, cursor: "default" }}>
              <div style={{ fontSize: 12, lineHeight: 1.6 }}>{DEFAULT_CONCLUSION_RULE}</div>
            </td>
          </tr>
          <tr>
            <td style={labelStyle}>预置条件</td>
            <td colSpan={7} style={span7Style} onClick={() => startEditCell(editKey, undefined, "precondition", blockMeta.precondition)}>
              {editingCell?.groupId === editKey && editingCell?.field === "precondition" ? (
                <textarea className="cell-edit" value={cellValue} onChange={(e) => setCellValue(e.target.value)} onBlur={commitEditCell} autoFocus rows={2} style={{ width: "100%", minHeight: 40 }} />
              ) : blockMeta.precondition || ""}
            </td>
          </tr>
        </tbody>
      </table>
    );
  };

  const renderDataTable = (groups: CaseGroupView[]) => {
    const thStyle = (w: number) => ({
      border: "1px solid #000",
      padding: "4px",
      fontWeight: "bold",
      textAlign: "center" as const,
      verticalAlign: "middle" as const,
      width: `${w}%`,
    });
    const tdBase = (w?: number) => ({
      border: "1px solid #000",
      padding: "4px",
      textAlign: "center" as const,
      verticalAlign: "middle" as const,
      width: w ? `${w}%` : undefined,
    });

    return (
      <div style={{ overflowX: "auto" }}>
      <table className="w-full" style={{ borderCollapse: "collapse", tableLayout: "fixed", minWidth: CASE_TABLE_MIN_WIDTH }}>
        <thead>
          <tr>
            <th style={thStyle(COL_WIDTHS[0])}>用例编号</th>
            <th style={thStyle(COL_WIDTHS[1])}>测试内容</th>
            <th style={thStyle(COL_WIDTHS[2])}>步骤</th>
            <th style={thStyle(COL_WIDTHS[3])}>输入及操作说明</th>
            <th style={thStyle(COL_WIDTHS[4])}>预期结果</th>
            <th style={thStyle(COL_WIDTHS[5])}>初次测试结果</th>
            <th style={thStyle(COL_WIDTHS[6])}>回归测试结果</th>
            <th style={thStyle(COL_WIDTHS[7])}>测试结论</th>
            <th style={thStyle(COL_WIDTHS[8])}>操作</th>
          </tr>
        </thead>
        <tbody>
          {groups.map((group) =>
            group.steps.map((step, sIdx) => {
              const isFirst = sIdx === 0;
              const rowSpan = group.steps.length || 1;
              const isEditingGroup = editingCell?.groupId === group.groupId && !editingCell.stepId;
              const isEditingStep = editingCell?.groupId === group.groupId && editingCell.stepId === step.stepId;

              const renderCell = (field: string, value: string, isTextarea = false) => {
                const isEditing = isEditingStep && editingCell?.field === field;
                if (isEditing) {
                  if (isTextarea) {
                    return (
                      <textarea
                        className="cell-edit"
                        value={cellValue}
                        onChange={(e) => setCellValue(e.target.value)}
                        onBlur={commitEditCell}
                        autoFocus
                        rows={2}
                        style={{ width: "100%", minHeight: 30 }}
                      />
                    );
                  }
                  return <input className="cell-edit" value={cellValue} onChange={(e) => setCellValue(e.target.value)} onBlur={commitEditCell} autoFocus />;
                }
                return (
                  <span onClick={() => startEditCell(group.groupId, step.stepId, field, value)} style={{ cursor: "text" }}>
                    {value || ""}
                  </span>
                );
              };

              const renderGroupCell = (field: string, value: string, rowSpanAttr?: number) => {
                const isEditing = isEditingGroup && editingCell?.field === field;
                const content = isEditing ? (
                  <input className="cell-edit" value={cellValue} onChange={(e) => setCellValue(e.target.value)} onBlur={commitEditCell} autoFocus />
                ) : (
                  <>
                    <span onClick={() => startEditCell(group.groupId, undefined, field, value)} style={{ cursor: "text" }}>{value || ""}</span>
                    {/* ⛔ 2026-11-10 用户诉求「取消蓝色的字」：content 列不再渲染场景名/优先级蓝色标签。
                        理由：① 用户列举的「列表默认展示 P0」「查询条件-流程名称 P1」是同一个蓝字块，
                        只去 priority 不满足诉求；② 产物中仅少数行有该标签、其余为空 ⇒ 同列有的显示有的不显示，
                        呈现自相矛盾；③ scenarioName 是**字段级标签**（如「列表默认展示」「查询条件-用户名」），
                        与「测试内容」列承载的**业务动作名**（「查询」「列表展示」「新增」）语义不同层，
                        且实测混入 DOM 片段（提示文字被当成字段名）；④ 数据不丢 —— scenarioName/priority
                        仍保留在 CaseGroupView/CaseRowView 中（详情与导出仍可查看），只是不在列表列上渲染。
                        ⚠ 下方 needs_review 的「待复核」标记必须保留：它是待复核的可见性信号，不是装饰字。 */}
                    {field === "content" && group.needsReview && <div title={group.reviewReason}><Tag tone="warn">待复核</Tag></div>}
                  </>
                );
                const sourceTitle = field === "caseNo" ? buildSourceTitle(group.batchId) : undefined;
                return rowSpanAttr ? <td rowSpan={rowSpanAttr} style={tdBase()} title={sourceTitle}>{content}</td> : <td style={tdBase()} title={sourceTitle}>{content}</td>;
              };

              return (
                <tr key={`${group.groupId}-${step.stepId}`}>
                  {isFirst && (
                    <>
                      {renderGroupCell("caseNo", group.caseNo, rowSpan)}
                      {renderGroupCell("content", group.content, rowSpan)}
                    </>
                  )}
                  <td style={{ ...tdBase(COL_WIDTHS[2]), fontWeight: "bold" }}>
                    {renderCell("stepNumber", step.stepNumber)}
                  </td>
                  <td style={{ ...tdBase(), textAlign: "left" }}>
                    {renderCell("operation", step.operation, true)}
                  </td>
                  <td style={{ ...tdBase(), textAlign: "left" }}>
                    {renderCell("expected", step.expected, true)}
                  </td>
                  <td style={tdBase()}>{renderCell("firstResult", step.firstResult)}</td>
                  <td style={tdBase()}>{renderCell("regressionResult", step.regressionResult)}</td>
                  <td style={tdBase()}>{renderCell("conclusion", step.conclusion)}</td>
                  <td style={tdBase(COL_WIDTHS[8])}>
                    <div style={{ display: "flex", gap: 4, justifyContent: "center" }}>
                      <Button size="sm" onClick={() => handleAddStep(group.groupId, step.stepId)} title="在下方添加步骤">
                        +
                      </Button>
                      <Button size="sm" variant="dng" onClick={() => handleDeleteStep(group.groupId, step.stepId)} title="删除此步骤">
                        ×
                      </Button>
                    </div>
                  </td>
                </tr>
              );
            })
          )}
          {groups.length === 0 && (
            <tr>
              <td colSpan={9} style={{ border: "1px solid #000", padding: "32px 20px", textAlign: "center", color: "var(--mut, #888)" }}>
                {pipelineLoading ? (
                  <div style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 8 }}>
                    <div style={{ width: 24, height: 24, border: "2px solid #2563eb", borderTopColor: "transparent", borderRadius: "50%", animation: "spin 0.8s linear infinite" }} />
                    <div style={{ fontWeight: 500, color: "var(--pri, #2563eb)" }}>正在生成测试用例，请稍候...</div>
                  </div>
                ) : (
                  "暂无测试用例，请先生成或添加"
                )}
              </td>
            </tr>
          )}
          {/* ⛔ 2026-11-14 按金标准原件实解析校准：58 块里 57 块只有 **1 行**「软件截图」，
              仅 Sheet1 首块是 2 行 ⇒ 新件统一 1 行，旧库已存在的多行原样保留（不截断不补齐）。
              占位内容取自**该块**的 screenshotRef，与导出件共用同一个 resolveScreenshotRows。 */}
          {groups.length > 0 && (
            <tr>
              <td colSpan={9} style={{ border: "1px solid #000", padding: "16px 8px", textAlign: "left", color: "var(--mut, #888)", fontSize: 13 }}>
                {resolveScreenshotRows(groups.find((group) => group.screenshotRef)?.screenshotRef).map((line, index) => (
                  <div
                    key={`screenshot-${index}-${line}`}
                    style={index === 0 ? { fontWeight: 500, color: "var(--mut, #64748b)" } : { marginTop: 6 }}
                  >
                    {line}
                  </div>
                ))}
              </td>
            </tr>
          )}
        </tbody>
      </table>
      </div>
    );
  };

  return (
    <>
      <div className="ph">
        <div>
          <h2>④ 测试用例</h2>
          <div className="sub">Meta 头 + 可编辑表格 + 按模块分组 + AI 辅助</div>
        </div>
        <div className="row">
          <Button variant="pri" onClick={() => openModal('config')}>⚙ 配置</Button>
          <Button
            onClick={() => openModal('selectModule')}
            disabled={featureRows.length === 0}
            title={featureRows.length === 0 ? "请先在屏③ 功能点审核生成并确认功能点表" : "选择要生成用例的模块"}
          >
            📋 选择模块（已选 {caseSelectedModules.length}）
          </Button>
          <Button
            variant="pri"
            disabled={pipelineLoading || caseSelectedModules.length === 0}
            onClick={handleGenerateSelected}
            title="至少选中 1 个模块才能生成"
          >
            {pipelineLoading ? "⏳ 生成中..." : "生成选中"}
          </Button>
          <Button
            variant="pri"
            disabled={pipelineLoading || caseSelectedModules.length === 0}
            onClick={handleRegenerateSelected}
            title="定点替换选中模块的功能点用例，不影响其他模块"
          >
            {pipelineLoading ? "⏳ 重新生成中..." : "重新生成选中模块"}
          </Button>
          <Button
            variant="pri"
            disabled={pipelineLoading}
            onClick={handleGenerateAll}
          >
            {pipelineLoading ? "⏳ 全部生成中..." : "全部生成"}
          </Button>
          <Button
            variant="dng"
            disabled={pipelineLoading}
            onClick={handleClearCaseData}
            title="清空当前项目下所有子系统已生成的测试用例数据（功能点、执行结果不受影响）"
          >
            🧹 清空本项目用例
          </Button>
          <Button onClick={() => caseGroupAdd()} title="添加新用例分组">
            + 新用例
          </Button>
          <Toggle on={caseAiOn} onChange={(v) => caseToggleAi(v)} label="AI 辅助" />
          <Toggle on={readOnlyClickPolicy === 'allow_all'} onChange={(v) => setReadOnlyClickPolicy(v ? 'allow_all' : 'strict')} label="只读点击：放行" />
          <Button
            onClick={() => importFileRef.current?.click()}
            disabled={pipelineLoading}
            title="导入金标准结构的 .xls/.xlsx；兼容双布局 meta、R0、判定规则跨行、1/2 行截图位、已填交付值、重复编号"
          >
            导入 Excel
          </Button>
          <Button
            onClick={handleExportXls}
            disabled={caseGroups.length === 0}
            title={caseGroups.length === 0 ? "无当前有效用例，不能导出" : "按金标准四级结构导出（每块自带 meta 头）"}
          >
            导出 Excel
          </Button>
          <Button
            onClick={handleCopyToExcel}
            disabled={caseGroups.length === 0}
            title={caseGroups.length === 0 ? "表格未渲染，不能复制" : "写 HTML + TSV 双格式；粘贴保留列结构与合并单元格"}
          >
            📋 复制到 Excel
          </Button>
          <Button onClick={handleApplyMetaToExcel} title="把当前配置写入 Excel 顶部可编辑行（空值不覆盖已有值）">
            应用配置到 Excel
          </Button>
          <input
            ref={importFileRef}
            type="file"
            accept=".xls,.xlsx"
            style={{ display: "none" }}
            onChange={handleImportFile}
            data-testid="case-import-file"
          />
        </div>
      </div>

      {pipelineLoading && (
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: "12px",
            padding: "12px 16px",
            marginBottom: "12px",
            borderRadius: "6px",
            backgroundColor: "rgba(37, 99, 235, 0.08)",
            border: "1px solid rgba(37, 99, 235, 0.25)",
            color: "var(--pri, #2563eb)",
          }}
        >
          <div
            style={{
              width: "18px",
              height: "18px",
              border: "2px solid rgba(37, 99, 235, 0.3)",
              borderTopColor: "#2563eb",
              borderRadius: "50%",
              animation: "spin 0.8s linear infinite",
              flexShrink: 0,
            }}
          />
          <div style={{ flex: 1 }}>
            <div style={{ fontWeight: 600, fontSize: "14px" }}>测试用例生成中...</div>
            <div style={{ fontSize: "12px", color: "var(--mut, #64748b)", marginTop: "2px" }}>
              正在执行页面特征探索、提取表单字段/操作入口并构建标准测试用例矩阵，请稍候...
            </div>
          </div>
        </div>
      )}

      <div className="row" style={{ marginBottom: 8 }}>
        <span style={{ fontSize: 13, color: "var(--mut)" }}>
          用例列表（{caseGroups.length} 个用例分组 · {caseGroups.reduce((sum, g) => sum + g.steps.length, 0)} 个步骤）
        </span>
        {requiredCoverageKeys.size > 0 && (
          <span title={`覆盖键维度（与产物同源口径，非 G-1 功能点覆盖率）\n批次: ${caseGroups.find((group) => group.batchId)?.batchId ?? '当前批次'}\n系统: ${metaHeader.system || '当前系统'}`}>
            <Tag tone="info">覆盖键 {observedCoverageKeys.size}/{requiredCoverageKeys.size}</Tag>
          </span>
        )}
        {needsReviewCount > 0 && <Tag tone="warn">待复核 {needsReviewCount}</Tag>}
        {uncoveredSummary.count > 0 && <Tag tone="warn">未产出用例 {uncoveredSummary.count}</Tag>}
        <span style={{ marginLeft: "auto" }} />
        {caseAiOn && <Tag tone="info">AI 辅助已开启</Tag>}
        {isStaleGeneration && <Tag tone="warn">用例产物已失效 {staleCaseCount}</Tag>}
        {blockingMessages.length > 0 && <Tag tone="warn">阻塞问题 {blockingMessages.length}</Tag>}
        {isExecutable && <Tag tone="ok">可执行</Tag>}
        {caseGenerations.length > 0 && (
          <Button size="sm" onClick={() => setShowGenHistory((v) => !v)} title="查看每组用例的生成批次来源（batchId / 模式 / AI 配置）">
            生成批次记录 {caseGenerations.length}
          </Button>
        )}
      </div>

      {/* ⛔ 2026-11-03：代际失效提示（用例产物与当前功能点表不是同一代）——
          真实事故：功能点表换代后旧代用例滞留，用户看到「用例与功能点对不上」却无任何说明。 */}
      {isStaleGeneration && (
        <div
          style={{
            marginBottom: 12,
            padding: "10px 12px",
            borderRadius: 8,
            border: "1px solid rgba(217, 119, 6, 0.35)",
            background: "rgba(217, 119, 6, 0.08)",
            color: "var(--mut, #64748b)",
            fontSize: 12,
            lineHeight: 1.7,
          }}
        >
          <div style={{ fontWeight: 600, color: "#b45309", marginBottom: 2 }}>
            ⚠ 当前用例产物与「功能点审核」不是同一代，已失效
          </div>
          有 {staleCaseCount} 个用例组的编号不在当前功能点表中（功能点已重新生成）。
          请回到「功能点审核」页重新确认功能点，然后点击「全部生成」重新生成用例。
        </div>
      )}

      {/* ⚠ 2026-11-12 批7（T7-02）：**功能点级未覆盖的显式提示** ——
          「有 N 个功能点没产出用例」必须在首屏可见（真实事故：10 个功能点里 4 个一条用例都没有，
          而用例表内没有任何痕迹 ⇒ 用户以为「全部生成成功」）。逐条明细仍在下方阻塞面板里展开。 */}
      {uncoveredSummary.count > 0 && (
        <div
          style={{
            marginBottom: 12,
            padding: "10px 12px",
            borderRadius: 8,
            border: "1px solid rgba(217, 119, 6, 0.35)",
            background: "rgba(217, 119, 6, 0.08)",
            color: "var(--mut, #64748b)",
            fontSize: 12,
            lineHeight: 1.7,
          }}
        >
          <div style={{ fontWeight: 600, color: "#b45309", marginBottom: 2 }}>
            ⚠ {summarizeUncoveredText(uncoveredSummary)}
          </div>
          {uncoveredSummary.reasonSummary.length > 0 && (
            <div>原因摘要：{uncoveredSummary.reasonSummary.join("；")}</div>
          )}
          <div>这些功能点不会出现在用例表中 —— 请补齐证据或修正功能点入口后重新生成。</div>
        </div>
      )}

      {/* ⭐ 2026-11-27：五类覆盖决策的一行摘要 —— 让「为什么某类没覆盖」在首屏可见、
          可点开批次记录查看逐类依据。仅呈现后端已落库的决策，零伪造。 */}
      {coverageDecisionSummary.hasNonCovered && caseGenerations.length > 0 && (
        <div
          style={{
            marginBottom: 12,
            padding: "8px 12px",
            borderRadius: 8,
            border: "1px solid var(--bd, #eee)",
            background: "var(--card, rgba(0,0,0,0.02))",
            color: "var(--mut, #64748b)",
            fontSize: 12,
            lineHeight: 1.7,
          }}
        >
          <span style={{ fontWeight: 500 }}>五类覆盖决策：</span>
          {coverageDecisionSummary.categories.map((category) => formatCoverageCategoryLine(category)).join("　|　")}
          <button
            type="button"
            onClick={() => setShowGenHistory(true)}
            style={{ background: "none", border: "none", padding: "0 0 0 8px", cursor: "pointer", color: "var(--pri, #2563eb)", fontSize: 12 }}
          >
            查看依据
          </button>
        </div>
      )}

      {showGenHistory && caseGenerations.length > 0 && (
        <Card title="生成批次记录（每组用例可追溯其生成来源）" style={{ marginBottom: 16 }}>
          <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 13 }}>
            <thead>
              <tr style={{ textAlign: "left", color: "var(--mut)" }}>
                <th style={{ padding: "4px 8px" }}>批次 ID</th>
                <th style={{ padding: "4px 8px" }}>模式</th>
                <th style={{ padding: "4px 8px" }}>AI 配置</th>
                <th style={{ padding: "4px 8px" }}>scope</th>
                <th style={{ padding: "4px 8px" }}>本批功能点</th>
              </tr>
            </thead>
            <tbody>
              {caseGenerations.map((gen) => (
                <tr key={gen.batchId} style={{ borderTop: "1px solid var(--bd, #eee)" }}>
                  <td style={{ padding: "4px 8px", fontFamily: "monospace" }}>{gen.batchId}</td>
                  <td style={{ padding: "4px 8px" }}>{gen.mode === "ai" ? "AI 辅助" : "无 AI"}</td>
                  <td style={{ padding: "4px 8px" }}>{gen.aiConfigId ?? "无"}</td>
                  <td style={{ padding: "4px 8px" }}>{gen.scope}{gen.regenerateSelected ? " · 定点重生成" : ""}</td>
                  <td style={{ padding: "4px 8px" }}>{gen.orderedFeatureIds?.length ?? 0}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {/* ⭐ 2026-11-27：五类覆盖决策可见性 —— 展示每类 covered/not_applicable/needs_review 的
              功能点数，以及非 covered 的具体依据（后端已落库，前端此前未消费）。
              依据按类别聚合去重；纯呈现，不改生成逻辑、不伪造场景（PRD O-9）。 */}
          {coverageDecisionSummary.featureCount > 0 && (
            <details style={{ marginTop: 12, fontSize: 12, color: "var(--mut, #64748b)" }}>
              <summary style={{ cursor: "pointer", fontWeight: 600, color: "var(--pri, #2563eb)" }}>
                五类覆盖决策与依据（{coverageDecisionSummary.featureCount} 个功能点）
              </summary>
              <div style={{ paddingTop: 8, lineHeight: 1.8 }}>
                {coverageDecisionSummary.categories.map((category) => (
                  <div key={category.category} style={{ marginBottom: 6 }}>
                    <div style={{ fontWeight: 500 }}>{formatCoverageCategoryLine(category)}</div>
                    {category.basis.length > 0 && (
                      <div style={{ paddingLeft: 12, color: "var(--mut, #64748b)" }}>
                        {category.basis.map((basis, index) => (
                          <div key={`${category.category}-${index}`}>{basis}</div>
                        ))}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            </details>
          )}
        </Card>
      )}

      {blockingMessages.length > 0 && (
        <div
          style={{
            marginBottom: 12,
            padding: "10px 12px",
            borderRadius: 8,
            border: "1px solid rgba(217, 119, 6, 0.35)",
            background: "rgba(217, 119, 6, 0.08)",
            fontSize: 12,
          }}
        >
          {/* ⛔ 2026-11-06 真机取证修正：旧实现把 90 条 needs_review 明细**红字平铺**在首屏，
              真正的用例表格被挤到屏幕下方 ⇒ 用户误以为「生成出来的东西很烂」。
              现改为：**按原因归类聚合**（通常 2~5 行），展开才逐条看。判据是文案的结构前缀，零系统指纹。 */}
          <button
            type="button"
            onClick={() => setShowBlockingDetail((v) => !v)}
            style={{
              background: "none",
              border: "none",
              padding: 0,
              cursor: "pointer",
              color: "#b45309",
              fontWeight: 600,
              fontSize: 12,
              textAlign: "left",
            }}
          >
            {showBlockingDetail ? '▾' : '▸'} {summarizeBlockingReasons(blockingReasonGroups, uncoveredSummary.count)}
          </button>
          {showBlockingDetail && (
            <div style={{ marginTop: 8, color: "var(--dng, #b91c1c)", lineHeight: 1.7 }}>
              {blockingReasonGroups.map((group) => {
                // ⚠️ AC-49：「同类原因聚合展开」⇒ 族内明细默认也只显示前 3 条，
                //   否则展开后仍是 N 条平铺（真机：90 条红字把用例表挤到屏幕下方）。
                const expanded = expandedBlockingGroups.includes(group.key);
                const visible = expanded ? group.items : group.items.slice(0, 3);
                const rest = group.items.length - visible.length;
                return (
                  <div key={group.key} style={{ marginBottom: 6 }}>
                    <div style={{ fontWeight: 500 }}>
                      · {group.title}（{group.count}）
                    </div>
                    {visible.map((item, index) => (
                      <div key={`${group.key}-${index}`} style={{ paddingLeft: 12, color: "var(--mut, #64748b)" }}>
                        {item}
                      </div>
                    ))}
                    {rest > 0 && (
                      <button
                        type="button"
                        onClick={() => setExpandedBlockingGroups((prev) => (
                          prev.includes(group.key)
                            ? prev.filter((key) => key !== group.key)
                            : [...prev, group.key]
                        ))}
                        style={{
                          background: 'none', border: 'none', padding: 0, marginLeft: 12,
                          cursor: 'pointer', color: '#b45309', fontSize: 12, textAlign: 'left',
                        }}
                      >
                        {expanded ? '收起该类明细' : `…还有 ${rest} 条，点击展开`}
                      </button>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {filteredModules.map((moduleName) => {
        const blockGroups = groupedByModule.get(moduleName) || [];
        return (
          <Card key={moduleName} title={`模块: ${moduleName}`} style={{ marginBottom: 16 }}>
            {renderMetaTable(blockMetaOf(moduleName, blockGroups), moduleName)}
            {renderDataTable(blockGroups)}
          </Card>
        );
      })}

      {filteredModules.length === 0 && caseGroups.length > 0 && (
        <Card title="测试用例" style={{ marginBottom: 16 }}>
          {renderMetaTable(blockMetaOf("", caseGroups), "")}
          {renderDataTable(caseGroups)}
        </Card>
      )}

      <Modal
        open={isModalOpen('config')}
        onClose={closeModal}
        title="⚙ 用例配置"
        footer={
          <>
            <Button onClick={closeModal}>取消</Button>
            <Button variant="pri" onClick={handleSaveMeta}>应用配置到 Excel</Button>
          </>
        }
      >
        <div className="field">
          <label>系统名称</label>
          <input className="text-input" value={metaForm.system} onChange={(e) => editMetaField('system', e.target.value)} />
        </div>
        <div className="field">
          <label>测试点 ID</label>
          <input className="text-input" value={metaForm.testPointId} onChange={(e) => editMetaField('testPointId', e.target.value)} />
        </div>
        <div className="field">
          <label>测试点</label>
          <input className="text-input" value={metaForm.testPoint} onChange={(e) => editMetaField('testPoint', e.target.value)} />
        </div>
        <div className="field">
          <label>测试人员</label>
          <input className="text-input" value={metaForm.testers} onChange={(e) => editMetaField('testers', e.target.value)} />
        </div>
        <div className="field">
          <label>委托单位人员</label>
          <input className="text-input" value={metaForm.clientStaff} onChange={(e) => editMetaField('clientStaff', e.target.value)} />
        </div>
        <div className="field">
          <label>开发单位人员</label>
          <input className="text-input" value={metaForm.developerStaff} onChange={(e) => editMetaField('developerStaff', e.target.value)} />
        </div>
        <div className="field">
          <label>初次测试时间</label>
          <input className="text-input" value={metaForm.firstTestDate} onChange={(e) => editMetaField('firstTestDate', e.target.value)} />
        </div>
        <div className="field">
          <label>回归测试时间</label>
          <input className="text-input" value={metaForm.regressionDate} onChange={(e) => editMetaField('regressionDate', e.target.value)} />
        </div>
        <div className="field">
          <label>测试结论判定规则</label>
          <textarea className="text-input" value={metaForm.conclusionRule} onChange={(e) => editMetaField('conclusionRule', e.target.value)} rows={2} style={{ width: "100%" }} placeholder="两行规则可用换行分隔" />
        </div>
        <div className="field">
          <label>预置条件</label>
          <textarea className="text-input" value={metaForm.precondition} onChange={(e) => editMetaField('precondition', e.target.value)} rows={3} style={{ width: "100%" }} />
        </div>
      </Modal>

      <Modal
        open={isModalOpen('selectModule')}
        onClose={closeModal}
        title="📋 选择生成用例的模块"
        footer={
          <>
            <Button onClick={closeModal}>取消</Button>
            <Button variant="pri" onClick={handleApplySelection}>确认选择（已选 {caseSelectedModules.length} 个）</Button>
          </>
        }
      >
        <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
          {/* 搜索与快捷操作栏 */}
          <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
            <input
              type="text"
              className="text-input"
              style={{ flex: 1, minWidth: 160 }}
              placeholder="🔍 搜索主模块或子模块名称..."
              value={moduleSearchQuery}
              onChange={(e) => setModuleSearchQuery(e.target.value)}
            />
            <Button size="sm" onClick={handleSelectAllModules}>全选</Button>
            <Button size="sm" onClick={handleInvertModuleSelection}>反选</Button>
            <Button size="sm" onClick={handleClearModuleSelection}>清空</Button>
          </div>

          {/* 统计提示 */}
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", fontSize: 13, color: "var(--mut)" }}>
            <span>已选 <strong>{caseSelectedModules.length}</strong> / {allSubModuleNames.length} 个子模块</span>
            <span>覆盖 <strong>{selectedFeaturePointsCount}</strong> / {featureRows.length} 个功能点</span>
          </div>

          {/* 已选模块标签列表 */}
          {caseSelectedModules.length > 0 && (
            <div style={{ display: "flex", flexWrap: "wrap", gap: 4, maxHeight: 80, overflowY: "auto", padding: "6px 8px", background: "var(--bg-subtle, #f8f9fa)", borderRadius: 6, border: "1px solid var(--bd, #e5e7eb)" }}>
              {caseSelectedModules.map((mod) => (
                <Tag key={mod} tone="info">
                  {mod}
                  <span
                    style={{ marginLeft: 4, cursor: "pointer", fontWeight: "bold" }}
                    onClick={(e) => {
                      e.stopPropagation();
                      handleToggleSubModule(mod);
                    }}
                    title="移除"
                  >
                    ×
                  </span>
                </Tag>
              ))}
            </div>
          )}

          {/* 模块分组卡片列表 */}
          <div style={{ maxHeight: 320, overflowY: "auto", display: "flex", flexDirection: "column", gap: 8, paddingRight: 4 }}>
            {filteredModuleTree.length === 0 ? (
              <div style={{ textAlign: "center", padding: 24, color: "var(--mut)", fontSize: 13 }}>
                未搜索到匹配的模块
              </div>
            ) : (
              filteredModuleTree.map((main) => {
                const subNames = main.subModules.map((s) => s.name);
                const allSelected = subNames.length > 0 && subNames.every((n) => caseSelectedModules.includes(n));
                const someSelected = subNames.some((n) => caseSelectedModules.includes(n)) && !allSelected;
                const totalMainCount = main.subModules.reduce((acc, s) => acc + s.count, 0);

                return (
                  <div
                    key={main.mainName}
                    style={{
                      border: "1px solid var(--bd, #e5e7eb)",
                      borderRadius: 8,
                      padding: "8px 12px",
                      background: "var(--card-bg, #fff)",
                    }}
                  >
                    <div
                      style={{
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "space-between",
                        cursor: "pointer",
                        userSelect: "none",
                        paddingBottom: 6,
                        borderBottom: "1px solid var(--bd, #f0f0f0)",
                        marginBottom: 6,
                      }}
                      onClick={() => handleToggleMainModule(subNames)}
                    >
                      <label style={{ display: "flex", alignItems: "center", gap: 6, cursor: "pointer", fontWeight: 600, fontSize: 13 }}>
                        <input
                          type="checkbox"
                          checked={allSelected}
                          ref={(el) => {
                            if (el) el.indeterminate = someSelected;
                          }}
                          onChange={() => handleToggleMainModule(subNames)}
                          onClick={(e) => e.stopPropagation()}
                        />
                        <span>{main.mainName}</span>
                      </label>
                      <span style={{ fontSize: 12, color: "var(--mut)" }}>
                        {main.subModules.length} 个子模块 · {totalMainCount} 个功能点
                      </span>
                    </div>

                    <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
                      {main.subModules.map((sub) => {
                        const isChecked = caseSelectedModules.includes(sub.name);
                        return (
                          <div
                            key={sub.name}
                            onClick={() => handleToggleSubModule(sub.name)}
                            style={{
                              display: "inline-flex",
                              alignItems: "center",
                              gap: 6,
                              padding: "4px 8px",
                              borderRadius: 4,
                              fontSize: 12,
                              cursor: "pointer",
                              userSelect: "none",
                              border: isChecked ? "1px solid var(--pri, #2563eb)" : "1px solid var(--bd, #e5e7eb)",
                              background: isChecked ? "var(--pri-subtle, #eff6ff)" : "var(--bg, #fff)",
                              color: isChecked ? "var(--pri, #1d4ed8)" : "inherit",
                            }}
                          >
                            <input
                              type="checkbox"
                              checked={isChecked}
                              onChange={() => handleToggleSubModule(sub.name)}
                              onClick={(e) => e.stopPropagation()}
                            />
                            <span>{sub.name}</span>
                            <span style={{ color: "var(--mut)", fontSize: 11 }}>({sub.count})</span>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </div>
      </Modal>

      <ConfirmDialog
        open={confirmDelete?.open ?? false}
        onClose={() => setConfirmDelete(null)}
        onConfirm={confirmDeleteAction}
        title="删除确认"
        message="确定要删除此步骤吗？如果是最后一个步骤，整个用例分组将被移除。"
        danger
      />

      <ConfirmDialog
        open={confirmClear?.open ?? false}
        onClose={() => setConfirmClear(null)}
        onConfirm={confirmClearAction}
        title="清空用例数据确认"
        message="将清空当前项目下所有子系统已生成的测试用例数据（case_tables / case_generations / case_generation_results）。功能点表、执行结果、模块树不受影响。此操作不可恢复，确定继续？"
        danger
      />
    </>
  );
}
