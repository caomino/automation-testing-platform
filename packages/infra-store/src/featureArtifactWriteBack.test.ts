/**
 * @file featureArtifactWriteBack.test.ts
 * @description 功能点表**落库**层面的写回归（B-4）。
 *
 * 覆盖真实事故的两条写回路径：
 *   ① 前端 `PUT /projects/:id/feature-artifact` → `store.saveFeatureArtifact`；
 *   ② 编排器二次探索写回 → `store.saveFeatureArtifact`。
 * 两条路径都收敛到 infra-store 的 `saveFeatureArtifact` ⇒ 策略只需落在这里一次。
 *
 * 断言：
 *   - 空壳功能点不落库（功能点表不被污染）；
 *   - 库里已有的好功能点增量保留（不得清空）；
 *   - 真正的新功能点仍可落库（首次探索新增功能点不被破坏）。
 */
import { describe, expect, it } from 'vitest';
import type { FeatureArtifactV2, FeatureEvidence } from '@test-platform/contracts';
import { createStore } from './index.js';

function featureRow(testPointId: string): string[] {
  return ['1', '功能性测试', '1.0.0', '某系统', '主模块', '子模块', '功能点', '测试点', testPointId];
}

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

function shellEvidence(featureId: string): FeatureEvidence {
  return {
    featureId,
    actionKind: 'query',
    states: [],
    fields: [],
    tables: [],
    actionEntries: [],
    containers: [],
    evidenceLevel: 'needs_review',
    coverageKeys: [],
    needsReview: true,
    reviewReason: '未登录：入口落在登录页',
    uncovered: [{ kind: 'no_safe_sample', reason: '未登录' }],
  };
}

function artifactOf(ids: string[], evidence: Record<string, FeatureEvidence>): FeatureArtifactV2 {
  return {
    version: 2,
    table: [ids.map(featureRow)],
    featurePaths: {},
    featureProfiles: [],
    featureEvidence: evidence,
    provenance: [],
    designSources: [],
  };
}

async function storedIds(store: ReturnType<typeof createStore>, systemId: string): Promise<string[]> {
  const artifact = await store.getFeatureArtifact(systemId);
  if (!artifact || Array.isArray(artifact)) return [];
  return artifact.table.flat().map((row) => row[8]);
}

describe('功能点表落库 — 空壳功能点不写回（污染源头治理）', () => {
  it('写回带空壳证据的 artifact ⇒ 空壳行不落库，好行照常落库', async () => {
    const store = createStore(':memory:');
    const sysId = 'sys-shell-writeback';

    await store.saveFeatureArtifact(
      sysId,
      artifactOf(['OA_GOOD_01', 'OA_SHELL_01'], {
        OA_GOOD_01: observedEvidence('OA_GOOD_01'),
        OA_SHELL_01: shellEvidence('OA_SHELL_01'),
      }),
    );

    expect(await storedIds(store, sysId)).toEqual(['OA_GOOD_01']);
  });

  it('空壳行的证据条目仍落库（下一轮写回据此继续剔除，空壳不复活）', async () => {
    const store = createStore(':memory:');
    const sysId = 'sys-shell-marker';

    await store.saveFeatureArtifact(sysId, artifactOf(['OA_SHELL_01'], { OA_SHELL_01: shellEvidence('OA_SHELL_01') }));

    const artifact = await store.getFeatureArtifact(sysId);
    expect(artifact && !Array.isArray(artifact) ? Object.keys(artifact.featureEvidence ?? {}) : []).toEqual(['OA_SHELL_01']);
  });

  it('真正的新功能点（尚无证据）仍可落库 —— 首次探索新增功能点不被破坏', async () => {
    const store = createStore(':memory:');
    const sysId = 'sys-new-feature';

    await store.saveFeatureArtifact(sysId, artifactOf(['OA_NEW_01'], {}));

    expect(await storedIds(store, sysId)).toEqual(['OA_NEW_01']);
  });
});

