/**
 * @file playwright-engine.semantic.test.ts
 * @description T3 回归：extractPageElements 对字段约束 / 表格语义 / 提交按钮的只读抽取与透传
 * 用 jsdom 真实 DOM 驱动 DOM_WALK 字符串（与浏览器内执行路径一致），不依赖真实浏览器。
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { JSDOM } from 'jsdom';
import type { ExploredElement } from '@test-platform/contracts';
import { PlaywrightEngine } from '../playwright-engine.js';

/** 构造真实 DOM 并把 jsdom 全局暴露给 DOM_WALK（getBoundingClientRect 在 jsdom 默认返回 0 → 视觉不可见，需 override） */
function setupDom(html: string): void {
  const dom = new JSDOM(`<!DOCTYPE html><html><body>${html}</body></html>`, { pretendToBeVisual: true, url: 'http://x.test/page' });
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
}

/** 用可控 page 假对象驱动 extractPageElements（page.evaluate 直接执行 DOM_WALK） */
function makeEngine(html: string): PlaywrightEngine {
  setupDom(html);
  const engine = new PlaywrightEngine({ headless: true, subsystemId: 's1' });
  (engine as unknown as { page: any }).page = {
    evaluate: async (fnOrScript: any, arg: any) => {
      if (typeof fnOrScript === 'function') {
        return fnOrScript(arg);
      }
      return eval(fnOrScript);
    },
    url: () => 'http://x.test/page',
  };
  return engine;
}

const HTML = `
<main>
  <form>
    <label>* 姓名<input name="realname" placeholder="姓名"></label>
    <input name="username" required minlength="3" maxlength="20" placeholder="用户名">
    <input name="email" pattern="^[^@]+@[^@]+$" placeholder="邮箱">
    <select name="role">
      <option>管理员</option>
      <option>普通用户</option>
    </select>
    <input type="radio" name="gender" value="男">
    <input type="radio" name="gender" value="女">
    <input type="checkbox" name="agree" checked>
    <button type="submit">提交</button>
  </form>
  <table class="data-table">
    <thead>
      <tr><th aria-sort="ascending">名称</th><th>状态</th><th>操作</th></tr>
    </thead>
    <tbody>
      <tr><td>张三</td><td>启用</td><td>编辑</td></tr>
      <tr><td>李四</td><td>禁用</td><td>编辑</td></tr>
    </tbody>
  </table>
  <div class="pagination">第 1/5 页 共 50 条</div>
</main>
`;

const byName = (els: ExploredElement[], name: string): ExploredElement | undefined =>
  els.find((e) => e.selector.includes(`name="${name}"`));

describe('T3 extractPageElements 字段约束抽取', () => {
  let els: ExploredElement[] = [];

  beforeAll(async () => {
    const engine = makeEngine(HTML);
    els = await engine.extractPageElements();
  });

  it('required 属性 → ExploredElement.required', () => {
    expect(byName(els, 'username')?.required).toBe(true);
  });

  it('带 * 的 label 内输入框 → 推断 required（label/aria 推导路径）', () => {
    expect(byName(els, 'realname')?.required).toBe(true);
  });

  it('minlength / maxlength → minLength / maxLength', () => {
    const u = byName(els, 'username');
    expect(u?.minLength).toBe(3);
    expect(u?.maxLength).toBe(20);
  });

  it('pattern 属性 → ExploredElement.pattern', () => {
    expect(byName(els, 'email')?.pattern).toBe('^[^@]+@[^@]+$');
  });

  it('select 选项 → ExploredElement.options', () => {
    const role = byName(els, 'role');
    expect(role?.options).toEqual(['管理员', '普通用户']);
  });

  it('radio 同组 → options 含全部枚举', () => {
    const gender = byName(els, 'gender');
    expect(gender?.options).toEqual(expect.arrayContaining(['男', '女']));
  });

  it('checkbox checked → ExploredElement.checked', () => {
    expect(byName(els, 'agree')?.checked).toBe(true);
  });

  it('提交按钮被识别为可交互数据控件（@T3 SUBMIT 拼写修复后语义稳定）', () => {
    const submit = els.find((e) => e.tag === 'button' && e.text === '提交');
    expect(submit).toBeDefined();
    expect(submit?.interactive).toBe(true);
    expect(submit?.suggestedAction).toBe('click');
  });
});

