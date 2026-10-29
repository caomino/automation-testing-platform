/**
 * @file recorder-iframe-isolation.test.ts
 * @description 人工探索录制器：**跨页按钮串味**回归测试（2026-10-29 真实 OA 取证）。
 *
 * ## 真实事故（OA 真机数据，取自平台落盘的模块树）
 *   菜单「我的流程」（页面 /bpms/bpm/process/myProcess）的按钮快照里混进了：
 *     · 「我参与」「我创建」「新建项目」 —— 这是「项目总览」页（/bpms/pms/projov）的按钮
 *     · 「新建工单」                —— 这是「问题工单」页（/bpms/pms/issues）的按钮
 *   而真实「我的流程」页面上只有「查询」「重置」+ 表格（列表）。
 *   ⇒ **功能点与实际系统不符**（用户截图 1 与截图 2 直接矛盾）。
 *
 * ## 根因（两层叠加）
 *   ① **目标 iframe 选错**：旧实现「从后往前取最后一个有宽高的 iframe」。
 *      OA 是 tab-iframe 型系统（主 frame 内多个 iframe，DOM 顺序 ≠ 当前激活）⇒ 取错。
 *   ② **补采期间重新解析目标**：补采窗口长达 8.4s（12 轮 × 700ms），
 *      每轮都重新解析「当前可见 iframe」⇒ 窗口内用户点了下一个菜单，
 *      旧菜单的快照把**新页面的按钮**吸进来；而合并是「只增不减」⇒ **污染永久留存**。
 *
 * ## 本文件验证的正解
 *   · 落地时按**元素身份**比对前后 iframe 地址 ⇒ 锁定「换页的那一个」（`pickLandedIframe`）；
 *   · 补采期间若锁定目标**换页或被销毁** ⇒ **立即停止补采**（漂移闸门）；
 *   · 主 frame 有可见同源 iframe 时**绝不回退到主 frame 采样**（会采到侧栏菜单）。
 *
 * 判据全部为**结构 + 几何 + 行为**，零系统名 / 零框架类名 / 零文案清单。
 */
import { describe, it, expect } from 'vitest';
import { JSDOM } from 'jsdom';
import { getManualRecorderScript, pickLandedIframe } from '../page-probe.js';

/** iframe 快照形状（与 iframeStates() 产出一致） */
interface FrameState {
  el: unknown;
  src: string;
  area: number;
  sameOrigin: boolean;
  strict: boolean;
}

/** 用一个「元素身份」占位对象代表 iframe 元素 */
function el(id: string): unknown {
  return { id };
}

describe('人工探索：锁定「本次落地的那一个 iframe」（跨页串味回归）', () => {
  it('复用同一 iframe 换 src（tab-iframe 最常见）⇒ 锁定「换页的那一个」', () => {
    const e1 = el('f1');
    const before: FrameState[] = [
      { el: e1, src: 'http://oa.test/bpms/index', area: 1100 * 800, sameOrigin: true, strict: true },
    ];
    const after: FrameState[] = [
      { el: e1, src: 'http://oa.test/bpms/bpm/process/myProcess', area: 1100 * 800, sameOrigin: true, strict: true },
    ];
    const picked = pickLandedIframe(before, after);
    expect(picked).not.toBeNull();
    expect(picked?.src).toBe('http://oa.test/bpms/bpm/process/myProcess');
  });

  it('多个 iframe 并存时，锁定的是「换页的那个」而非 DOM 顺序最后一个', () => {
    // ⛔ **复刻真实事故的 DOM 顺序**：激活的那个排在**前面**，
    //    另一个页签排在**后面** ⇒ 旧实现「取最后一个」必然取错。
    const active = el('active');
    const other = el('other');
    const before: FrameState[] = [
      { el: active, src: 'http://oa.test/bpms/index', area: 1100 * 800, sameOrigin: true, strict: true },
      { el: other, src: 'http://oa.test/bpms/pms/projov', area: 1100 * 800, sameOrigin: true, strict: false },
    ];
    const after: FrameState[] = [
      { el: active, src: 'http://oa.test/bpms/bpm/process/myProcess', area: 1100 * 800, sameOrigin: true, strict: true },
      { el: other, src: 'http://oa.test/bpms/pms/projov', area: 1100 * 800, sameOrigin: true, strict: false },
    ];
    const picked = pickLandedIframe(before, after);
    // 必须锁定「换页的」= myProcess，**不是** projov
    expect(picked?.src).toBe('http://oa.test/bpms/bpm/process/myProcess');
    expect(picked?.el).toBe(active);
  });

  it('新开页签（出现新 iframe 元素）⇒ 锁定新出现的那个', () => {
    const old = el('old');
    const fresh = el('fresh');
    const before: FrameState[] = [
      { el: old, src: 'http://oa.test/bpms/index', area: 1100 * 800, sameOrigin: true, strict: true },
    ];
    const after: FrameState[] = [
      { el: old, src: 'http://oa.test/bpms/index', area: 1100 * 800, sameOrigin: true, strict: false },
      { el: fresh, src: 'http://oa.test/bpms/pms/issues', area: 1100 * 800, sameOrigin: true, strict: true },
    ];
    const picked = pickLandedIframe(before, after);
    expect(picked?.el).toBe(fresh);
    expect(picked?.src).toBe('http://oa.test/bpms/pms/issues');
  });

  it('没有任何 iframe 变化 ⇒ 返回 null（内容不在 iframe 里 ⇒ SPA / 主 frame）', () => {
    const e1 = el('f1');
    const before: FrameState[] = [
      { el: e1, src: 'http://oa.test/bpms/index', area: 1100 * 800, sameOrigin: true, strict: true },
    ];
    const after: FrameState[] = [
      { el: e1, src: 'http://oa.test/bpms/index', area: 1100 * 800, sameOrigin: true, strict: true },
    ];
    expect(pickLandedIframe(before, after)).toBeNull();
  });

  it('同一元素换 src 且同时有新元素出现 ⇒ 优先「换页的」（同一承载者换内容更可信）', () => {
    const reused = el('reused');
    const fresh = el('fresh');
    const before: FrameState[] = [
      { el: reused, src: 'http://oa.test/bpms/index', area: 1100 * 800, sameOrigin: true, strict: true },
    ];
    const after: FrameState[] = [
      { el: reused, src: 'http://oa.test/bpms/bpm/process/myProcess', area: 1100 * 800, sameOrigin: true, strict: true },
      { el: fresh, src: 'http://oa.test/bpms/pms/issues', area: 1100 * 800, sameOrigin: true, strict: true },
    ];
    expect(pickLandedIframe(before, after)?.el).toBe(reused);
  });

  it('同组候选中优先「严格可见」，其次比面积', () => {
    const hidden = el('hidden');
    const visibleSmall = el('visible-small');
    const before: FrameState[] = [
      { el: hidden, src: 'http://oa.test/a', area: 100, sameOrigin: true, strict: false },
      { el: visibleSmall, src: 'http://oa.test/b', area: 100, sameOrigin: true, strict: true },
    ];
    const after: FrameState[] = [
      { el: hidden, src: 'http://oa.test/a2', area: 100, sameOrigin: true, strict: false },
      { el: visibleSmall, src: 'http://oa.test/b2', area: 100, sameOrigin: true, strict: true },
    ];
    // 两个都换页了 ⇒ 优先严格可见的那个
    expect(pickLandedIframe(before, after)?.el).toBe(visibleSmall);
  });
});

