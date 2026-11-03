/**
 * 功能点换代 ⇒ 旧代用例产物原子失效（2026-11-03 真机取证修复）：
 *
 * 真实事故（OA 项目）：
 *   功能点表换代（78 → 32 行，testPointId 全变）后，**旧代用例产物与明细滞留库中**
 *   （实测：用例 caseNo ∩ 当前功能点 ID = 0；明细 featureId ∩ 当前功能点 ID = 0）
 *   ⇒ 屏③「测试用例」显示上一代用例 + 上一代阻塞问题（几十行 `OA_XXX needs_review`）
 *   ⇒ 屏②「功能点审核」显示当前代 ⇒ **两屏完全对不上**。
 *
 * 根因：`saveFeatureArtifact`（写功能点表）**不级联清理** case_tables / case_generations /
 *   case_generation_results；而 `stage-case` 的代际守卫只在**跑 case 时**触发
 *   ⇒ 换代后没再跑 case ⇒ 守卫从未执行 ⇒ 旧产物一直显示。
 *
 * 正解：写功能点表的这一刻就**原子**做掉旧代失效（同一事务）。
 *   ⚠ 人工编辑行（manualEdited / origin==='user_edited'）是人的劳动成果，**绝不丢失**
 *      （与 stage-case/merge.ts 的 isCanonicalRow 同口径）。
 */
import { describe, expect, it } from 'vitest';
import { createStore } from './index.js';

/** 造一行九列功能点（testPointId 在第 9 列，索引 8） */
function featureRow(testPointId: string): string[] {
  return ['1', '功能性测试', '1.0.0', 'oa', '主模块', '子模块', '功能点', '测试点', testPointId];
}

function artifactOf(ids: string[]) {
  return {
    version: 2 as const,
    table: [ids.map(featureRow)],
    featurePaths: {},
    featureProfiles: [],
    featureEvidence: {},
    provenance: ids.map((id, i) => ({
      provenanceId: `FP-${i}`, featureRowIndex: i, source: 'exploration' as const, confirmed: false,
    })),
    designSources: [],
  };
}

