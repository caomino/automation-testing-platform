/**
 * @file page-probe.test.ts
 * @description engine-mcp 页面探针脚本的**可执行**单测（jsdom 真实 DOM）。
 *
 * 覆盖三件事：
 *  1. 脚本是**合法 JS**（模板字符串拼接后仍可被解析执行）—— 防止再次出现
 *     「模板内注释含反引号导致脚本提前终止」这类事故；
 *  2. 内容指纹聚焦内容区（导航区文本变化不影响指纹、内容区变化才影响）；
 *  3. 按钮抽取排除导航区 / 表格行内操作链 / 分页控件 / 纯容器。
 */
import { describe, it, expect } from 'vitest';
import { JSDOM } from 'jsdom';
import {
  getContentFingerprintScript,
  getActionExtractScript,
  getActiveNavItemScript,
  getManualRecorderScript,
  classifyActionType,
  rawActionsToSpecs,
} from '../page-probe.js';

/**
 * jsdom **没有布局引擎** → 所有元素的 getBoundingClientRect() 都是 0×0
 * → 会被脚本的「可见性」判据全部剔除（采到 0 个按钮 / 指纹恒定）。
 * 故这里按 inline style 给一个**确定性的伪布局**：
 *   · 带 left/top/width/height 的容器 → 用其值；
 *   · 其余元素 → 落在内容区内（left 300 / top 100 / 80×24）。
 * 这是**测试基础设施**，不是被测逻辑（被测逻辑的判据仍是几何 + 结构）。
 *
 * @param viewport 视口尺寸（jsdom 默认 1024×768；需要与测试里的真实几何对齐时显式指定）
 */
