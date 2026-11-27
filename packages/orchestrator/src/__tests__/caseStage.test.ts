import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { PipelineOrchestrator } from '../index';
import type { McpEngine } from '@test-platform/engine-mcp';
import type {
  ActionKind,
  CaseInput,
  CaseOutput,
  FeatureEvidence,
  FeatureProfile,
  FeatureRow,
} from '@test-platform/contracts';
import { getDefault, getProvider, createAIClient } from '@test-platform/infra-ai';
import type { AIProviderConfig } from '@test-platform/infra-ai';
import * as stageFeature from '@test-platform/stage-feature';

vi.mock('@test-platform/infra-ai', () => ({
  getDefault: vi.fn(),
  getProvider: vi.fn(),
  createAIClient: vi.fn(),
}));

vi.mock('@test-platform/stage-feature', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, run: vi.fn(actual.run) };
});

// === Mock 引擎 ===
function makeMockEngine(): McpEngine {
  return {
    launch: vi.fn().mockResolvedValue(undefined),
    close: vi.fn().mockResolvedValue(undefined),
    navigate: vi.fn().mockResolvedValue(undefined),
    getCurrentUrl: vi.fn().mockResolvedValue('https://x.com/jcx'),
    extractPageElements: vi.fn().mockResolvedValue([]),
    extractSemanticDom: vi.fn().mockResolvedValue([]),
    exploreModules: vi.fn().mockResolvedValue([]),
    runStep: vi.fn().mockResolvedValue(undefined),
    runReadOnlyClick: vi.fn().mockResolvedValue({ status: 'performed' }),
    runCase: vi.fn().mockResolvedValue([]),
    screenshot: vi.fn().mockResolvedValue({ id: 's1', fileName: 't.png', path: '/t.png' }),
    getSessionCookies: vi.fn().mockResolvedValue(['c=1']),
    getSessionHeaders: vi.fn().mockResolvedValue({}),
    getSessionTokens: vi.fn().mockResolvedValue(['t']),
    applySession: vi.fn().mockResolvedValue(undefined),
    waitForTimeout: vi.fn().mockResolvedValue(undefined),
  } as unknown as McpEngine;
}

/** 构造一条 9 列功能点行（与 DEFAULT_FEATURE_COLUMNS 顺序一致） */
function fp(
  seq: string,
  type: string,
  system: string,
  mainModule: string,
  subModule: string,
  feature: string,
  testPoint: string,
  testPointId: string,
): FeatureRow {
  return [seq, type, '3.1', system, mainModule, subModule, feature, testPoint, testPointId];
}

/** 构造通过证据门的 FeatureEvidence（feature-driven：按 featureId 隔离） */
function ev(featureId: string, actionKind: ActionKind, fields: string[] = []): FeatureEvidence {
  return {
    featureId,
    actionKind,
    states: actionKind === 'create' ? ['base', 'create'] : ['base'],
    fields: fields.map((name, index) => ({ ref: `${featureId}-field-${index}`, selector: `[name="${name}"]`, name, inputType: 'text', required: false })),
    tables: [],
    actionEntries: [],
    containers: [],
    evidenceLevel: 'observed',
    coverageKeys: [],
    needsReview: false,
    uncovered: [],
  } as FeatureEvidence;
}

/** 构造动作档案（确定 REQUIRED_MATRIX 的动作类型） */
function prof(featureId: string, testPoint: string, actionKind: ActionKind): FeatureProfile {
  return { featureId, testPoint, actionKind, source: 'web' };
}

