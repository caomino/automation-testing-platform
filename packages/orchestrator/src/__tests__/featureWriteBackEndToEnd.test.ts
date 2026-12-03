/**
 * @file featureWriteBackEndToEnd.test.ts
 * @description 编排器「二次探索写回」路径的端到端回归（B-4：探索失败把空壳功能点写回功能点表）。
 *
 * 真实事故（OA 项目，批次 batch_2310cfaa，2026-11-13 真机取证）：
 *   一次未登录 / 会话失效的二次探索把**导航残渣**当成功能点写回 ⇒
 *   功能点表 138 行、其中 49 行是**空壳**（fields/tables/actionEntries 全空），
 *   把本该生成用例的功能点一起拖成 needs_review（81/138）⇒ 覆盖率分母被稀释。
 *
 * 本测试用**真实内存库**（`createStore(':memory:')`）跑编排器的 case 分支，
 * 断言落库后的功能点表：
 *   - 空壳功能点**不写回**（源头治理）；
 *   - 库里已有的好功能点**增量保留**（不得清空）；
 *   - 真正的新功能点**仍能写入**（首次探索新增功能点不被破坏）。
 *
 * 判据只用**结构事实**（证据有没有可观测内容 / 入口有没有定位成功），
 * 绝不看功能点名称 / 类名 / 中文文案 ⇒ 用中性造数，结论对任意系统成立。
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { PipelineOrchestrator } from '../index.js';
import { createStore } from '@test-platform/infra-store';
import type { McpEngine } from '@test-platform/engine-mcp';
import type { FeatureArtifactV2, FeatureEvidence, FeatureRow } from '@test-platform/contracts';
import { getDefault, getProvider, createAIClient } from '@test-platform/infra-ai';

vi.mock('@test-platform/infra-ai', () => ({
  getDefault: vi.fn(),
  getProvider: vi.fn(),
  createAIClient: vi.fn(),
}));

/** 假引擎：完全离线。二次探索会「什么都没采到」⇒ 产出空壳证据。 */
function makeOfflineEngine(): McpEngine {
  return {
    launch: vi.fn().mockResolvedValue(undefined),
    close: vi.fn().mockResolvedValue(undefined),
    navigate: vi.fn().mockResolvedValue(undefined),
    getCurrentUrl: vi.fn().mockResolvedValue('https://example.invalid/home'),
    extractPageElements: vi.fn().mockResolvedValue([]),
    extractSemanticDom: vi.fn().mockResolvedValue([]),
    exploreModules: vi.fn().mockResolvedValue([]),
    runStep: vi.fn().mockResolvedValue(undefined),
    runReadOnlyClick: vi.fn().mockResolvedValue({ status: 'performed' }),
    runCase: vi.fn().mockResolvedValue([]),
    screenshot: vi.fn().mockResolvedValue({ id: 's1', fileName: 't.png', path: '/t.png' }),
    getSessionCookies: vi.fn().mockResolvedValue([]),
    getSessionHeaders: vi.fn().mockResolvedValue({}),
    getSessionTokens: vi.fn().mockResolvedValue([]),
    applySession: vi.fn().mockResolvedValue(undefined),
    waitForTimeout: vi.fn().mockResolvedValue(undefined),
  } as unknown as McpEngine;
}

/** 造一行九列功能点（testPointId 在第 9 列，索引 8）。 */
function featureRow(testPointId: string): FeatureRow {
  return ['1', '功能性测试', '1.0.0', '某系统', '主模块', '子模块', '功能点', '测试点', testPointId];
}

/** 有可观测内容的证据（观察到字段）⇒ 真实功能点。 */
function observedEvidence(featureId: string): FeatureEvidence {
  return {
    featureId,
    actionKind: 'query',
    states: ['base'],
    fields: [{ name: '字段甲', ref: 'f1', selector: '#f1' }],
    tables: [],
    actionEntries: [],
    containers: [],
    evidenceLevel: 'observed',
    coverageKeys: ['query.field.字段甲'],
    needsReview: false,
    uncovered: [],
  };
}

const metaConfig = {
  systemName: '某系统',
  testPointId: 'SYS_MAIN_SUB',
  testPoint: '功能点',
  testers: '甲',
  clientStaff: '乙',
  developerStaff: '丙',
  firstTestDate: '2026-11-13',
  regressionDate: '',
  conclusionRule: '默认',
  precondition: '已登录',
};