function stubLayout(win: Window & typeof globalThis, viewport?: { width: number; height: number }): void {
  /**
   * 从 inline style 取像素值。
   *
   * ⚠ **必须用正则字面量，不能用 new RegExp(模板字符串)**（2026-10-28 实测）：
   *   `new RegExp(`${prop}\\s*...`)` 在 vitest/esbuild 转换后，
   *   模板字符串里的 `\\s` 会被处理成 `\s` ⇒ 再进模板字符串退化为**字面 `s`**
   *   ⇒ 正则变成 `widths*:s*(...)` ⇒ **永远匹配不到** ⇒ 所有 inline 几何
   *   都落到 fallback（既有 nav 用例的 200×800 恰好等于 fallback，掩盖了此 bug）。
   *   正则字面量无此问题。
   */
  // ⚠ 允许**无单位**的 0（真实 CSS 里 `left:0` 合法且常见；只认 px 会漏掉）
  const LEN_PATTERNS: Record<string, RegExp> = {
    width: /width\s*:\s*(-?\d+(?:\.\d+)?)(?:px)?/,
    height: /height\s*:\s*(-?\d+(?:\.\d+)?)(?:px)?/,
    left: /left\s*:\s*(-?\d+(?:\.\d+)?)(?:px)?/,
    top: /top\s*:\s*(-?\d+(?:\.\d+)?)(?:px)?/,
  };
  const parse = (el: Element, prop: string, fallback: number): number => {
    const re = LEN_PATTERNS[prop];
    if (!re) return fallback;
    const raw = (el.getAttribute('style') || '').match(re);
    return raw ? Number(raw[1]) : fallback;
  };
  const proto = win.Element.prototype as unknown as {
    getBoundingClientRect: () => DOMRect;
  };
  proto.getBoundingClientRect = function (this: Element): DOMRect {
    const inNav = !!this.closest('nav');
    const width = parse(this, 'width', inNav ? 200 : 80);
    const height = parse(this, 'height', inNav ? 800 : 24);
    const left = parse(this, 'left', inNav ? 0 : 300);
    const top = parse(this, 'top', inNav ? 0 : 100);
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
  if (viewport) {
    Object.defineProperty(win, 'innerWidth', { value: viewport.width, configurable: true });
    Object.defineProperty(win, 'innerHeight', { value: viewport.height, configurable: true });
  }
}
/** 在 jsdom 里执行一段脚本字符串，返回其求值结果 */
function runScript<T>(
  script: string,
  html: string,
  isMain = true,
  viewport?: { width: number; height: number },
): T {
  const dom = new JSDOM(html, { pretendToBeVisual: true });
  const win = dom.window as unknown as Window & typeof globalThis;
  // 浏览器脚本依赖这些全局：NodeFilter.SHOW_TEXT / getComputedStyle / innerWidth
  // ⚠ Node 环境**没有**全局 NodeFilter → 必须从 jsdom window 取（Node 22 起全局已移除）
  const nodeFilter = (win as unknown as { NodeFilter?: typeof NodeFilter }).NodeFilter;
  if (!nodeFilter) throw new Error('jsdom window 缺少 NodeFilter');
  stubLayout(win, viewport);
  const src = script.includes('__tpContentFingerprint')
    ? `(${script})(${isMain ? 'true' : 'false'})`
    : script;
   
  const fn = new Function('window', 'document', 'NodeFilter', `return (${src});`);
  return fn(win, win.document, nodeFilter) as T;
}

/** 侧栏（贴边竖向窄条）+ 内容区的最小 DOM */
const PAGE_HTML = `
<!doctype html><html><body>
  <nav style="position:absolute;left:0;top:0;width:200px;height:800px;">
    <a href="/a">菜单A</a><a href="/b">菜单B</a><a href="/c">菜单C</a><a href="/d">菜单D</a>
  </nav>
  <main style="position:absolute;left:220px;top:0;width:1000px;height:800px;">
    <button id="btn-add">新增</button>
    <button id="btn-export">导出</button>
    <table><tbody><tr><td><a href="/x">修改</a></td></tr></tbody></table>
  </main>
</body></html>`;

describe('page-probe：脚本必须是合法 JS（模板拼接后可执行）', () => {
  it('getContentFingerprintScript 可执行并返回字符串', () => {
    const fp = runScript<string>(getContentFingerprintScript(), PAGE_HTML);
    expect(typeof fp).toBe('string');
    expect(fp.length).toBeGreaterThan(0);
  });

  it('getActionExtractScript 可执行并返回数组', () => {
    const out = runScript<Array<{ text: string }>>(getActionExtractScript(), PAGE_HTML);
    expect(Array.isArray(out)).toBe(true);
  });

  it('getManualRecorderScript 是合法表达式（不抛语法错）', () => {
    // 只验证语法可解析；不执行（需要真实浏览器环境）
    const dom = new JSDOM('<!doctype html><html><body></body></html>');
    const win = dom.window as unknown as Window & typeof globalThis;
    const nodeFilter = (win as unknown as { NodeFilter?: typeof NodeFilter }).NodeFilter;
    if (!nodeFilter) throw new Error('jsdom window 缺少 NodeFilter');
     
    const fn = new Function('window', 'document', 'NodeFilter', `return (${getManualRecorderScript()});`);
    expect(typeof fn).toBe('function');
  });
});

describe('page-probe：内容指纹聚焦内容区（导航区长不影响）', () => {
  const HTML_WITH = (navText: string, contentText: string) => `
    <!doctype html><html><body>
      <nav style="position:absolute;left:0;top:0;width:200px;height:800px;">
        <a href="/a">${navText}</a><a href="/b">B</a><a href="/c">C</a><a href="/d">D</a>
      </nav>
      <main style="position:absolute;left:220px;top:0;width:1000px;height:800px;">
        <p>${contentText}</p>
      </main>
    </body></html>`;

  it('导航区文本变化 → 指纹不变（这正是旧实现把真菜单判死的根因）', () => {
    const a = runScript<string>(
      getContentFingerprintScript(),
      HTML_WITH('菜单一', '内容区固定文本'),
    );
    const b = runScript<string>(
      getContentFingerprintScript(),
      HTML_WITH('菜单二完全不同的名字', '内容区固定文本'),
    );
    expect(b).toBe(a);
  });

  it('内容区文本变化 → 指纹变化（落地判定才能识别同页切换）', () => {
    const a = runScript<string>(
      getContentFingerprintScript(),
      HTML_WITH('菜单一', '内容区文本一'),
    );
    const b = runScript<string>(
      getContentFingerprintScript(),
      HTML_WITH('菜单一', '内容区文本二完全不一样'),
    );
    expect(b).not.toBe(a);
  });

  it('数字骨架化：仅数字变化 → 指纹不变（抗动态数字）', () => {
    const a = runScript<string>(
      getContentFingerprintScript(),
      HTML_WITH('菜单一', '共 12 条记录'),
    );
    const b = runScript<string>(
      getContentFingerprintScript(),
      HTML_WITH('菜单一', '共 99 条记录'),
    );
    expect(b).toBe(a);
  });
});

describe('page-probe：按钮抽取排除规则（结构/几何判据，零类名）', () => {
  it('采到工具栏按钮、排除表格行内操作链', () => {
    const out = runScript<Array<{ text: string; selector: string }>>(
      getActionExtractScript({ excludeGlobalNav: true }),
      PAGE_HTML,
    );
    const texts = out.map((r) => r.text);
    expect(texts).toContain('新增');
    expect(texts).toContain('导出');
    // 表格行内的「修改」是随每行数据重复的操作，不是页面级功能点 → 排除
    expect(texts).not.toContain('修改');
  });

  it('excludeGlobalNav=false（子 iframe 场景）→ 不做几何剔除', () => {
    const out = runScript<Array<{ text: string }>>(
      getActionExtractScript({ excludeGlobalNav: false }),
      PAGE_HTML,
      false,
    );
    // 子 iframe 内不做几何剔除 → 导航区的链接也可能被采到（但表格行内链仍排除）
    const texts = out.map((r) => r.text);
    expect(texts).toContain('新增');
    expect(texts).not.toContain('修改');
  });
});

/**
 * 2026-10-27 真实浏览器实测（纯管理后台）暴露的两个噪声源。
 * 现象：**每个**页面都重复采到同一批全局部件按钮（「清空缓存」「PureAdmin」）。
 * 根因经定点诊断确认（真实 DOM 几何）：
 *   ① 「清空缓存」按钮 rect=[1782, 856, 86, 32]，视口宽 1600
 *      → **横向完全在视口之外**（位于被推出屏幕的右侧设置抽屉内）→ 不可见、不可点；
 *   ② 「PureAdmin」侧栏 logo 位于侧栏**外壳**内，但不在「最内层菜单容器」内
 *      → 只认最内层时漏网。
 * 两条判据都是**通用几何/结构**判据，零类名、零系统名。
 */
describe('page-probe：全局部件按钮不得混入页面功能点（2026-10-27 实测）', () => {
  /**
   * 侧栏外壳（含 logo 区）+ 菜单滚动容器 + 内容区 + 视口外右侧抽屉。
   * 几何按真实实测值给出（视口 1600×900）：
   *   · 侧栏外壳        [0, 0, 210, 900]
   *   · 菜单滚动容器    [0, 48, 209, 808]
   *   · 侧栏 logo 区    [0, 0, 209, 48]   ← 位于外壳内、不在菜单容器内
   *   · 内容区          [210, 82, 1390, 818]
   *   · 右侧抽屉        [1600, 0, 280, 900] ← 横向完全在视口外
   *   · 抽屉里的按钮    [1782, 856, 86, 32]
   */
  const HTML_WITH_CHROME = `
  <!doctype html><html><body>
    <div style="position:absolute;left:0px;top:0px;width:210px;height:900px;">
      <div style="position:absolute;left:0px;top:0px;width:209px;height:48px;">
        <a href="/brand">PureAdmin</a>
      </div>
      <div style="position:absolute;left:0px;top:48px;width:209px;height:808px;">
        <a href="/a">菜单A</a><a href="/b">菜单B</a><a href="/c">菜单C</a><a href="/d">菜单D</a>
      </div>
    </div>
    <div style="position:absolute;left:210px;top:82px;width:1390px;height:818px;">
      <button id="btn-add">新增</button>
      <button id="btn-export">导出</button>
    </div>
    <div style="position:absolute;left:1600px;top:0px;width:280px;height:900px;">
      <button style="position:absolute;left:1782px;top:856px;width:86px;height:32px;">清空缓存</button>
    </div>
  </body></html>`;

  it('排除横向完全在视口外的按钮（被推出屏幕的隐藏面板）', () => {
    const out = runScript<Array<{ text: string }>>(
      getActionExtractScript({ excludeGlobalNav: true }),
      HTML_WITH_CHROME,
      true,
      { width: 1600, height: 900 },
    );
    const texts = out.map((r) => r.text);
    expect(texts).not.toContain('清空缓存');
    // 内容区的真实业务按钮必须保留
    expect(texts).toContain('新增');
    expect(texts).toContain('导出');
  });

  it('排除侧栏外壳内的非菜单部件（logo）—— 导航区向外扩展到贴边外壳', () => {
    const out = runScript<Array<{ text: string }>>(
      getActionExtractScript({ excludeGlobalNav: true }),
      HTML_WITH_CHROME,
      true,
      { width: 1600, height: 900 },
    );
    const texts = out.map((r) => r.text);
    // 侧栏 logo（位于侧栏外壳内、菜单容器外）不是页面功能点
    expect(texts).not.toContain('PureAdmin');
    // 菜单项本身也不是页面功能点
    expect(texts).not.toContain('菜单A');
    // 内容区按钮不受影响
    expect(texts).toContain('新增');
  });

  it('纵向出界的按钮仍应采集（内容在首屏之下是正常可滚动内容）', () => {
    const HTML_BELOW_FOLD = `
    <!doctype html><html><body>
      <div style="position:absolute;left:210px;top:0px;width:1390px;height:818px;">
        <button style="position:absolute;left:300px;top:2000px;width:86px;height:32px;">底部操作</button>
      </div>
    </body></html>`;
    const out = runScript<Array<{ text: string }>>(
      getActionExtractScript({ excludeGlobalNav: true }),
      HTML_BELOW_FOLD,
      true,
      { width: 1600, height: 900 },
    );
    expect(out.map((r) => r.text)).toContain('底部操作');
  });

  it('排除页脚区域的品牌/版权链接（每个页面都重复的全局构件）', () => {
    const HTML_WITH_FOOTER = `
    <!doctype html><html><body>
      <div style="position:absolute;left:210px;top:0px;width:1390px;height:818px;">
        <button id="btn-add">新增</button>
      </div>
      <footer style="position:absolute;left:210px;top:820px;width:1390px;height:40px;">
        <a href="https://example.invalid/brand">品牌链接</a>
      </footer>
    </body></html>`;
    const out = runScript<Array<{ text: string }>>(
      getActionExtractScript({ excludeGlobalNav: true }),
      HTML_WITH_FOOTER,
      true,
      { width: 1600, height: 900 },
    );
    const texts = out.map((r) => r.text);
    expect(texts).not.toContain('品牌链接');
    expect(texts).toContain('新增');
  });

  it('弹窗内的 footer 按钮应保留（弹窗底部是真实确认/取消操作区）', () => {
    const HTML_DIALOG = `
    <!doctype html><html><body>
      <div role="dialog" style="position:absolute;left:400px;top:200px;width:600px;height:300px;">
        <footer style="position:absolute;left:400px;top:460px;width:600px;height:40px;">
          <button id="btn-ok">确定</button>
        </footer>
      </div>
    </body></html>`;
    const out = runScript<Array<{ text: string }>>(
      getActionExtractScript({ excludeGlobalNav: true }),
      HTML_DIALOG,
      true,
      { width: 1600, height: 900 },
    );
    expect(out.map((r) => r.text)).toContain('确定');
  });
});

describe('page-probe：动作语义分类（唯一词表）', () => {
  it('覆盖主要业务动词', () => {
    expect(classifyActionType('新增用户').kind).toBe('create');
    expect(classifyActionType('编辑').kind).toBe('update');
    expect(classifyActionType('删除').kind).toBe('delete');
    expect(classifyActionType('批量删除').kind).toBe('batch_delete');
    expect(classifyActionType('导出').kind).toBe('export');
    expect(classifyActionType('导入').kind).toBe('import');
    expect(classifyActionType('授权').kind).toBe('auth');
    expect(classifyActionType('查询').kind).toBe('query');
  });

  it('other 兜底**不加「查看」前缀**（2026-10-26 用户实测：污染观感）', () => {
    const r = classifyActionType('展开/折叠');
    expect(r.kind).toBe('other');
    expect(r.label).toBe('展开/折叠'); // 原样保留，不加「查看」
  });

  it('rawActionsToSpecs：同页同名合并（与下游 mergeActions 口径一致）', () => {
    const specs = rawActionsToSpecs(
      [
        { text: '删除', selector: '#a', tag: 'button', href: '' },
        { text: '删除', selector: '#b', tag: 'button', href: '' },
        { text: '新增', selector: '#c', tag: 'button', href: '' },
      ],
      'https://demo.test/x',
    );
    expect(specs).toHaveLength(2);
    expect(specs.map((s) => s.label).sort()).toEqual(['删除', '新增']);
  });

  it('rawActionsToSpecs：label 恒为按钮原文，词表只推断 kind（真实按钮回归锁）', () => {
    // 真实 OA「待办任务」页：工具栏「查询/重置」+ 行内「流程跟踪/我要办理」。
    // 旧实现把「重置」按 /修改|…|重置|…/ 归一成「修改」⇒ 树上出现页面上不存在的按钮。
    const specs = rawActionsToSpecs(
      [
        { text: '重置', selector: '#reset', tag: 'button', href: '' },
        { text: '查询', selector: '#query', tag: 'button', href: '' },
        { text: '流程跟踪', selector: '#track', tag: 'a', href: '' },
        { text: '我要办理', selector: '#handle', tag: 'a', href: '' },
      ],
      'https://demo.test/todo',
    );
    expect(specs.map((s) => s.label)).toEqual(['重置', '查询', '流程跟踪', '我要办理']);
    expect(specs.every((s) => s.text === s.label)).toBe(true);
    const byLabel = Object.fromEntries(specs.map((s) => [s.label, s.kind]));
    // 语义仍供下游用例场景引擎使用，但绝不拿来改名。
    expect(byLabel['重置']).toBe('reset'); // 统一口径：reset 不是 update
    expect(byLabel['查询']).toBe('query');
    expect(byLabel['流程跟踪']).toBe('workflow');
    expect(byLabel['我要办理']).toBe('other');
  });

  it('统一动作词表口径：重置/审核/流程/列表各自归一，消除四处漂移', () => {
    // 2026-11-12：Node 侧、浏览器侧、stage-feature、stage-case 曾对同一按钮给出
    // 四种不同 kind（重置 update|reset、审核 permission|workflow、流程 other|workflow）。
    expect(classifyActionType('重置').kind).toBe('reset');
    expect(classifyActionType('审核').kind).toBe('permission');
    expect(classifyActionType('审批').kind).toBe('permission');
    expect(classifyActionType('流程跟踪').kind).toBe('workflow');
    expect(classifyActionType('用户列表').kind).toBe('list');
    expect(classifyActionType('查询列表').kind).toBe('query'); // 更具体的 query 先于泛化 list
    expect(classifyActionType('批量删除').kind).toBe('batch_delete');
  });
});

/**
 * 2026-10-27 用户实测反馈：
 *   「目前按钮存在重复 并且把探索出的列表字段也带上了」
 *
 * 真实 ruoyi 用户管理页取证结论：
 *   ① 重复来源 = **按钮组容器**（div[role=group]）被当成一个按钮采了，
 *      产出聚合条目「新增 修改 删除 导入 导出」，与 5 个单项按钮并存；
 *   ② 「用户ID 登录名称 … 操作」= 表格工具栏的**列选择器面板**
 *      （内含 li[role=menuitem]，每项是一个表格列名），不是功能点。
 *
 * 本组测试用**真实 DOM 结构**（不是抽象模型）复刻这两处，验证通用判据生效。
 */
describe('page-probe：容器与字段枚举面板不得被采成按钮（2026-10-27 实测缺陷）', () => {
  /**
   * 复刻真实 ruoyi 用户管理页：
   *  · 按钮组容器（div[role=group]，内含 5 个带图标子元素的 a.btn）
   *  · 表格 + 表头（th）
   *  · 列选择器面板（div 内含 ul[role=menu] > li[role=menuitem] × N，每项是列名）
   */
  const RUOYI_LIKE = `
  <!doctype html><html><body>
    <nav style="position:absolute;left:0;top:0;width:200px;height:800px;">
      <a href="/a">系统管理</a><a href="/b">用户管理</a><a href="/c">角色管理</a><a href="/d">菜单管理</a>
    </nav>
    <main style="position:absolute;left:220px;top:0;width:1000px;height:800px;">
      <div id="toolbar" role="group" class="btn-group-sm">
        <a href="/add" class="btn btn-success"><i class="fa fa-plus"></i>新增</a>
        <a href="/edit" class="btn btn-primary"><i class="fa fa-edit"></i>修改</a>
        <a href="/del" class="btn btn-danger"><i class="fa fa-trash"></i>删除</a>
        <a href="/imp" class="btn btn-info"><i class="fa fa-upload"></i>导入</a>
        <a href="/exp" class="btn btn-warning"><i class="fa fa-download"></i>导出</a>
      </div>
      <div class="columns columns-right btn-group pull-right">
        <button class="btn"><i class="glyphicon glyphicon-search"></i></button>
        <div class="keep-open btn-group">
          <button class="btn dropdown"><i class="glyphicon glyphicon-th"></i></button>
          <ul class="dropdown-menu" role="menu">
            <li role="menuitem"><label>用户ID</label></li>
            <li role="menuitem"><label>登录名称</label></li>
            <li role="menuitem"><label>用户名称</label></li>
            <li role="menuitem"><label>部门</label></li>
            <li role="menuitem"><label>邮箱</label></li>
            <li role="menuitem"><label>手机</label></li>
            <li role="menuitem"><label>用户状态</label></li>
            <li role="menuitem"><label>创建时间</label></li>
            <li role="menuitem"><label>操作</label></li>
          </ul>
        </div>
      </div>
      <table style="position:absolute;left:220px;top:200px;width:1000px;height:200px;">
        <thead><tr><th>用户ID</th><th>登录名称</th><th>用户名称</th><th>部门</th><th>邮箱</th><th>手机</th><th>用户状态</th><th>创建时间</th><th>操作</th></tr></thead>
        <tbody><tr><td>1</td><td>admin</td><td>若依</td><td>研发</td><td>a@b.c</td><td>13</td><td>正常</td><td>2026-01-01</td><td><a href="/e" class="btn">编辑</a></td></tr></tbody>
      </table>
    </main>
  </body></html>`;

  const texts = (out: Array<{ text: string }>) => out.map((x) => x.text);

  it('按钮组容器不再被采成一条聚合按钮（消除「新增 修改 删除 导入 导出」）', () => {
    const out = runScript<Array<{ text: string }>>(getActionExtractScript(), RUOYI_LIKE);
    const list = texts(out);
    // 聚合条目必须消失
    expect(list.some((t) => t.includes('新增 修改 删除'))).toBe(false);
    // 且 5 个单项按钮仍在
    for (const t of ['新增', '修改', '删除', '导入', '导出']) {
      expect(list).toContain(t);
    }
  });

  it('列选择器面板不再被采成按钮（消除「用户ID 登录名称 … 操作」）', () => {
    const out = runScript<Array<{ text: string }>>(getActionExtractScript(), RUOYI_LIKE);
    const list = texts(out);
    const bad = list.find((t) => t.includes('用户ID') && t.includes('操作'));
    expect(bad).toBeUndefined();
  });

  it('表头列名本身也不作为按钮出现', () => {
    const out = runScript<Array<{ text: string }>>(getActionExtractScript(), RUOYI_LIKE);
    const list = texts(out);
    for (const col of ['用户ID', '登录名称', '用户名称', '创建时间']) {
      expect(list).not.toContain(col);
    }
  });

  it('判定基于「文本内容」而非类名/文案清单：换一套列名同样生效', () => {
    const html = RUOYI_LIKE
      .replace(/用户ID/g, '工单号')
      .replace(/登录名称/g, '申请人')
      .replace(/用户名称/g, '申请人姓名')
      .replace(/创建时间/g, '提交日期');
    const out = runScript<Array<{ text: string }>>(getActionExtractScript(), html);
    const list = texts(out);
    expect(list.some((t) => t.includes('工单号') && t.includes('提交日期'))).toBe(false);
  });
});

/**
 * 2026-10-27 用户实测反馈（二）：
 *   ① 「现在列表都显示的是 列 你改成列表」→ 「列」按钮（表格字段/列表视图选择器）
 *      归为 list 语义、显示为「列表」；
 *   ② 「屏蔽刷新 隐藏 折叠这些非功能的东西」→ 工具条上的**纯图标视图构件**
 *      不再作为页面功能点。
 *
 * 判据是**三重条件**（纯图标 ∧ 无导航目标 ∧ 命中通用视图语义词表），
 * 缺一不可 —— 单靠词表会误杀「刷新数据」这类带文字的真功能。
 */
describe('page-probe：视图构件排除 + 「列」归为列表语义（2026-10-27 实测反馈二）', () => {
  /** 复刻真实 ruoyi：工具条上一串纯图标按钮 + 文字按钮 + 一个 a[href] 图标链接 */
  const TOOLBAR_HTML = `
  <!doctype html><html><body>
    <nav style="position:absolute;left:0;top:0;width:200px;height:800px;">
      <a href="/a">系统管理</a><a href="/b">用户管理</a><a href="/c">角色管理</a><a href="/d">菜单管理</a>
    </nav>
    <main style="position:absolute;left:220px;top:0;width:1000px;height:800px;">
      <div class="box-tools">
        <a href="/dept" class="btn btn-box-tool" title="管理部门" aria-label="管理部门"><i class="icon"></i></a>
        <button class="btn btn-box-tool" title="折叠" aria-label="折叠"><i class="icon"></i></button>
        <button class="btn btn-box-tool" title="刷新部门" aria-label="刷新部门"><i class="icon"></i></button>
      </div>
      <div class="columns">
        <button class="btn" title="隐藏/显示搜索" aria-label="隐藏/显示搜索"><i class="icon"></i></button>
        <button class="btn" title="刷新" aria-label="刷新"><i class="icon"></i></button>
        <button class="btn" title="显示卡片视图" aria-label="显示卡片视图"><i class="icon"></i></button>
        <button class="btn dropdown" title="列" aria-label="列"><i class="icon"></i></button>
      </div>
      <div class="actions">
        <a href="/search" class="btn">搜索</a>
        <button class="btn">重置</button>
        <button class="btn">刷新数据</button>
      </div>
    </main>
  </body></html>`;

  const texts = (out: Array<{ text: string }>) => out.map((x) => x.text);

  it('工具条上的纯图标视图构件（刷新/隐藏/折叠/刷新部门/卡片视图）不被采为功能点', () => {
    const out = runScript<Array<{ text: string }>>(getActionExtractScript(), TOOLBAR_HTML);
    const list = texts(out);
    for (const t of ['刷新', '隐藏/显示搜索', '折叠', '刷新部门', '显示卡片视图']) {
      expect(list).not.toContain(t);
    }
  });

  it('「列」按钮被保留（它是字段/列表视图选择器，有业务价值）', () => {
    const out = runScript<Array<{ text: string }>>(getActionExtractScript(), TOOLBAR_HTML);
    expect(texts(out)).toContain('列');
  });

  it('带文字的真功能按钮不被误杀（「刷新数据」是文字按钮）', () => {
    const out = runScript<Array<{ text: string }>>(getActionExtractScript(), TOOLBAR_HTML);
    const list = texts(out);
    expect(list).toContain('刷新数据');
    expect(list).toContain('搜索');
    expect(list).toContain('重置');
  });

  it('a[href] 的图标链接不被误杀（「管理部门」是链接 = 导航到某处）', () => {
    const out = runScript<Array<{ text: string }>>(getActionExtractScript(), TOOLBAR_HTML);
    expect(texts(out)).toContain('管理部门');
  });

  it('「列」归为 list 语义、显示为「列表」', () => {
    expect(classifyActionType('列')).toEqual({ kind: 'list', label: '列表' });
    expect(classifyActionType('列表')).toEqual({ kind: 'list', label: '列表' });
    expect(classifyActionType('列设置')).toEqual({ kind: 'list', label: '列表' });
  });
});

/**
 * 2026-10-27 真实 OA 形态（数字化工项目管理平台 / bpms）：
 *   **顶级导航栏**（顶栏一级：我的办公/项目管理/…）与**二三级菜单**（侧栏）在 DOM 上
 *   是**两个平级容器** ⇒ `menuPath`（li 祖先链）拿不到父子关系。
 *
 * 本组覆盖两条新判据（均在单一真源 engine-mcp/page-probe.ts）：
 *   ① **导航区宽口径可点项**：导航区里的菜单项可能不是 a[href]/button
 *      （实测是 li + onclick）⇒ 旧实现 closest(SEL) 找不到 ⇒ **点击被完全丢弃**；
 *   ② **点击因果**（navChange）：点一级菜单后另一个容器整体换组
 *      ⇒ 那组项归属该菜单（父子关系的唯一可靠来源）。
 */
describe('page-probe：顶级导航栏形态（2026-10-27 真实 OA 取证）', () => {
  /** 复刻真实 OA：顶栏 50px 横贯 + 左侧 160px 侧栏（两个平级容器） */
  const OA_HTML = `
  <!doctype html><html><body>
    <nav style="position:absolute;left:0;top:0;width:100%;height:50px;">
      <ul style="display:flex;height:50px;margin:0;padding:0;list-style:none;">
        <li style="height:50px;line-height:50px;padding:0 16px;" onclick="void(0)">我的办公</li>
        <li style="height:50px;line-height:50px;padding:0 16px;" onclick="void(0)">项目管理</li>
        <li style="height:50px;line-height:50px;padding:0 16px;" onclick="void(0)">行政管理</li>
      </ul>
    </nav>
    <nav style="position:absolute;left:0;top:50px;width:160px;height:551px;">
      <ul style="margin:0;padding:0;list-style:none;">
        <li style="height:46px;line-height:46px;"><a href="#/flow">我的流程</a></li>
        <li style="height:46px;line-height:46px;"><a href="#/done">已办任务</a></li>
        <li style="height:46px;line-height:46px;"><a href="#/todo">待办任务</a></li>
      </ul>
    </nav>
    <div style="position:absolute;left:160px;top:50px;width:920px;height:551px;">
      <button>搜索</button>
    </div>
  </body></html>`;

  const texts = (out: Array<{ text: string }>) => out.map((x) => x.text);

  it('导航区元素**不进**功能点列表（导航项归 menu-explorer，页面功能点归抽取器）', () => {
    const out = runScript<Array<{ text: string }>>(getActionExtractScript(), OA_HTML);
    const list = texts(out);
    // 顶栏一级是**导航项**（不是该页功能点）⇒ 不该出现在 pageActions 里
    expect(list).not.toContain('我的办公');
    expect(list).not.toContain('项目管理');
    // 侧栏项同理
    expect(list).not.toContain('待办任务');
    // 内容区的真按钮才是功能点
    expect(list).toContain('搜索');
  });

  it('内容区的普通文字/按钮**不被宽口径放宽**（噪声控制：只在导航区内放宽）', () => {
    const out = runScript<Array<{ text: string }>>(getActionExtractScript(), OA_HTML);
    const list = texts(out);
    // 内容区按钮照常采（它是真 button）
    expect(list).toContain('搜索');
    // 但内容区的**纯文本段落**不应成为功能点
    const html = OA_HTML.replace(
      '<button>搜索</button>',
      '<button>搜索</button><p>这是一段普通说明文字，不是功能点</p>',
    );
    const out2 = runScript<Array<{ text: string }>>(getActionExtractScript(), html);
    expect(texts(out2)).not.toContain('这是一段普通说明文字，不是功能点');
  });

  it('表格行内的操作链按「操作列」判据处理（单行单链接 ⇒ 仍排除）', () => {
    // ⚠ 旧规则是「表格内一切全排除」；新规则（2026-10-29 用户反馈）：
    //   操作列的行内按钮（撤回/跟踪/编辑/删除…）**是真实功能点，必须采到**。
    //   但**单行单链接**（既无「格内多动作」，又无「每行同动作」，
    //   且元素文字 = 整格文字）仍判为数据 ⇒ 排除。
    const html = OA_HTML.replace(
      '<button>搜索</button>',
      `<button>搜索</button>
       <table style="position:absolute;left:160px;top:200px;"><tbody>
         <tr><td><a href="/e">编辑</a></td></tr>
       </tbody></table>`,
    );
    const out = runScript<Array<{ text: string }>>(getActionExtractScript(), html);
    const list = texts(out);
    expect(list).not.toContain('编辑');
  });

  it('表格操作列（格内多动作）**必须被采到**（用户需求：撤回/跟踪/编辑类）', () => {
    const html = OA_HTML.replace(
      '<button>搜索</button>',
      `<button>搜索</button>
       <table style="position:absolute;left:160px;top:200px;"><tbody>
         <tr><td><a href="/e">编辑</a><a href="/d">删除</a></td></tr>
       </tbody></table>`,
    );
    const out = runScript<Array<{ text: string }>>(getActionExtractScript(), html);
    const list = texts(out);
    // ✅ 同一格里有多个动作 ⇒ 判为操作列 ⇒ 两个按钮都是功能点
    expect(list).toContain('编辑');
    expect(list).toContain('删除');
  });
});

/**
 * 2026-10-28 用户实测反馈（三）：
 *   「人工探索依旧缺失第一次默认选择的父菜单，就算二次进入也缺失。
 *     比如我截图的系统，缺少我的办公」
 *
 * 真实系统 = 数字化工项目管理平台（bpms / OA 形态）。
 *
 * ## 根因（真实浏览器取证）
 *   人工探索是 **detect-only**（只记「用户点过什么」）。
 *   但「我的办公」是**系统默认激活**的一级菜单 —— 用户进页面它就是激活态，
 *   **根本不需要点** ⇒ 永远不会产生点击记录 ⇒ 模块树里永远缺失。
 *   即使用户去点它，因内容不变会被判 landed=false ⇒ 被前端过滤 ⇒ 同样缺失。
 *   ⇒ 这就是「二次进入也缺失」的原因。
 *
 * ## 修法（单一真源 engine-mcp/page-probe.ts）
 *   ① __tpNavActiveItem —— 识别导航组的**当前激活项**（组内**颜色离群**项）；
 *   ② 录制器启动时补采一条 synthetic 菜单记录（含 navChange → 子组归属）。
 *
 * ## 判据的通用性保障
 *   · 零类名 / 零文案清单 / 零系统名（只看 computed color + 几何 + 结构）；
 *   · **只看 color 不看 fontWeight** —— 真实 ruoyi 实测：顶栏「收起菜单」
 *     fontWeight=400 而其余 5 项=600 ⇒ 看 fontWeight 会误伤顶栏部件；
 *     而它们的 color 全同 ⇒ 0 离群 ⇒ 安全。
 */
describe('page-probe：默认激活的顶级父菜单不得缺失（2026-10-28 实测反馈三）', () => {
  /**
   * 复刻真实 OA 截图2：顶栏 50px 横贯（我的办公=橙色激活）+ 左侧栏二级菜单。
   * ⚠ **li 元素**（真实 OA 的顶级/二级菜单都是 li + onclick，无 href / 无 role）。
   */
  /**
   * 复刻真实 OA 截图2：顶栏 50px 横贯（我的办公=橙色激活）+ 左侧栏二级菜单。
   * ⚠ **li 元素**（真实 OA 的顶级/二级菜单都是 li + onclick，无 href / 无 role）。
   * ⚠ **几何写在 inline style** —— 本文件的 stubLayout 只从 inline style 取尺寸，
   *   纯 CSS class 的宽高会落到默认值 ⇒ 几何判据失效。
   */
  const OA_HTML = `
  <!doctype html><html><head><style>
    .topmenu li.active { color:#ff9800; }
    .sidebar li.active { color:#ff9800; }
  </style></head><body>
    <div style="position:absolute;left:0;top:0;width:1080px;height:50px;">
      <ul class="topmenu" style="position:absolute;left:0;top:0;width:552px;height:50px;">
        <li class="active" style="width:92px;height:50px;left:0;top:0;color:#ff9800;">我的办公</li>
        <li style="width:92px;height:50px;left:92px;top:0;color:#ffffff;">项目管理</li>
        <li style="width:92px;height:50px;left:184px;top:0;color:#ffffff;">行政管理</li>
        <li style="width:92px;height:50px;left:276px;top:0;color:#ffffff;">财务管理</li>
        <li style="width:92px;height:50px;left:368px;top:0;color:#ffffff;">客户管理</li>
        <li style="width:92px;height:50px;left:460px;top:0;color:#ffffff;">更多模块</li>
      </ul>
      <ul class="topright" style="position:absolute;left:720px;top:0;width:360px;height:50px;">
        <li style="width:72px;height:50px;left:720px;top:0;color:#ffffff;">全屏显示</li>
        <li style="width:72px;height:50px;left:792px;top:0;color:#ffffff;">锁屏</li>
        <li style="width:72px;height:50px;left:864px;top:0;color:#ffffff;">促签</li>
        <li style="width:72px;height:50px;left:936px;top:0;color:#ffffff;">通知</li>
        <li style="width:72px;height:50px;left:1008px;top:0;color:#ffffff;">曹敏</li>
      </ul>
    </div>
    <div class="sidebar" style="position:absolute;left:0;top:50px;width:160px;height:551px;">
      <ul style="position:absolute;left:0;top:50px;width:160px;height:322px;">
        <li class="active" style="width:160px;height:46px;left:0;top:50px;color:#ff9800;">我的流程</li>
        <li style="width:160px;height:46px;left:0;top:96px;color:#bbbbbb;">已办任务</li>
        <li style="width:160px;height:46px;left:0;top:142px;color:#bbbbbb;">待办任务</li>
        <li style="width:160px;height:46px;left:0;top:188px;color:#bbbbbb;">保证金申请</li>
        <li style="width:160px;height:46px;left:0;top:234px;color:#bbbbbb;">付款申请</li>
        <li style="width:160px;height:46px;left:0;top:280px;color:#bbbbbb;">加班申请</li>
        <li style="width:160px;height:46px;left:0;top:326px;color:#bbbbbb;">请假申请</li>
      </ul>
    </div>
  </body></html>`;

  const detect = (html: string) =>
    runScript<{ text: string; group: string; itemCount: number } | null>(
      getActiveNavItemScript(),
      html,
      true,
      { width: 1080, height: 601 },
    );

  it('能识别出「当前激活」的顶级菜单（我的办公）', () => {
    const r = detect(OA_HTML);
    expect(r).not.toBeNull();
    expect(r?.text).toBe('我的办公');
    expect(r?.group).toBe('top');
  });

  it('「颜色全同」的导航组不产生激活项（无从判断 ⇒ 不编造）', () => {
    // 把**顶栏**激活色也改成与同组一致 ⇒ 顶栏组无离群项 ⇒ 不该返回顶栏激活项
    const plain = OA_HTML.replace(
      '<li class="active" style="width:92px;height:50px;left:0;top:0;color:#ff9800;">我的办公</li>',
      '<li class="active" style="width:92px;height:50px;left:0;top:0;color:#ffffff;">我的办公</li>',
    );
    const r = detect(plain);
    expect(r?.group).not.toBe('top');
    expect(r?.text).not.toBe('我的办公');
  });

  it('离群项**不唯一**时该组不产生激活项（多解 ⇒ 宁缺勿造）', () => {
    // 顶栏里两个项都用激活色 ⇒ 2 个离群 ⇒ 顶栏组无法判定 ⇒ 不返回顶栏激活项
    const two = OA_HTML.replace(
      '<li style="width:92px;height:50px;left:368px;top:0;color:#ffffff;">客户管理</li>',
      '<li style="width:92px;height:50px;left:368px;top:0;color:#ff9800;">客户管理</li>',
    );
    const r = detect(two);
    expect(r?.group).not.toBe('top');
    expect(r?.text).not.toBe('我的办公');
  });

  it('只看 color 不看 fontWeight：fontWeight 离群**不**算激活（真实 ruoyi 顶栏形态）', () => {
    // 复刻 ruoyi 顶栏：5 项同色，但其中一项 fontWeight 不同（收起菜单）
    const RuoYiLike = `
    <!doctype html><html><head><style>
      .navbar a { font-weight:600; }
      .navbar a.odd { font-weight:400; }
    </style></head><body>
      <nav class="navbar" style="position:absolute;left:0;top:0;width:1600px;height:50px;">
        <a class="odd" style="width:100px;height:50px;left:0;top:0;color:#ffffff;">收起菜单</a>
        <a style="width:100px;height:50px;left:100px;top:0;color:#ffffff;">文档</a>
        <a style="width:100px;height:50px;left:200px;top:0;color:#ffffff;">锁屏</a>
        <a style="width:100px;height:50px;left:300px;top:0;color:#ffffff;">全屏</a>
        <a style="width:100px;height:50px;left:400px;top:0;color:#ffffff;">消息</a>
      </nav>
    </body></html>`;
    expect(detect(RuoYiLike)).toBeNull();
  });

  it('激活项位于 side 组时也能识别（层级由几何决定，非固定 top）', () => {
    // 只把**顶栏**的激活色去掉 ⇒ 顶栏组无离群；侧栏「我的流程」仍是唯一离群
    const SideOnly = OA_HTML.replace(
      '<li class="active" style="width:92px;height:50px;left:0;top:0;color:#ff9800;">我的办公</li>',
      '<li class="active" style="width:92px;height:50px;left:0;top:0;color:#ffffff;">我的办公</li>',
    );
    const r = detect(SideOnly);
    expect(r).not.toBeNull();
    expect(r?.text).toBe('我的流程');
    expect(r?.group).toBe('side');
  });
});

/**
 * 2026-11-12 用户裁定：「我要真实的按钮，不要写死的」。
/**
 * 2026-11-13 用户口径（反转 2026-11-12「删除列表」版）：
 *  ① 「只要有列表功能就要有列表」⇒ 页面存在可见数据表格（有列头 th 或数据行）
 *     ⇒ 产出且仅产出一个「列表」功能点；空表（查询无结果）也算列表页。
 *  ② 「查询和重置属于列表范畴，不单独罗列」⇒ 只过滤**列表页查询工具栏**里的
 *     query/reset（浏览器端纯结构标记 + Node 侧唯一真源 actionKind），
 *     表格行内按钮（撤回/跟踪）与业务按钮（如「重置密码」）一概保留。
 */
describe('page-probe：列表功能点 + 查询/重置归入列表（2026-11-13 用户口径）', () => {
  /** 列表页：有表头 + 数据行（截图里「项目总览」「固资明细」的形态） */
  const LIST_PAGE = `
  <!doctype html><html><body>
    <main style="position:absolute;left:220px;top:0;width:1000px;height:800px;">
      <button style="width:80px;height:30px;left:240px;top:20px;">查询</button>
      <button style="width:80px;height:30px;left:330px;top:20px;">重置</button>
      <table id="grid" style="position:absolute;left:240px;top:80px;width:900px;height:300px;">
        <thead><tr><th>编号</th><th>名称</th><th>状态</th></tr></thead>
        <tbody>
          <tr><td>1</td><td>甲</td><td>启用</td></tr>
          <tr><td>2</td><td>乙</td><td>停用</td></tr>
        </tbody>
      </table>
    </main>
  </body></html>`;

  /** 表单页：没有表格 ⇒ 不该产出「列表」 */
  const FORM_PAGE = `
  <!doctype html><html><body>
    <main style="position:absolute;left:220px;top:0;width:1000px;height:800px;">
      <input type="text" style="width:200px;height:30px;left:240px;top:20px;" />
      <button style="width:80px;height:30px;left:460px;top:20px;">提交</button>
    </main>
  </body></html>`;

  /** 只有表头、没有数据行的表（查询无结果的空表）⇒ **仍是列表页** */
  const EMPTY_TABLE = `
  <!doctype html><html><body>
    <main style="position:absolute;left:220px;top:0;width:1000px;height:800px;">
      <button style="width:80px;height:30px;left:240px;top:20px;">查询</button>
      <table id="grid" style="position:absolute;left:240px;top:80px;width:900px;height:100px;">
        <thead><tr><th>编号</th><th>名称</th></tr></thead>
        <tbody></tbody>
      </table>
    </main>
  </body></html>`;

  /** 「列选择器面板」：ul[role=menu] > li[role=menuitem] 平铺列名（**不是 table**） */
  const HEADER_ONLY_TABLE = `
  <!doctype html><html><body>
    <main style="position:absolute;left:220px;top:0;width:1000px;height:800px;">
      <ul role="menu" style="position:absolute;left:240px;top:20px;width:200px;height:200px;">
        <li role="menuitem" style="width:200px;height:30px;left:240px;top:20px;">编号</li>
        <li role="menuitem" style="width:200px;height:30px;left:240px;top:50px;">名称</li>
      </ul>
      <button style="width:80px;height:30px;left:460px;top:20px;">查询</button>
    </main>
  </body></html>`;

  const texts = (out: Array<{ text: string }>) => out.map((x) => x.text);
  type Raw = { text: string; selector: string; tag: string; href: string; listToolbar?: boolean };

  it('列表页产出且仅产出一个「列表」功能点（selector 指向表格容器）', () => {
    const out = runScript<Raw[]>(getActionExtractScript(), LIST_PAGE);
    expect(texts(out).filter((x) => x === '列表')).toHaveLength(1);
    const listNode = out.find((x) => x.text === '列表')!;
    expect(listNode.tag).toBe('table');
    expect(listNode.selector).toBeTruthy();
  });

  it('查询工具栏里的「查询」「重置」归入「列表」，不单独罗列（零文案清单）', () => {
    const raw = runScript<Raw[]>(getActionExtractScript(), LIST_PAGE);
    expect(raw.find((x) => x.text === '查询')?.listToolbar).toBe(true);
    expect(raw.find((x) => x.text === '重置')?.listToolbar).toBe(true);
    const labels = rawActionsToSpecs(raw).map((s) => s.label);
    expect(labels).toContain('列表');
    expect(labels).not.toContain('查询');
    expect(labels).not.toContain('重置');
  });

  it('表格行内业务按钮（撤回/跟踪）不归入列表，必须保留', () => {
    const html = `
    <!doctype html><html><body>
      <main style="position:absolute;left:220px;top:0;width:1000px;height:800px;">
        <table id="grid" style="position:absolute;left:240px;top:80px;width:900px;height:300px;">
          <thead><tr><th>编号</th><th>操作</th></tr></thead>
          <tbody>
            <tr><td>1</td><td><a href="javascript:void(0)" onclick="x()">跟踪</a><a href="javascript:void(0)" onclick="y()">撤回</a></td></tr>
            <tr><td>2</td><td><a href="javascript:void(0)" onclick="x()">跟踪</a><a href="javascript:void(0)" onclick="y()">撤回</a></td></tr>
          </tbody>
        </table>
      </main>
    </body></html>`;
    const raw = runScript<Raw[]>(getActionExtractScript(), html);
    expect(raw.filter((x) => x.text === '撤回').every((x) => x.listToolbar === false)).toBe(true);
    const labels = rawActionsToSpecs(raw).map((s) => s.label);
    expect(labels).toContain('列表');
    expect(labels).toContain('撤回');
    expect(labels).toContain('跟踪');
  });

  it('表单页（无表格）不产出「列表」，且提交按钮原样保留', () => {
    const raw = runScript<Raw[]>(getActionExtractScript(), FORM_PAGE);
    expect(texts(raw)).not.toContain('列表');
    expect(rawActionsToSpecs(raw).map((s) => s.label)).toContain('提交');
  });

  it('「列选择器面板」（ul[role=menu] 平铺列名）不是数据表，不产出「列表」', () => {
    const raw = runScript<Raw[]>(getActionExtractScript(), HEADER_ONLY_TABLE);
    expect(texts(raw)).not.toContain('列表');
    // 面板里的列名本身也不该被当成按钮/功能点
    expect(texts(raw)).not.toContain('编号');
    expect(texts(raw)).not.toContain('名称');
    // 无数据表 ⇒ 查询按钮不带工具栏标记 ⇒ 不会被归入列表
    expect(rawActionsToSpecs(raw).map((s) => s.label)).toContain('查询');
  });

  it('空表（查询无结果但有列头）仍是列表页，产出「列表」', () => {
    const raw = runScript<Raw[]>(getActionExtractScript(), EMPTY_TABLE);
    expect(texts(raw).filter((x) => x === '列表')).toHaveLength(1);
  });

  it('业务按钮「重置密码」不在查询工具栏时保留（证明不是字面词清单）', () => {
    const html = `
    <!doctype html><html><body>
      <main style="position:absolute;left:220px;top:0;width:1000px;height:800px;">
        <table id="grid" style="position:absolute;left:240px;top:80px;width:900px;height:300px;">
          <thead><tr><th>编号</th></tr></thead>
          <tbody><tr><td>1</td></tr><tr><td>2</td></tr></tbody>
        </table>
        <button style="position:absolute;left:240px;top:500px;width:100px;height:30px;">重置密码</button>
      </main>
    </body></html>`;
    const raw = runScript<Raw[]>(getActionExtractScript(), html);
    expect(raw.find((x) => x.text === '重置密码')?.listToolbar).toBe(false);
    const labels = rawActionsToSpecs(raw).map((s) => s.label);
    expect(labels).toContain('重置密码');
    expect(labels).toContain('列表');
  });

  it('词表把「列表」识别为 list 语义', () => {
    expect(classifyActionType('列表')).toEqual({ kind: 'list', label: '列表' });
  });
});
