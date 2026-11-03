/**
 * 回归锁：非菜单控件在**采集阶段**就被排除 ⇒ 永远不会被点击。
 *
 * ## 为什么要这条锁（2026-11-03 真实 OA 事故 + 用户复测反馈）
 *   用户复测反馈：「**依旧会点击切换导航**」「**不点击我的办公中的子菜单**」。
 *   取证结论：两次「依旧」都不是代码问题 —— **后端进程跑的是旧代码**
 *   （`engine-mcp` 的 `exports` 指向 `dist/`，进程启动时就把 dist 加载进内存 ⇒
 *   源码改完不重启 = 改动从未生效）。这是本项目的**头号事故源**。
 *
 *   但本锁仍必须存在：**它把「采集阶段排除」这个真实机制**钉死，
 *   使「改了不重启就静默回归」变成**可被 CI 拦截**的失败，而不是靠人肉发现。
 *
 * ## 本锁锁的三条真实机制（与代码一一对应）
 *   ① 采集阶段排除「**散落在导航外壳里的控件**」（不在任何成组菜单列表内）
 *      —— 对应 `collectNavFn` 的 `keptEls` 第一阶段结构过滤
 *      —— 真实 OA 形态：折叠开关（汉堡菜单图标）裸挂在 nav 下 ⇒ **永不点击**
 *   ② 采集阶段排除「**危险操作项**」（通用危险动词：退出/注销/锁屏/…）
 *      —— 对应 `collectNavFn` 第三阶段的 `dangerous.test(text)`
 *      —— 真实 OA 形态：顶栏「锁屏」⇒ 会话冻结（不可逆）⇒ **永不点击**
 *   ③ 「**激活组**」的一级菜单 + 其子菜单**都要被采集、都要被点击**
 *      —— 激活组点它侧栏不变 ⇒ 第一轮无变化 ⇒ 需第二轮重试才能认领
 *      —— 对应「二轮重试 + revisitMode」
 *
 * ## 判据纪律（HARD RULE #0）
 *   · **零类名、零系统名、零文案清单** —— 系统形态用抽象词描述
 *     （一级菜单 / 折叠开关 / 部件区 / 侧栏组）。
 *   · 危险动词词表是 **AGENTS.md 语义维度**唯一允许的用途：**危险操作拦截**。
 */
import { describe, expect, it } from 'vitest';
import { JSDOM } from 'jsdom';
import { collectNavFn, MENU_LIST_SEL } from '../menu-explorer';
import { toSafeBrowserExpression } from '../eval-expr';

const SEL = 'a[href], [role="menuitem"], [role="treeitem"], [role="tab"], [role="link"], li';

const DANGEROUS_SOURCE =
  '退出|注销|登出|logout|sign\\s?out|切换账号|清空|重置|修改密码|密码修改|解绑|锁屏|锁定';

/** 抽象系统形态：一级菜单（切组）+ 折叠开关（散落）+ 部件区（含危险项）+ 侧栏组 */
const HTML = `<!doctype html><html><body style="margin:0">
  <div style="left:0px;top:0px;width:1600px;height:950px;">
    <div style="left:0px;top:0px;width:1600px;height:50px;">
      <nav style="left:0px;top:0px;width:1600px;height:50px;">
        <!-- 折叠开关：裸挂在 nav 外壳下，**不在任何列表结构内**（真实 OA 形态）
             ⚠ 文案必须放在**直接文本节点**里：真实 AdminLTE 的 a.sidebar-toggle
               采集出的文本是「导航切换」（长度 4 ≥ 2）⇒ **不会被「文本过短」判据挡住**
               ⇒ 只有「结构判据（不在成组列表内）」能挡它。
               若把文案只放在 title 属性上 ⇒ textOf 不读 title ⇒ 文本为空
               ⇒ 被「文本过短」判据挡住 ⇒ **锁会变成假绿**（测不到真实机制）。 -->
        <a href="#" title="导航切换" style="left:205px;top:0px;width:41px;height:50px;">导航切换</a>
        <ul id="topMenu" style="left:246px;top:0px;width:512px;height:50px;">
          <li style="left:246px;top:0px;width:102px;height:50px;"><a href="javascript:" style="left:246px;top:0px;width:102px;height:50px;">一级甲</a></li>
          <li style="left:348px;top:0px;width:102px;height:50px;"><a href="javascript:" style="left:348px;top:0px;width:102px;height:50px;">一级乙</a></li>
          <li style="left:451px;top:0px;width:102px;height:50px;"><a href="javascript:" style="left:451px;top:0px;width:102px;height:50px;">一级丙</a></li>
          <li style="left:553px;top:0px;width:102px;height:50px;"><a href="javascript:" style="left:553px;top:0px;width:102px;height:50px;">一级丁</a></li>
          <li style="left:655px;top:0px;width:102px;height:50px;"><a href="javascript:" style="left:655px;top:0px;width:102px;height:50px;">一级戊</a></li>
        </ul>
        <ul id="top-navbar-menu" style="left:1200px;top:0px;width:400px;height:50px;">
          <li style="left:1200px;top:0px;width:99px;height:50px;"><a href="#" style="left:1200px;top:0px;width:99px;height:50px;">全屏显示</a></li>
          <li style="left:1299px;top:0px;width:68px;height:50px;"><a href="#" style="left:1299px;top:0px;width:68px;height:50px;">锁屏</a></li>
          <li style="left:1367px;top:0px;width:74px;height:50px;"><a href="#" style="left:1367px;top:0px;width:74px;height:50px;">便签</a></li>
          <li style="left:1441px;top:0px;width:80px;height:50px;"><a href="#" style="left:1441px;top:0px;width:80px;height:50px;">用户头像</a></li>
          <li style="left:1521px;top:0px;width:79px;height:50px;"><a href="#" style="left:1521px;top:0px;width:79px;height:50px;">退出</a></li>
        </ul>
      </nav>
    </div>
    <section class="sidebar" style="left:0px;top:50px;width:205px;height:900px;">
      <ul id="leftMenu" style="left:0px;top:50px;width:205px;height:900px;">
        <li style="left:0px;top:50px;width:205px;height:40px;"><a href="javascript:;" style="left:0px;top:50px;width:205px;height:40px;">侧栏项一</a></li>
        <li style="left:0px;top:90px;width:205px;height:40px;"><a href="javascript:;" style="left:0px;top:90px;width:205px;height:40px;">侧栏项二</a></li>
        <li style="left:0px;top:130px;width:205px;height:40px;"><a href="javascript:;" style="left:0px;top:130px;width:205px;height:40px;">侧栏项三</a></li>
      </ul>
    </section>
  </div>
</body></html>`;

