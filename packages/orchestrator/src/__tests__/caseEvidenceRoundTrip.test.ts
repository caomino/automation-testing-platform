/**
 * 「二次探索采到位 → 写用例消费得到」的**双轮闭环**回归（2026-11-15）。
 *
 * 用户裁定：不接受「再采一轮」当解法，要求「二次探索采集到位 / 永远不要出现采集不到的问题」。
 * 本测试把这句话翻译成可判定的结构事实（零系统名、零中文清单、零阈值）：
 *
 *   第 1 轮：库里已有本代 N 条可交付证据（等价于二次探索刚落库的结果）
 *            ⇒ 不得触发任何浏览器探索；N 条全部产出用例；落库证据仍是 N 条。
 *   第 2 轮：把第 1 轮**实际写入库的内容**当作唯一输入，前端仍不回传证据
 *            ⇒ 仍不得触发探索；仍 N 条 generated；证据条数不衰减。
 *
 * 这就排除了三类历史事故：
 *   ① case 起点无条件 delete 本轮范围内的证据（消费层）；
 *   ② 逐点回写只保留最后一点 / 空壳写回把整代清空（持久化层）；
 *   ③ 一轮跑完好证据被失败标注覆盖，下一轮又从零开始（合并层）。
 */
import { describe, expect, it, vi } from 'vitest';
import { PipelineOrchestrator } from '../index.js';
import type { McpEngine } from '@test-platform/engine-mcp';
import type { FeatureArtifactV2, FeatureEvidence, FeatureProfile, FeatureRow } from '@test-platform/contracts';

const SYSTEM_ID = 'sys-roundtrip';
const REVISION = 'rev-current';
const IDS = ['RT_LIST_01', 'RT_LIST_02', 'RT_LIST_03'] as const;

const table: FeatureRow[][] = [IDS.map((id, index) => [
  String(index + 1), '功能', '3.1', '系统', '主模块', '子模块',
  `列表页${index + 1}`, '列表', id,
] as FeatureRow)];

const profiles: FeatureProfile[] = IDS.map((id) => ({ featureId: id, testPoint: '列表', actionKind: 'list' }));
const paths: Record<string, string> = Object.fromEntries(
  IDS.map((id, index) => [id, `https://evidence.invalid/list${index + 1}`]),
);

function evidenceFor(id: string): FeatureEvidence {
  const url = paths[id];
  return {
    featureId: id,
    systemId: SYSTEM_ID,
    featureRevision: REVISION,
    actionKind: 'list',
    pageUrl: url,
    pageEntry: url,
    states: ['base'],
    fields: [{ ref: 'kw', selector: '#kw', name: '关键词' }],
    tables: [{
      ref: 'list', selector: '#list', columns: ['名称'], rowCount: 1,
      hasFilter: false, hasEmptyState: false, hasPagination: false, hasSorting: false,
    }],
    actionEntries: [],
    containers: [],
    evidenceLevel: 'observed',
    coverageKeys: ['list.display'],
    needsReview: false,
    uncovered: [],
  };
}

function makeEngine(): McpEngine {
  return {
    launch: vi.fn().mockResolvedValue(undefined),
    close: vi.fn().mockResolvedValue(undefined),
    navigate: vi.fn().mockResolvedValue(undefined),
    getCurrentUrl: vi.fn().mockResolvedValue('https://evidence.invalid/list1'),
    extractPageElements: vi.fn().mockResolvedValue([]),
    extractSemanticDom: vi.fn().mockResolvedValue([]),
    runReadOnlyClick: vi.fn().mockResolvedValue({ status: 'performed' }),
    waitForTimeout: vi.fn().mockResolvedValue(undefined),
  } as unknown as McpEngine;
}

/** 可写的内存库：saveFeatureArtifact 会真实改变后续 getFeatureArtifact 的返回值。 */
function makeStore(initial: FeatureArtifactV2) {
  let artifact = initial;
  return {
    current: () => artifact,
    getFeatureArtifact: vi.fn(async () => artifact),
    saveFeatureArtifact: vi.fn(async (_systemId: string, next: FeatureArtifactV2) => {
      artifact = next;
    }),
    saveCaseTable: vi.fn().mockResolvedValue(undefined),
    saveCaseGeneration: vi.fn().mockResolvedValue(undefined),
    saveCaseGenerationResults: vi.fn().mockResolvedValue(undefined),
    saveCaseProduct: vi.fn().mockResolvedValue(undefined),
  };
}

const metaConfig = {
  systemName: '系统', testPointId: '', testPoint: '', testers: '', clientStaff: '',
  developerStaff: '', firstTestDate: '', regressionDate: '', conclusionRule: '', precondition: '',
};

function caseInput() {
  return {
    featureTable: table,
    scope: 'all',
    systemId: SYSTEM_ID,
    featureRevision: REVISION,
    featurePaths: paths,
    featureProfiles: profiles,
    metaConfig,
    // 关键：屏④ 生成后不刷新内存里的 featureEvidence，前端每轮都传空对象。
  };
}

describe('二次探索成果 → 写用例消费：双轮不衰减、零报错', () => {
  // ⭐ 2026-11-27「永远二次探索」：标题原「零重采」已作废 —— 每轮都应全量探索。
  //   本测试真正防的回归 = 证据不衰减 / 空壳不覆盖好证据 / 零报错（下方断言）。
  it('N 个功能点连续两轮：每轮全量探索、全部 generated、证据条数不衰减', async () => {
    const seed: FeatureArtifactV2 = {
      version: 2,
      table,
      featurePaths: paths,
      featureProfiles: profiles,
      featureEvidence: Object.fromEntries(IDS.map((id) => [id, evidenceFor(id)])),
      designSources: [],
    };
    const store = makeStore(seed);
    const engine = makeEngine();
    const orchestrator = new PipelineOrchestrator({
      store: store as never,
      engineFactory: () => engine,
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } as never,
    });

    for (let round = 1; round <= 2; round += 1) {
      const out = await orchestrator.runStage('case', caseInput());
      const generated = (out.featureResults ?? []).filter((r) => r.status === 'generated');
      expect(generated, `第 ${round} 轮应全部产出用例`).toHaveLength(IDS.length);
      expect((out.featureResults ?? []).filter((r) => r.status !== 'generated')).toEqual([]);
      expect(engine.launch, `第 ${round} 轮必须全量二次探索`).toHaveBeenCalled();
      const persisted = store.current().featureEvidence ?? {};
      expect(Object.keys(persisted), `第 ${round} 轮落库证据条数`).toHaveLength(IDS.length);
      for (const id of IDS) {
        expect((persisted[id]?.tables?.length ?? 0) > 0, `第 ${round} 轮 ${id} 证据不得被空壳覆盖`).toBe(true);
      }
    }
  });
});
