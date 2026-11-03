/**
 * clearProjectCaseData 单元测试（2026-11-03 新增「清空当前项目用例」按钮）：
 *
 * 验证点：
 * 1. 清空**当前项目全部子系统**的用例三表（case_tables / case_generations / case_generation_results）；
 * 2. **不误删**功能点表（feature_tables）与执行结果（executions）；
 * 3. 项目不存在时抛错。
 */
import { describe, expect, it } from 'vitest';
import { createStore } from './index.js';

function makeCaseGeneration(systemId: string, batchId: string): any {
  return {
    batchId,
    systemId,
    featureRevision: 'r1',
    orderedFeatureIds: [],
    styleVersion: 'v1',
    taskId: 't1',
    mode: 'no_ai',
    scope: 'all',
    regenerateSelected: false,
  };
}

describe('clearProjectCaseData', () => {
  it('清空项目全部子系统的用例三表，但保留功能点与执行结果', async () => {
    const store = createStore(':memory:');
    const project = await store.createProject({ name: '清空测试项目' });
    const s1 = await store.addSystem(project.id, { name: '子系统A', url: 'http://a', type: 'standalone' });
    const s2 = await store.addSystem(project.id, { name: '子系统B', url: 'http://b', type: 'standalone' });

    const systems = [s1, s2];
    for (const sys of systems) {
      // 用例数据（应被清空）
      await store.saveCaseTable(sys.id, [{ sheetName: '用例', meta: {}, groups: [] }] as any);
      await store.saveCaseGeneration(sys.id, makeCaseGeneration(sys.id, 'batch-1'));
      await store.saveCaseGenerationResults(sys.id, 'batch-1', [{ status: 'generated' }]);
      // 其它数据（应被保留）
      await store.saveFeatureTable(sys.id, [[{ id: 'f1', testPoint: 'X' }]] as any);
      await store.saveExecution(sys.id, [{ id: 'e1', systemId: sys.id }] as any);
    }

    // 清理前：用例数据存在
    for (const sys of systems) {
      expect(await store.getCaseTable(sys.id)).not.toBeNull();
      expect(await store.getCaseGenerations(sys.id)).toHaveLength(1);
      expect(await store.getFeatureTable(sys.id)).not.toBeNull();
      expect(await store.getExecution(sys.id)).not.toBeNull();
    }

    await store.clearProjectCaseData(project.id);

    // 清理后：用例数据被清空
    for (const sys of systems) {
      expect(await store.getCaseTable(sys.id)).toBeNull();
      expect(await store.getCaseGenerations(sys.id)).toEqual([]);
      // 功能点表与执行结果保留
      expect(await store.getFeatureTable(sys.id)).not.toBeNull();
      expect(await store.getExecution(sys.id)).not.toBeNull();
    }
  });

  it('项目不存在时抛错', async () => {
    const store = createStore(':memory:');
    await expect(store.clearProjectCaseData('no-such-project')).rejects.toThrow(/project not found/);
  });
});
