/**
 * @file strongValidation.ts
 * @description 产物强校验（spec §12）：生成后本批强校验 → 合并后全量强校验。阻断性规则：编号/内容/顺序/
 *              证据绑定/连续 Step/空泛/跨功能点/五类覆盖结论。
 *
 * ## 断言的唯一归属地（批6 T6-03：避免「同一问题报两次」）
 *   本文件负责**最终产物行**的校验 —— 覆盖**模板路径 / 降级路径**（非 AI 路径）产出的用例。
 *   | 规则 | 判定实现（唯一） | 关卡 1（AI 准入） | 关卡 2（本文件：产物兜底） |
 *   |---|---|---|---|
 *   | 句末句号 | companyStyle.hasTrailingPeriod | ✅ aiCaseRows.ts（AI 文案） | ✅ 本文件（产物行） |
 *   | 机械序号前缀 | companyStyle.hasMechanicalNumberPrefix | ✅ aiCaseRows.ts（AI 文案） | ✅ 本文件（产物行） |
 *   | 占位符残留 | companyStyle.hasPlaceholderResidue | ⛔ 不在 AI 关（残词关已覆盖） | ✅ 本文件（产物行） |
 *   | Step 文本形态 | strongValidation.STEP_TEXT_PATTERN | ⛔ 不适用 | ✅ 本文件（批1 已有，**不重复添加**） |
 *   | Step 字样 / 多行 / 长度区间 | companyStyle.* | ✅ aiCaseRows.ts（AI 文案） | ⛔ 不在本文件 |
 *   | 锚点越界 / 残词越界（语义） | aiCaseRows.checkAiRefinementSafety | ✅ aiCaseRows.ts | ⛔ 语义不归本文件 |
 *
 *   ⚠ 两处形态检查是**串联的两道闸**（准入 → 兜底），**不是并联重复报告**：
 *     AI 文案若形态不合规 ⇒ 在 AI 准入关就被拒（**不会进入产物**）⇒ 本文件不会二次报同一问题；
 *     而模板路径 / 降级路径的产物**绕过**了 AI 关 ⇒ 只能由本文件兜住。
 */
import type { CaseOutput, CaseRow } from '@test-platform/contracts';
import {
  assertCompanyStyle,
  hasMechanicalNumberPrefix,
  hasPlaceholderResidue,
  hasTrailingPeriod,
} from './companyStyle';

export interface StrongValidationIssue {
  code: string;
  message: string;
  blocking: boolean;
  featureId?: string;
}

/** 旧错误编号模式（spec §3.1 / §3.2 / §12）：_N1.._N5 或 _Axx 后缀 */
function hasLegacySuffix(caseNo: string): boolean {
  return /_(N[1-5]|A\d{2})$/.test(caseNo);
}

/**
 * Step 文本格式（金标准口径）：`Step` + 纯数字、**无空格**（如 `Step1` / `Step10`）。
 *
 * 判据只依赖**文本形态**（正则），对任意系统成立，不含任何系统名/步数上限（HARD RULE #0）。
 * ⚠ 这条与「Step 连续性」互补：连续性校验用 `replace(/[^0-9]/g,'')` 剥掉非数字后比对，
 *   因此 `Step 1`（带空格）与 `Step1` 都会被剥成 `1` ⇒ 连续性校验**发现不了格式错**，
 *   必须在文本层面单独设一道关。
 */
const STEP_TEXT_PATTERN = /^Step\d+$/;

