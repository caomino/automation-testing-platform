/**
 * @file iframeRowAction.test.ts
 * @description R81 真机取证（用户截图「无反向用例、测试场景不全」）：
 *
 *   第一次探索 `page-probe.ts` 已把**表格操作列**的行内动作按文本去重成一条功能点
 *   （真库 `OA_WDBG_FKSQ_03.actionSelector` 正指向
 *    `table#bootstrap-table>tbody>tr:nth-of-type(1)>td:nth-of-type(10)>a...`）。
 *   但二次探索的 iframe 补采 `mcp-adapter.collectIframeElements()` 里有
 *    `if (act.closest('table')) continue;` —— **把表格内动作整体丢弃**
 *   ⇒ `baseElements` 里没有行级「编辑」入口
 *   ⇒ `findCurrentElement` / `isSafeOpenOnlySampleNode` 找不到样例行
 *   ⇒ `triggerable=false`、`observed=false`、`states` 只剩 `base`
 *   ⇒ 表单态字段永远采不到 ⇒ 必填/格式/边界/取消等反向场景无法派生。
 *
 * ✅ 正解 = **与第一次探索同口径**：表格内动作按**可见文本去重，只保留首个可见样本**；
 *    表格外工具栏按钮仍逐条采集（同名不同位置是两个入口，不能合并）。
 *    零系统名 / 零框架类名 / 零中文词表；危险动作由下游
 *    `isSafeCurrentNode` / `isWriteOperationText` 的硬危险词安全门拦截，
 *    此处**不做语义白名单**（宁可留噪声，不误杀真实入口）。
 */
import { describe, it, expect } from 'vitest';
import { JSDOM } from 'jsdom';
import { McpPlaywrightAdapter } from './mcp-adapter.js';
import type { ExploredElement } from '@test-platform/contracts';

/** 用 JSDOM 直接驱动浏览器内真源码（不 mock 返回值）。 */
async function collect(iframeHtml: string): Promise<ExploredElement[]> {
  const dom = new JSDOM('<!DOCTYPE html><html><body><iframe id="f"></iframe></body></html>', {
    pretendToBeVisual: true,
    url: 'http://x.test/page',
  });
  const w = dom.window as unknown as Record<string, any>;
  const rect = () => ({
    x: 0, y: 0, width: 100, height: 20, top: 0, left: 0, right: 100, bottom: 20,
    toJSON() { return {}; },
  });
  w.Element.prototype.getBoundingClientRect = rect;
  (globalThis as any).document = w.document;
  (globalThis as any).Element = w.Element;
  (globalThis as any).Node = w.Node;
  (globalThis as any).HTMLElement = w.HTMLElement;

  const frame = w.document.querySelector('iframe') as any;
  const cw = frame.contentWindow as Record<string, any>;
  cw.Element.prototype.getBoundingClientRect = rect;
  frame.contentDocument.body.innerHTML = iframeHtml;

  const adapter = new McpPlaywrightAdapter({ subsystemId: 's1' } as any);
  // 让序列化的浏览器内函数在本进程直接执行，读到上面的 JSDOM 全局 document。
  (adapter as any).evaluate = async (fn: (...args: any[]) => any) => fn();
  return (adapter as any).collectIframeElements() as Promise<ExploredElement[]>;
}

/** 只取 iframe 内动作入口（排除表单字段 / 表格快照）。 */
const actions = (els: ExploredElement[]): ExploredElement[] =>
  els.filter((e) => String(e.selector ?? '').startsWith('iframe-action:'));

const NATIVE_TABLE_ROW_ACTIONS = `
<div id="toolbar"><button>新增</button><button>查询</button></div>
<table id="bootstrap-table"><thead><tr><th>序号</th><th>名称</th><th>操作</th></tr></thead>
<tbody>
  <tr><td>1</td><td>甲</td><td><a>编辑</a><a>查看</a><a>删除</a></td></tr>
  <tr><td>2</td><td>乙</td><td><a>编辑</a><a>查看</a><a>删除</a></td></tr>
  <tr><td>3</td><td>丙</td><td><a>编辑</a><a>查看</a><a>删除</a></td></tr>
</tbody></table>`;

