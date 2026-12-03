/**
 * @file tableHeaderOnly.test.ts
 * @description R62 真机取证（OA 已办任务）：`feature_tables.featureEvidence` 里
 *   `OA_WDBG_YBRW_01.tables[2].columns` 实际是**一条数据行**
 *   ["1","工资确认","工资申请确认","童琳","-","2026-11-16 10:13:24", ...]
 *   ⇒ 派生出 `list.column.工资确认` / `list.column.2026-11-16 10:13:24` 等伪列名
 *   ⇒ 用例 expected 把整表真实数据当表头贴出来（「共 21 列」），用户截图内容严重失真。
 *
 * 根因：DOM_WALK 的「div 自绘表格」结构兜底在 `<tbody>` 上把
 *   `<tr>` 当行候选、取**第一行**当表头。真 `<table>` 没有 `<th>` 时，
 *   第一行是数据 ⇒ 数据被写成列名。
 *
 * ✅ 正解：结构兜底只用于**没有原生 table 祖先**的 div 自绘网格；
 *   原生表格只认 `<th>` / `[role=columnheader]` 这类表头语义。
 *   纯 DOM 结构判据，零系统名 / 零中文词表 / 零列名清单。
 */
import { describe, it, expect } from 'vitest';
import { JSDOM } from 'jsdom';
import { PlaywrightEngine } from './playwright-engine.js';
import type { ExploredElement } from '@test-platform/contracts';

function makeEngine(html: string): PlaywrightEngine {
  const dom = new JSDOM(`<!DOCTYPE html><html><body>${html}</body></html>`, {
    pretendToBeVisual: true,
    url: 'http://x.test/page',
  });
  const w = dom.window as unknown as Record<string, any>;
  w.Element.prototype.getBoundingClientRect = function () {
    return { x: 0, y: 0, width: 100, height: 20, top: 0, left: 0, right: 100, bottom: 20, toJSON() { return {}; } };
  } as unknown as DOMRect;
  (globalThis as any).window = w;
  (globalThis as any).document = w.document;
  (globalThis as any).Element = w.Element;
  (globalThis as any).Node = w.Node;
  (globalThis as any).NodeFilter = w.NodeFilter;
  (globalThis as any).HTMLElement = w.HTMLElement;
  const engine = new PlaywrightEngine({ headless: true, subsystemId: 's1' });
  (engine as unknown as { page: any }).page = {
    evaluate: async (fn: (arg: any) => any, arg: any) => fn(arg),
    url: () => 'http://x.test/page',
  };
  return engine;
}

const NATIVE_TABLE_NO_TH = `
<main>
  <table class="grid"><tbody>
    <tr><td>1</td><td>工资确认</td><td>工资申请确认</td><td>童琳</td><td>2026-11-16 10:13:24</td></tr>
    <tr><td>2</td><td>请假申请</td><td>请假流程</td><td>曹敏</td><td>2026-11-16 14:34:54</td></tr>
    <tr><td>3</td><td>报销审批</td><td>报销流程</td><td>李康</td><td>2026-11-17 09:01:02</td></tr>
  </tbody></table>
</main>`;

/** 所有带 tableInfo.columns 的元素 */
const withColumns = (els: ExploredElement[]): ExploredElement[] =>
  els.filter((e) => (e.tableInfo?.columns?.length ?? 0) > 0);

describe('R62 原生表格不得把数据行当表头', () => {
  it('⛔ 无 <th> 的原生表格：结构兜底不得产出「数据值列名」', async () => {
    const els = await makeEngine(NATIVE_TABLE_NO_TH).extractPageElements();
    const all = withColumns(els).flatMap((e) => e.tableInfo!.columns);
    expect(all).not.toContain('工资确认');
    expect(all).not.toContain('童琳');
    expect(all).not.toContain('2026-11-16 10:13:24');
    expect(all).not.toContain('1');
  });

  it('原生表格有 <th> ⇒ 仍正常产出真实列名（只增不改）', async () => {
    const html = `<main><table><thead><tr><th>序号</th><th>流程名称</th><th>申请人</th></tr></thead>
      <tbody><tr><td>1</td><td>工资确认</td><td>童琳</td></tr></tbody></table></main>`;
    const els = await makeEngine(html).extractPageElements();
    const all = withColumns(els).flatMap((e) => e.tableInfo!.columns);
    expect(all).toEqual(expect.arrayContaining(['序号', '流程名称', '申请人']));
    expect(all).not.toContain('童琳');
  });

  it('⛔ 原生表格的 ARIA 表头仍被采纳', async () => {
    const html = `<main><table><tbody><tr>
      <td role="columnheader">编号</td><td role="columnheader">名称</td></tr>
      <tr><td>1</td><td>工资确认</td></tr></tbody></table></main>`;
    const els = await makeEngine(html).extractPageElements();
    const all = withColumns(els).flatMap((e) => e.tableInfo!.columns);
    expect(all).toEqual(expect.arrayContaining(['编号', '名称']));
  });

  it('div 自绘网格（无 table 祖先）仍走结构兜底产出列名', async () => {
    const html = `<main><div class="grid">
      <div><span>序号</span><span>流程名称</span><span>申请人</span></div>
      <div><span>1</span><span>工资确认</span><span>童琳</span></div>
      <div><span>2</span><span>请假申请</span><span>曹敏</span></div>
    </div></main>`;
    const els = await makeEngine(html).extractPageElements();
    const all = withColumns(els).flatMap((e) => e.tableInfo!.columns);
    expect(all).toEqual(expect.arrayContaining(['序号', '流程名称', '申请人']));
  });
});