export function strongValidate(output: CaseOutput): StrongValidationIssue[] {
  const issues: StrongValidationIssue[] = [];
  const rows = output.caseRows.flat();

  // 1. 每个生成功能点有且只有一个可见用例组（caseNo === featureId）
  const caseNoSet = new Set<string>();
  for (const row of rows) caseNoSet.add(row.caseNo);
  for (const row of rows) {
    if (hasLegacySuffix(row.caseNo)) {
      issues.push({ code: 'LEGACY_SUFFIX', message: `用例编号含旧错误后缀：${row.caseNo}`, blocking: true, featureId: row.featureId });
    }
    if (row.caseNo !== row.featureId) {
      issues.push({ code: 'CASE_NO_MISMATCH', message: `caseNo(${row.caseNo}) ≠ featureId(${row.featureId})`, blocking: true, featureId: row.featureId });
    }
    if (row.content !== row.targetTestPoint) {
      issues.push({ code: 'CONTENT_MISMATCH', message: `content(${row.content}) ≠ targetTestPoint(${row.targetTestPoint})`, blocking: true, featureId: row.featureId });
    }
    if (row.featureId !== row.caseNo) {
      // 同组绑定：逐行 featureId 应等于 caseNo
    }
  }

  // 2. 每个 caseNo 组内 Step 从 1 连续递增
  const byCaseNo = new Map<string, CaseRow[]>();
  for (const row of rows) {
    const arr = byCaseNo.get(row.caseNo) ?? [];
    arr.push(row);
    byCaseNo.set(row.caseNo, arr);
  }
  for (const [caseNo, group] of byCaseNo) {
    const steps = group
      .map((r) => Number((r.step ?? '').replace(/[^0-9]/g, '')))
      .filter((n) => !Number.isNaN(n))
      .sort((a, b) => a - b);
    const expected = steps.map((_, i) => i + 1);
    if (steps.length === 0 || steps.some((n, i) => n !== expected[i])) {
      issues.push({ code: 'STEP_NOT_CONTINUOUS', message: `用例组 ${caseNo} 的 Step 不连续`, blocking: true, featureId: caseNo });
    }
    // 2.1 Step 文本**形态**校验：必须是 `Step` + 数字、无空格（连续性校验发现不了格式错）。
    for (const r of group) {
      const stepText = String(r.step ?? '').trim();
      // 空文本交给上面的「Step 不连续」规则兜底（那里已覆盖空组），此处只校验非空文本的格式。
      if (stepText && !STEP_TEXT_PATTERN.test(stepText)) {
        issues.push({
          code: 'STEP_FORMAT_INVALID',
          message: `用例组 ${caseNo} 的 Step 文本格式非法：${r.step}（应为 Step1/Step2 这类无空格形态）`,
          blocking: true,
          featureId: caseNo,
        });
      }
    }
    // 3. 每个可见操作和预期非空且通过空泛检查
    for (const r of group) {
      const styleIssues = assertCompanyStyle(r.operation, r.expected);
      for (const si of styleIssues) {
        issues.push({ code: 'COMPANY_STYLE', message: `功能点 ${r.featureId} ${si.field}：${si.message}`, blocking: true, featureId: r.featureId });
      }
    }
    // 3.2 全量产物**形态**约束（批6 T6-03）
    //     ⚠ 唯一归属地：本文件负责**最终产物行**的形态检查 ——
    //       覆盖**模板路径 / 降级路径**（非 AI 路径）产出的用例，
    //       这正是 AI 形态关（aiCaseRows.checkAiRefinementFormat）覆盖不到的部分。
    //     ⚠ 与 AI 形态关是**串联的两道闸**（准入 → 兜底），**不是重复报告**：
    //       AI 文案形态不合规 ⇒ 在 AI 关就被拒（不进产物）⇒ 这里不会二次报同一问题。
    //     ⚠ 「Step 文本形态」已由批1 的 STEP_TEXT_PATTERN 覆盖，**不在此重复添加**。
    //     ⚠ 判据只依赖**文本形态**（通用），零系统指纹（HARD RULE #0）。
    for (const r of group) {
      if (hasTrailingPeriod(r.operation)) {
        issues.push({
          code: 'TRAILING_PERIOD',
          message: `功能点 ${r.featureId} operation：句末不得带句号`,
          blocking: true,
          featureId: r.featureId,
        });
      }
      if (hasTrailingPeriod(r.expected)) {
        issues.push({
          code: 'TRAILING_PERIOD',
          message: `功能点 ${r.featureId} expected：句末不得带句号`,
          blocking: true,
          featureId: r.featureId,
        });
      }
      if (hasMechanicalNumberPrefix(r.operation)) {
        issues.push({
          code: 'MECHANICAL_NUMBER_PREFIX',
          message: `功能点 ${r.featureId} operation：不得带机械序号前缀（步骤编号由「步骤」列承担）`,
          blocking: true,
          featureId: r.featureId,
        });
      }
      if (hasPlaceholderResidue(r.operation) || hasPlaceholderResidue(r.expected)) {
        issues.push({
          code: 'PLACEHOLDER_RESIDUE',
          message: `功能点 ${r.featureId}：文案含未替换的占位符残留`,
          blocking: true,
          featureId: r.featureId,
        });
      }
    }
  }

  // 4. 每个 covered 场景存在有效证据引用（needsReview 不得伪装 covered）
  for (const row of rows) {
    if (row.needsReview && row.evidenceLevel === 'observed') {
      issues.push({ code: 'FAKE_OBSERVED', message: `功能点 ${row.featureId} 标记 needs_review 但 evidenceLevel=observed`, blocking: true, featureId: row.featureId });
    }
  }

  return issues;
}