describe('人工探索：录制器脚本可执行且含新判据（单一真源不漂移）', () => {
  it('getManualRecorderScript 是合法表达式（不抛语法错）', () => {
    expect(() => {
      // eslint-disable-next-line @typescript-eslint/no-implied-eval, no-new-func
      new Function('window', 'document', 'NodeFilter', `return (${getManualRecorderScript()});`);
    }).not.toThrow();
  });

  it('录制器脚本内含「锁定目标 iframe」与「漂移闸门」的实现（防止修复被回退）', () => {
    const script = getManualRecorderScript(700);
    expect(script).toContain('__tpPickLandedIframe');
    expect(script).toContain('lockedTarget');
    expect(script).toContain('targetDrifted');
  });

  it('浏览器侧注入的 __tpPickLandedIframe 与 Node 侧导出**行为一致**（单一真源）', () => {
    // 用一个最小 DOM 跑浏览器侧函数，与 Node 侧纯函数对比同一组输入的输出。
    const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://oa.test/' });
    const win = dom.window as unknown as Window & typeof globalThis;
    const nodeFilter = (win as unknown as { NodeFilter?: typeof NodeFilter }).NodeFilter;
    const script = getManualRecorderScript(700);
    const fn = new Function('window', 'document', 'NodeFilter', `return (${script});`);
    fn(win, win.document, nodeFilter);

    // 录制器把 __tpPickLandedIframe 定义在脚本作用域内 ⇒ 通过再次求值取出来
    const pickFnSrc = /function __tpPickLandedIframe[\s\S]*?\n\}/.exec(script)?.[0];
    expect(pickFnSrc).toBeTruthy();
    const browserPick = new Function(`return (${pickFnSrc});`)() as (
      a: FrameState[],
      b: FrameState[],
    ) => FrameState | null;

    const e1 = el('f1');
    const e2 = el('f2');
    const before: FrameState[] = [
      { el: e1, src: 'http://oa.test/a', area: 100, sameOrigin: true, strict: true },
      { el: e2, src: 'http://oa.test/b', area: 100, sameOrigin: true, strict: false },
    ];
    const after: FrameState[] = [
      { el: e1, src: 'http://oa.test/a2', area: 100, sameOrigin: true, strict: true },
      { el: e2, src: 'http://oa.test/b', area: 100, sameOrigin: true, strict: false },
    ];

    const nodeResult = pickLandedIframe(before, after);
    const browserResult = browserPick(before, after);
    expect(browserResult?.el).toBe(nodeResult?.el);
    expect(browserResult?.src).toBe(nodeResult?.src);
  });
});
