/**
 * @file generationStatusVisibility.test.ts
 * @description 批7（T7-01）：**生成侧状态 → 产物侧可见痕迹**回归。
 *
 * ## 背景（真实事故）
 *   实库 `case_tables` 1677 行 **100%** 是 `needsReview=false`，
 *   而同一批次的生成侧明细里 **81.7%** 的功能点是 `evidence_missing`、**11.2%** 是 `needs_review`
 *   —— 产物侧**看不到任何降级信号**，用户以为「全部生成成功」。
 *   根因：生成侧的降级状态在「候选 → 行」的映射里被**过滤掉了**，
 *   `CaseRow.needsReview` / `reviewReason`（契约里早已存在）从未被使用。
 *
 * ## 本文件的断言（两级语义严格区分）
 *   ① **行级**「这一行存在但证据不足」：
 *      功能点已有可交付内容时，证据不足的覆盖点也**作为行交付**，
 *      且带上 `needsReview=true` + `reviewReason`；Step 编号保持连续。
 *   ② **功能点级**「这个功能点一条用例都没有」：
 *      `evidence_missing` / `needs_review` / `ai_failed` 的功能点**不产出行**，
 *      但必须在 `featureResults`（status + reasons）**与产物质量门问题**里留下可见痕迹。
 *
 * ⛔ 本文件不含任何系统名/域名/类名/系统专属文案（HARD RULE #0）。
 */
import { describe, it, expect } from 'vitest';
import type { CaseInput, FeatureEvidence, FeatureRow, MetaHeader } from '@test-platform/contracts';
import { run } from './index';
import { buildUncoveredFeatureIssues, partitionCandidates, renumberSteps } from './deliveryPolicy';

const meta: MetaHeader = {
  systemName: 'SYS',
  testPointId: '',
  testPoint: '',
  testers: '',
  clientStaff: '',
  developerStaff: '',
  firstTestDate: '',
  regressionDate: '',
  conclusionRule: '',
  precondition: '已登录',
};

/** 构造一条功能点行（九列顺序） */
function fp(testPoint: string, testPointId: string): FeatureRow {
  return ['1', '功能性测试', '3.1', 'SYS', 'M', 'S', 'F', testPoint, testPointId];
}

/**
 * **部分覆盖**的证据（真实库同型场景）：
 * 页面能读到列表与字段，但**删除入口没被观测到** ⇒ 该覆盖点证据不足（`needs_review`），
 * 而列表覆盖点是实测的（`observed`）。
 *
 * ⚠ 不预置 `coverageManifest` —— 生产链路里 `generateActionScenarios` 消费的是**原始证据**
 *   （清单由 stage-case 侧另行生产给规划器），手工塞清单会测到另一条口径。
 */
function mixedEvidence(featureId: string): FeatureEvidence {
  return {
    featureId,
    actionKind: 'delete',
    states: ['base', 'create'],
    fields: [{ ref: 'f1', selector: '#f1', name: '名称', inputType: 'text' }],
    tables: [
      {
        ref: 't',
        selector: '#t',
        columns: ['名称'],
        rowCount: 2,
        hasPagination: true,
        hasSorting: false,
        hasFilter: false,
        hasEmptyState: false,
      },
    ],
    actionEntries: [],
    containers: [],
    evidenceLevel: 'observed',
    coverageKeys: ['delete.entry', 'list.display'],
    needsReview: false,
    uncovered: [],
  };
}

