import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildCaseInput, createPipelineService, toCaseView } from './pipeline';
import { resolveScreenshotRows } from './caseScreenshot';
import type { FeatureRowView, MetaHeader } from '../context';
import type { CaseInput, CaseSheet, FeatureEvidence } from '@test-platform/contracts';

const featureRows: FeatureRowView[] = [
  {
    seq: '1',
    type: '功能性测试',
    chapter: '3.1',
    system: '区域影像系统',
    mainModule: '配置',
    subModule: '检查室',
    feature: '检查室管理',
    testPoint: '查询',
    testPointId: 'QYYX_PZ_JCX_01',
  },
  {
    seq: '2',
    type: '功能性测试',
    chapter: '3.1',
    system: '区域影像系统',
    mainModule: '配置',
    subModule: '排班',
    feature: '排班管理',
    testPoint: '新增',
    testPointId: 'QYYX_PZ_PB_01',
  },
];

const metaHeader: MetaHeader = {
  system: '区域影像系统',
  testPointId: 'QYYX_PZ_JCX',
  testPoint: '检查室',
  testers: '张三',
  clientStaff: '李四',
  developerStaff: '王五',
  firstTestDate: '2026-08-15',
  regressionDate: '',
  conclusionRule: '全部通过为合格',
  precondition: '已登录',
};

const currentCaseWorkbook: CaseSheet[] = [
  {
    sheetName: '检查室',
    meta: {
      systemName: '区域影像系统',
      testPointId: 'QYYX_PZ_JCX_01',
      testPoint: '查询',
      testers: '张三',
      clientStaff: '李四',
      developerStaff: '王五',
      firstTestDate: '2026-08-15',
      regressionDate: '',
      conclusionRule: '全部通过为合格',
      precondition: '已登录',
    },
    rows: [
      {
        caseNo: 'QYYX_PZ_JCX_01',
        content: '查询',
        step: 'Step 1',
        operation: '保留人工查询步骤',
        expected: '保留人工编辑',
        firstResult: '\\',
        regressionResult: '\\',
        conclusion: '\\',
        id: 'manual-query-step',
        featureId: 'QYYX_PZ_JCX_01',
        batchId: 'pipeline-case-manual-batch',
        targetTestPoint: '查询',
        manualEdited: true,
        origin: 'user_edited',
      },
    ],
    colWidths: [18, 16, 8, 34, 34, 14, 14, 12],
    screenshotRef: 'pipeline-case-manual.png',
    remarkRow: '保留检查室人工查询用例',
  },
];

