/**
 * @file playwright-engine.visibility.test.ts
 * @description TDD 回归（2026-11-15 真机取证驱动）：
 *   ① 「塌陷祖先」不再剪掉整棵子树 —— 浮动/绝对定位子元素导致父容器自身 rect 高度为 0 时，
 *      其子树的表单字段仍须被采集（真机：角色管理页 5 个可见输入框，DOM_WALK 输出 0 个）。
 *   ② 「应用壳 + 同源 iframe」形态下，iframe 内的功能页内容必须被采集
 *      （真机：应用首页 DOM_WALK 只出 15 个导航节点，功能页一个元素都没有）。
 * 判据只用结构/几何，零系统名（AGENTS.md HARD RULE #0）。
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { JSDOM } from 'jsdom';
import type { ExploredElement } from '@test-platform/contracts';
import { PlaywrightEngine } from './playwright-engine.js';

/** 构造真实 DOM；带 data-collapsed 的元素 rect 为 0（模拟浮动导致的父容器高度塌陷） */
function setupDom(html: string): void {
  const dom = new JSDOM(`<!DOCTYPE html><html><body>${html}</body></html>`, {
    pretendToBeVisual: true,
    url: 'http://x.test/app',
  });
  const w = dom.window as unknown as Record<string, any>;
  w.Element.prototype.getBoundingClientRect = function (this: any) {
    const collapsed = this.hasAttribute && this.hasAttribute('data-collapsed');
    const width = collapsed ? 0 : 100;
    const height = collapsed ? 0 : 20;
    return { x: 0, y: 0, width, height, top: 0, left: 0, right: width, bottom: height, toJSON() { return {}; } };
  } as unknown as DOMRect;
  (globalThis as any).window = w;
  (globalThis as any).document = w.document;
  (globalThis as any).Element = w.Element;
  (globalThis as any).Node = w.Node;
  (globalThis as any).NodeFilter = w.NodeFilter;
  (globalThis as any).HTMLElement = w.HTMLElement;
}

function makeEngine(html: string): PlaywrightEngine {
  setupDom(html);
  const engine = new PlaywrightEngine({ headless: true, subsystemId: 's1' });
  (engine as unknown as { page: any }).page = {
    evaluate: async (fn: (arg: any) => any, arg: any) => fn(arg),
    url: () => 'http://x.test/app',
  };
  return engine;
}

const byName = (els: ExploredElement[], name: string): ExploredElement | undefined =>
  els.find((e) => e.selector.includes(`name="${name}"`));

describe('DOM_WALK 可见性：塌陷祖先不得剪掉整棵子树', () => {
  let els: ExploredElement[] = [];

  beforeAll(async () => {
    const engine = makeEngine(`
      <main>
        <form id="collapsed-form" data-collapsed>
          <label>名称<input name="realname" placeholder="名称"></label>
          <input name="username" placeholder="账号">
        </form>
      </main>
    `);
    els = await engine.extractPageElements();
  });

  it('塌陷祖先下的输入框仍被采集（只增不减：display:none 仍硬拦）', () => {
    expect(byName(els, 'username')).toBeDefined();
    expect(byName(els, 'realname')).toBeDefined();
  });

  it('display:none 的控件仍不可见（硬红线不放松）', async () => {
    const engine = makeEngine(`
      <main>
        <form id="hidden-form" style="display:none">
          <input name="secret" placeholder="隐藏">
        </form>
      </main>
    `);
    const out = await engine.extractPageElements();
    expect(byName(out, 'secret')).toBeUndefined();
  });
});

describe('DOM_WALK 可见性：应用壳 + 同源 iframe', () => {
  let els: ExploredElement[] = [];

  beforeAll(async () => {
    const engine = makeEngine(`
      <nav>
        <ul><li><a href="/a">用户管理</a></li></ul>
      </nav>
      <div id="host"></div>
    `);
    // 在导航存在的前提下（Strategy 1 生效），把同源 iframe 放进页面
    const doc = (globalThis as any).document as Document;
    const frame = doc.createElement('iframe');
    doc.body.appendChild(frame);
    const inner = frame.contentDocument;
    if (inner && inner.body) {
      // ⚠ jsdom 的 iframe 文档有**独立的 window/Element 原型** ⇒ 主文档的 rect 覆盖不生效
      //   ⇒ 必须对 iframe 自己的 window 再覆盖一次（浏览器里 iframe 内元素 rect 正常）。
      const iw = (frame as any).contentWindow as unknown as Record<string, any> | undefined;
      if (iw && iw.Element && iw.Element.prototype) {
        iw.Element.prototype.getBoundingClientRect = function (this: any) {
          const collapsed = this.hasAttribute && this.hasAttribute('data-collapsed');
          const width = collapsed ? 0 : 100;
          const height = collapsed ? 0 : 20;
          return { x: 0, y: 0, width, height, top: 0, left: 0, right: width, bottom: height, toJSON() { return {}; } };
        } as unknown as DOMRect;
      }
      inner.body.innerHTML = `
        <div class="toolbar"><a class="btn">新增</a><a class="btn">导出</a></div>
        <table><thead><tr><th>名称</th></tr></thead><tbody><tr><td>甲</td></tr></tbody></table>
        <form data-collapsed><input name="rolename" placeholder="角色名称"></form>
      `;
    }
    els = await engine.extractPageElements();
  });

  it('iframe 内的按钮被采集（应用壳形态下功能页内容不再不可见）', () => {
    const texts = els.map((e) => e.text ?? '');
    expect(texts).toContain('新增');
    expect(texts).toContain('导出');
  });

  it('iframe 内的表格被采集', () => {
    const table = els.find((e) => e.tag === 'table');
    expect(table).toBeDefined();
    expect(table?.tableInfo?.columns).toContain('名称');
  });

  it('iframe 内塌陷祖先下的输入框被采集', () => {
    expect(byName(els, 'rolename')).toBeDefined();
  });
});
