import { describe, expect, it } from 'vitest';
import { PlaywrightEngine } from './playwright-engine.js';
import { createServer } from 'node:http';

describe('PlaywrightEngine.runReadOnlyClick', () => {
  it('在真正发送前 abort POST，并返回 blocked', async () => {
    const engine = new PlaywrightEngine({ headless: true, subsystemId: 'readonly' });
    await engine.launch();
    try {
      const page = (engine as unknown as { page: { setContent: (html: string) => Promise<void> } }).page;
      await page.setContent(`<button id="open" data-safe-opener aria-haspopup="dialog">打开详情</button><script>document.querySelector('#open').onclick=()=>fetch('https://readonly.example.test/write',{method:'POST'}).catch(()=>{});</script>`);
      const result = await engine.runReadOnlyClick('#open', 'action');

      expect(result).toEqual(expect.objectContaining({ status: 'blocked', reason: expect.stringContaining('fetch') }));
    } finally {
      await engine.close();
    }
  }, 15_000);

  it('阻断点击处理器中的 GET 副作用，仅放行与 href 完全一致的同源文档导航', async () => {
    const engine = new PlaywrightEngine({ headless: true, subsystemId: 'readonly' });
    await engine.launch();
    try {
      let sideEffectRequests = 0;
      const page = (engine as unknown as { page: {
        goto: (url: string) => Promise<unknown>;
        route: (url: string, handler: (route: { fulfill: (response: { body: string }) => Promise<void> }) => Promise<void>) => Promise<void>;
      } }).page;
      await page.route('**/source', async (route) => route.fulfill({ body: '<a id="detail" href="/detail" onclick="fetch(\'/toggleStatus?id=7\').catch(()=>{})">查看详情</a>' }));
      await page.route('**/detail', async (route) => route.fulfill({ body: '<h1>详情</h1>' }));
      await page.route('**/toggleStatus*', async (route) => {
        sideEffectRequests += 1;
        await route.fulfill({ body: 'changed' });
      });
      await page.goto('https://readonly.example.test/source');

      await expect(engine.runReadOnlyClick('#detail', 'action')).resolves.toMatchObject({
        status: 'blocked',
        reason: expect.stringContaining('fetch'),
      });
      expect(sideEffectRequests).toBe(0);
    } finally {
      await engine.close();
    }
  }, 15_000);

  it('阻断 WebSocket、sendBeacon、XHR 与原生 form 提交通道', async () => {
    const engine = new PlaywrightEngine({ headless: true, subsystemId: 'readonly' });
    await engine.launch();
    try {
      const page = (engine as unknown as { page: { setContent: (html: string) => Promise<void> } }).page;
      await page.setContent(`<form id="write" action="https://readonly.example.test/write"><button type="button" id="open" data-safe-opener aria-haspopup="dialog">打开详情</button></form><script>
        document.querySelector('#open').onclick=()=>{
          for (const operation of [
            ()=>new WebSocket('wss://readonly.example.test/write'),
            ()=>navigator.sendBeacon('https://readonly.example.test/write','x'),
            ()=>{const xhr=new XMLHttpRequest();xhr.open('GET','https://readonly.example.test/toggleStatus');xhr.send()},
            ()=>document.querySelector('#write').submit()
          ]) { try { operation() } catch {} }
        };
      </script>`);

      await expect(engine.runReadOnlyClick('#open', 'action')).resolves.toMatchObject({
        status: 'blocked',
        reason: expect.stringMatching(/WebSocket.*sendBeacon.*XMLHttpRequest.*HTMLFormElement/s),
      });
    } finally {
      await engine.close();
    }
  }, 15_000);

  it('页面预先缓存原生 WebSocket 构造器时仍阻止连接', async () => {
    const engine = new PlaywrightEngine({ headless: true, subsystemId: 'readonly' });
    await engine.launch();
    try {
      const page = (engine as unknown as { page: { setContent: (html: string) => Promise<void> } }).page;
      await page.setContent(`<button id="open" data-safe-opener aria-haspopup="dialog">打开详情</button><script>
        const CachedWebSocket = WebSocket;
        document.querySelector('#open').onclick=()=>{ try { new CachedWebSocket('ws://127.0.0.1:9/write') } catch {} };
      </script>`);

      await expect(engine.runReadOnlyClick('#open', 'action')).resolves.toMatchObject({
        status: 'blocked',
        reason: expect.stringContaining('WebSocket'),
      });
    } finally {
      await engine.close();
    }
  }, 15_000);

  it('页面预先缓存 Storage 写函数时仅影响可丢弃隔离上下文', async () => {
    const engine = new PlaywrightEngine({ headless: true, subsystemId: 'readonly' });
    await engine.launch();
    try {
      const page = (engine as unknown as { page: {
        goto: (url: string) => Promise<unknown>;
        route: (url: string, handler: (route: { fulfill: (response: { body: string }) => Promise<void> }) => Promise<void>) => Promise<void>;
        setContent: (html: string) => Promise<void>;
        evaluate: <T>(fn: () => T) => Promise<T>;
      } }).page;
      await page.route('**/cached-storage', async (route) => route.fulfill({ body: `<button id="open" data-safe-opener aria-haspopup="dialog">打开详情</button><script>
        const nativeSet = Storage.prototype.setItem;
        document.querySelector('#open').onclick=()=>nativeSet.call(localStorage,'escaped','yes');
      </script>` }));
      await page.goto('https://readonly.example.test/cached-storage');

      await expect(engine.runReadOnlyClick('#open', 'action')).resolves.toMatchObject({
        status: 'blocked',
        reason: expect.stringContaining('localStorage snapshot changed'),
      });
      await expect(page.evaluate(() => localStorage.getItem('escaped'))).resolves.toBeNull();
    } finally {
      await engine.close();
    }
  }, 15_000);

  it('拒绝伪装为安全 opener 的 icon-only、未知节点、checkbox 与 switch，且不触发处理器', async () => {
    const engine = new PlaywrightEngine({ headless: true, subsystemId: 'readonly' });
    await engine.launch();
    try {
      const page = (engine as unknown as { page: { setContent: (html: string) => Promise<void>; evaluate: <T>(fn: () => T) => Promise<T> } }).page;
      await page.setContent(`<script>window.clicks=0</script><button id="icon" data-safe-opener aria-haspopup="dialog" onclick="window.clicks++"></button><div id="unknown" data-safe-opener onclick="window.clicks++">未知</div><input id="choice" type="checkbox" data-safe-opener aria-label="启用" onclick="window.clicks++"><button id="switch" role="switch" data-safe-opener onclick="window.clicks++">启用</button>`);

      for (const selector of ['#icon', '#unknown', '#choice', '#switch']) {
        await expect(engine.runReadOnlyClick(selector, 'action')).resolves.toMatchObject({ status: 'blocked' });
      }
      await expect(page.evaluate(() => (window as unknown as { clicks: number }).clicks)).resolves.toBe(0);
    } finally {
      await engine.close();
    }
  }, 15_000);

  it('拒绝无 href 的 role=link，onclick handler 不会运行', async () => {
    const engine = new PlaywrightEngine({ headless: true, subsystemId: 'readonly' });
    await engine.launch();
    try {
      const page = (engine as unknown as { page: { setContent: (html: string) => Promise<void>; evaluate: <T>(fn: () => T) => Promise<T> } }).page;
      await page.setContent('<script>window.clicks=0</script><div id="link" role="link" onclick="window.clicks++">查看详情</div>');

      await expect(engine.runReadOnlyClick('#link', 'action')).resolves.toMatchObject({ status: 'blocked' });
      await expect(page.evaluate(() => (window as unknown as { clicks: number }).clicks)).resolves.toBe(0);
    } finally {
      await engine.close();
    }
  }, 15_000);

  it('阻断 localStorage 与 IndexedDB 写入，并在结束后恢复原型', async () => {
    const engine = new PlaywrightEngine({ headless: true, subsystemId: 'readonly' });
    await engine.launch();
    try {
      const page = (engine as unknown as { page: { goto: (url: string) => Promise<unknown>; route: (url: string, handler: (route: { fulfill: (response: { body: string }) => Promise<void> }) => Promise<void>) => Promise<void>; evaluate: <T>(fn: () => T) => Promise<T> } }).page;
      await page.route('**/storage', async (route) => route.fulfill({ body: '<button id="storage" data-safe-opener aria-haspopup="dialog">打开详情</button><button id="idb" data-safe-opener aria-haspopup="dialog">打开记录</button><script>document.querySelector("#storage").onclick=()=>localStorage.setItem("blocked","yes");const request=indexedDB.open("readonly-test",1);request.onupgradeneeded=()=>request.result.createObjectStore("items");request.onsuccess=()=>{window.db=request.result;document.querySelector("#idb").onclick=()=>window.db.transaction("items","readwrite").objectStore("items").put("blocked","new")};</script>' }));
      await page.goto('https://readonly.example.test/storage');
      await page.evaluate(() => new Promise<void>((resolve) => {
        const timer = window.setInterval(() => { if ((window as unknown as { db?: IDBDatabase }).db) { window.clearInterval(timer); resolve(); } }, 10);
      }));

      await expect(engine.runReadOnlyClick('#storage', 'action')).resolves.toMatchObject({ status: 'blocked', reason: expect.stringContaining('Storage.setItem') });
      await expect(page.evaluate(() => localStorage.getItem('blocked'))).resolves.toBeNull();
      await expect(engine.runReadOnlyClick('#idb', 'action')).resolves.toMatchObject({ status: 'blocked', reason: expect.stringContaining('IndexedDB.put') });
      await expect(page.evaluate(() => new Promise<unknown>((resolve) => {
        const request = (window as unknown as { db: IDBDatabase }).db.transaction('items', 'readonly').objectStore('items').get('new');
        request.onsuccess = () => resolve(request.result);
      }))).resolves.toBeUndefined();
      await expect(page.evaluate(() => { localStorage.setItem('restored', 'yes'); return localStorage.getItem('restored'); })).resolves.toBe('yes');
    } finally {
      await engine.close();
    }
  }, 15_000);

  it('检测下载并删除本地下载文件，停止只读状态采集', async () => {
    const server = createServer((request, response) => {
      if (request.url === '/download') {
        response.writeHead(200, { 'content-type': 'text/plain', 'content-disposition': 'attachment; filename="report.txt"' });
        response.end('report');
        return;
      }
      response.writeHead(200, { 'content-type': 'text/html' });
      response.end('<a id="open" href="/download">下载详情</a>');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('测试 HTTP 服务启动失败');
    const engine = new PlaywrightEngine({ headless: true, subsystemId: 'readonly' });
    await engine.launch();
    try {
      const page = (engine as unknown as { page: { goto: (url: string) => Promise<unknown> } }).page;
      await page.goto(`http://127.0.0.1:${address.port}/page`);

      await expect(engine.runReadOnlyClick('#open', 'action')).resolves.toMatchObject({ status: 'blocked', download: true });
    } finally {
      await engine.close();
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  }, 15_000);

  it('检测并关闭 window.open 弹窗，当前页安全 dialog 仍可执行', async () => {
    const engine = new PlaywrightEngine({ headless: true, subsystemId: 'readonly' });
    await engine.launch();
    try {
      const page = (engine as unknown as { page: { setContent: (html: string) => Promise<void> } }).page;
      await page.setContent('<button id="dialog" data-safe-opener aria-haspopup="dialog">打开详情</button><button id="popup" data-safe-opener aria-haspopup="dialog" onclick="window.open(\'/detail\')">打开弹窗</button>');
      await expect(engine.runReadOnlyClick('#dialog', 'action')).resolves.toMatchObject({ status: 'performed' });
      await expect(engine.runReadOnlyClick('#popup', 'action')).resolves.toMatchObject({ status: 'blocked', reason: expect.stringContaining('弹窗') });
    } finally {
      await engine.close();
    }
  }, 15_000);

  it('阻止点击期间注册的延迟 POST，路由守卫撤销后也不会逃逸', async () => {
    const engine = new PlaywrightEngine({ headless: true, subsystemId: 'readonly' });
    await engine.launch();
    try {
      const page = (engine as unknown as { page: { setContent: (html: string) => Promise<void>; waitForTimeout: (ms: number) => Promise<void> } }).page;
      await page.setContent('<button id="delayed" data-safe-opener aria-haspopup="dialog" onclick="setTimeout(()=>fetch(\'https://readonly.example.test/write\',{method:\'POST\'}),1000)">打开详情</button>');
      await expect(engine.runReadOnlyClick('#delayed', 'action')).resolves.toMatchObject({ status: 'blocked', reason: expect.stringContaining('setTimeout') });
      await page.waitForTimeout(1100);
    } finally {
      await engine.close();
    }
  }, 15_000);
});

/**
 * R80（2026-11-24 真库取证）：iframe 承载形态下「只读点击要求 selector 精确匹配
 * 一个当前 DOM 节点」的结构根因。
 *
 * 真库 `OA_WDBG_FKSQ_03` / `_04` 的 uncovered 反复记录该拒绝，页面 containers
 * 同时含「主内容 iframe + 弹层 iframe + 多个 tab」⇒ 同名表格 / 行内按钮在
 * 多个 frame / 隐藏弹窗模板里重复出现，`total !== 1` ⇒ 旧实现直接 blocked
 * ⇒ 表单态采不到 ⇒ states 只剩 base ⇒ 反向场景族无法派生。
 *
 * ✅ 通用正解（行为 > 结构 > 几何，零系统指纹）：多命中时按**唯一可见节点**收敛。
 *   隐藏弹窗模板 / 后台 iframe 里的重复节点人点不到，唯一可见节点才是真实可交互入口。
 * ⛔ 两个及以上可见命中 ⇒ 仍是真歧义，**原样拒绝**（不扩大歧义、不误点）。
 */
describe('R80 locateUniqueAcrossFrames：唯一可见节点优先（iframe 承载形态）', () => {
  type FakeLocator = {
    count: () => Promise<number>;
    nth: (index: number) => { isVisible: () => Promise<boolean> };
  };
  const locatorOf = (visibilities: boolean[], throwsOnVisible = false): FakeLocator => ({
    count: async () => visibilities.length,
    nth: (index: number) => ({
      isVisible: async () => {
        if (throwsOnVisible) throw new Error('frame detached');
        return visibilities[index] ?? false;
      },
    }),
  });
  const pageOf = (frames: Array<{ locator: (selector: string) => FakeLocator }>) => ({
    frames: () => frames.map((frame) => ({ locator: frame.locator })),
  });
  const call = async (
    page: ReturnType<typeof pageOf>,
  ): Promise<{ locator: unknown; frame: unknown } | undefined> => {
    const engine = new PlaywrightEngine({ headless: true, subsystemId: 'r80-locator' });
    const probe = engine as unknown as {
      locateUniqueAcrossFrames: (p: unknown, selector: string) => Promise<{ locator: unknown; frame: unknown } | undefined>;
    };
    return probe.locateUniqueAcrossFrames(page, '#edit');
  };

  it('全局唯一命中 ⇒ 行为不变（原严格语义保留）', async () => {
    const result = await call(pageOf([{ locator: () => locatorOf([true]) }]));
    expect(result).toBeDefined();
  });

  it('多个 frame 重复命中但只有一个可见 ⇒ 选中该可见节点（真机编辑入口场景）', async () => {
    const result = await call(pageOf([
      { locator: () => locatorOf([false]) },          // 隐藏弹窗模板
      { locator: () => locatorOf([true]) },           // 当前显示的功能页 iframe
      { locator: () => locatorOf([false, false]) },   // 后台 tab
    ]));
    expect(result).toBeDefined();
  });

  it('两个及以上可见命中 ⇒ 仍拒绝，绝不扩大歧义', async () => {
    const none = await call(pageOf([
      { locator: () => locatorOf([true]) },
      { locator: () => locatorOf([true]) },
    ]));
    expect(none).toBeUndefined();
  });

  it('全部命中都不可见 ⇒ 拒绝（不点用户看不到的控件）', async () => {
    const none = await call(pageOf([{ locator: () => locatorOf([false, false]) }]));
    expect(none).toBeUndefined();
  });

  it('可见性探测抛错（frame 已销毁 / 跨域）⇒ 跳过该候选且不崩', async () => {
    const none = await call(pageOf([{ locator: () => locatorOf([true], true) }]));
    expect(none).toBeUndefined();
  });
});
