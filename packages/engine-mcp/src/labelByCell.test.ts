/**
 * @file labelByCell.test.ts
 * @description R62 真机取证回归：表格布局后台表单 `<td>字段名：</td><td><input></td>`
 * 既无 `<label for>` 也无 aria-label，旧 label 链兜底到 DOM `name`（loadNo/cashNo 等机器标识符）
 * ⇒ 下游 isLeakedToken 整条丢弃 ⇒ fields=0 ⇒ create/update 的必填/格式/长度/取消场景全部无法生成。
 *
 * 判据只用 DOM 结构（相邻单元格 + 前一格不含交互控件 + 文本长度），零系统名 / 零中文词表。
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

const CELL_FORM = `
<main>
  <table class="form"><tbody>
    <tr><td>*借款单据号：</td><td><input id="loadNo" name="loadNo"></td>
        <td>*借款日期：</td><td><input id="loadDate" name="loadDate" required maxlength="20"></td></tr>
    <tr><td>借款金额：</td><td><input id="loadAmount" name="loadAmount" maxlength="12" pattern="^[0-9]+$"></td>
        <td>备注：</td><td><textarea id="remark" name="remark"></textarea></td></tr>
    <tr><td>借款事由：</td><td><select id="reason" name="reason"><option>差旅</option><option>采购</option></select></td>
        <td></td><td></td></tr>
    <tr><td>申请人</td><td><button id="chooseUser">选择</button></td><td></td><td></td></tr>
  </tbody></table>
  <button id="submit">提交</button>
</main>`;

const byId = (els: ExploredElement[], id: string): ExploredElement | undefined =>
  els.find((e) => e.selector === `#${id}` || e.selector.includes(`#${id}`));

describe('R62 表格布局表单：相邻单元格标签', () => {
  it('无 label[for] 的输入框 ⇒ 标签取前一单元格文本，不再退化为 DOM name', async () => {
    const els = await makeEngine(CELL_FORM).extractPageElements();
    expect(byId(els, 'loadNo')?.label).toBe('借款单据号');
    expect(byId(els, 'loadNo')?.label).not.toContain('loadNo');
  });

  it('装饰符（* / 冒号）被剥离，textarea / select 同样适用', async () => {
    const els = await makeEngine(CELL_FORM).extractPageElements();
    expect(byId(els, 'loadDate')?.label).toBe('借款日期');
    expect(byId(els, 'remark')?.label).toBe('备注');
    expect(byId(els, 'reason')?.label).toBe('借款事由');
  });

  it('前一单元格带必填星号 ⇒ 与原生 required 一样推断 required=true', async () => {
    const els = await makeEngine(CELL_FORM).extractPageElements();
    expect(byId(els, 'loadNo')?.required).toBe(true);
    expect(byId(els, 'loadDate')?.required).toBe(true);
    expect(byId(els, 'loadAmount')?.required).not.toBe(true);
  });

  it('字段约束属性在表格布局下仍完整透传', async () => {
    const els = await makeEngine(CELL_FORM).extractPageElements();
    expect(byId(els, 'loadAmount')?.maxLength).toBe(12);
    expect(byId(els, 'loadAmount')?.pattern).toBe('^[0-9]+$');
    expect(byId(els, 'reason')?.options).toEqual(['差旅', '采购']);
  });

  it('前一单元格本身含交互控件（数据行）⇒ 不把数据当字段名', async () => {
    const html = `<main><table><tbody>
      <tr><td><input id="q" name="q"></td><td><input id="target" name="target" placeholder="目标值"></td></tr>
    </tbody></table></main>`;
    const els = await makeEngine(html).extractPageElements();
    // 结果只能回落到 placeholder / DOM name，绝不拿前一格控件文本冒充标签
    expect(byId(els, 'target')?.label).not.toBe('');
    expect(['目标值', 'target']).toContain(byId(els, 'target')?.label);
  });

  it('前一单元格是长段落 ⇒ 不当字段名（长度闸门）', async () => {
    const html = `<main><table><tbody>
      <tr><td>这是一段非常长的说明文字用来描述整个表格区域的业务背景和操作注意事项</td>
          <td><input id="note" name="note" placeholder="说明"></td></tr>
    </tbody></table></main>`;
    const els = await makeEngine(html).extractPageElements();
    expect(byId(els, 'note')?.label).not.toContain('业务背景');
  });

  it('普通 label[for] 表单优先级不变（只增不改）', async () => {
    const html = `<main><table><tbody><tr><td>旧标签：</td><td>
      <label for="real">真实字段名：</label><input id="real" name="real"></td></tr></tbody></table></main>`;
    const els = await makeEngine(html).extractPageElements();
    expect(byId(els, 'real')?.label).toContain('真实字段名');
  });
});
