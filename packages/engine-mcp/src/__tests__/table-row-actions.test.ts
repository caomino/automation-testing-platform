/**
 * @file table-row-actions.test.ts
 * @description 表格「行内操作按钮」的采集判据测试（2026-10-29 真实 OA 取证）。
 *
 * ## 用户需求
 *   「列表的操作列 按钮未采集齐全 比如撤回 跟踪类」——
 *   操作列里的按钮（撤回/跟踪/查看…）**是真实功能点**，必须采到。
 *   旧实现把表格内所有元素一刀切排除 ⇒ 全部丢失。
 *
 * ## 通用判据（零类名 / 零系统名 / 零文案清单）
 *   对表格每列统计，三个**离散**信号任一成立即判为「操作列」：
 *     ① **A1 格子里有多个动作**：该列至少一行的格子含 ≥2 个可交互元素
 *        （真实 ruoyi「用户管理」操作列：编辑 / 删除 / 更多操作 三个按钮）
 *     ② **A2 元素文字 ≠ 整格文字**（数据列的链接文字就是整格文字）
 *     ③ **B 每行同一个动作**：该列所有行的动作文字完全相同（需 ≥2 行，否则退化）
 *
 * ## 覆盖的表格形态（都是标准 HTML，无框架假设）
 *   · 普通 table/tbody/tr/td
 *   · 表头与数据**拆成两个 table**（bootstrap-table fixed-header 形态，真实 OA 即此形态）
 *   · 列内元素数量不同（操作列多按钮 / 数据列单链接）
 *   · 只有一行有交互元素且只有 1 个动作（不应判为操作列）
 *   · 数据列文字完全等于整格文字（应排除）
 *   · **只有 1 行有交互元素但含多个动作**（真实 ruoyi 形态 ⇒ 必须采到）
 */
import { describe, it, expect } from 'vitest';
import { JSDOM } from 'jsdom';
import { getActionExtractScript } from '../page-probe.js';

/**
 * jsdom 无布局引擎 ⇒ 给一个确定性伪布局：
 *   容器默认 1000×800；单元格默认 100×24；元素默认 60×20。
 */
function stubLayout(win: Window & typeof globalThis): void {
  const proto = win.Element.prototype as unknown as {
    getBoundingClientRect: () => DOMRect;
  };
  proto.getBoundingClientRect = function (this: Element): DOMRect {
    const el = this as HTMLElement;
    const tag = el.tagName;
    const inNav = !!el.closest('nav');
    const width = tag === 'TABLE' ? 1000 : tag === 'TD' || tag === 'TH' ? 100 : 60;
    const height = tag === 'TABLE' ? 800 : tag === 'TD' || tag === 'TH' ? 24 : 20;
    const left = inNav ? 0 : 220;
    const top = inNav ? 0 : 100;
    return {
      x: left,
      y: top,
      left,
      top,
      right: left + width,
      bottom: top + height,
      width,
      height,
      toJSON: () => ({}),
    } as DOMRect;
  };
  Object.defineProperty(win, 'innerWidth', { value: 1400, configurable: true });
  Object.defineProperty(win, 'innerHeight', { value: 900, configurable: true });
}

function runExtract<T>(script: string, html: string): T {
  const dom = new JSDOM(html, { pretendToBeVisual: true });
  const win = dom.window as unknown as Window & typeof globalThis;
  const nodeFilter = (win as unknown as { NodeFilter?: typeof NodeFilter }).NodeFilter;
  if (!nodeFilter) throw new Error('jsdom window 缺少 NodeFilter');
  stubLayout(win);
  const fn = new Function('window', 'document', 'NodeFilter', `return (${script});`);
  return fn(win, win.document, nodeFilter) as T;
}

/**
 * 构造一个列表页：工具栏 + 表格。
 * @param rows 每一行的单元格 HTML 数组
 * @param head 表头
 * @param splitHeader true = 表头与数据**拆成两个 table**（bootstrap-table fixed-header 形态）
 */
function listPage(rows: string[][], head: string[], splitHeader = false): string {
  const headHtml = `<thead><tr>${head.map((h) => `<th>${h}</th>`).join('')}</tr></thead>`;
  const bodyHtml = `<tbody>${rows
    .map((cells) => `<tr>${cells.map((c) => `<td>${c}</td>`).join('')}</tr>`)
    .join('')}</tbody>`;
  const toolbar = `<div><button>查询</button><button>重置</button></div>`;
  if (splitHeader) {
    // ⚠ 真实 OA 形态：表头一个 table（无数据行），数据在另一个 table 里
    return `<!doctype html><html><body>
      <main>
        ${toolbar}
        <div class="fixed-table-header"><table>${headHtml}</table></div>
        <div class="fixed-table-body"><table>${bodyHtml}</table></div>
      </main>
    </body></html>`;
  }
  return `<!doctype html><html><body>
    <main>${toolbar}<table>${headHtml}${bodyHtml}</table></main>
  </body></html>`;
}

