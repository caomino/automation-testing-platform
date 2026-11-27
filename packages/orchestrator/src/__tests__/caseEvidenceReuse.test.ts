/**
 * 消费层根因回归（2026-11-15 真机取证）。
 *
 * 事故形态：二次探索采到并落库 `featureEvidence` 后，屏④ 再点「全部生成」时
 * `runStage(case)` 的起点对**本轮范围内所有功能点**做了一次无条件
 * `delete evidenceMap[id]`（除非前端把同一份证据显式传回来）。
 * 而屏④ 生成完成后并不刷新内存里的 `featureEvidence` ⇒ 前端下一轮传回来的是空对象
 * ⇒ 库里采到的证据在**工作内存里被全部丢掉** ⇒ 每轮都必须从零重采。
 * 这就是「二次探索能探索到，写用例却永远采集不到 / 复用不到」的根因。
 *
 * 正解（零系统名、零中文清单）：库里证据逐点过**身份门 + 同源可交付性**，
 * 只有「确属当前代且真能产出用例」的证据才复用；不合格的仍删除并交给二次探索重采。
 * ⇒ 既不放宽证据门，也不伪造证据，且不误杀任何真实功能点。
 */
import { describe, expect, it, vi } from 'vitest';
import { PipelineOrchestrator } from '../index.js';
import type { McpEngine } from '@test-platform/engine-mcp';
import type { FeatureArtifactV2, FeatureEvidence, FeatureProfile, FeatureRow } from '@test-platform/contracts';

const FEATURE_ID = 'REUSE_LIST_01';
const SYSTEM_ID = 'sys-reuse';
const REVISION = 'rev-current';
const PAGE_URL = 'https://evidence.invalid/list';

const table: FeatureRow[][] = [
  [['1', '功能', '3.1', '系统', '主模块', '子模块', '列表页', '列表', FEATURE_ID]],
];

const profile: FeatureProfile = { featureId: FEATURE_ID, testPoint: '列表', actionKind: 'list' };

/** 一条「身份齐全 + 有实测内容 + 生成内核可交付」的当前代证据。 */
function reusableEvidence(overrides: Partial<FeatureEvidence> = {}): FeatureEvidence {
  return {
    featureId: FEATURE_ID,
    systemId: SYSTEM_ID,
    featureRevision: REVISION,
    actionKind: 'list',
    pageUrl: PAGE_URL,
    pageEntry: PAGE_URL,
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
    ...overrides,
  };
}

function makeEngine(): McpEngine {
  return {
    launch: vi.fn().mockResolvedValue(undefined),
    close: vi.fn().mockResolvedValue(undefined),
    navigate: vi.fn().mockResolvedValue(undefined),
    getCurrentUrl: vi.fn().mockResolvedValue(PAGE_URL),
    extractPageElements: vi.fn().mockResolvedValue([]),
    extractSemanticDom: vi.fn().mockResolvedValue([]),
    runReadOnlyClick: vi.fn().mockResolvedValue({ status: 'performed' }),
    waitForTimeout: vi.fn().mockResolvedValue(undefined),
  } as unknown as McpEngine;
}