describe('功能点表落库 — 已有好功能点增量保留', () => {
  it('本轮采集到空壳时，库里已有的好功能点及其证据不被清空', async () => {
    const store = createStore(':memory:');
    const sysId = 'sys-incremental';

    // 第一轮：采到好证据。
    await store.saveFeatureArtifact(sysId, artifactOf(['OA_GOOD_01'], { OA_GOOD_01: observedEvidence('OA_GOOD_01') }));
    // 第二轮：本轮探索失败，写回空壳。
    await store.saveFeatureArtifact(
      sysId,
      artifactOf(['OA_GOOD_01', 'OA_SHELL_01'], {
        OA_GOOD_01: shellEvidence('OA_GOOD_01'),
        OA_SHELL_01: shellEvidence('OA_SHELL_01'),
      }),
    );

    expect(await storedIds(store, sysId)).toEqual(['OA_GOOD_01']);
    const artifact = await store.getFeatureArtifact(sysId);
    const evidence = artifact && !Array.isArray(artifact) ? artifact.featureEvidence?.OA_GOOD_01 : undefined;
    expect((evidence?.fields?.length ?? 0) > 0).toBe(true);
  });

  it('同一代里、本次没重新采到的好功能点仍留在表里', async () => {
    const store = createStore(':memory:');
    const sysId = 'sys-keep-not-recollected';

    await store.saveFeatureArtifact(
      sysId,
      artifactOf(['OA_GOOD_01', 'OA_OLD_GOOD_02'], {
        OA_GOOD_01: observedEvidence('OA_GOOD_01'),
        OA_OLD_GOOD_02: observedEvidence('OA_OLD_GOOD_02'),
      }),
    );
    // 本轮只重新采到 OA_GOOD_01（且失败）；OA_OLD_GOOD_02 本次完全没提到。
    await store.saveFeatureArtifact(sysId, artifactOf(['OA_GOOD_01'], { OA_GOOD_01: shellEvidence('OA_GOOD_01') }));

    expect(await storedIds(store, sysId)).toContain('OA_OLD_GOOD_02');
  });
});

describe('功能点表落库 — 旧接口与换代语义不受影响', () => {
  it('旧二维表（legacy v1）仍按原样存取', async () => {
    const store = createStore(':memory:');
    const sysId = 'sys-legacy';
    const table = [[featureRow('OA_LEGACY_01')]];

    await store.saveFeatureTable(sysId, table);

    expect(await store.getFeatureTable(sysId)).toEqual(table);
  });

  it('换代（ID 集合完全不相交）⇒ 旧代用例产物仍被原子失效', async () => {
    const store = createStore(':memory:');
    const sysId = 'sys-gen-change-keep';

    await store.saveFeatureArtifact(sysId, artifactOf(['OA_OLD_1'], { OA_OLD_1: observedEvidence('OA_OLD_1') }));
    await store.saveCaseProduct(
      sysId,
      [
        {
          sheetName: '旧模块',
          meta: {
            systemName: '某系统', testPointId: '', testPoint: '', testers: '', clientStaff: '',
            developerStaff: '', firstTestDate: '', regressionDate: '', conclusionRule: '', precondition: '',
          },
          rows: [
            {
              id: 'row-1', caseNo: 'OA_OLD_1', content: '列表', step: 'Step 1', operation: 'op', expected: 'exp',
              firstResult: '', regressionResult: '', conclusion: '', featureId: 'OA_OLD_1', targetTestPoint: '列表',
              origin: 'system_generated' as const,
            },
          ],
        },
      ],
      {
        batchId: 'batch-old', systemId: sysId, featureRevision: 'r1', orderedFeatureIds: ['OA_OLD_1'],
        evidenceDigest: 'd', styleVersion: 'v1', taskId: 't', mode: 'ai', scope: 'all',
      } as never,
    );

    await store.saveFeatureArtifact(sysId, artifactOf(['OA_NEW_1'], { OA_NEW_1: observedEvidence('OA_NEW_1') }));

    const rows = ((await store.getCaseTable(sysId)) ?? []).flatMap((s) => s.rows ?? []);
    expect(rows.filter((r) => r.caseNo === 'OA_OLD_1')).toHaveLength(0);
  });
});