describe('批7（T7-01）：生成侧状态 → 产物侧可见痕迹', () => {
  it('evidence_missing 的功能点：零行，但产物质量门里有可见痕迹', async () => {
    const input: CaseInput = {
      featureTable: [[fp('导出', 'F_MISSING')]],
      scope: 'all',
      metaConfig: meta,
      featureProfiles: [{ featureId: 'F_MISSING', testPoint: '导出', actionKind: 'export' }],
      featureEvidence: {},
    };
    const out = await run(input);

    // 功能点级：状态与原因都在
    const result = out.featureResults!.find((item) => item.featureId === 'F_MISSING')!;
    expect(result.status).toBe('evidence_missing');
    expect(result.generatedCaseGroup).toBe(false);
    expect(result.reasons.length).toBeGreaterThan(0);

    // 行级：确实没有行（不为「没产出」伪造用例）
    expect(out.caseRows.flat().filter((row) => row.featureId === 'F_MISSING')).toHaveLength(0);

    // 产物侧可见痕迹：阻断级质量门问题点名该功能点
    const issue = out.qualityGateIssues.find((item) => item.caseRowId === 'F_MISSING');
    expect(issue).toBeDefined();
    expect(issue!.blocking).toBe(true);
    expect(issue!.message).toContain('F_MISSING');
    expect(issue!.message).toContain('未产出用例');
    expect(issue!.message).toContain('evidence_missing');
  });

  it('部分覆盖：证据不足的覆盖点作为行交付，并带上 needsReview 标记', async () => {
    const input: CaseInput = {
      featureTable: [[fp('删除', 'F_MIXED')]],
      scope: 'all',
      metaConfig: meta,
      featureProfiles: [{ featureId: 'F_MIXED', testPoint: '删除', actionKind: 'delete' }],
      featureEvidence: { F_MIXED: mixedEvidence('F_MIXED') },
    };
    const out = await run(input);

    const rows = out.caseRows.flat().filter((row) => row.featureId === 'F_MIXED');
    expect(rows.length).toBeGreaterThan(1);

    // 至少有一行是「存在但证据不足」
    const pendingRows = rows.filter((row) => row.needsReview === true);
    expect(pendingRows.length).toBeGreaterThan(0);
    for (const row of pendingRows) {
      expect(row.reviewReason?.trim()).toBeTruthy();
      expect(row.evidenceLevel).toBe('needs_review');
    }

    // Step 编号连续（交付时重新连续编号，不留空洞）
    const steps = rows.map((row) => Number(row.step.replace(/[^0-9]/g, ''))).sort((a, b) => a - b);
    expect(steps).toEqual(steps.map((_, index) => index + 1));

    // 功能点级：它有用例组 ⇒ 状态是 generated，且 reasons 里点名待复核覆盖点
    const result = out.featureResults!.find((item) => item.featureId === 'F_MIXED')!;
    expect(result.status).toBe('generated');
    expect(result.generatedCaseGroup).toBe(true);
    expect(result.reasons.join('；')).toContain('delete.entry');
  });

  it('全部待复核的功能点：不产出任何行，但功能点级状态与痕迹都在', async () => {
    // 真实库场景：证据本身被判为「需复核」（无字段 / 无表格 / 无动作入口）
    // ⇒ 全部候选都不可交付 ⇒ 该功能点**一条用例都没有**。
    const allReview: FeatureEvidence = {
      featureId: 'F_ALL_REVIEW',
      actionKind: 'update',
      states: [],
      fields: [],
      tables: [],
      actionEntries: [],
      containers: [],
      evidenceLevel: 'needs_review',
      coverageKeys: [],
      needsReview: true,
      uncovered: [],
      reviewReason: '未观测到该功能点入口可安全执行',
    };
    const input: CaseInput = {
      featureTable: [[fp('修改', 'F_ALL_REVIEW')]],
      scope: 'all',
      metaConfig: meta,
      featureProfiles: [{ featureId: 'F_ALL_REVIEW', testPoint: '修改', actionKind: 'update' }],
      featureEvidence: { F_ALL_REVIEW: allReview },
    };
    const out = await run(input);

    expect(out.caseRows.flat().filter((row) => row.featureId === 'F_ALL_REVIEW')).toHaveLength(0);

    const result = out.featureResults!.find((item) => item.featureId === 'F_ALL_REVIEW')!;
    expect(result.status).toBe('needs_review');
    expect(result.generatedCaseGroup).toBe(false);

    const issue = out.qualityGateIssues.find((item) => item.caseRowId === 'F_ALL_REVIEW');
    expect(issue).toBeDefined();
    expect(issue!.blocking).toBe(true);
  });

  it('ai_failed 的功能点：零行，但产物质量门里有可见痕迹', async () => {
    const input: CaseInput = {
      featureTable: [[fp('新增', 'F_AI_FAIL')]],
      scope: 'all',
      metaConfig: meta,
      featureProfiles: [{ featureId: 'F_AI_FAIL', testPoint: '新增', actionKind: 'create' }],
      featureEvidence: { F_AI_FAIL: mixedEvidence('F_AI_FAIL') },
      aiConfig: { enabled: true, configId: 'cfg1' },
    };
    const out = await run(input, {
      aiClient: {
        complete: async () => {
          throw new Error('transport down');
        },
      },
    });

    const result = out.featureResults!.find((item) => item.featureId === 'F_AI_FAIL')!;
    expect(result.status).toBe('ai_failed');
    expect(result.generatedCaseGroup).toBe(false);
    expect(out.caseRows.flat().filter((row) => row.featureId === 'F_AI_FAIL')).toHaveLength(0);

    const issue = out.qualityGateIssues.find((item) => item.caseRowId === 'F_AI_FAIL');
    expect(issue).toBeDefined();
    expect(issue!.blocking).toBe(true);
    expect(issue!.message).toContain('ai_failed');
  });
});