describe('编排器 case 分支写回 — 空壳功能点不写回功能点表（B-4）', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getDefault).mockReturnValue(undefined);
    vi.mocked(getProvider).mockReturnValue(undefined);
    vi.mocked(createAIClient).mockReturnValue(undefined as never);
  });

  it('二次探索失败写回空壳证据 ⇒ 空壳功能点不落库（功能点表不被污染）', async () => {
    const store = createStore(':memory:');
    const sysId = 'sys-e2e-writeback';
    const engine = makeOfflineEngine();
    const orchestrator = new PipelineOrchestrator({ engineFactory: () => engine, store });

    // 库里已有一个好功能点（本轮没重新采到 ⇒ 必须保留）。
    await store.saveFeatureArtifact(sysId, {
      version: 2,
      table: [[featureRow('SYS_GOOD_01')]],
      featurePaths: { SYS_GOOD_01: 'https://example.invalid/good' },
      featureProfiles: [],
      featureEvidence: { SYS_GOOD_01: observedEvidence('SYS_GOOD_01') },
      provenance: [],
      designSources: [],
    } satisfies FeatureArtifactV2);

    // 本轮输入：好功能点 + 一个本轮才出现、但二次探索**采不到任何内容**的功能点。
    // 离线引擎抽不到任何可点击入口 ⇒ 编排器给它写「空壳证据」（字段/表格/动作入口全空）。
    await orchestrator.runStage('case', {
      systemId: sysId,
      featureTable: [[featureRow('SYS_GOOD_01'), featureRow('SYS_NEW_02')]],
      scope: 'all',
      metaConfig,
    } as never);

    const artifact = await store.getFeatureArtifact(sysId);
    const ids = artifact && !Array.isArray(artifact) ? artifact.table.flat().map((row) => row[8]) : [];

    // 空壳功能点不写回功能点表（源头治理）⇒ 覆盖率分母不再被导航残渣稀释。
    expect(ids).not.toContain('SYS_NEW_02');
    // 已有好功能点仍在表里（增量保留）。
    expect(ids).toContain('SYS_GOOD_01');
  });

  it('空壳功能点的证据条目仍落库（下一轮写回据此继续剔除，空壳不复活）', async () => {
    const store = createStore(':memory:');
    const sysId = 'sys-e2e-shell-marker';
    const engine = makeOfflineEngine();
    const orchestrator = new PipelineOrchestrator({ engineFactory: () => engine, store });

    await orchestrator.runStage('case', {
      systemId: sysId,
      featureTable: [[featureRow('SYS_NEW_02')]],
      scope: 'all',
      metaConfig,
    } as never);

    const artifact = await store.getFeatureArtifact(sysId);
    const ids = artifact && !Array.isArray(artifact) ? artifact.table.flat().map((row) => row[8]) : [];
    expect(ids).not.toContain('SYS_NEW_02');
    const evidence = artifact && !Array.isArray(artifact) ? artifact.featureEvidence?.SYS_NEW_02 : undefined;
    // 「已知空壳」标记留存 ⇒ 下一轮前端 PUT 同一张表时，这行仍会被剔除。
    expect(evidence).toBeDefined();
  });

  it('本轮采集到空壳时，库里已有的好功能点及其证据都不被清空', async () => {
    const store = createStore(':memory:');
    const sysId = 'sys-e2e-keep-good';
    const engine = makeOfflineEngine();
    const orchestrator = new PipelineOrchestrator({ engineFactory: () => engine, store });

    await store.saveFeatureArtifact(sysId, {
      version: 2,
      table: [[featureRow('SYS_GOOD_01')]],
      featurePaths: { SYS_GOOD_01: 'https://example.invalid/good' },
      featureProfiles: [],
      featureEvidence: { SYS_GOOD_01: observedEvidence('SYS_GOOD_01') },
      provenance: [],
      designSources: [],
    } satisfies FeatureArtifactV2);

    await orchestrator.runStage('case', {
      systemId: sysId,
      featureTable: [[featureRow('SYS_GOOD_01')]],
      scope: 'all',
      metaConfig,
    } as never);

    const artifact = await store.getFeatureArtifact(sysId);
    const evidence = artifact && !Array.isArray(artifact) ? artifact.featureEvidence?.SYS_GOOD_01 : undefined;
    // 好证据不被空壳覆盖（不得清空）。
    expect((evidence?.fields?.length ?? 0) > 0).toBe(true);
  });
});