describe('T3 extractPageElements 表格语义抽取', () => {
  let els: ExploredElement[] = [];

  beforeAll(async () => {
    const engine = makeEngine(HTML);
    els = await engine.extractPageElements();
  });

  it('table 节点携带 tableInfo：列头 / 行数 / 分页 / 排序', () => {
    const table = els.find((e) => e.tag === 'table');
    expect(table).toBeDefined();
    expect(table?.tableInfo).toBeDefined();
    expect(table?.tableInfo?.columns).toEqual(['名称', '状态', '操作']);
    expect(table?.tableInfo?.rowCount).toBe(2);
  });

  it('分页控件（class 含 page）被识别 → hasPagination + 分页信息文本', () => {
    const table = els.find((e) => e.tag === 'table');
    expect(table?.tableInfo?.hasPagination).toBe(true);
    expect(table?.tableInfo?.paginationInfo).toContain('第 1/5 页 共 50 条');
  });

  it('aria-sort 表头 → hasSorting + sortableColumns', () => {
    const table = els.find((e) => e.tag === 'table');
    expect(table?.tableInfo?.hasSorting).toBe(true);
    expect(table?.tableInfo?.sortableColumns).toEqual(expect.arrayContaining(['名称']));
  });
});

describe('T10 extractPageElements 容器与只读边界', () => {
  it('采集可达 Tab/抽屉/折叠、同源 iframe、open shadow 与虚拟列表，并标注不可读边界', async () => {
    const engine = makeEngine(`
      <div id="basic-tab" role="tab" aria-expanded="true">基本信息</div>
      <aside id="detail-drawer" class="drawer" aria-expanded="true">详情</aside>
      <details id="more-collapse" class="accordion" open><summary>更多</summary></details>
      <iframe id="same-frame" src="/embedded"></iframe>
      <iframe id="cross-frame" src="https://cross.example.test/embedded"></iframe>
      <x-open id="open-shadow"></x-open>
      <x-closed id="closed-shadow" data-shadow-dom="closed"></x-closed>
      <div id="virtual-users" class="virtual-list" role="grid">
        <div role="columnheader">姓名</div><div role="row" data-index="0">张三</div>
      </div>
      <canvas id="chart"></canvas>
    `);
    const openHost = document.querySelector('#open-shadow')!;
    const root = openHost.attachShadow({ mode: 'open' });
    root.innerHTML = '<input name="shadowName" required>';
    const frame = document.querySelector('#same-frame') as HTMLIFrameElement;
    const embedded = new JSDOM('<!DOCTYPE html><html><body><input name="frameName" required></body></html>', { pretendToBeVisual: true, url: 'http://x.test/embedded' });
    Object.defineProperty(frame, 'contentDocument', { configurable: true, value: embedded.window.document });
    Object.defineProperty(frame, 'contentWindow', { configurable: true, value: embedded.window });
    const frameWindow = embedded.window as unknown as Record<string, any>;
    frameWindow.Element.prototype.getBoundingClientRect = function () {
      return { x: 0, y: 0, width: 100, height: 20, top: 0, left: 0, right: 100, bottom: 20, toJSON() { return {}; } };
    } as unknown as DOMRect;

    const elements = await engine.extractPageElements();
    const containers = elements.flatMap((element) => element.containers ?? []);
    const uncovered = elements.flatMap((element) => element.uncovered ?? []);

    expect(byName(elements, 'frameName')?.required).toBe(true);
    expect(byName(elements, 'shadowName')?.required).toBe(true);
    expect(containers.map((container) => container.kind)).toEqual(expect.arrayContaining(['tab', 'drawer', 'collapse', 'iframe', 'shadow', 'virtual_list']));
    expect(containers).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'iframe', selector: '#same-frame', crossOrigin: false }),
      expect.objectContaining({ kind: 'shadow', selector: '#open-shadow', shadowDom: 'open' }),
    ]));
    expect(elements).toEqual(expect.arrayContaining([expect.objectContaining({ tableInfo: expect.objectContaining({ isVirtualList: true }) })]));
    expect(uncovered.map((item) => item.kind)).toEqual(expect.arrayContaining(['cross_origin_iframe', 'closed_shadow_dom', 'canvas']));
  });

  it('在真实 Chromium 页面中提取可达容器、open shadow、虚拟列表和 Canvas 边界', async () => {
    const engine = new PlaywrightEngine({ headless: true, subsystemId: 't10' });
    await engine.launch();
    try {
      const page = (engine as unknown as { page: { setContent: (html: string) => Promise<void>; evaluate: (fn: () => void) => Promise<void> } }).page;
      await page.setContent(`
        <style>div, aside, details, x-host, canvas { display: block; width: 120px; height: 24px; }</style>
        <div id="tab" role="tab">基础信息</div>
        <aside id="drawer" class="drawer">详情</aside>
        <details id="collapse" class="accordion" open><summary>更多</summary></details>
        <x-host id="shadow"></x-host>
        <div id="virtual" class="virtual-list" role="grid"><div role="columnheader">姓名</div><div role="row">张三</div></div>
        <canvas id="chart"></canvas>
      `);
      await page.evaluate(() => {
        document.querySelector('#shadow')!.attachShadow({ mode: 'open' }).innerHTML = '<input name="realShadowName" required>';
      });

      const elements = await engine.extractPageElements();
      const containers = elements.flatMap((element) => element.containers ?? []);
      const uncovered = elements.flatMap((element) => element.uncovered ?? []);

      expect(byName(elements, 'realShadowName')?.required).toBe(true);
      expect(containers.map((container) => container.kind)).toEqual(expect.arrayContaining(['tab', 'drawer', 'collapse', 'shadow', 'virtual_list']));
      expect(elements).toEqual(expect.arrayContaining([expect.objectContaining({ tableInfo: expect.objectContaining({ isVirtualList: true }) })]));
      expect(uncovered).toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'canvas' })]));
    } finally {
      await engine.close();
    }
  }, 15_000);
});