interface Collected {
  text: string;
  href?: string;
  containerKey?: string;
}

function collect(): Collected[] {
  const dom = new JSDOM(HTML, { pretendToBeVisual: true });
  const win = dom.window as unknown as Window & typeof globalThis;
  const doc = win.document;

  const parse = (el: Element, prop: string, fb: number): number => {
    const m = (el.getAttribute('style') || '').match(new RegExp(`${prop}\\s*:\\s*(-?\\d+(?:\\.\\d+)?)px`));
    return m ? Number(m[1]) : fb;
  };
  win.Element.prototype.getBoundingClientRect = function (this: Element) {
    const width = parse(this, 'width', 80);
    const height = parse(this, 'height', 24);
    const left = parse(this, 'left', 300);
    const top = parse(this, 'top', 100);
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

  const args = {
    itemSel: SEL,
    submenuSel: 'ul, ol, [role="menu"], [role="group"], [role="tree"]',
    dangerousSource: DANGEROUS_SOURCE,
    menuListSel: MENU_LIST_SEL,
    sidebarMaxWRatio: 0.45,
    sidebarMinHRatio: 0.08,
    edgeRatio: 0.12,
    topbarMaxHRatio: 0.15,
    topbarMinWRatio: 0.35,
    minItemsPerContainer: 3,
    hostVw: 1600,
    hostVh: 950,
  };
  const expr = toSafeBrowserExpression(collectNavFn, args);
  const real = new Function('window', 'document', `return (${expr});`);
  return real(win, doc) as Collected[];
}

describe('第一次探索：非菜单控件在采集阶段即被排除（⇒ 永不点击）', () => {
  it('锁 1：折叠开关（散落在导航外壳、不在任何列表结构内）不采集 ⇒ 永不点击', () => {
    const texts = collect().map((x) => x.text);
    expect(texts, `折叠开关被采集了：${texts.join(', ')}`).not.toContain('导航切换');
  });

  it('锁 2：危险操作项（锁屏/退出）不采集 ⇒ 永不点击（会话冻结不可逆）', () => {
    const texts = collect().map((x) => x.text);
    expect(texts, `危险项被采集了：${texts.join(', ')}`).not.toContain('锁屏');
    expect(texts, `危险项被采集了：${texts.join(', ')}`).not.toContain('退出');
  });

  it('锁 3：真菜单必须被采集（一级菜单 5 项 + 侧栏组）—— 防止「为挡部件而误杀真菜单」', () => {
    const texts = collect().map((x) => x.text);
    for (const t of ['一级甲', '一级乙', '一级丙', '一级丁', '一级戊']) {
      expect(texts, `真菜单「${t}」被误杀了`).toContain(t);
    }
    for (const t of ['侧栏项一', '侧栏项二', '侧栏项三']) {
      expect(texts, `侧栏真菜单「${t}」被误杀了`).toContain(t);
    }
  });

  it('锁 4：部件区（成组列表内、但无真实导航目标）仍被采集 —— 由行为判定收口，不得静态误杀', () => {
    const texts = collect().map((x) => x.text);
    // ⚠ 部件区的项**不能**在采集阶段被静态剔除（ruoyi 顶栏「消息」所在列表项数少，
    //   静态按项数/成组剔除会误杀真部件采集）⇒ 交由 Node 侧点击行为判定收口。
    expect(texts, '部件项被静态误杀了（应由行为判定收口）').toContain('全屏显示');
  });
});
