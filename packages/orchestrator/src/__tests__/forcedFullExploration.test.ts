/**
 * @file forcedFullExploration.test.ts
 * @description 回归锁：2026-11-27 用户裁定「生成测试用例永远二次探索 + 生成，不跳过」。
 *
 * 需求背景：
 *   旧实现以 `missingFeatureIds.size > 0` 为二次探索的门 —— 证据够用时整段跳过探索，
 *   直接拿旧证据生成。用户明确要求取消该跳过：只要本轮范围内有功能点，就全量探索。
 *
 * 防回归要点：
 *   1. 所有范围内功能点都进探索（含已有充分证据的点）—— 不能因 missing=0 跳过；
 *   2. 探索失败/空壳证据不得覆盖已有好证据（11-15 第五次事故的铁律）；
 *   3. 设计稿来源（openapi/workflow）无真实页面 —— 全量探索也必须排除，不是「跳过探索」的理由。
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { PipelineOrchestrator, mergeFeatureEvidence } from '../index';
import type { McpEngine } from '@test-platform/engine-mcp';
import type {
  ActionKind,
  FeatureEvidence,
  FeatureProfile,
  FeatureRow,
} from '@test-platform/contracts';
import { getDefault, getProvider, createAIClient } from '@test-platform/infra-ai';

vi.mock('@test-platform/infra-ai', () => ({
  getDefault: vi.fn(),
  getProvider: vi.fn(),
  createAIClient: vi.fn(),
}));

function makeMockEngine(): McpEngine {
  return {
    launch: vi.fn().mockResolvedValue(undefined),
    close: vi.fn().mockResolvedValue(undefined),
    navigate: vi.fn().mockResolvedValue(undefined),
    getCurrentUrl: vi.fn().mockResolvedValue('https://x.com/index'),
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

function fp(id: string): FeatureRow {
  return ['1', '功能性测试', '3.1', '系统', '主模块', '子模块', '页面', '动作', id];
}

function ev(featureId: string, actionKind: ActionKind, fields: string[] = []): FeatureEvidence {
  return {
    featureId,
    actionKind,
    states: actionKind === 'create' ? ['base', 'create'] : ['base'],
    fields: fields.map((name, i) => ({
      ref: `${featureId}-f${i}`, selector: `[name="${name}"]`, name, inputType: 'text', required: false,
    })),
    tables: [], actionEntries: [], containers: [],
    evidenceLevel: 'observed', coverageKeys: [], needsReview: false, uncovered: [],
  } as FeatureEvidence;
}

function prof(featureId: string, actionKind: ActionKind): FeatureProfile {
  return { featureId, testPoint: actionKind, actionKind, source: 'web' };
}

const meta = {
  systemName: 'S', testPointId: 'P', testPoint: '页面', testers: 'T',
  clientStaff: 'C', developerStaff: 'D', firstTestDate: '2026-11-27',
  regressionDate: '', conclusionRule: '', precondition: '',
};

describe('永远二次探索 + 生成（2026-11-27 用户裁定）', () => {
  let engine: McpEngine;
  let orchestrator: PipelineOrchestrator;

  beforeEach(() => {
    vi.clearAllMocks();
    engine = makeMockEngine();
    orchestrator = new PipelineOrchestrator({ engineFactory: () => engine });
    vi.mocked(getDefault).mockReturnValue(undefined);
    vi.mocked(getProvider).mockReturnValue(undefined);
    vi.mocked(createAIClient).mockImplementation(() => ({ complete: async () => ({ text: '{}' }) } as never));
  });

  it('证据充分的功能点也必须被全量探索（missing=0 不再跳过二次探索）', async () => {
    await orchestrator.runStage('case', {
      featureTable: [[fp('FULL_A'), fp('FULL_B')]],
      scope: 'all',
      metaConfig: meta,
      featurePaths: { FULL_A: 'https://x.com/a', FULL_B: 'https://x.com/b' },
      featureProfiles: [prof('FULL_A', 'query'), prof('FULL_B', 'query')],
      // 两个点证据都充分 ⇒ 旧 missing 集合为空 ⇒ 旧实现整段跳过探索。
      featureEvidence: {
        FULL_A: ev('FULL_A', 'query', ['字段A']),
        FULL_B: ev('FULL_B', 'query', ['字段B']),
      },
    });
    expect(engine.launch).toHaveBeenCalled();
    expect(engine.navigate).toHaveBeenCalledWith('https://x.com/a');
    expect(engine.navigate).toHaveBeenCalledWith('https://x.com/b');
  });

  it('设计稿来源的功能点在全量探索下仍被排除（无真实页面，非跳过）', async () => {
    await orchestrator.runStage('case', {
      featureTable: [[fp('WEB_01'), fp('API_01')]],
      scope: 'all',
      metaConfig: meta,
      featurePaths: { WEB_01: 'https://x.com/web', API_01: 'https://x.com/api' },
      featureProfiles: [
        prof('WEB_01', 'query'),
        { featureId: 'API_01', testPoint: '新增', actionKind: 'create', source: 'openapi' },
      ],
      featureEvidence: { API_01: ev('API_01', 'create', ['姓名']) },
    });
    expect(engine.navigate).toHaveBeenCalledWith('https://x.com/web');
    expect(engine.navigate).not.toHaveBeenCalledWith('https://x.com/api');
  });
});

describe('mergeFeatureEvidence：空壳/失败标注不覆盖好证据（11-15 铁律）', () => {
  it('本轮空壳证据不覆盖已有好证据', () => {
    const good = ev('F1', 'query', ['真实字段']);
    const hollow = { ...ev('F1', 'query', []), needsReview: true, reviewReason: '没采到' };
    const merged = mergeFeatureEvidence({ F1: good }, { F1: hollow });
    expect(merged.F1.fields?.map((f) => f.name)).toEqual(['真实字段']);
  });

  it('本轮采到新内容的证据覆盖旧证据（探索有意义）', () => {
    const old = ev('F1', 'query', ['旧字段']);
    const fresh = ev('F1', 'query', ['新字段']);
    const merged = mergeFeatureEvidence({ F1: old }, { F1: fresh });
    expect(merged.F1.fields?.map((f) => f.name)).toEqual(['新字段']);
  });
});