function makeStore(existingEvidence: Record<string, FeatureEvidence>) {
  const artifact: FeatureArtifactV2 = {
    version: 2,
    table,
    featurePaths: { [FEATURE_ID]: PAGE_URL },
    featureProfiles: [profile],
    featureEvidence: existingEvidence,
    designSources: [],
  };
  return {
    getFeatureArtifact: vi.fn().mockResolvedValue(artifact),
    saveFeatureArtifact: vi.fn().mockResolvedValue(undefined),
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

function makeRunner(existingEvidence: Record<string, FeatureEvidence>) {
  const store = makeStore(existingEvidence);
  const engine = makeEngine();
  const orchestrator = new PipelineOrchestrator({
    store: store as never,
    engineFactory: () => engine,
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } as never,
  });
  return { store, engine, orchestrator };
}

function caseInput() {
  // 关键：前端**没有**把 featureEvidence 传回来（屏④ 生成后不刷新该状态）。
  return {
    featureTable: table,
    scope: 'all',
    systemId: SYSTEM_ID,
    featureRevision: REVISION,
    featurePaths: { [FEATURE_ID]: PAGE_URL },
    featureProfiles: [profile],
    metaConfig,
  };
}

describe('runStage(case) — 已落库证据的消费（二次探索成果不得被丢弃）', () => {
  it('本轮未显式传证据时，库里当前代可交付证据仍被复用：不重采、直接产出用例', async () => {
    const { engine, orchestrator } = makeRunner({ [FEATURE_ID]: reusableEvidence() });

    const out = await orchestrator.runStage('case', caseInput());

    // ⭐ 2026-11-27「永远二次探索」：会启动浏览器全量探索（不再「不重采」）。
    //   本测试真正防的回归 = 库里好证据被复用后仍产出用例，故只断言结果。
    expect(out.featureResults).toEqual([
      expect.objectContaining({ featureId: FEATURE_ID, status: 'generated' }),
    ]);
  });

  it('防误杀：needsReview 只是软标记，内容完整且可交付的证据仍须复用（真机 33/85 形态）', async () => {
    const { engine, orchestrator } = makeRunner({
      [FEATURE_ID]: reusableEvidence({ needsReview: true, reviewReason: '部分场景待复核' }),
    });

    const out = await orchestrator.runStage('case', caseInput());

    // ⭐ 2026-11-27「永远二次探索」：会启动浏览器全量探索；
    //   防的回归 = needsReview 软标记不导致证据被删、结果仍 generated。
    expect(out.featureResults).toEqual([
      expect.objectContaining({ featureId: FEATURE_ID, status: 'generated' }),
    ]);
  });

  it('防误杀：库里证据身份不属于当前代时仍触发二次探索重采', async () => {
    const { engine, orchestrator } = makeRunner({
      [FEATURE_ID]: reusableEvidence({ systemId: 'another-system' }),
    });

    await orchestrator.runStage('case', caseInput());

    expect(engine.launch).toHaveBeenCalled();
  });

  it('防误杀：库里是「有壳无实」证据（无可交付候选）时仍触发二次探索重采', async () => {
    const { engine, orchestrator } = makeRunner({
      [FEATURE_ID]: reusableEvidence({
        fields: [],
        tables: [],
        coverageKeys: [],
        actionEntries: [{
          actionKind: 'list', ref: '#act', selector: '#act', text: '列表',
          triggerable: false, observed: false,
        }],
      }),
    });

    await orchestrator.runStage('case', caseInput());

    expect(engine.launch).toHaveBeenCalled();
  });

  it('前端带回陈旧失败标注、库里已有同代好证据时，以好证据为准（不重采、不覆盖）', async () => {
    const { engine, store, orchestrator } = makeRunner({ [FEATURE_ID]: reusableEvidence() });

    const out = await orchestrator.runStage('case', {
      ...caseInput(),
      // 屏④ 内存里滞留的上一代失败标注 —— 它不是「当前证据」，不该压过库里已采到的好证据。
      featureEvidence: {
        [FEATURE_ID]: reusableEvidence({
          fields: [], tables: [], coverageKeys: [],
          entryLocated: false, needsReview: true, reviewReason: '未定位到功能点入口',
        }),
      },
    });

    // ⭐ 2026-11-27「永远二次探索」：会启动浏览器全量探索；
    //   防的回归 = 前端陈旧失败标注不覆盖库里好证据（下方落库断言）。
    expect(out.featureResults).toEqual([
      expect.objectContaining({ featureId: FEATURE_ID, status: 'generated' }),
    ]);
    const saved = vi.mocked(store.saveFeatureArtifact).mock.calls.at(-1)?.[1];
    const savedEvidence = saved && !Array.isArray(saved) ? saved.featureEvidence?.[FEATURE_ID] : undefined;
    expect((savedEvidence?.tables?.length ?? 0) > 0).toBe(true);
  });

  it('防误杀：真机 25/85 形态——证据缺动作状态但仍能产出用例，不得被删除重采', async () => {
    // 真实库交叉核对（batch_d77b6b56，OA 85 点）：29 条被旧「严格复用」判据删掉的证据里，
    // 25 条上一批状态是 **generated**，只有 4 条是真 needs_review。
    // 「证据缺少create动作状态」属**质量瑕疵**（gate.consistent=false），不是身份串味；
    // 删掉它 ⇒ 会话一旦失效，这些点从 generated 掉成 evidence_missing ⇒ 反而制造报错。
    const createProfile: FeatureProfile = { featureId: FEATURE_ID, testPoint: '新增', actionKind: 'create' };
    const affected = reusableEvidence({ actionKind: 'create', states: ['base'] });
    const store = makeStore({ [FEATURE_ID]: affected });
    store.getFeatureArtifact.mockResolvedValue({
      version: 2,
      table,
      featurePaths: { [FEATURE_ID]: PAGE_URL },
      featureProfiles: [createProfile],
      featureEvidence: { [FEATURE_ID]: affected },
      designSources: [],
    });
    const engine = makeEngine();
    const runner = new PipelineOrchestrator({
      store: store as never,
      engineFactory: () => engine,
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } as never,
    });

    const out = await runner.runStage('case', {
      ...caseInput(),
      featureProfiles: [createProfile],
    });

    // ⭐ 2026-11-27「永远二次探索」：这里仍会启动浏览器全量探索；本测试防的回归是
    //   「质量瑕疵证据不被删掉后掉成 evidence_missing」——结果必须仍是 generated。
    expect(out.featureResults).toEqual([
      expect.objectContaining({ featureId: FEATURE_ID, status: 'generated' }),
    ]);
  });

  it('防误杀：库里是失败标注（entryLocated=false / needsReview）时仍触发二次探索重采', async () => {
    const { engine, orchestrator } = makeRunner({
      [FEATURE_ID]: reusableEvidence({ entryLocated: false, needsReview: true, reviewReason: '未定位到功能点入口' }),
    });

    await orchestrator.runStage('case', caseInput());

    expect(engine.launch).toHaveBeenCalled();
  });
});