describe('批7（T7-01）：交付策略纯函数', () => {
  it('partitionCandidates 按证据级别二分', () => {
    const partition = partitionCandidates([
      { scenarioId: 'a', featureId: 'F', actionKind: 'create', scenarioName: 'n', coverageKey: 'k1', priority: 'P1', caseNo: 'F', step: 'Step1', operation: 'o', expected: 'e', evidenceLevel: 'observed', needsReview: false },
      { scenarioId: 'b', featureId: 'F', actionKind: 'create', scenarioName: 'n', coverageKey: 'k2', priority: 'P1', caseNo: 'F', step: 'Step2', operation: 'o', expected: 'e', evidenceLevel: 'needs_review', needsReview: true, reviewReason: 'r' },
    ]);
    expect(partition.deliverable.map((item) => item.scenarioId)).toEqual(['a']);
    expect(partition.pending.map((item) => item.scenarioId)).toEqual(['b']);
  });

  it('renumberSteps 产出连续编号（Step1..StepN，无空格）', () => {
    const renumbered = renumberSteps([
      { scenarioId: 'a', featureId: 'F', actionKind: 'create', scenarioName: 'n', coverageKey: 'k1', priority: 'P1', caseNo: 'F', step: 'Step1', operation: 'o', expected: 'e', evidenceLevel: 'observed', needsReview: false },
      { scenarioId: 'b', featureId: 'F', actionKind: 'create', scenarioName: 'n', coverageKey: 'k2', priority: 'P1', caseNo: 'F', step: 'Step7', operation: 'o', expected: 'e', evidenceLevel: 'needs_review', needsReview: true },
    ]);
    expect(renumbered.map((item) => item.step)).toEqual(['Step1', 'Step2']);
  });

  it('buildUncoveredFeatureIssues 跳过已生成与 skipped_existing 的功能点', () => {
    const issues = buildUncoveredFeatureIssues([
      { featureId: 'F_OK', inputIndex: 0, featureFingerprint: 'fp', coverageDecisions: { normal: 'covered', boundary: 'not_applicable', exception: 'not_applicable', process: 'not_applicable', permission: 'not_applicable' }, reasons: [], status: 'generated', generatedCaseGroup: true },
      { featureId: 'F_SKIP', inputIndex: 1, featureFingerprint: 'fp', coverageDecisions: { normal: 'covered', boundary: 'not_applicable', exception: 'not_applicable', process: 'not_applicable', permission: 'not_applicable' }, reasons: ['已存在'], status: 'skipped_existing', generatedCaseGroup: false },
      { featureId: 'F_MISS', inputIndex: 2, featureFingerprint: 'fp', coverageDecisions: { normal: 'not_applicable', boundary: 'not_applicable', exception: 'not_applicable', process: 'not_applicable', permission: 'not_applicable' }, reasons: ['无证据'], status: 'evidence_missing', generatedCaseGroup: false },
    ]);
    expect(issues.map((issue) => issue.caseRowId)).toEqual(['F_MISS']);
    expect(issues[0].blocking).toBe(true);
  });
});