describe('功能点表落库 — 前端 PUT 路径（真实事故路径）', () => {
  it('前端写回只有行、没有证据时：已有好功能点与其证据都不被清空', async () => {
    const store = createStore(':memory:');
    const sysId = 'sys-frontend-put';

    // 上一轮：采到好证据。
    await store.saveFeatureArtifact(sysId, artifactOf(['OA_GOOD_01'], { OA_GOOD_01: observedEvidence('OA_GOOD_01') }));
    // 本轮前端写回：只有行（前端没带证据）。
    await store.saveFeatureArtifact(sysId, artifactOf(['OA_GOOD_01'], {}));

    expect(await storedIds(store, sysId)).toEqual(['OA_GOOD_01']);
    const artifact = await store.getFeatureArtifact(sysId);
    const evidence = artifact && !Array.isArray(artifact) ? artifact.featureEvidence?.OA_GOOD_01 : undefined;
    expect((evidence?.fields?.length ?? 0) > 0).toBe(true);
  });

  it('本轮带空壳证据写回：好功能点仍在表里，空壳行被剔除', async () => {
    const store = createStore(':memory:');
    const sysId = 'sys-frontend-shell';

    await store.saveFeatureArtifact(sysId, artifactOf(['OA_GOOD_01'], { OA_GOOD_01: observedEvidence('OA_GOOD_01') }));
    await store.saveFeatureArtifact(
      sysId,
      artifactOf(
        ['OA_GOOD_01', 'OA_SHELL_01'],
        { OA_GOOD_01: shellEvidence('OA_GOOD_01'), OA_SHELL_01: shellEvidence('OA_SHELL_01') },
      ),
    );

    expect(await storedIds(store, sysId)).toEqual(['OA_GOOD_01']);
  });
});

/**
 * 真实事故的**完整序列**复现（OA 项目，批次 batch_2310cfaa，2026-11-13 真机取证）。
 *
 * 事故链：
 *   ① 一次未登录 / 会话失效的二次探索把**导航残渣**当成功能点写回
 *      ⇒ 功能点表膨胀到 138 行，其中 49 行是**空壳**（证据条目存在但内容全空）；
 *   ② 前端随后把**同一张表**（138 行）写回，但**没带证据**
 *      ⇒ 空壳行若不剔除，就会一直留在表里 ⇒ 覆盖率分母被稀释。
 *
 * 期望：空壳行被剔除、好功能点与其证据都留下。
 */
describe('功能点表落库 — OA 真实事故序列复现', () => {
  it('前端写回同一张膨胀表（不带证据）⇒ 空壳行被剔除，好功能点与证据都留下', async () => {
    const store = createStore(':memory:');
    const sysId = 'sys-oa-incident';

    // ① 二次探索失败后的表：57 个好功能点 + 49 个空壳功能点（证据条目存在但内容全空）。
    const goodIds = Array.from({ length: 5 }, (_, i) => `OA_GOOD_${String(i + 1).padStart(2, '0')}`);
    const shellIds = Array.from({ length: 3 }, (_, i) => `OA_SHELL_${String(i + 1).padStart(2, '0')}`);
    const evidence: Record<string, FeatureEvidence> = {};
    for (const id of goodIds) evidence[id] = observedEvidence(id);
    for (const id of shellIds) evidence[id] = shellEvidence(id);
    await store.saveFeatureArtifact(sysId, artifactOf([...goodIds, ...shellIds], evidence));

    // ② 前端写回同一张表（138 行的等价物），但**没带证据**（前端手里只有行）。
    await store.saveFeatureArtifact(sysId, artifactOf([...goodIds, ...shellIds], {}));

    const ids = await storedIds(store, sysId);
    // 空壳行全部被剔除 ⇒ 覆盖率分母不再被导航残渣稀释。
    for (const id of shellIds) expect(ids).not.toContain(id);
    // 好功能点全部留下。
    for (const id of goodIds) expect(ids).toContain(id);

    // 好证据也没被清空（增量保留）。
    const stored = await store.getFeatureArtifact(sysId);
    for (const id of goodIds) {
      const ev = stored && !Array.isArray(stored) ? stored.featureEvidence?.[id] : undefined;
      expect((ev?.fields?.length ?? 0) > 0).toBe(true);
    }
  });
});
