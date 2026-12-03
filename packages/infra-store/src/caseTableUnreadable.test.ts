/**
 * @file caseTableUnreadable.test.ts
 * @description R84 TDD：用例产物**落库前**的最后一道兜底闸。
 * 无论编码损坏发生在生成之后的哪一环（合并 / 序列化 / 传输 / 前端写回），
 * `case_tables` 里都不得残留 U+FFFD / 孤立代理项 / 不可打印控制字符；
 * 正常中文、合法代理项对（扩展字符）必须逐字保留。
 */
import { describe, expect, it } from 'vitest';
import { createStore } from './index.js';

const R = '\uFFFD';
const EMOJI = '\u{1F600}';

function makeSheets(): any[] {
  return [{
    sheetName: `用例${R}表`,
    meta: { systemName: 'SYS', precondition: '已登录' },
    rows: [{
      caseNo: 'F_01', content: '列表', step: 'Step1',
      operation: `在【页面】核对${R}${R}字段\u0001与${EMOJI}图标`,
      expected: '列表展示序号、员工姓名、所属部门',
      reviewReason: `证据${R}损坏`,
    }],
    groups: [{ caseNo: 'F_01', rows: [] }],
  }];
}

function makeGeneration(id: string): any {
  return {
    batchId: id, systemId: '', featureRevision: 'r1', orderedFeatureIds: [],
    styleVersion: 'v1', taskId: 't1', mode: 'ai', scope: 'all', regenerateSelected: false,
  };
}

async function withSystem(): Promise<{ store: any; systemId: string }> {
  const store = createStore(':memory:');
  const project = await store.createProject({ name: 'R84 交付文案净化' });
  const sys = await store.addSystem(project.id, { name: '子系统', url: 'http://a', type: 'standalone' });
  return { store, systemId: sys.id };
}

describe('R84 case_tables 落库零编码损坏', () => {
  it('saveCaseTable：替换字符 / 控制字符被删，合法代理项对与正常中文保留', async () => {
    const { store, systemId } = await withSystem();
    await store.saveCaseTable(systemId, makeSheets());
    const saved = await store.getCaseTable(systemId);
    const text = JSON.stringify(saved);
    expect(text).not.toContain(R);
    expect(text).not.toContain('\u0001');
    expect(text).toContain(EMOJI);
    expect(text).toContain('列表展示序号、员工姓名、所属部门');
    expect(text).toContain('在【页面】核对字段与');
  });

  it('saveCaseProductWithResults（真机原子写路径）同样净化', async () => {
    const { store, systemId } = await withSystem();
    await store.saveCaseProductWithResults(
      systemId, makeSheets(), makeGeneration('batch-r84'),
      [{ featureId: 'F_01', status: 'generated', reasons: [`证据${R}损坏`] }],
    );
    const saved = await store.getCaseTable(systemId);
    expect(JSON.stringify(saved)).not.toContain(R);
    expect(JSON.stringify(saved)).toContain(EMOJI);
  });

  it('干净用例表逐字不变（不误伤正常产物）', async () => {
    const { store, systemId } = await withSystem();
    const clean = [{
      sheetName: '用例表',
      meta: { systemName: 'SYS' },
      rows: [{ caseNo: 'F_01', operation: '在【页面】点击【查询】按钮', expected: '列表展示匹配的数据' }],
    }];
    await store.saveCaseTable(systemId, clean as any);
    expect(await store.getCaseTable(systemId)).toEqual(clean);
  });
});