describe('功能点换代 ⇒ 旧代用例产物原子失效', () => {
  it('换代后：旧代用例系统行被剔除、明细被清理、批次被清空', async () => {
    const store = createStore(':memory:');
    const sysId = 'sys-gen-change';

    // ===== 旧代：78 个功能点 + 对应用例产物 + 明细 =====
    const oldIds = Array.from({ length: 5 }, (_, i) => `OA_OLD_${i + 1}`);
    await store.saveFeatureArtifact(sysId, artifactOf(oldIds));
    await store.saveCaseProduct(
      sysId,
      [
        {
          sheetName: '旧模块',
          meta: {
            systemName: 'oa', testPointId: '', testPoint: '', testers: '', clientStaff: '',
            developerStaff: '', firstTestDate: '', regressionDate: '', conclusionRule: '', precondition: '',
          },
          rows: oldIds.map((id) => ({
            id: `row-${id}`, caseNo: id, content: '列表', step: 'Step 1', operation: 'op', expected: 'exp',
            firstResult: '', regressionResult: '', conclusion: '', featureId: id, targetTestPoint: '列表',
            origin: 'system_generated' as const,
          })),
        },
      ],
      {
        batchId: 'batch-old', systemId: sysId, featureRevision: 'r1', orderedFeatureIds: oldIds,
        evidenceDigest: 'd', styleVersion: 'v1', taskId: 't', mode: 'ai', scope: 'all',
      } as never,
    );

    // ===== 换代：功能点 ID 全变 =====
    const newIds = ['OA_NEW_1', 'OA_NEW_2'];
    await store.saveFeatureArtifact(sysId, artifactOf(newIds));

    // 断言 1：旧代用例行已被剔除（无同代行 ⇒ 用例表为空）
    const sheets = (await store.getCaseTable(sysId)) ?? [];
    const rows = sheets.flatMap((s) => s.rows ?? []);
    expect(rows.filter((r) => r.caseNo.startsWith('OA_OLD_'))).toHaveLength(0);

    // 断言 2：旧代明细已被清理（按批次查 ⇒ 空数组）
    const results = await store.getCaseGenerationResults(sysId, 'batch-old');
    expect(results).toHaveLength(0);

    // 断言 3：批次元数据已被清空（批次描述的是某一代的功能点）
    const gens = await store.getCaseGenerations(sysId);
    expect(gens.filter((g) => g.batchId === 'batch-old')).toHaveLength(0);

    // 断言 4：功能点表本身是新版
    const art = await store.getFeatureArtifact(sysId);
    const currentIds = (art && !Array.isArray(art) ? art.table : []).flat().map((r) => r[8]);
    expect(currentIds).toEqual(newIds);
  });

  it('换代时：人工编辑行必须保留（人的劳动成果不因换代丢失）', async () => {
    const store = createStore(':memory:');
    const sysId = 'sys-keep-manual';

    await store.saveFeatureArtifact(sysId, artifactOf(['OA_OLD_1', 'OA_OLD_2']));
    await store.saveCaseProduct(
      sysId,
      [
        {
          sheetName: '模块',
          meta: {
            systemName: 'oa', testPointId: '', testPoint: '', testers: '', clientStaff: '',
            developerStaff: '', firstTestDate: '', regressionDate: '', conclusionRule: '', precondition: '',
          },
          rows: [
            {
              id: 'sys-row', caseNo: 'OA_OLD_1', content: '系统生成', step: 'Step 1', operation: 'op', expected: 'exp',
              firstResult: '', regressionResult: '', conclusion: '', featureId: 'OA_OLD_1', targetTestPoint: '系统生成',
              origin: 'system_generated' as const,
            },
            {
              id: 'manual-row', caseNo: 'OA_OLD_2', content: '人工补写', step: 'Step 1', operation: 'op', expected: 'exp',
              firstResult: '', regressionResult: '', conclusion: '', featureId: 'OA_OLD_2', targetTestPoint: '人工补写',
              manualEdited: true, origin: 'user_edited' as const,
            },
          ],
        },
      ],
      {
        batchId: 'batch-m', systemId: sysId, featureRevision: 'r1', orderedFeatureIds: ['OA_OLD_1', 'OA_OLD_2'],
        evidenceDigest: 'd', styleVersion: 'v1', taskId: 't', mode: 'ai', scope: 'all',
      } as never,
    );

    // 换代
    await store.saveFeatureArtifact(sysId, artifactOf(['OA_NEW_1']));

    const rows = ((await store.getCaseTable(sysId)) ?? []).flatMap((s) => s.rows ?? []);
    expect(rows.filter((r) => r.caseNo === 'OA_OLD_1')).toHaveLength(0); // 系统行剔除
    expect(rows.filter((r) => r.caseNo === 'OA_OLD_2')).toHaveLength(1); // 人工行保留
  });

  it('同代更新（ID 集合有交集）⇒ 不触发失效，历史产物保持不动', async () => {
    const store = createStore(':memory:');
    const sysId = 'sys-same-gen';

    await store.saveFeatureArtifact(sysId, artifactOf(['OA_A_1', 'OA_A_2']));
    await store.saveCaseProduct(
      sysId,
      [
        {
          sheetName: '模块',
          meta: {
            systemName: 'oa', testPointId: '', testPoint: '', testers: '', clientStaff: '',
            developerStaff: '', firstTestDate: '', regressionDate: '', conclusionRule: '', precondition: '',
          },
          rows: [
            {
              id: 'r1', caseNo: 'OA_A_1', content: '列表', step: 'Step 1', operation: 'op', expected: 'exp',
              firstResult: '', regressionResult: '', conclusion: '', featureId: 'OA_A_1', targetTestPoint: '列表',
              origin: 'system_generated' as const,
            },
          ],
        },
      ],
      {
        batchId: 'batch-same', systemId: sysId, featureRevision: 'r1', orderedFeatureIds: ['OA_A_1'],
        evidenceDigest: 'd', styleVersion: 'v1', taskId: 't', mode: 'ai', scope: 'all',
      } as never,
    );

    // 同代：增加一个功能点，旧的 OA_A_1 仍在
    await store.saveFeatureArtifact(sysId, artifactOf(['OA_A_1', 'OA_A_3']));

    const rows = ((await store.getCaseTable(sysId)) ?? []).flatMap((s) => s.rows ?? []);
    expect(rows.filter((r) => r.caseNo === 'OA_A_1')).toHaveLength(1); // 未被误删
    const gens = await store.getCaseGenerations(sysId);
    expect(gens.filter((g) => g.batchId === 'batch-same')).toHaveLength(1); // 批次未清
  });
});
