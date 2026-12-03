/**
 * 知识库条目定位（2026-10-27 真机取证修复）：
 *
 * 真实事故：系统级知识库条目**按 systemId 定位**，但旧实现要求先「系统归属某个项目」，
 * 再用 projectId+systemId 查 ⇒ **系统不属于任何项目时（孤儿系统）必然查不到**
 * ⇒ 编排器解析出的知识库指令恒为空 ⇒ AI 收不到任何指令（链路断在第一步）。
 *
 * 正解：系统级条目以 system_id 为准，project_id 只是伴随信息 ⇒ 可独立定位。
 */
import { describe, expect, it } from 'vitest';
// ⚠ 2026-10-30：本文件位于 `src/` 下，实现同在 `src/index.ts` ⇒ 相对路径应为 './index.js'。
//   旧写法 '../index.js' 指向 `packages/infra-store/index.js`（不存在）
//   ⇒ `tsc` 报 TS2307 ⇒ **infra-store 的 build 失败、dist 不更新**（阻塞产物重建）。
import { createStore } from './index.js';

describe('知识库条目定位', () => {
  it('系统级条目按 systemId 直接定位（不依赖系统是否归属项目）', async () => {
    const store = createStore(':memory:');
    const sysId = 'sys-orphan-1';

    // ⚠ 2026-11-15 夹具修正（HEAD 基线即失败，与本次改动无关）：
    //   旧夹具把系统级条目写成 `projectId=proj-without-this-system`，
    //   随后又用**同一个** projectId+systemId 去 getKnowledgeEntry ⇒ 必然命中，
    //   与 `not.toContain('【系统级指令】')` 自相矛盾。
    //   本用例要验的是「**孤儿系统**不依赖项目归属也能定位」⇒ 条目不该带项目归属，
    //   用另一个 projectId 查询旧路径才查不到，而 getSystemKnowledgeEntry 仍能命中。
    await store.saveKnowledgeEntry({
      id: 'kb-sys-1', scope: 'system', projectId: '', systemId: sysId,
      content: '【系统级指令】操作步骤必须写出功能点名称与控件名称；',
      updatedAt: Date.now(),
    });

    // 旧路径：按「项目归属」查 —— 条目不属于任何项目 ⇒ 查不到
    const viaProject = await store.getKnowledgeEntry('proj-any', sysId);
    // 新路径：直接按 systemId 查 ⇒ 命中
    const viaSystem = await store.getSystemKnowledgeEntry(sysId);

    expect(viaProject).toBeNull();
    expect(viaSystem?.content).toContain('【系统级指令】');
    expect(viaSystem?.systemId).toBe(sysId);
  });

  it('项目级条目仍按 projectId 取（system_id 为空）', async () => {
    const store = createStore(':memory:');
    const projId = 'proj-1';
    await store.saveKnowledgeEntry({
      id: 'kb-proj-1', scope: 'project', projectId: projId,
      content: '【项目级指令】测试用例生成应包含边界条件；',
      updatedAt: Date.now(),
    });

    const proj = await store.getKnowledgeEntry(projId);
    expect(proj?.content).toContain('【项目级指令】');
    expect(proj?.scope).toBe('project');
  });
});