describe('R81 二次探索 iframe 补采：表格行级动作必须与第一次探索同口径', () => {
  it('⭐ 表格内行级「编辑」必须保留为唯一入口（否则表单态永远采不到）', async () => {
    const els = actions(await collect(NATIVE_TABLE_ROW_ACTIONS));
    const edits = els.filter((e) => e.text === '编辑');
    expect(edits).toHaveLength(1);
    expect(edits[0].interactive).toBe(true);
    expect(edits[0].isFormControl).toBe(false);
    expect(edits[0].selector).toMatch(/^iframe-action:\d+:text=编辑$/u);
  });

  it('行级动作按文本去重：N 行 × M 个动作只产出 M 条，不灌水', async () => {
    const els = actions(await collect(NATIVE_TABLE_ROW_ACTIONS));
    const texts = els.map((e) => e.text).sort();
    // 表格外工具栏 2 条 + 表格内 3 种文本各 1 条
    expect(texts).toEqual(['查看', '删除', '新增', '编辑', '查询'].sort());
  });

  it('表格外工具栏按钮不受去重影响：同名不同位置仍是两个入口（不回归）', async () => {
    const html = `<div id="t1"><button>新增</button></div>
      <div id="t2"><button>新增</button></div>`;
    const els = actions(await collect(html));
    expect(els.filter((e) => e.text === '新增')).toHaveLength(2);
  });

  it('不做语义白名单：危险动作文本也保留，交给下游安全门（不误杀真实入口）', async () => {
    const els = actions(await collect(NATIVE_TABLE_ROW_ACTIONS));
    // 「删除」本身由 isSafeCurrentNode 的硬危险词拦截，采集侧不得提前按词表剔除
    expect(els.some((e) => e.text === '删除')).toBe(true);
  });

  it('OA/bootstrap-table 与另种原生 table 形态都要能采到行级入口（跨形态交叉）', async () => {
    const other = `<table><tbody>
      <tr><td><button type="button">修改</button></td></tr>
      <tr><td><button type="button">修改</button></td></tr>
    </tbody></table>`;
    const els = actions(await collect(other));
    expect(els.filter((e) => e.text === '修改')).toHaveLength(1);
  });

  it('首个可见样本的 selector 必须能被 iframe 文本点击通道解析', async () => {
    const els = actions(await collect(NATIVE_TABLE_ROW_ACTIONS));
    const edit = els.find((e) => e.text === '编辑')!;
    // 与 runReadOnlyClickInFrames 同一正则形态
    const m = String(edit.selector).match(/^iframe-action:[^:]*:text=(.+)$/u);
    expect(m?.[1]).toBe('编辑');
  });
});

/**
 * HARD RULE #2 基线 A/B：用同一份 DOM 结构算出「改前判据」与「改后判据」的预期产出，
 * 再与真源码输出对齐。改前 = 表格内动作一律排除；改后 = 表格外全采 + 表格内按文本去重。
 */
describe('R81 基线 A/B（HARD RULE #2）', () => {
  const structuralBaseline = (iframeHtml: string) => {
    const dom = new JSDOM(`<!DOCTYPE html><html><body>${iframeHtml}</body></html>`);
    const doc = dom.window.document;
    const all = Array.from(doc.querySelectorAll('button,a,[onclick],[role="button"]')) as any[];
    const textOf = (el: any): string =>
      String(el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
    const usable = all.filter((el) => {
      const t = textOf(el);
      return !!t && t.length <= 40;
    });
    const outside = usable.filter((el) => !el.closest('table'));
    const inside = usable.filter((el) => !!el.closest('table'));
    return {
      rawActionCount: usable.length,
      rowActionRaw: inside.length,
      beforeActions: outside.length,                                   // 改前：行级入口全丢
      afterActions: outside.length + new Set(inside.map(textOf)).size, // 改后：按文本去重
      rowEntryTexts: [...new Set(inside.map(textOf))],
    };
  };

  it('OA/bootstrap-table 形态：改前 0 个行级入口 → 改后 3 个，且总量与结构基线一致', async () => {
    const base = structuralBaseline(NATIVE_TABLE_ROW_ACTIONS);
    const els = actions(await collect(NATIVE_TABLE_ROW_ACTIONS));
    expect(base.rowActionRaw).toBe(9);       // 3 行 × 3 动作，改前全被排除
    expect(base.beforeActions).toBe(2);      // 只剩工具栏「新增/查询」
    expect(base.rowEntryTexts.sort()).toEqual(['查看', '删除', '编辑'].sort());
    expect(base.afterActions).toBe(5);
    expect(els).toHaveLength(base.afterActions); // 只增不灌水
    expect(els.length).toBeGreaterThan(base.beforeActions); // 根治生效
  });

  it('无表格形态：改前与改后完全一致（零回归）', async () => {
    const html = `<div id="t1"><button>新增</button></div><div id="t2"><button>导出</button></div>`;
    const base = structuralBaseline(html);
    const els = actions(await collect(html));
    expect(base.beforeActions).toBe(2);
    expect(base.afterActions).toBe(2);
    expect(els).toHaveLength(base.afterActions);
  });
});