describe('buildCaseInput — 生成测试用例输入契约（case 模块）', () => {
  it('featureTable 必须是 FeatureRow[][]（双层：一分组含整行；不可拍平成单层）', () => {
    const input = buildCaseInput(featureRows, ['排班'], metaHeader, 'selected_modules');
    const ft = input.featureTable;
    expect(Array.isArray(ft)).toBe(true); // 外层分组
    expect(Array.isArray(ft[0])).toBe(true); // 分组内是行数组
    expect(Array.isArray(ft[0][0])).toBe(true); // 关键：第一项是「整行」数组，而非字符
    expect(ft[0][0]).toHaveLength(9); // 每行 9 列
    expect(ft[0][0][8]).toBe('QYYX_PZ_JCX_01'); // 第 8 列为测试点标识
  });

  it('扁平化后是整行而非字符：stage-case 的 featureTable.flat() 能正确取到行', () => {
    const input = buildCaseInput(featureRows, [], metaHeader, 'all');
    const flat = input.featureTable.flat();
    expect(Array.isArray(flat[0])).toBe(true);
    expect(flat[0]).toHaveLength(9);
    expect(flat[0][8]).toBe('QYYX_PZ_JCX_01');
    expect(flat[1][8]).toBe('QYYX_PZ_PB_01');
  });

  it('scope=selected_modules 时透传 selectedModuleIds；scope=all 时为 undefined', () => {
    const sel = buildCaseInput(featureRows, ['排班'], metaHeader, 'selected_modules');
    expect(sel.scope).toBe('selected_modules');
    expect(sel.selectedModuleIds).toEqual(['排班']);
    const all = buildCaseInput(featureRows, ['排班'], metaHeader, 'all');
    expect(all.scope).toBe('all');
    expect(all.selectedModuleIds).toBeUndefined();
  });

  it('metaConfig 由 metaHeader 映射而来（system→systemName 等）', () => {
    const input = buildCaseInput(featureRows, [], metaHeader, 'all');
    expect(input.metaConfig.systemName).toBe('区域影像系统');
    expect(input.metaConfig.testPointId).toBe('QYYX_PZ_JCX');
    expect(input.metaConfig.precondition).toBe('已登录');
  });

  it('透传 featurePaths（来自功能点阶段，根因解法：探索阶段路径传到 case 阶段）', () => {
    const paths = { QYYX_PZ_JCX_01: 'https://x.com/jcx', QYYX_PZ_PB_01: 'https://x.com/pb' };
    const input = buildCaseInput(featureRows, [], metaHeader, 'all', paths);
    expect(input.featurePaths).toEqual(paths);
    // 不传时缺省 undefined
    const def = buildCaseInput(featureRows, [], metaHeader, 'all');
    expect(def.featurePaths).toBeUndefined();
  });

  it('透传按 featureId 隔离的结构化页面证据', () => {
    const evidence: Record<string, FeatureEvidence> = {
      QYYX_PZ_PB_01: {
        featureId: 'QYYX_PZ_PB_01',
        actionKind: 'create',
        states: ['create'],
        fields: [],
        tables: [],
        actionEntries: [],
        containers: [],
        evidenceLevel: 'observed',
        coverageKeys: ['create.ready'],
        needsReview: false,
        uncovered: [],
      },
    };
    const input = buildCaseInput(
      featureRows,
      [],
      metaHeader,
      'all',
      undefined,
      false,
      undefined,
      evidence,
    );
    expect(input.featureEvidence).toEqual(evidence);
  });

  it('aiEnabled=true => aiConfig.enabled 为 true；缺省为 false（双模开关）', () => {
    const on = buildCaseInput(featureRows, [], metaHeader, 'all', undefined, true);
    expect(on.aiConfig?.enabled).toBe(true);
    const off = buildCaseInput(featureRows, [], metaHeader, 'all');
    expect(off.aiConfig?.enabled).toBe(false);
  });

  it('regenerateSelected=true => 透传（明确重新生成选中模块，定点替换不覆盖其他模块）', () => {
    const regen = buildCaseInput(
      featureRows,
      ['排班'],
      metaHeader,
      'selected_modules',
      undefined,
      false,
      undefined,
      undefined,
      true,
    );
    expect(regen.regenerateSelected).toBe(true);
    expect(regen.scope).toBe('selected_modules');
    // 缺省不携带，避免误触发定点替换
    const normal = buildCaseInput(featureRows, ['排班'], metaHeader, 'selected_modules');
    expect(normal.regenerateSelected).toBeUndefined();
  });
});