const meta = {
  systemName: '区域影像系统',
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

describe('orchestrator runStage("case") — 生成测试用例模块 (feature-driven)', () => {
  let orchestrator: PipelineOrchestrator;
  let mockEngine: McpEngine;
  /** 会话是否已注入（用于让 mock 模拟「先落登录页 → 注入 → 切回业务页」） */
  let sessionInjected = false;

  beforeEach(() => {
    vi.clearAllMocks();
    sessionInjected = false;
    mockEngine = makeMockEngine();
    orchestrator = new PipelineOrchestrator({ engineFactory: () => mockEngine });
    vi.mocked(getDefault).mockReturnValue(undefined);
    vi.mocked(getProvider).mockReturnValue(undefined);
    vi.mocked(createAIClient).mockImplementation(() => ({
      complete: async (req: { prompt: string }) => {
        const match = req.prompt.match(/现有操作步骤：\n([\s\S]*?)\n现有预期结果：\n([\s\S]*?)\n/);
        if (match) {
          return {
            text: JSON.stringify({
              operation: match[1],
              expected: match[2],
            }),
          };
        }
        return {
          text: JSON.stringify({
            operation: '1. 进入【检查室】的【查询】页面\n2. 在 【关键字】 输入页面允许的有效查询条件并执行查询',
            expected: '查询结果与该查询条件匹配。',
          }),
        };
      },
    }));
  });

  afterEach(() => {
    vi.mocked(getDefault).mockReturnValue(undefined);
    vi.mocked(getProvider).mockReturnValue(undefined);
  });

  it('一个功能点 = 一个用例编号(=testPointId)，同一 caseNo 下连续展开多场景', async () => {
    const input = {
      featureTable: [
        [
          fp(
            '1',
            '功能性测试',
            '区域影像系统',
            '配置',
            '检查室',
            '检查室管理',
            '查询',
            'QYYX_PZ_JCX_01',
          ),
          fp(
            '2',
            '功能性测试',
            '区域影像系统',
            '配置',
            '排班',
            '排班管理',
            '新增',
            'QYYX_PZ_PB_01',
          ),
        ],
      ],
      scope: 'all',
      metaConfig: meta,
      featureProfiles: [
        prof('QYYX_PZ_JCX_01', '查询', 'query'),
        prof('QYYX_PZ_PB_01', '新增', 'create'),
      ],
      featureEvidence: {
        QYYX_PZ_JCX_01: ev('QYYX_PZ_JCX_01', 'query', ['关键字']),
        QYYX_PZ_PB_01: ev('QYYX_PZ_PB_01', 'create', ['名称']),
      },
    };
    const out: CaseOutput = await orchestrator.runStage('case', input);
    expect(stageFeature.run).not.toHaveBeenCalled();
    // ⭐ 2026-11-27「永远二次探索」：即使两个功能点证据都充分，也必须启动浏览器做全量探索，
    //   不再因 missing=0 整段跳过。本用例无 featurePaths ⇒ 走名称兜底，不产生导航。
    expect(mockEngine.launch).toHaveBeenCalled();
    expect(mockEngine.extractPageElements).not.toHaveBeenCalled();
    expect(mockEngine.extractSemanticDom).not.toHaveBeenCalled();
    expect(mockEngine.runReadOnlyClick).not.toHaveBeenCalled();
    expect(out.caseWorkbook).toHaveLength(2);
    const names = out.caseWorkbook.map((sheet) => sheet.sheetName);
    // 表格分组键 = 功能点 → 子模块 → 主模块 → 系统名称（用户 2026-10-27 Q3 口径）。
    // 本用例的功能点列是「检查室管理 / 排班管理」（非空）⇒ sheet 名取功能点列。
    expect(names).toEqual(['检查室管理', '排班管理']);
    for (const sheet of out.caseWorkbook) {
      const fid = sheet.sheetName === '检查室管理' ? 'QYYX_PZ_JCX_01' : 'QYYX_PZ_PB_01';
      expect(sheet.rows.length).toBeGreaterThanOrEqual(1);
      for (const r of sheet.rows) {
        expect(r.caseNo).toBe(fid); // 无 _N1.._N5 后缀
        expect(r.featureId).toBe(fid);
        expect(r.content).toBe(sheet.sheetName === '检查室管理' ? '查询' : '新增');
        expect(r.step).toMatch(/^Step\d+$/); // 连续 Step（无空格，与公司金标准一致）
      }
    }
    // 功能点级生成结果清单
    expect(out.featureResults).toHaveLength(2);
    expect(out.featureResults?.every((feature) => feature.status === 'generated')).toBe(true);
  });

  it('scope=selected_modules 仅生成选中子系统', async () => {
    const input = {
      featureTable: [
        [
          fp(
            '1',
            '功能性测试',
            '区域影像系统',
            '配置',
            '检查室',
            '检查室管理',
            '查询',
            'QYYX_PZ_JCX_01',
          ),
          fp(
            '2',
            '功能性测试',
            '区域影像系统',
            '配置',
            '排班',
            '排班管理',
            '新增',
            'QYYX_PZ_PB_01',
          ),
        ],
      ],
      scope: 'selected_modules',
      selectedModuleIds: ['排班'],
      metaConfig: meta,
      featureProfiles: [
        prof('QYYX_PZ_JCX_01', '查询', 'query'),
        prof('QYYX_PZ_PB_01', '新增', 'create'),
      ],
      featureEvidence: {
        QYYX_PZ_JCX_01: ev('QYYX_PZ_JCX_01', 'query', ['关键字']),
        QYYX_PZ_PB_01: ev('QYYX_PZ_PB_01', 'create', ['名称']),
      },
    };
    const out: CaseOutput = await orchestrator.runStage('case', input);
    expect(out.caseWorkbook).toHaveLength(1);
    expect(out.caseWorkbook[0].sheetName).toBe('排班管理');
    expect(out.caseWorkbook[0].rows[0].caseNo).toBe('QYYX_PZ_PB_01');
  });

  // === 需求：打开浏览器完全按照功能点进行探索 ===
  it('提供 featurePaths 但二次探索未获得专属证据时：每个功能点均标记 evidence_missing 且不生成用例', async () => {
    const input = {
      featureTable: [
        [
          fp(
            '1',
            '功能性测试',
            '区域影像系统',
            '配置',
            '检查室',
            '检查室管理',
            '查询',
            'QYYX_PZ_JCX_01',
          ),
          fp(
            '2',
            '功能性测试',
            '区域影像系统',
            '配置',
            '排班',
            '排班管理',
            '新增',
            'QYYX_PZ_PB_01',
          ),
        ],
      ],
      scope: 'all',
      metaConfig: meta,
      featurePaths: {
        QYYX_PZ_JCX_01: 'https://x.com/jcx',
        QYYX_PZ_PB_01: 'https://x.com/pb',
      },
      featureProfiles: [
        prof('QYYX_PZ_JCX_01', '查询', 'query'),
        prof('QYYX_PZ_PB_01', '新增', 'create'),
      ],
      featureEvidence: {},
    };
    const out: CaseOutput = await orchestrator.runStage('case', input);
    expect(mockEngine.launch).toHaveBeenCalledTimes(1);
    expect(mockEngine.navigate).toHaveBeenCalledWith('https://x.com/jcx');
    expect(mockEngine.navigate).toHaveBeenCalledWith('https://x.com/pb');
    expect(mockEngine.extractPageElements).toHaveBeenCalled();
    expect(mockEngine.close).toHaveBeenCalled();
    expect(out.caseWorkbook).toHaveLength(0);
    expect(out.featureResults).toEqual([
      expect.objectContaining({
        featureId: 'QYYX_PZ_JCX_01',
        status: 'evidence_missing',
        generatedCaseGroup: false,
      }),
      expect.objectContaining({
        featureId: 'QYYX_PZ_PB_01',
        status: 'evidence_missing',
        generatedCaseGroup: false,
      }),
    ]);
  });

  it('历史证据缺少当前系统/版本身份时，先触发当前功能点二次探索', async () => {
    const out = await orchestrator.runStage('case', {
      featureTable: [[
        fp('1', '功能性测试', '系统', '模块', '子模块', '查询', '查询', 'IDENTITY_REFRESH_01'),
      ]],
      scope: 'all',
      systemId: 'system-current',
      featureRevision: 'revision-current',
      featurePaths: { IDENTITY_REFRESH_01: 'https://x.com/identity-refresh' },
      featureProfiles: [prof('IDENTITY_REFRESH_01', '查询', 'query')],
      featureEvidence: { IDENTITY_REFRESH_01: ev('IDENTITY_REFRESH_01', 'query', ['关键字']) },
      metaConfig: meta,
    });

    expect(mockEngine.launch).toHaveBeenCalledTimes(1);
    expect(mockEngine.navigate).toHaveBeenCalledWith('https://x.com/identity-refresh');
    expect(out.featureResults).toEqual([
      expect.objectContaining({
        featureId: 'IDENTITY_REFRESH_01',
        status: expect.not.stringMatching(/^generated$/),
      }),
    ]);
  });

  it('路径探索只覆盖部分功能点时，继续对剩余功能点执行名称兜底探索', async () => {
    let currentUrl = '';
    let fallbackClicked = false;
    mockEngine.navigate.mockImplementation(async (url: string) => {
      currentUrl = url;
    });
    mockEngine.getCurrentUrl.mockImplementation(async () => currentUrl);
    mockEngine.extractPageElements.mockImplementation(async () => {
      if (currentUrl.endsWith('/a')) {
        return [{
          ref: 'a-name', tag: 'input', selector: '#a-name', text: '', label: '名称',
          interactive: true, isFormControl: true, inputType: 'text', suggestedAction: 'fill',
        }];
      }
      if (fallbackClicked) {
        return [{
          ref: 'b-name', tag: 'input', selector: '#b-name', text: '', label: '名称',
          interactive: true, isFormControl: true, inputType: 'text', required: true, suggestedAction: 'fill',
        }];
      }
      return [];
    });
    mockEngine.extractSemanticDom.mockResolvedValue([
      {
        ref: 'b-menu', tag: 'button', selector: '#b-menu', text: '新增', name: '新增',
        interactive: true, isDataControl: false, safeReadOnlyOpener: true, children: [],
      },
    ] as never);
    mockEngine.runReadOnlyClick.mockImplementation(async () => {
      fallbackClicked = true;
      currentUrl = 'https://x.com/b';
      return { status: 'performed' };
    });

    const out = await orchestrator.runStage('case', {
      featureTable: [[
        fp('1', '功能性测试', 'HIS', 'M', 'S', '查询A', '查询A', 'A'),
        fp('2', '功能性测试', 'HIS', 'M', 'S', '新增', '新增', 'B'),
      ]],
      scope: 'selected_modules',
      selectedModuleIds: ['S'],
      metaConfig: meta,
      featurePaths: { A: 'https://x.com/a', B: 'https://x.com/b' },
      featureProfiles: [prof('A', '查询A', 'query'), prof('B', '新增', 'create')],
      featureEvidence: {},
    });

    expect(mockEngine.navigate).toHaveBeenCalledWith('https://x.com/a');
    expect(mockEngine.navigate).toHaveBeenCalledWith('https://x.com/b');
    expect(mockEngine.extractSemanticDom).toHaveBeenCalled();
    expect(out.caseRows.flat().some((row) => row.featureId === 'A')).toBe(true);
    expect(out.caseRows.flat().some((row) => row.featureId === 'B')).toBe(true);
  });

  it('选中模块缺少专属证据且二次探索未获得证据时：只探索选中模块并不生成用例', async () => {
    const input = {
      featureTable: [
        [
          fp(
            '1',
            '功能性测试',
            '区域影像系统',
            '配置',
            '检查室',
            '检查室管理',
            '查询',
            'QYYX_PZ_JCX_01',
          ),
          fp(
            '2',
            '功能性测试',
            '区域影像系统',
            '配置',
            '排班',
            '排班管理',
            '新增',
            'QYYX_PZ_PB_01',
          ),
        ],
      ],
      scope: 'selected_modules',
      selectedModuleIds: ['排班'],
      metaConfig: meta,
      featurePaths: {
        QYYX_PZ_JCX_01: 'https://x.com/jcx',
        QYYX_PZ_PB_01: 'https://x.com/pb',
      },
      featureProfiles: [
        prof('QYYX_PZ_JCX_01', '查询', 'query'),
        prof('QYYX_PZ_PB_01', '新增', 'create'),
      ],
      featureEvidence: {},
    };
    const out = await orchestrator.runStage('case', input);
    expect(mockEngine.launch).toHaveBeenCalledTimes(1);
    expect(mockEngine.navigate).toHaveBeenCalledWith('https://x.com/pb');
    expect(mockEngine.navigate).not.toHaveBeenCalledWith('https://x.com/jcx');
    expect(out.caseWorkbook).toHaveLength(0);
    expect(out.featureResults).toEqual([
      expect.objectContaining({
        featureId: 'QYYX_PZ_PB_01',
        status: 'evidence_missing',
        generatedCaseGroup: false,
      }),
    ]);
  });

  it('混合 Web 与设计来源且 Web 二次探索未获得证据时：跳过 design profile 并不生成 Web 用例', async () => {
    const out = await orchestrator.runStage('case', {
      featureTable: [
        [
          fp('1', '功能性测试', '区域影像', '配置', '用户', '用户管理', '查询', 'WEB_01'),
          fp('2', '接口测试', '区域影像', '接口', '患者', '患者接口', '新增患者', 'API_01'),
        ],
      ],
      scope: 'all',
      metaConfig: meta,
      featurePaths: {
        WEB_01: 'https://x.com/users',
        API_01: 'https://x.com/api/patients',
      },
      featureProfiles: [
        prof('WEB_01', '查询', 'query'),
        { featureId: 'API_01', testPoint: '新增患者', actionKind: 'create', source: 'design' },
      ],
      featureEvidence: { API_01: ev('API_01', 'create', ['姓名']) },
    });
    expect(mockEngine.navigate).toHaveBeenCalledWith('https://x.com/users');
    expect(mockEngine.navigate).not.toHaveBeenCalledWith('https://x.com/api/patients');
    expect(
      out.caseWorkbook.flatMap((sheet) => sheet.rows).some((row) => row.featureId === 'WEB_01'),
    ).toBe(false);
    expect(out.featureResults).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          featureId: 'WEB_01',
          status: 'evidence_missing',
          generatedCaseGroup: false,
        }),
      ]),
    );
  });

  it('Given unrelated global elements and no supplemental feature evidence, When generating cases, Then only the missing feature is evidence_missing with no group', async () => {
    const out = await orchestrator.runStage('case', {
      featureTable: [
        [
          fp('1', '功能性测试', '区域影像', '配置', '检查室', '检查室管理', '查询', 'REUSED_01'),
          fp('2', '功能性测试', '区域影像', '配置', '排班', '排班管理', '新增', 'MISSING_01'),
        ],
      ],
      scope: 'all',
      metaConfig: meta,
      featurePaths: { REUSED_01: 'https://x.com/reused', MISSING_01: 'https://x.com/missing' },
      featureProfiles: [prof('REUSED_01', '查询', 'query'), prof('MISSING_01', '新增', 'create')],
      featureEvidence: { REUSED_01: ev('REUSED_01', 'query', ['关键字']) },
      exploredElements: [
        {
          ref: 'global',
          tag: 'button',
          selector: '#global-only',
          text: 'GLOBAL_UNRELATED_CONTROL',
          label: 'GLOBAL_UNRELATED_CONTROL',
          interactive: true,
          isFormControl: false,
          suggestedAction: 'click',
        },
      ],
    });

    // ⭐ 2026-11-27「永远二次探索」：REUSED_01 虽已有证据，也必须被全量探索导航；
    //   本测试真正防的回归是「全局 exploredElements 不串味到缺证据点」（下方 evidence_missing 断言）。
    expect(mockEngine.navigate).toHaveBeenCalledWith('https://x.com/missing');
    expect(mockEngine.navigate).toHaveBeenCalledWith('https://x.com/reused');
    expect(out).toEqual(
      expect.objectContaining({
        featureResults: expect.arrayContaining([
          expect.objectContaining({
            featureId: 'MISSING_01',
            status: 'evidence_missing',
            generatedCaseGroup: false,
          }),
        ]),
      }),
    );
    expect(out.caseRows.flat().some((row) => row.featureId === 'MISSING_01')).toBe(false);
  });

  it('无 featurePaths 且不传 exploredElements 时：打开浏览器做名称兜底，仍无证据则 evidence_missing（exploreModules 不再被 case 阶段调用）', async () => {
    const input = {
      featureTable: [
        [
          fp(
            '1',
            '功能性测试',
            '区域影像系统',
            '配置',
            '检查室',
            '检查室管理',
            '查询',
            'QYYX_PZ_JCX_01',
          ),
        ],
      ],
      scope: 'all',
      metaConfig: meta,
    };
    const out: CaseOutput = await orchestrator.runStage('case', input);
    expect(mockEngine.launch).toHaveBeenCalledTimes(1);
    expect(mockEngine.exploreModules).not.toHaveBeenCalled(); // 越界降级已移除
    expect(mockEngine.extractSemanticDom).toHaveBeenCalled(); // 名称兜底
    expect(out.caseWorkbook).toHaveLength(0); // 无证据 → 不生成
    expect(out.featureResults).toHaveLength(1);
    expect(out.featureResults[0].status).toBe('evidence_missing');
  });

  it('featurePaths 缺失但页面有同名功能入口时：按功能点名称点击抓取元素（不再静默模板）', async () => {
    const input = {
      featureTable: [
        [
          fp(
            '1',
            '功能性测试',
            '区域影像系统',
            '配置',
            '检查室',
            '检查室管理',
            '查询',
            'QYYX_PZ_JCX_01',
          ),
        ],
      ],
      scope: 'all',
      metaConfig: meta,
      systemUrl: 'https://x.com/home',
    };
    vi.mocked(mockEngine.exploreModules).mockResolvedValue([]);
    vi.mocked(mockEngine.extractSemanticDom).mockResolvedValue([
      {
        tag: 'A',
        text: '检查室管理',
        name: '检查室管理',
        selector: '#menu-jcx',
        interactive: true,
        children: [],
        href: '/jcx',
        role: 'menuitem',
        isDataControl: false,
        rect: { x: 0, y: 0, w: 0, h: 0 },
      } as never,
    ]);
    vi.mocked(mockEngine.extractPageElements).mockResolvedValue([
      {
        ref: 'btn-add',
        text: '新增',
        label: '新增',
        interactive: true,
        isFormControl: false,
        suggestedAction: 'click',
      } as never,
    ]);
    await orchestrator.runStage('case', input);
    expect(mockEngine.launch).toHaveBeenCalledTimes(1);
    expect(mockEngine.runReadOnlyClick).toHaveBeenCalledWith('#menu-jcx', 'action');
    expect(mockEngine.extractPageElements).toHaveBeenCalled();
  });

  it('featurePaths 缺失但名称兜底采到字段时：证据按 featureId 绑定并生成当前功能点用例', async () => {
    const input = {
      featureTable: [[
        fp('1', '功能性测试', '区域影像', '配置', '检查室', '检查室管理', '查询', 'NAME_BOUND_01'),
      ]],
      scope: 'all' as const,
      metaConfig: meta,
      systemUrl: 'https://x.com/home',
      featureProfiles: [prof('NAME_BOUND_01', '查询', 'query')],
    };
    vi.mocked(mockEngine.extractSemanticDom).mockResolvedValue([{
      tag: 'A',
      text: '检查室管理',
      name: '检查室管理',
      selector: '#menu-jcx',
      interactive: true,
      children: [],
      href: '/jcx',
      role: 'menuitem',
      isDataControl: false,
      rect: { x: 0, y: 0, w: 0, h: 0 },
    } as never]);
    vi.mocked(mockEngine.extractPageElements).mockResolvedValue([{
      ref: 'query-field',
      selector: '#keyword',
      label: '关键字',
      inputType: 'text',
      interactive: true,
      isFormControl: true,
      required: false,
    } as never]);

    const out = await orchestrator.runStage('case', input);

    expect(out.featureResults).toEqual([
      expect.objectContaining({ featureId: 'NAME_BOUND_01', status: 'generated', generatedCaseGroup: true }),
    ]);
    expect(out.caseRows.flat().length).toBeGreaterThan(0);
    expect(out.caseRows.flat().every((row) => row.featureId === 'NAME_BOUND_01' && row.caseNo === 'NAME_BOUND_01')).toBe(true);
  });

  it('名称兜底遇到数据控件或非白名单入口时不点击', async () => {
    const input = {
      featureTable: [
        [
          fp(
            '1',
            '功能性测试',
            '区域影像系统',
            '配置',
            '检查室',
            '检查室管理',
            '查询',
            'QYYX_PZ_JCX_01',
          ),
        ],
      ],
      scope: 'all',
      metaConfig: meta,
      systemUrl: 'https://x.com/home',
    };
    vi.mocked(mockEngine.exploreModules).mockResolvedValue([]);
    vi.mocked(mockEngine.extractSemanticDom).mockResolvedValue([
      {
        tag: 'BUTTON',
        text: '检查室管理',
        name: '检查室管理',
        selector: '#menu-jcx',
        interactive: true,
        children: [],
        isDataControl: true,
        rect: { x: 0, y: 0, w: 0, h: 0 },
      } as never,
    ]);
    await orchestrator.runStage('case', input);
    expect(mockEngine.runReadOnlyClick).not.toHaveBeenCalled();
  });

  it('名称兜底遇到 unsupported 只读能力时零点击、零元素采集', async () => {
    const input = {
      featureTable: [
        [
          fp(
            '1',
            '功能性测试',
            '区域影像系统',
            '配置',
            '检查室',
            '检查室管理',
            '查询',
            'QYYX_PZ_JCX_01',
          ),
        ],
      ],
      scope: 'all',
      metaConfig: meta,
      systemUrl: 'https://x.com/home',
    };
    vi.mocked(mockEngine.exploreModules).mockResolvedValue([]);
    // ⚠️ 2026-11-15 修正（**夹具缺失 ⇒ 场景走不到被测分支**，非实现缺陷）：
    //   本用例要验的是「**入口已定位**，但只读点击能力不可用（unsupported）」⇒ 判 `needs_review`。
    //   原夹具的 DOM 里**只有「检查室管理」菜单、没有「查询」节点** ⇒ `findTargetInDom` 命中不到
    //   ⇒ 流程在「未定位到功能点入口」就短路了（判 `evidence_missing`）
    //   ⇒ **根本没走到**「入口已定位但点击失败」分支 ⇒ 被测语义完全没被执行。
    //   正解：补上「查询」入口节点，让 `findTargetInDom` 命中 ⇒ 才会进入
    //   `markAndClick` → `runReadOnlyClick` 返回 unsupported 的被测路径。
    vi.mocked(mockEngine.extractSemanticDom).mockResolvedValue([
      {
        tag: 'A',
        text: '检查室管理',
        name: '检查室管理',
        selector: '#menu-jcx',
        href: '/jcx',
        interactive: true,
        children: [],
        isDataControl: false,
      } as never,
      {
        tag: 'BUTTON',
        text: '查询',
        name: '查询',
        selector: '#btn-query',
        interactive: true,
        children: [],
        isDataControl: false,
      } as never,
    ]);
    vi.mocked(mockEngine.runReadOnlyClick!).mockResolvedValue({
      status: 'unsupported',
      reason: 'MCP unavailable',
    });
    const out = await orchestrator.runStage('case', input);
    expect(mockEngine.runStep).not.toHaveBeenCalled();
    expect(mockEngine.extractPageElements).not.toHaveBeenCalled();
    expect(out.caseWorkbook).toHaveLength(0);
    expect(out.caseRows).toEqual([]);
    expect(out).toEqual(
      expect.objectContaining({
        caseRows: [],
        featureResults: [
          expect.objectContaining({
            status: 'needs_review',
            generatedCaseGroup: false,
            reasons: expect.arrayContaining([expect.stringContaining('MCP unavailable')]),
          }),
        ],
      }),
    );
  });

  // === 需求：启用 AI 与不启用 双模（任务级注入） ===
  it('aiConfig.enabled=true 且存在有效 provider 时：任务级注入 AI 客户端生成用例', async () => {
    const provider = {
      id: 'default',
      name: 'Fake provider',
      vendor: 'openai',
      baseUrl: 'https://ai.example.test',
      apiKeyRef: 'fake-key',
      model: 'm',
      enabled: true,
    } satisfies AIProviderConfig;
    vi.mocked(getProvider).mockReturnValue(provider);
    const input = {
      featureTable: [
        [
          fp(
            '1',
            '功能性测试',
            '区域影像系统',
            '配置',
            '检查室',
            '检查室管理',
            '查询',
            'QYYX_PZ_JCX_01',
          ),
        ],
      ],
      scope: 'all',
      metaConfig: meta,
      aiConfig: { configId: 'default', enabled: true },
      featureProfiles: [prof('QYYX_PZ_JCX_01', '查询', 'query')],
      featureEvidence: { QYYX_PZ_JCX_01: ev('QYYX_PZ_JCX_01', 'query', ['关键字']) },
    };
    const out: CaseOutput = await orchestrator.runStage('case', input);
    const rows = out.caseWorkbook[0].rows;
    expect(rows.length).toBeGreaterThanOrEqual(1);
    for (const r of rows) expect(r.caseNo).toBe('QYYX_PZ_JCX_01');
    // AI 润色后的操作文本来自任务级 AI 客户端（安全门通过后才采用，否则回退确定性文本）。
    //
    // ⚠️ 2026-11-15 断言更新（**实现形态早已对齐公司金标准，是本断言过时**）：
    //   旧断言期望「1. 进入【…】的【…】页面\n2. 在 【…】 ……」——
    //   那是 2026-11-06 之前的**机械两段 + 换行编号**形态，
    //   而金标准（`区域影像测试用例.xls` 实解析，41 条含【】的 operation 样本）
    //   **带「N.」编号前缀 = 0 条**，一律是**连贯单句**：
    //     「在【检查室】页面，随机在【院区/科室】下拉框选择一条数据…，点击【查询】按钮」
    //     「在【公共知识库】页面，在模板名称输入框输入可查找的模板名称，点击【查询】按钮」
    //   实现侧已改（`actionScenarioEngine.ts` 的 `composeOperation`：把「进入页面」压成
    //   「在【页面】页面」前置状语 + 动作本身，形成**单句**）⇒ 本断言同步为金标准形态。
    //   ⚠ 页面标签「检查室的查询」= 无页面真实名时的**诚实降级**
    //     （子模块 + 测试点拼接；代码明确不做「去掉『的』」字符串手术）。
    //
    // ⚠️ 用**集合包含**而非固定下标：查询族会派生多个覆盖键（含 `boundary.empty_result` 异常场景），
    //   行序由覆盖优先级决定 ⇒ 固定 `rows[0]` 会随派生规则变化而脆断。
    const aiRow = rows.find((r) => r.operation.includes('在【关键字】查询条件中录入系统中不存在的值'));
    expect(aiRow, '应存在 AI 润色后的操作行').toBeDefined();
    expect(aiRow!.operation).toBe('在【检查室的查询】页面，在【关键字】查询条件中录入系统中不存在的值，执行查询');
    expect(aiRow!.operation).not.toMatch(/^\d+[.、]\s/m); // ⛔ 不得回退到机械编号形态
    // 该行属**异常场景**（录入不存在的值）⇒ 预期结果是「结果区显示为空」
    // （与 `queryVariants.test.ts` 的 `boundary.empty_result` 断言同源）。
    // ⚠ R33 之后 expected 会**绑定证据里的真实字段名**（`按【关键字】`），
    //   否则不同功能点复用同一句空泛预期（实测 expected 重复率 71.71%）。
    //   旧整句断言 `.toBe('查询成功，结果区显示为空')` 是 R33 前遗留的冻结语义，
    //   与 `queryVariants.test.ts` / `queryAttribution.test.ts` 当时已同步的口径不一致
    //   ⇒ 按「修语义并更新冻结断言」的既有裁定改为语义断言，不改产品代码。
    expect(aiRow!.expected).toContain('结果区显示为空');
    expect(aiRow!.expected).toContain('【关键字】');
  });

  it('aiConfig.enabled=true 但无有效配置：生成前阻断（不静默回退无 AI）', async () => {
    vi.mocked(getProvider).mockReturnValue(undefined);
    vi.mocked(getDefault).mockReturnValue(undefined);
    const input = {
      featureTable: [
        [
          fp(
            '1',
            '功能性测试',
            '区域影像系统',
            '配置',
            '检查室',
            '检查室管理',
            '查询',
            'QYYX_PZ_JCX_01',
          ),
        ],
      ],
      scope: 'all',
      metaConfig: meta,
      aiConfig: { configId: 'default', enabled: true },
    };
    await expect(orchestrator.runStage('case', input)).rejects.toThrow(/未配置有效模型/);
  });

  it.each([
    {
      name: 'provider disabled',
      provider: {
        id: 'default', name: 'Disabled', vendor: 'openai', baseUrl: 'https://ai.example.test',
        apiKeyRef: 'fake-key', model: 'm', enabled: false,
      },
    },
    {
      name: 'provider incomplete',
      provider: {
        id: 'default', name: 'Incomplete', vendor: 'openai', baseUrl: '',
        apiKeyRef: 'fake-key', model: 'm', enabled: true,
      },
    },
  ])('aiConfig.enabled=true 且 $name：生成前阻断', async ({ provider }) => {
    vi.mocked(getProvider).mockReturnValue(provider satisfies AIProviderConfig);
    const input = {
      featureTable: [[fp('1', '功能性测试', '区域影像系统', '配置', '检查室', '检查室管理', '查询', 'QYYX_PZ_JCX_01')]],
      scope: 'all' as const,
      metaConfig: meta,
      aiConfig: { configId: 'default', enabled: true },
    };
    await expect(orchestrator.runStage('case', input)).rejects.toThrow(/未配置有效模型/);
    expect(createAIClient).not.toHaveBeenCalled();
  });

  it('aiConfig 未启用时：模板生成，不构造/不调用 AI 客户端', async () => {
    const input = {
      featureTable: [
        [
          fp(
            '1',
            '功能性测试',
            '区域影像系统',
            '配置',
            '检查室',
            '检查室管理',
            '查询',
            'QYYX_PZ_JCX_01',
          ),
        ],
      ],
      scope: 'all',
      metaConfig: meta,
      aiConfig: { configId: 'default', enabled: false },
      featureProfiles: [prof('QYYX_PZ_JCX_01', '查询', 'query')],
      featureEvidence: { QYYX_PZ_JCX_01: ev('QYYX_PZ_JCX_01', 'query', ['关键字']) },
    };
    const out: CaseOutput = await orchestrator.runStage('case', input);
    for (const r of out.caseWorkbook[0].rows) {
      expect(r.caseNo).toBe('QYYX_PZ_JCX_01');
      expect(r.operation).not.toContain('访问【检查室】页面'); // 非 AI 文本
    }
    expect(createAIClient).not.toHaveBeenCalled();
  });

  // === T6 保存闭环：runStage('case') 必须持久化 caseWorkbook 与生成批次元数据 ===
  it('T6 闭环：携带 systemId 生成后落盘 workbook 与 generation，可从 store 复读', async () => {
    const sysId = `sys-t6-${Date.now()}`;
    const input = {
      featureTable: [
        [
          fp(
            '1',
            '功能性测试',
            '区域影像系统',
            '配置',
            '检查室',
            '检查室管理',
            '查询',
            'QYYX_PZ_JCX_01',
          ),
        ],
      ],
      scope: 'all',
      metaConfig: meta,
      systemId: sysId,
      featureRevision: 'rev-t6',
      aiConfig: { configId: 'default', enabled: false },
      featureProfiles: [prof('QYYX_PZ_JCX_01', '查询', 'query')],
      exploredElements: [
        {
          ref: 'btn-save',
          tag: 'button',
          text: '保存',
          selector: '#btn-save',
          label: '保存',
          interactive: true,
          isFormControl: false,
          suggestedAction: 'click',
        },
      ],
      featureEvidence: {
        QYYX_PZ_JCX_01: {
          ...ev('QYYX_PZ_JCX_01', 'query', ['关键字']),
          systemId: sysId,
          featureRevision: 'rev-t6',
          pageEntry: sysId,
        },
      },
    } satisfies CaseInput & { systemId: string };
    const out: CaseOutput = await orchestrator.runStage('case', input);
    const store = orchestrator.getStore();

    // ① 用例工作簿落盘（spec §12 / §17.8：刷新不丢失）
    const stored = await store.getCaseTable(sysId);
    expect(stored).not.toBeNull();
    expect(stored![0].rows[0].caseNo).toBe('QYYX_PZ_JCX_01');
    expect(stored![0].rows[0].featureId).toBe('QYYX_PZ_JCX_01');

    // ② 生成批次元数据落盘（batchId / mode 可追溯，§6.5 / §17.7）
    const gens = await store.getCaseGenerations(sysId);
    expect(gens).toHaveLength(1);
    expect(gens[0].mode).toBe('no_ai');
    expect(gens[0].batchId).toBe(out.generation?.batchId);
    expect(gens[0].scope).toBe('all');
  });

  it('case 二次探索在服务重启后恢复持久化 SessionHandle，再进入名称兜底页面', async () => {
    const systemId = 'sys-session-reuse';
    await orchestrator.getStore().saveSession(systemId, {
      sessionId: 'session-1',
      systemId,
      loginStatus: 'ok',
      cookies: ['sid=1'],
      headers: { authorization: 'Bearer test' },
      tokens: ['token=test'],
      expiresAt: Date.now() + 60_000,
      loginAt: Date.now(),
      loginMode: 'manual-takeover',
    });
    // ⚠️ 2026-11-15 修正（**mock 场景缺失，非实现缺陷**）：
    //   会话注入的触发条件是「**探测到落在登录页**」（`detectOnLogin` 为真）——
    //   这是 2026-10-28 真机事故的正确修正（无条件注入会覆盖浏览器内最新有效会话 ⇒ 登出）。
    //   原 mock 的 `getCurrentUrl` 恒返回业务页 URL ⇒ 永远探测不到登录页
    //   ⇒ 注入分支不触发 ⇒ 断言必然失败。
    //   正解：让 mock **先落在登录页**（`/login` 命中 `isLoginPageUrl`），
    //   注入后再切回业务页 —— 完整复刻真机「服务重启 ⇒ 会话过期 ⇒ 落在登录页 ⇒ 注入恢复」。
    mockEngine.getCurrentUrl.mockImplementation(async () => (sessionInjected ? 'https://x.com/home' : 'https://x.com/login'));
    mockEngine.applySession.mockImplementation(async () => { sessionInjected = true; });
    const out = await orchestrator.runStage('case', {
      featureTable: [[fp('1', '功能性测试', '系统', '配置', '检查室', '检查室管理', '查询', 'SESSION_01')]],
      scope: 'all',
      systemId,
      systemUrl: 'https://x.com/home',
      metaConfig: meta,
    });

    expect(mockEngine.navigate).toHaveBeenCalledWith('https://x.com/home');
    expect(mockEngine.applySession).toHaveBeenCalledWith({
      cookies: ['sid=1'],
      headers: { authorization: 'Bearer test' },
      tokens: ['token=test'],
    });
    expect(out.featureResults?.[0].status).toBe('evidence_missing');
  });

  it('当前确认功能点表是唯一 case 输入：历史 artifact 行不得重新注入生成批次', async () => {
    const systemId = 'sys-current-table-authority';
    const store = orchestrator.getStore();
    await store.saveFeatureArtifact(systemId, {
      version: 2,
      table: [[fp('1', '功能性测试', '系统', '旧模块', '旧页', '旧功能', '旧查询', 'LEGACY_01')]],
      featurePaths: { LEGACY_01: 'https://x.com/legacy' },
      featureProfiles: [prof('LEGACY_01', '旧查询', 'query')],
      featureEvidence: { LEGACY_01: ev('LEGACY_01', 'query', ['旧字段']) },
      provenance: [],
      designSources: [],
    });

    const out = await orchestrator.runStage('case', {
      systemId,
      featureTable: [[fp('1', '功能性测试', '系统', '当前模块', '当前页', '当前功能', '当前查询', 'CURRENT_01')]],
      scope: 'all',
      metaConfig: meta,
      featureProfiles: [prof('CURRENT_01', '当前查询', 'query')],
      featureEvidence: { CURRENT_01: ev('CURRENT_01', 'query', ['当前字段']) },
    });

    expect(out.featureResults?.map((result) => result.featureId)).toEqual(['CURRENT_01']);
    expect(out.caseRows.flat().every((row) => row.featureId === 'CURRENT_01')).toBe(true);
    expect(out.caseRows.flat().some((row) => row.featureId === 'LEGACY_01')).toBe(false);
  });
});