/**
 * 批次 B（2026-10-27）：表单字段名与列表列名的通用提取。
 *
 * 背景（真实系统必现的两处断链）：
 *  1. 字段名：后台表单大量用 label[for] 关联而非包裹 → 原实现只认 closest('label')
 *     → 控件无可读标签 → 标签退化为 DOM name/token → 被 isLeakedToken 整条丢弃。
 *  2. 列名：后台框架常用 div 自绘表格（无 table/th）→ 原实现只在 tag==='TABLE' 取列名
 *     → columns 恒空 → 派生不出任何 list.column.* 覆盖键。
 *
 * ⛔ 本组同时锁定「第一次探索取值不变」（HARD RULE #1 交付纪律）。
 */
describe('批次B：字段名与列名通用提取', () => {
  it('label[for] 显式关联：控件取到可读中文标签', async () => {
    const engine = makeEngine(`
      <main>
        <form>
          <label for="loginName">登录名称</label>
          <input id="loginName" name="loginName" required>
          <label for="roleId">角色</label>
          <select id="roleId" name="roleId"><option>管理员</option></select>
        </form>
      </main>
    `);
    const els = await engine.extractPageElements();
    const login = els.find((e) => e.selector.includes('loginName'));
    const role = els.find((e) => e.selector.includes('roleId'));
    expect(login?.label).toBe('登录名称');
    expect(role?.label).toBe('角色');
  });

  it('aria-labelledby 关联：控件取到引用元素文本', async () => {
    const engine = makeEngine(`
      <main>
        <span id="lblDept">所属部门</span>
        <input name="deptId" aria-labelledby="lblDept">
      </main>
    `);
    const els = await engine.extractPageElements();
    expect(els.find((e) => e.selector.includes('deptId'))?.label).toBe('所属部门');
  });

  it('div 自绘表格：按结构判据取出列名', async () => {
    const engine = makeEngine(`
      <main>
        <div class="grid">
          <div class="header">
            <div>用户编号</div>
            <div>登录名称</div>
            <div>所属部门</div>
          </div>
          <div class="row"><div>1</div><div>张三</div><div>运维部</div></div>
        </div>
      </main>
    `);
    const els = await engine.extractPageElements();
    const table = els.find((e) => e.tableInfo && e.tableInfo.columns.length > 0);
    expect(table?.tableInfo?.columns).toEqual(['用户编号', '登录名称', '所属部门']);
  });

  it('防误判：按钮组（动作词）不被当成表格列名', async () => {
    const engine = makeEngine(`
      <main>
        <div class="toolbar">
          <div>新增</div>
          <div>编辑</div>
          <div>删除</div>
          <div>刷新</div>
        </div>
      </main>
    `);
    const els = await engine.extractPageElements();
    const tables = els.filter((e) => e.tableInfo && e.tableInfo.columns.length > 0);
    expect(tables).toHaveLength(0);
  });

  it('第一次探索取值不变：包裹式 label 与 th 列名的原有行为保持一致', async () => {
    const engine = makeEngine(`
      <main>
        <form>
          <label>* 姓名<input name="realname" placeholder="姓名"></label>
        </form>
        <table>
          <thead><tr><th>名称</th><th>状态</th></tr></thead>
        </table>
      </main>
    `);
    const els = await engine.extractPageElements();
    // 原行为 1：包裹式 label 仍优先
    expect(els.find((e) => e.selector.includes('name="realname"'))?.label).toBe('* 姓名');
    // 原行为 2：真 table 的 th 列名不变
    const table = els.find((e) => e.tableInfo && e.tableInfo.columns.length > 0);
    expect(table?.tableInfo?.columns).toEqual(['名称', '状态']);
  });
});