describe('表格「行内操作」按钮采集（通用判据，零类名零系统名）', () => {
  it('采到操作列的「撤回」「跟踪」（普通 table 形态）', () => {
    const html = listPage(
      [
        ['1', '<a href="/f/1">开票申请</a>', '<a href="javascript:void(0)" onclick="x()">撤回</a><a href="javascript:void(0)" onclick="y()">跟踪</a>'],
        ['2', '<a href="/f/2">工时补录</a>', '<a href="javascript:void(0)" onclick="x()">撤回</a><a href="javascript:void(0)" onclick="y()">跟踪</a>'],
        ['3', '<a href="/f/3">请假申请</a>', '<a href="javascript:void(0)" onclick="x()">撤回</a><a href="javascript:void(0)" onclick="y()">跟踪</a>'],
      ],
      ['序号', '流程名称', '操作'],
    );
    const out = runExtract<Array<{ text: string }>>(
      getActionExtractScript({ excludeGlobalNav: false }),
      html,
    );
    const texts = out.map((r) => r.text);
    // ✅ 操作列按钮必须采到
    expect(texts).toContain('撤回');
    expect(texts).toContain('跟踪');
    // ✅ 工具栏按钮照常采到
    expect(texts).toContain('查询');
    // ❌ 数据列链接（每行不同、且文字=整格文字）不应作为页面级功能点
    expect(texts).not.toContain('开票申请');
    expect(texts).not.toContain('工时补录');
  });

  it('表头与数据拆成两个 table 时同样采到操作列按钮（bootstrap-table 形态）', () => {
    const html = listPage(
      [
        ['1', '<a href="/f/1">开票申请</a>', '<a href="javascript:void(0)" onclick="x()">撤回</a><a href="javascript:void(0)" onclick="y()">跟踪</a>'],
        ['2', '<a href="/f/2">工时补录</a>', '<a href="javascript:void(0)" onclick="x()">撤回</a><a href="javascript:void(0)" onclick="y()">跟踪</a>'],
        ['3', '<a href="/f/3">请假申请</a>', '<a href="javascript:void(0)" onclick="x()">撤回</a><a href="javascript:void(0)" onclick="y()">跟踪</a>'],
      ],
      ['序号', '流程名称', '操作'],
      true,
    );
    const out = runExtract<Array<{ text: string }>>(
      getActionExtractScript({ excludeGlobalNav: false }),
      html,
    );
    const texts = out.map((r) => r.text);
    expect(texts).toContain('撤回');
    expect(texts).toContain('跟踪');
    expect(texts).not.toContain('开票申请');
  });

  it('操作列只有一个按钮也能采到', () => {
    const html = listPage(
      [
        ['1', '<a href="/f/1">开票申请</a>', '<a href="javascript:void(0)" onclick="x()">查看</a>'],
        ['2', '<a href="/f/2">工时补录</a>', '<a href="javascript:void(0)" onclick="x()">查看</a>'],
        ['3', '<a href="/f/3">请假申请</a>', '<a href="javascript:void(0)" onclick="x()">查看</a>'],
      ],
      ['序号', '流程名称', '操作'],
    );
    const out = runExtract<Array<{ text: string }>>(
      getActionExtractScript({ excludeGlobalNav: false }),
      html,
    );
    expect(out.map((r) => r.text)).toContain('查看');
  });

  it('数据列链接（每行文字不同）**不**被当作功能点', () => {
    const html = listPage(
      [
        ['1', '<a href="/f/1">开票申请</a>', '<a href="javascript:void(0)" onclick="x()">撤回</a>'],
        ['2', '<a href="/f/2">工时补录</a>', '<a href="javascript:void(0)" onclick="x()">撤回</a>'],
        ['3', '<a href="/f/3">请假申请</a>', '<a href="javascript:void(0)" onclick="x()">撤回</a>'],
        ['4', '<a href="/f/4">报销审批</a>', '<a href="javascript:void(0)" onclick="x()">撤回</a>'],
      ],
      ['序号', '流程名称', '操作'],
    );
    const out = runExtract<Array<{ text: string }>>(
      getActionExtractScript({ excludeGlobalNav: false }),
      html,
    );
    const texts = out.map((r) => r.text);
    expect(texts).toContain('撤回');
    for (const dataText of ['开票申请', '工时补录', '请假申请', '报销审批']) {
      expect(texts).not.toContain(dataText);
    }
  });

  it('只有一行有交互元素、且该格只有 1 个动作时**不**判为操作列', () => {
    const html = listPage(
      [
        ['1', '普通数据', '<a href="javascript:void(0)" onclick="x()">撤回</a>'],
        ['2', '普通数据', '普通数据'],
        ['3', '普通数据', '普通数据'],
      ],
      ['序号', '名称', '操作'],
    );
    const out = runExtract<Array<{ text: string }>>(
      getActionExtractScript({ excludeGlobalNav: false }),
      html,
    );
    // ① 单个动作且 own text == 整格文字 ⇒ A1/A2 都不成立
    // ② B 需 ≥2 行 ⇒ 不成立
    // ⇒ 仍排除（避免把「恰好一个数据链接」当成操作按钮）
    expect(out.map((r) => r.text)).not.toContain('撤回');
  });

  it('真实 ruoyi 形态：只有 1 行有操作、但格里有 3 个动作 ⇒ **必须采到**', () => {
    // 实测真实 ruoyi「用户管理」：2 行数据，仅 1 行有操作按钮（编辑/删除/更多操作）。
    // 旧版「有交互行数 ≥ 2」硬门槛会把它误杀 ⇒ 这里固化回归。
    const html = listPage(
      [
        [
          '1',
          '<a href="/u/1">ry</a>',
          '<a href="javascript:void(0)" onclick="a()">编辑</a><a href="javascript:void(0)" onclick="b()">删除</a><a href="javascript:void(0)" onclick="c()">更多操作</a>',
        ],
        ['2', '<a href="/u/2">admin</a>', ''],
      ],
      ['用户ID', '登录名称', '操作'],
    );
    const out = runExtract<Array<{ text: string }>>(
      getActionExtractScript({ excludeGlobalNav: false }),
      html,
    );
    const texts = out.map((r) => r.text);
    // ✅ 操作列的三个按钮都必须采到（信号 A1：格子里有多个动作）
    expect(texts).toContain('编辑');
    expect(texts).toContain('删除');
    expect(texts).toContain('更多操作');
    // ❌ 数据列链接（登录名称，每行不同）不应被采
    expect(texts).not.toContain('ry');
    expect(texts).not.toContain('admin');
  });

  it('单行表格里的多动作格也必须采到（搜索无结果的列表）', () => {
    const html = listPage(
      [
        ['1', '<a href="/f/1">唯一一条</a>', '<a href="javascript:void(0)" onclick="a()">编辑</a><a href="javascript:void(0)" onclick="b()">删除</a>'],
      ],
      ['序号', '名称', '操作'],
    );
    const out = runExtract<Array<{ text: string }>>(
      getActionExtractScript({ excludeGlobalNav: false }),
      html,
    );
    const texts = out.map((r) => r.text);
    expect(texts).toContain('编辑');
    expect(texts).toContain('删除');
    expect(texts).not.toContain('唯一一条');
  });

  it('无表格时行为不变（工具栏按钮照常采到）', () => {
    const html = `<!doctype html><html><body><main>
      <button>新增</button><button>导出</button>
    </main></body></html>`;
    const out = runExtract<Array<{ text: string }>>(
      getActionExtractScript({ excludeGlobalNav: false }),
      html,
    );
    const texts = out.map((r) => r.text);
    expect(texts).toContain('新增');
    expect(texts).toContain('导出');
  });

  it('行内操作按钮的 URL/selector 指向表格内元素（可定位）', () => {
    const html = listPage(
      [
        ['1', '<a href="/f/1">开票申请</a>', '<a href="javascript:void(0)" onclick="x()">撤回</a>'],
        ['2', '<a href="/f/2">工时补录</a>', '<a href="javascript:void(0)" onclick="x()">撤回</a>'],
        ['3', '<a href="/f/3">请假申请</a>', '<a href="javascript:void(0)" onclick="x()">撤回</a>'],
      ],
      ['序号', '流程名称', '操作'],
    );
    const out = runExtract<Array<{ text: string; selector: string }>>(
      getActionExtractScript({ excludeGlobalNav: false }),
      html,
    );
    const rowAction = out.find((r) => r.text === '撤回');
    expect(rowAction).toBeTruthy();
    // selector 必须能定位到表格里的那个元素（用例阶段要靠它点击）
    expect(rowAction?.selector).toBeTruthy();
    expect(rowAction?.selector).toMatch(/a|button/);
  });

  it('行内同一操作在多行重复时**只产出一条**功能点（不灌水）', () => {
    // 真实 OA：50 行 × 2 个动作 = 100 个同文本元素 ⇒ 必须合并成 2 条
    const rows: string[][] = [];
    for (let i = 0; i < 20; i++) {
      rows.push([
        String(i),
        `<a href="/f/${i}">流程${i}</a>`,
        '<a href="javascript:void(0)" onclick="x()">撤回</a><a href="javascript:void(0)" onclick="y()">跟踪</a>',
      ]);
    }
    const html = listPage(rows, ['序号', '流程名称', '操作']);
    const out = runExtract<Array<{ text: string }>>(
      getActionExtractScript({ excludeGlobalNav: false }),
      html,
    );
    const texts = out.map((r) => r.text);
    // 每个动作**只出现一次**
    expect(texts.filter((t) => t === '撤回').length).toBe(1);
    expect(texts.filter((t) => t === '跟踪').length).toBe(1);
    // 数据列链接仍不产出
    expect(texts.filter((t) => t.startsWith('流程')).length).toBe(0);
  });
});