describe('case generation request boundary', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each([
    {
      entry: 'generate selected',
      scope: 'selected_modules' as const,
      selectedModules: ['检查室'],
      regenerateSelected: false,
    },
    {
      entry: 'regenerate selected',
      scope: 'selected_modules' as const,
      selectedModules: ['检查室'],
      regenerateSelected: true,
    },
    {
      entry: 'generate all',
      scope: 'all' as const,
      selectedModules: [],
      regenerateSelected: false,
    },
  ])(
    'Given the canonical workbook, When $entry is sent, Then the case request freezes workbook, scope, regeneration, and AI config',
    async ({ scope, selectedModules, regenerateSelected }) => {
      const fetchMock = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          ok: true,
          data: {
            caseWorkbook: [],
            caseRows: [],
            metaHeader: {},
            qualityGateIssues: [],
            complexLogicDetected: false,
          },
        }),
      });
      vi.stubGlobal('fetch', fetchMock);

      const baseInput = buildCaseInput(
        featureRows,
        selectedModules,
        metaHeader,
        scope,
        undefined,
        true,
        undefined,
        undefined,
        regenerateSelected,
      );
      const input: CaseInput = {
        ...baseInput,
        currentCaseWorkbook,
        aiConfig: { configId: 'case-ai-42', enabled: true },
        regenerateSelected,
      };
      await createPipelineService().runStageCase(input);

      const request = fetchMock.mock.calls[0]?.[1];
      const submitted = JSON.parse(String(request?.body));
      const expectedInput = {
        currentCaseWorkbook,
        scope,
        regenerateSelected,
        aiConfig: { configId: 'case-ai-42', enabled: true },
        ...(scope === 'selected_modules' ? { selectedModuleIds: selectedModules } : {}),
      };
      expect(submitted).toEqual({
        stage: 'case',
        input: expect.objectContaining(expectedInput),
      });
      expect(submitted.input.currentCaseWorkbook[0]).toMatchObject({
        colWidths: [18, 16, 8, 34, 34, 14, 14, 12],
        screenshotRef: 'pipeline-case-manual.png',
        remarkRow: '保留检查室人工查询用例',
      });
      expect(submitted.input.currentCaseWorkbook[0].rows[0].batchId).toBe(
        'pipeline-case-manual-batch',
      );
    },
  );
});

describe('toCaseView — 步骤标签与导出同口径（2026-11-14 真机未闭环 #3）', () => {
  it('历史库里的 "Step 1" / "步骤 2" 在屏④ 读入时归一为 Step1 / Step2', () => {
    const base = currentCaseWorkbook[0].meta;
    const row = (step: string) => ({
      caseNo: 'HIS_USER_01',
      content: '新增用户',
      step,
      operation: '查看表单',
      expected: '表单可读',
      firstResult: '\\',
      regressionResult: '\\',
      conclusion: '\\',
      id: 'scenario-1',
      featureId: 'HIS_USER_01',
      targetTestPoint: '新增用户',
    });
    const result = toCaseView([
      { sheetName: '用户', meta: base, rows: [row('Step 1'), row('步骤 2'), row('Step_3')] },
    ]);
    expect(result.groups[0].steps.map((s) => s.stepNumber)).toEqual(['Step1', 'Step2', 'Step3']);
  });

  it('空标签按组内位置补 StepN，用户自定义标签原样保留', () => {
    const base = currentCaseWorkbook[0].meta;
    const row = (step: string) => ({
      caseNo: 'HIS_USER_01', content: '新增用户', step,
      operation: '查看表单', expected: '表单可读',
      firstResult: '\\', regressionResult: '\\', conclusion: '\\',
      id: 'scenario-1', featureId: 'HIS_USER_01', targetTestPoint: '新增用户',
    });
    const result = toCaseView([
      { sheetName: '用户', meta: base, rows: [row(''), row('自定义步骤说明')] },
    ]);
    expect(result.groups[0].steps.map((s) => s.stepNumber)).toEqual(['Step1', '自定义步骤说明']);
  });
});

describe('toCaseView — 生成用例元数据', () => {
  it('保留覆盖键和场景供 Case 页面展示', () => {
    const result = toCaseView([
      {
        sheetName: '用户',
        meta: currentCaseWorkbook[0].meta,
        rows: [
          {
            caseNo: 'HIS_USER_01',
            content: '新增用户',
            step: 'Step_create_1',
            operation: '查看表单',
            expected: '表单可读',
            firstResult: '\\',
            regressionResult: '\\',
            conclusion: '\\',
            id: 'scenario-1',
            featureId: 'HIS_USER_01',
            targetTestPoint: '新增用户',
            scenarioId: 'HIS_USER_01.create.01',
            scenarioName: '新增表单准备',
            priority: 'P0',
            coverageKeys: ['create.ready'],
            evidenceLevel: 'observed',
            needsReview: false,
          },
        ],
      },
    ]);
    expect(result.groups[0].coverageKeys).toEqual(['create.ready']);
    expect(result.groups[0].scenarioId).toBe('HIS_USER_01.create.01');
    expect(result.groups[0].needsReview).toBe(false);
  });
});