/**
 * 批次 B 补充（2026-10-27）：div 表格判据改为**纯结构**，不按文案识别。
 *
 * ⛔ AGENTS.md HARD RULE #2：禁止把中英文 UI 文案当过滤清单。
 *   初版实现用「列名不能全是新增/编辑/删除等动作词」来排除按钮组 —— 那是文案清单，
 *   且它参与了 tableInfo（容器）生成 ⇒ 违反「文案不得当容器识别依据」。
 *   现改为：表格 = **多行 + 各行单元格数一致**（表格的定义），按钮组只有 1 行 ⇒ 天然不命中。
 */
describe('批次B补充：div 表格判据只用结构，不用文案', () => {
  it('按钮组（单行多个动作）不被当成表格', async () => {
    const engine = makeEngine(`
      <main>
        <div class="toolbar">
          <div>新增</div>
          <div>编辑</div>
          <div>删除</div>
          <div>刷新</div>
        </div>
      </main>
    `);
    const els = await engine.extractPageElements();
    expect(els.filter((e) => e.tableInfo && e.tableInfo.columns.length > 0)).toHaveLength(0);
  });

  it('卡片列表（各卡片结构不一致）不被当成表格', async () => {
    const engine = makeEngine(`
      <main>
        <div class="cards">
          <div class="card"><div>标题</div><div>描述</div><div>更多</div></div>
          <div class="card"><div>标题</div><div>描述</div></div>
        </div>
      </main>
    `);
    const els = await engine.extractPageElements();
    expect(els.filter((e) => e.tableInfo && e.tableInfo.columns.length > 0)).toHaveLength(0);
  });

  it('多行且各行单元格数一致的网格被识别为表格并取首行列名', async () => {
    const engine = makeEngine(`
      <main>
        <div class="grid">
          <div class="row"><div>用户编号</div><div>登录名称</div><div>所属部门</div></div>
          <div class="row"><div>1</div><div>张三</div><div>运维部</div></div>
          <div class="row"><div>2</div><div>李四</div><div>研发部</div></div>
        </div>
      </main>
    `);
    const els = await engine.extractPageElements();
    const table = els.find((e) => e.tableInfo && e.tableInfo.columns.length > 0);
    expect(table?.tableInfo?.columns).toEqual(['用户编号', '登录名称', '所属部门']);
  });
});