describe('toCaseView — 块级截图占位透传（2026-11-10）', () => {
  const sheetMeta = currentCaseWorkbook[0].meta;

  it('每个 sheet 的 screenshotRef 透传到其用例分组（此前前端从不读）', () => {
    const result = toCaseView([
      {
        sheetName: '检查室',
        meta: sheetMeta,
        screenshotRef: '检查室-截图占位',
        rows: [
          {
            caseNo: 'HIS_USER_01',
            content: '新增用户',
            step: 'Step1',
            operation: '查看表单',
            expected: '表单可读',
            firstResult: '\\',
            regressionResult: '\\',
            conclusion: '\\',
            id: 'row-1',
            featureId: 'HIS_USER_01',
            targetTestPoint: '新增用户',
          },
        ],
      },
      {
        sheetName: '排班',
        meta: sheetMeta,
        screenshotRef: '排班-截图占位',
        rows: [
          {
            caseNo: 'HIS_USER_02',
            content: '排班新增',
            step: 'Step1',
            operation: '打开排班',
            expected: '排班可读',
            firstResult: '\\',
            regressionResult: '\\',
            conclusion: '\\',
            id: 'row-2',
            featureId: 'HIS_USER_02',
            targetTestPoint: '排班新增',
          },
        ],
      },
    ]);

    const byCaseNo = new Map(result.groups.map((g) => [g.caseNo, g]));
    expect(byCaseNo.get('HIS_USER_01')?.screenshotRef).toBe('检查室-截图占位');
    expect(byCaseNo.get('HIS_USER_02')?.screenshotRef).toBe('排班-截图占位');
  });

  it('sheet 没有 screenshotRef 时视图里为 undefined（不臆造占位）', () => {
    const result = toCaseView([
      {
        sheetName: '检查室',
        meta: sheetMeta,
        rows: [
          {
            caseNo: 'HIS_USER_01',
            content: '新增用户',
            step: 'Step1',
            operation: '查看表单',
            expected: '表单可读',
            firstResult: '\\',
            regressionResult: '\\',
            conclusion: '\\',
            id: 'row-1',
            featureId: 'HIS_USER_01',
            targetTestPoint: '新增用户',
          },
        ],
      },
    ]);
    expect(result.groups[0].screenshotRef).toBeUndefined();
  });
});

describe('resolveScreenshotRows — 截图占位文案解析（金标准原件实解析校准）', () => {
  it('缺省时返回新件默认的 1 行「软件截图」', () => {
    // 原件 58 块中 57 块只有 1 行；仅 Sheet1 首块是 2 行。
    expect(resolveScreenshotRows(undefined)).toEqual(['软件截图']);
    expect(resolveScreenshotRows('')).toEqual(['软件截图']);
    expect(resolveScreenshotRows('   ')).toEqual(['软件截图']);
  });

  it('引用里的行原样保留，不补齐也不截断（旧库 2 行 / 人工填 3 行都不丢）', () => {
    expect(resolveScreenshotRows('软件截图\n[请在此处粘贴截图]')).toEqual([
      '软件截图',
      '[请在此处粘贴截图]',
    ]);
    expect(resolveScreenshotRows('软件截图\n[贴图位置]\n备注')).toEqual([
      '软件截图', '[贴图位置]', '备注',
    ]);
  });

  it('单行引用不再强制补第二行', () => {
    expect(resolveScreenshotRows('自定义截图位')).toEqual(['自定义截图位']);
  });
});
