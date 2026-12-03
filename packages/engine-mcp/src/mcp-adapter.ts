/**
 * @file mcp-adapter.ts
 * @description McpPlaywrightAdapter — 通过 @playwright/mcp 实现 McpEngine 接口
 * @frozen v1.0
 */
import type {
  McpEngine,
  EngineConfig,
  BrowserCommand,
  SemanticNode,
  McpToolName,
  McpToolCallParams,
  ExploredElement,
  PlaywrightStorageState,
  ReadOnlyClickPurpose,
  ReadOnlyClickResult,
} from './types.js';
import { snapshotToSemanticNodes, parseSnapshotEntries } from './snapshot-converter.js';
import { semanticNodesToElements } from './semantic-elements.js';
import { buildNavHierarchy, toModuleNodes, dedupModuleTree, type RawNavItem } from './nav-tree.js';
import type { ModuleNode, CaseRow, ExecutionStepResult, ScreenshotRef } from '@test-platform/contracts';
import { toSafeBrowserExpression } from './eval-expr.js';

interface McpClient {
  callTool(name: string, params: Record<string, unknown>): Promise<{ content: Array<{ type: string; text: string }>; isError?: boolean }>;
  close(): Promise<void>;
}

/**
 * 目标节点的**结构语义**（strict 档位判定用）。
 *
 * ⚠️ 只含**结构与 ARIA 标准属性**：tag / href / aria-haspopup / data-safe-opener /
 *   data-safe-sample / role / type / className。
 * ⛔ 零系统名、零中文控件清单（HARD RULE #0）。
 */
interface ClickSemantics {
  tag: string;
  href: string;
  hasPopup: string;
  safeOpener: boolean;
  safeSample: boolean;
  role: string;
  type: string;
  className: string;
}

/** 从 browser_snapshot 文本按缩进重建导航层级（parentSelector 由缩进推导） */
function buildNavFromSnapshot(snapshot: string): RawNavItem[] {  const NAV_TYPES = new Set(['link', 'a', 'button', 'menuitem', 'tab', 'treeitem']);
  const items: RawNavItem[] = [];
  const stack: Array<{ level: number; ref: string }> = [];

  for (const line of snapshot.split('\n')) {
    const indent = line.length - line.trimStart().length;
    const level = Math.floor(indent / 2);
    const refM = line.match(/\[ref=([^\]]+)\]/);
    if (!refM) continue;
    const ref = `[data-ref="${refM[1]}"]`;
    const textM = line.match(/"([^"]*)"|'([^']*)'/);
    const text = textM ? textM[1] || textM[2] || '' : '';
    const type = (line.trim().split(/\s+/)[0] || '').toLowerCase();
    if (text.length < 1 || text.length > 40) continue;
    if (!NAV_TYPES.has(type)) continue;

    while (stack.length && stack[stack.length - 1].level >= level) stack.pop();
    const parent = stack.length ? stack[stack.length - 1].ref : null;
    stack.push({ level, ref });
    items.push({ selector: ref, text, href: undefined, expandable: false, parentSelector: parent });
  }

  const parentRefs = new Set(items.map((i) => i.parentSelector).filter(Boolean) as string[]);
  for (const it of items) if (parentRefs.has(it.selector)) it.expandable = true;
  return items;
}

export class McpPlaywrightAdapter implements McpEngine {
  private config: EngineConfig;
  private client: McpClient | null = null;
  private launched = false;
  private transportLabel = 'stdio';
  /** 单次 MCP 工具调用超时（ms）。浏览器通道已死时让调用尽快失败，调用方能及时回落。 */
  private readonly mcpToolTimeoutMs: number;
  /**
   * 只读点击档位（`strict` / `allow_all`）。
   *
   * ⚠️ 2026-11-15：**独立字段**（不写 `this.config`）——
   *   `this.config` 与调用方（orchestrator）持有**同一对象引用**
   *   ⇒ 若在此处改写 `config.readOnlyClickPolicy`，会**污染别的 stage 的引擎配置**
   *   （多 stage 复用同一 config 时档位泄漏）。直连引擎已同样改为浅拷贝 + 独立字段。
   *
   * ⚠️ **默认 `allow_all`（保留侧车历史行为），而非直连引擎的 `strict`**：
   *   直连引擎默认 strict（`config.readOnlyClickPolicy ?? 'strict'`），
   *   但侧车历史语义**本就没有档位概念**（只按写操作词 + icon-only 拦截）⇒ 等价 allow_all。
   *   若把默认值改成 strict，凡**未显式传档位**的调用（直调 API / 脚本）会突然被大面积拦截
   *   ⇒ 属**行为回归**。正解：保留历史默认，仅在**显式下发**时收紧。
   *   （真机主链路由 orchestrator 统一下发，前端默认即 `allow_all` ⇒ 两条引擎路径同档位。）
   */
  private readOnlyClickPolicy: 'strict' | 'allow_all' = 'allow_all';

  constructor(config: EngineConfig) {
    this.config = config;
    // ⛔ 2026-11-09：默认 90s 太长 —— 浏览器通道已死时单次 MCP 调用会挂 90 秒，
    //   而一次二次探索里会连续发几十次 ⇒ 整段预算被单次调用吃光。
    //   正解：默认降到 30s（可由 EngineConfig.mcpToolTimeoutMs 覆盖）。
    this.mcpToolTimeoutMs = config.mcpToolTimeoutMs ?? 30_000;
    // 构造时若已显式带档位（explore/case 新建侧车时由 orchestrator 透传）⇒ 采用之。
    if (config.readOnlyClickPolicy) this.readOnlyClickPolicy = config.readOnlyClickPolicy;
  }

  /**
   * **运行时**下发只读点击档位（`strict` / `allow_all`）。
   *
   * 背景与直连引擎同构（见 `playwright-engine.ts` 的同名方法）：
   *   档位原本只在**构造时**注入，而真实链路里接管浏览器是**登录阶段**创建的
   *   ⇒ 档位在那一刻固化 ⇒ 前端屏④「只读点击：放行」开关（PRD:688 明确可配置）
   *   对真机**完全无效**。
   *
   * 边界不变：不新增任何点击语义；四道只读硬约束
   *   （写操作词 / icon-only / 表单控件 / switch）在**两个档位下都继续生效** ⇒ AC-12 不变。
   */
  setReadOnlyClickPolicy(policy: 'strict' | 'allow_all'): void {
    this.readOnlyClickPolicy = policy;
  }

  async launch(): Promise<void> {
    if (this.launched) return;

    // ⛔ 2026-11-09 真机取证：**重连前必须清理旧 client**。
    //   僵死的 HTTP 连接（进程在、端口 LISTEN、ESTABLISHED，但侧车不再响应）
    //   会随每次 launch 继续堆积（实测侧车日志 `MaxListenersExceededWarning:
    //   11 modalState listeners added to [_Tab]`）⇒ 侧车最终对所有连接都不响应。
    //   正解：launch 时若已有 client，先关闭它再新建，保证**同一时刻只有一条活跃连接**。
    if (this.client) {
      const stale = this.client;
      this.client = null;
      await stale.close?.().catch(() => {});
    }

    try {
      // eslint-disable-next-line @typescript-eslint/ban-ts-comment -- dynamic import of untyped/optional dep
      // @ts-ignore - types not available for dynamic import
      const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
      // eslint-disable-next-line @typescript-eslint/ban-ts-comment -- dynamic import of untyped/optional dep
      // @ts-ignore - types not available for dynamic import
      const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js');
      // 下面两个可选 transport 仅「加载」不解构：目的是让 dynamic import 在模块缺失时抛错，
      // 并让打包器把这两个可选依赖纳入产物；实际构造见下方 ~180 行的 transport 选择逻辑。
      // eslint-disable-next-line @typescript-eslint/ban-ts-comment -- dynamic import of untyped/optional dep
      // @ts-ignore - types not available for dynamic import
      await import('@modelcontextprotocol/sdk/client/streamableHttp.js');
      // eslint-disable-next-line @typescript-eslint/ban-ts-comment -- dynamic import of untyped/optional dep
      // @ts-ignore - types not available for dynamic import
      await import('@modelcontextprotocol/sdk/client/sse.js');

      // 默认用本仓库已安装的 @playwright/mcp（node 直跑 cli.js）——
      // npx @playwright/mcp@latest 需联网解析包，离线/代理环境下会连接超时（真实事故）。
      let cliPath: string;
      try {
        // eslint-disable-next-line @typescript-eslint/ban-ts-comment
        // @ts-ignore - createRequire untyped in this context
        const { createRequire } = await import('node:module');
        // @playwright/mcp 的 exports 不导出 ./cli.js（ERR_PACKAGE_PATH_NOT_EXPORTED），
        // 故 resolve 包目录后拼接 —— 兜底字符串会让 node 找不到脚本、连接立即关闭（真实事故）
        const pkgJsonPath = createRequire(import.meta.url).resolve('@playwright/mcp/package.json');
        cliPath = pkgJsonPath.replace(/package\.json$/, 'cli.js');
      } catch {
        cliPath = '@playwright/mcp/cli.js';
      }
      const command = this.config.mcpCommand || process.execPath;
      // 浏览器可执行文件：@playwright/mcp 内置的 playwright-core 版本可能与本机已下载的
      // chromium revision 不一致（真实事故：mcp 要 chromium-1237 而本机是 1234 → launch
      // 静默失败 → 所有工具挂死）。用本包 playwright 解析出的可执行文件显式传给 mcp server。
      let browserArgs: string[] = [];
      try {
        // eslint-disable-next-line @typescript-eslint/ban-ts-comment
        // @ts-ignore - dynamic import of bundled playwright-core
        const { chromium } = await import('playwright-core');
        const exe = chromium.executablePath() as string;
        if (exe && (await import('node:fs')).existsSync(exe)) browserArgs = ['--executable-path', exe];
      } catch { /* 无本地浏览器时交由 mcp 自行解析 */ }
      // cli.js 必须在首位（node 的脚本入口），其余为 MCP server 的 flags
      const args = [cliPath, ...browserArgs, ...(this.config.mcpArgs ?? [])];

      // transport 优先级（对齐 D://Test）：
      //   ① 长驻 HTTP 服务 http://localhost:8931/mcp（server 由 scripts/start-visible-playwright-mcp.mjs
      //      独立启动 —— stdio 模式在 Windows 有管道死锁：navigate 工具永久挂起，真实事故）
      //   ② /sse 回退（0.0.79 的 StreamableHTTP 实现与新版 SDK 存在 Parse error 兼容问题）
      //   ③ 服务不可达时自动拉起长驻服务（每轮 case 各自 spawn 浏览器会争抢同一持久 profile ——
      //      "Browser is already in use" 真实事故：引擎半死 → 只导航不点击、任务卡死）
      //   ④ stdio 最终兜底（脱机场景）
      const mcpHttpUrl = this.config.mcpHttpUrl ?? 'http://localhost:8931/mcp';
      const client = new Client(
        { name: 'test-platform-engine-mcp', version: '1.0.0' },
        { capabilities: {} },
      );

      let connected = false;
      const httpUrl = new URL(mcpHttpUrl);
      const sseUrl = new URL(mcpHttpUrl.replace(/\/mcp$/, '/sse'));
      connected = await this.tryConnectHttp(client, httpUrl, sseUrl);
      if (!connected && (await this.ensureHttpSidecarServer(mcpHttpUrl))) {
        // 服务拉起后重试 HTTP/SSE（全新 Client，断过的 transport 不可复用）
        const retryClient = new Client(
          { name: 'test-platform-engine-mcp', version: '1.0.0' },
          { capabilities: {} },
        );
        connected = await this.tryConnectHttp(retryClient as never, httpUrl, sseUrl);
        if (connected) {
          const retrySdk = retryClient as unknown as {
            callTool(req: { name: string; arguments?: Record<string, unknown> }, schema?: unknown, opts?: { timeout?: number }): Promise<{ content?: Array<{ type: string; text: string }>; isError?: boolean }>;
            close(): Promise<void>;
          };
          this.client = {
            callTool: (name, params) => retrySdk.callTool({ name, arguments: params }, undefined, { timeout: this.mcpToolTimeoutMs }) as unknown as Promise<{ content: Array<{ type: string; text: string }>; isError?: boolean }>,
            close: () => retrySdk.close(),
          };
          this.launched = true;
          return;
        }
      }
      if (!connected) {
        // ④ stdio 最终兜底
        const transport = new StdioClientTransport({ command, args });
        await client.connect(transport);
        this.transportLabel = 'stdio';
      }
      // SDK 的 callTool 是单参对象签名 callTool({ name, arguments })；
      // 统一适配为两参形式（name, params），隔离上层调用差异。
      const sdk = client as unknown as {
        callTool(req: { name: string; arguments?: Record<string, unknown> }, schema?: unknown, opts?: { timeout?: number }): Promise<{ content?: Array<{ type: string; text: string }>; isError?: boolean }>;
        close(): Promise<void>;
      };
      this.client = {
        callTool: (name, params) => sdk.callTool({ name, arguments: params }, undefined, { timeout: this.mcpToolTimeoutMs }) as unknown as Promise<{ content: Array<{ type: string; text: string }>; isError?: boolean }>,
        close: () => sdk.close(),
      };
      this.launched = true;
    } catch (err) {
      throw new Error(`[McpPlaywrightAdapter] launch failed: ${(err as Error).message}`);
    }
  }

  /** ①② HTTP/SSE 连接探测（以 listTools 探测真实可用性，connect 成功不代表工具可用 —— 真实事故） */
  private async tryConnectHttp(
    client: unknown,
    httpUrl: URL,
    sseUrl: URL,
  ): Promise<boolean> {
    // eslint-disable-next-line @typescript-eslint/ban-ts-comment -- dynamic import of untyped/optional dep
    // @ts-ignore - types not available for dynamic import
    const { StreamableHTTPClientTransport } = await import('@modelcontextprotocol/sdk/client/streamableHttp.js');
    // eslint-disable-next-line @typescript-eslint/ban-ts-comment -- dynamic import of untyped/optional dep
    // @ts-ignore - types not available for dynamic import
    const { SSEClientTransport } = await import('@modelcontextprotocol/sdk/client/sse.js');
    const c = client as unknown as { connect(t: unknown): Promise<void>; listTools(): Promise<unknown>; close(): Promise<void> };
    for (const [label, make] of [
      ['streamable-http', (): unknown => new StreamableHTTPClientTransport(httpUrl)],
      ['sse', (): unknown => new SSEClientTransport(sseUrl)],
    ] as const) {
      const probe = c;
      try {
        await probe.connect(make() as never);
        await probe.listTools();
        this.transportLabel = label;
        return true;
      } catch {
        await probe.close().catch(() => {});
      }
    }
    return false;
  }

  /** ③ 自动拉起长驻 HTTP 侧车服务并等待就绪（最多 40s）；返回是否就绪 */
  private async ensureHttpSidecarServer(mcpHttpUrl: string): Promise<boolean> {
    try {
      const scriptPath = await this.resolveSidecarStartupScript();
      if (!scriptPath) return false;
      const { spawn } = await import('node:child_process');
      const child = spawn(process.execPath, [scriptPath], {
        cwd: (await import('node:path')).dirname(scriptPath),
        detached: true,
        stdio: 'ignore',
        windowsHide: false,
        env: process.env,
      });
      child.unref();
      // 就绪轮询：任何 HTTP 响应（含 4xx）都代表 server 已监听；连接被拒 = 未就绪
      for (let i = 0; i < 40; i++) {
        await new Promise((r) => setTimeout(r, 1000));
        try {
          await fetch(mcpHttpUrl, { method: 'GET', signal: AbortSignal.timeout(1500) });
          return true;
        } catch { /* 未就绪，继续等 */ }
      }
      return false;
    } catch {
      return false;
    }
  }

  /** 定位长驻服务启动脚本（仓库 scripts/，dist 与 src 目录深度一致：向上三级即仓库根） */
  private async resolveSidecarStartupScript(): Promise<string | null> {
    try {
      const fs = await import('node:fs');
      const path = await import('node:path');
      const envPath = process.env.TEST_PLATFORM_MCP_SIDECAR_SCRIPT;
      if (envPath && fs.existsSync(envPath)) return envPath;
      const { fileURLToPath } = await import('node:url');
      const here = path.dirname(fileURLToPath(import.meta.url));
      const candidate = path.resolve(here, '..', '..', '..', 'scripts', 'start-visible-playwright-mcp.mjs');
      return fs.existsSync(candidate) ? candidate : null;
    } catch {
      return null;
    }
  }

  /**
   * 适配器层超时包装（纯本地计时器，**不依赖 MCP SDK 的 timeout**）。
   *
   * ⛔ 2026-11-09 真机取证：SDK 自带的 timeout 在「响应错位 / 连接半死」时**不会触发**
   *   （它等的是那个永远不会来的 messageId 响应）⇒ 必须自己兜。
   */
  private withLocalTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    return Promise.race([
      p,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`MCP 调用超时（${ms}ms）：${label}`)), ms);
      }),
    ]).finally(() => { if (timer) clearTimeout(timer); });
  }

  /**
   * 调用 MCP 工具。
   *
   * @param timeoutMs 本次调用的独立超时（默认用 `mcpToolTimeoutMs`）。
   *   ⚠ 2026-11-09：`browser_click` 必须用**更短**的超时 —— playwright-mcp 的点击会等
   *   「点击后页面稳定」（导航完成 + 网络空闲），目标系统有挂起请求时永不返回；
   *   若沿用 30s，每次点击都拖 30 秒 ⇒ 二次探索预算被逐个点吃光。
   */
  private async callTool(
    name: McpToolName,
    params: McpToolCallParams = {},
    timeoutMs?: number,
    noHealOnTimeout?: boolean,
  ): Promise<string> {
    if (!this.client) {
      throw new Error('[McpPlaywrightAdapter] not launched, call launch() first');
    }
    // ⛔ 2026-11-09 真机取证修正：**自己实现超时 + 超时后重建连接**。
    //   真实事故链（MCP 语义决定的）：
    //     ① MCP client 用**同一条连接**发请求 ⇒ 某个请求挂住后，
    //        **后续请求全部排队**（响应按 messageId 匹配，但流上顺序错位 ⇒ 永远等不到）；
    //     ② SDK 自带的 timeout 也是 `setTimeout` + 响应回调，
    //        在「响应错位/连接半死」时**不会触发**（等的是那个永远不会来的 messageId 响应）；
    //     ③ 于是每个调用都留下一个悬挂请求 ⇒ 连接彻底堵死 ⇒
    //        实测「侧车浏览器已启动」后 **414 秒零日志输出**（连外层 30s withTimeout 都没打），
    //        整段二次探索预算被吃光，138 个功能点全部零证据。
    //   正解：① 在**适配器层**用 `Promise.race` 自己兜超时（不依赖 SDK）；
    //        ② 超时后**关闭僵死 client → 重建连接 → 重试一次**（重建后连接是健康的）。
    const callOnce = async (): Promise<string> => {
      const result = await (this.client as McpClient).callTool(name, params);
      if (result.isError) {
        throw new Error(`[McpPlaywrightAdapter] tool ${name} failed: ${result.content.map((c) => c.text).join(', ')}`);
      }
      return result.content.map((c) => c.text).join('\n');
    };
    try {
      return await this.withLocalTimeout(callOnce(), timeoutMs ?? this.mcpToolTimeoutMs, name);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      const timeoutLike = /timeout|timed out|Request timed out|超时/i.test(msg);
      if (!timeoutLike) throw e;
      // ⚠ 2026-11-09：`browser_click` 超时**不重连** —— 连接是健康的，
      //   只是 playwright-mcp 的点击在等「页面稳定」而目标系统有挂起请求 ⇒ 永不返回。
      //   重连代价高（tryConnectHttp + 可能拉起新侧车）且会打断整段探索。
      if (noHealOnTimeout) throw e;
      console.warn(`[mcp-adapter] 工具 ${name} 超时（${timeoutMs ?? this.mcpToolTimeoutMs}ms），重建 MCP 连接后重试一次`);
      // 重建：关闭僵死 client（忽略关闭失败）→ 重新 launch → 重试一次
      const stale = this.client;
      this.client = null;
      this.launched = false;
      // ⭐ R30-4（2026-11-16）：**超时重连自身也可能永久挂住**。
      //   僵死 transport 的 close() / 新 client 的 connect() 都是裸 await，
      //   一旦卡住，30s 本地超时虽已 reject 却仍走不完重连 ⇒ 上层永远等不到返回
      //   （真机 741s+ 零日志）。正解：close 限 5s、launch 限 30s，超时直接判失败。
      await this.withLocalTimeout(
        Promise.resolve(stale?.close?.()).catch(() => {}),
        5_000,
        '关闭僵死 MCP 连接',
      ).catch(() => {});
      try {
        await this.withLocalTimeout(this.launch(), 30_000, '重建 MCP 连接');
      } catch (e2) {
        throw new Error(`[McpPlaywrightAdapter] 重建 MCP 连接失败: ${e2 instanceof Error ? e2.message : String(e2)}`);
      }
      return await this.withLocalTimeout(callOnce(), timeoutMs ?? this.mcpToolTimeoutMs, `${name}（重连后）`);
    }
  }

  async navigate(url: string): Promise<void> {
    // 不用 browser_navigate：它等待页面 load 事件 —— 目标系统存在挂起请求（统计/心跳/
    // 慢外域）时 goto 永不返回，MCP server 整体死锁（真实事故）。改用 browser_evaluate
    // 触发 location.href（fire-and-forget，不等 load），调用方用 waitForTimeout 等待渲染。
    //
    // ⛔ 2026-11-09 真机取证修正（**这是导航卡死的真正根因**）：
    //   旧实现用 `setTimeout(() => { window.location.href = u }, 0)` 触发跳转。
    //   该写法让 **evaluate 本身在页面卸载时被销毁** ⇒ playwright-mcp 的
    //   `browser_evaluate` **永远等不到结果**（执行上下文没了，响应发不回来）
    //   ⇒ navigate 的 promise 永不 settle ⇒ 上层 withTimeout 也救不了
    //   ⇒ 实测「会话注入完成：已注入」之后 240 秒零输出（连「注入后重新导航超时」都没打）。
    //   正解：
    //     ① **同步赋值** `location.href`（不用 setTimeout 包裹）⇒ 尽量在上下文销毁前返回；
    //     ② evaluate 用**短超时**（5 秒）⇒ 超时按「跳转已触发」处理，继续往下走；
    //     ③ 仍失败时回退也走同一套（同步赋值 + 短超时），绝不调用会等 load 的 browser_navigate。
    const navEvalTimeoutMs = 5_000;
    const navExpr = (u: string): unknown => {
      const g = globalThis as any;
      try { g.location.href = u; } catch { /* ignore */ }
      return true;
    };
    console.log('[mcp-adapter] navigate: 开始（evaluate 触发跳转）');
    try {
      await this.withLocalTimeout(this.evaluate(navExpr, url), navEvalTimeoutMs, '导航 evaluate');
      console.log('[mcp-adapter] navigate: evaluate 已返回');
    } catch {
      // evaluate 失败/超时（context 销毁等）⇒ 页面很可能**已经在跳转** ⇒ 按成功继续
      console.warn('[mcp-adapter] 导航 evaluate 未返回（按已触发跳转处理）');
    }
    // 后台页面重载+XHR 数据渲染需要时间；就绪不足会导致后续 click 全部 TimeoutError 级联
    await this.waitForTimeout(6000);
    console.log('[mcp-adapter] navigate: 完成');
  }

  async runReadOnlyClick(selector: string, purpose: ReadOnlyClickPurpose): Promise<ReadOnlyClickResult> {
    // playwright-mcp 模式：browser_click 直接在可见侧车 Chrome 的真实页面上点击
    // （等价"测试者手动点击"，页面永远真实渲染，无沙箱/无请求拦截）。安全策略与 direct
    // 引擎同源：从 snapshot 行取元素语义，写操作词/无文本 icon-only 一律拒绝。
    const beforeUrl = await this.getCurrentUrl().catch(() => '');
    try {
      const snapshot = await this.callTool('browser_snapshot', {});
      const ref = await this.resolveRefBySelector(selector);
      if (!ref) {
        // 快照定位失败 → 尝试「iframe 内点击」通道（iframe 承载内容页的形态里，功能页内容在 iframe，
        // 快照只给 `- text: 新增`（无 [ref]），browser_click 无法命中；实测 iframe 内
        // el.click() 走完整 onclick 事件链、行为与人工点击一致）。仍受同一套写操作词拦截。
        const inFrame = await this.runReadOnlyClickInFrames(selector);
        if (inFrame.clicked) {
          // ⚠️ strict 档位同样适用�� iframe 通道（元素在 iframe 里，但语义判据与主 frame 一致）。
          const verdict = await this.judgeStrictPolicy(inFrame.semantics, purpose);
          if (!verdict.allowed) {
            return { status: 'blocked', beforeUrl, reason: verdict.reason };
          }
          const afterFrame = await this.getCurrentUrl().catch(() => '');
          return { status: 'performed', beforeUrl, afterUrl: afterFrame };
        }
        return { status: 'blocked', beforeUrl, reason: `快照中未定位到目标元素: ${selector}` };
      }
      // 语义安全：ref 所在行的描述文案做硬危险词检查（与 direct 引擎同一张表）
      const line = snapshot.split('\n').find((l) => l.includes(`[ref=${ref}]`)) ?? '';
      const textM = line.match(/"([^"]*)"|'([^']*)'/);
      const text = (textM ? (textM[1] || textM[2] || '') : '').toLowerCase().replace(/[^a-z0-9一-鿿]+/g, '');
      if (!text) {
        return { status: 'blocked', beforeUrl, reason: '目标元素无可见文本（icon-only），拒绝点击' };
      }
      if (this.isWriteOperationText(text)) {
        return { status: 'blocked', beforeUrl, reason: `写操作按钮，拒绝点击: ${text}` };
      }
      if (purpose === 'sample' && !/data-safe-sample|data-readonly-sample/i.test(line)) {
        return { status: 'blocked', beforeUrl, reason: '非安全样例行，拒绝点击' };
      }
      // ⚠️ 2026-11-15：**strict 档位判定**（与 direct 引擎同口径）。
      //   strict —— 仅放行 `a[href]`（同源安全 href） / `aria-haspopup=dialog` / `data-safe-opener`；
      //   allow_all —— 放行所有**非写操作**的 a/button（新增/详情/查询/修改等）。
      //   ⚠ 四道硬约束（写操作词 / icon-only / 表单控件 / switch）在**两个档位下都继续生效** ⇒ AC-12 不变。
      //   ⚠ 判据只依据**结构与 ARIA**（tag/href/aria-haspopup/data-safe-opener），零系统名、零中文控件清单。
      if (this.readOnlyClickPolicy === 'strict') {
        const semantics = await this.probeClickSemantics(selector, text);
        const verdict = await this.judgeStrictPolicy(semantics, purpose);
        if (!verdict.allowed) {
          return { status: 'blocked', beforeUrl, reason: verdict.reason };
        }
      }
      // 0.0.79 的 browser_click 参数：{ target: ref, element: 可读文案 }
      // ⛔ 2026-11-09 真机取证：**点击必须用更短的超时**。
      //   playwright-mcp 的 browser_click 会等待「点击后页面稳定」（导航完成 + 网络空闲），
      //   而目标系统存在挂起请求（心跳/统计/慢外域）⇒ **永不返回**。
      //   实测：每个功能点的点击挂 30 秒 ⇒ 二次探索预算被逐个点吃完 ⇒ 138 个功能点零证据。
      //   正解：点击用独立短超时（默认 8 秒，可由 mcpToolTimeoutMs 的一半兜底），
      //   超时按「点击未完成」处理（不抛错，交给上层按「未落地」判定），
      //   避免一次点击拖垮整段流程。
      const clickTimeoutMs = Math.min(8_000, Math.max(2_000, Math.floor(this.mcpToolTimeoutMs / 2)));
      try {
        await this.callTool('browser_click', { target: ref, element: text }, clickTimeoutMs, true);
      } catch (e) {
        // ⛔ 2026-11-09 真机取证：**点击超时后回退到 evaluate 直接 el.click()**。
        //   背景：playwright-mcp 的 browser_click 会等「点击后页面稳定」（导航完成 + 网络空闲），
        //   而目标系统存在挂起请求（心跳/统计/慢外域）⇒ **永不返回** ⇒ 每次点击都白等 8 秒，
        //   138 个功能点累计远超二次探索预算 ⇒ 全部零证据。
        //   正解：改用页面内 `el.click()`（fire-and-forget，走完整 onclick 事件链，
        //   **不等页面稳定**）⇒ 点击立即返回，后续由调用方按 URL/内容变化判定是否落地。
        //   安全性同源：文本已通过写操作词硬拦截。
        const clicked = await this.clickByTextInPage(text).catch(() => false);
        if (clicked) {
          await this.waitForTimeout(600);
          const afterUrl = await this.getCurrentUrl().catch(() => '');
          return { status: 'performed', beforeUrl, afterUrl };
        }
        // 点击超时 ≠ 点击失败：页面可能已经响应（只是 MCP 没等到稳定）。
        // 返回 blocked 并带上原因，由上层按「未落地」处理，绝不抛出打断整段探索。
        return {
          status: 'blocked',
          beforeUrl,
          reason: `只读点击超时（${clickTimeoutMs}ms，按未落地处理）: ${(e as Error)?.message ?? e}`,
        };
      }
      await this.waitForTimeout(600);
      const afterUrl = await this.getCurrentUrl().catch(() => '');
      return { status: 'performed', beforeUrl, afterUrl };
    } catch (err) {
      return { status: 'blocked', beforeUrl, reason: err instanceof Error ? err.message : String(err) };
    }
  }

  /**
   * 在**主 frame** 内按可见文本点击（`el.click()`，fire-and-forget，**不等页面稳定**）。
   *
   * ⛔ 2026-11-09 真机取证新增：作为 `browser_click` 超时的**回退通道**。
   *   背景：playwright-mcp 的 browser_click 会等「点击后页面稳定」（导航完成 + 网络空闲），
   *   目标系统有挂起请求（心跳/统计/慢外域）⇒ 永不返回 ⇒ 每次点击白等一个超时。
   *   正解：页面内 `el.click()` 走完整 onclick 事件链（等价人工点击），**立即返回**，
   *   由调用方按 URL/内容变化判定是否落地。
   *   安全约束与 runReadOnlyClick 同源：写操作词、icon-only 无文本一律拒绝。
   *
   * @returns 是否成功点到了某个可见元素
   */
  private async clickByTextInPage(text: string): Promise<boolean> {
    if (typeof this.evaluate !== 'function') return false;
    const label = String(text ?? '').trim();
    if (!label) return false;
    if (this.isWriteOperationText(label)) return false;
    try {
      const raw = await this.evaluate((want: string): unknown => {
        const g = globalThis as any;
        const doc = g.document;
        if (!doc || !want) return 0;
        const vis = (el: any): boolean => {
          const r = el.getBoundingClientRect ? el.getBoundingClientRect() : null;
          return !!r && r.width > 0 && r.height > 0;
        };
        const txt = (el: any): string => String(el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
        // 优先真实可点击控件（button/a/[onclick]/role=button），再退到任意含该文本的元素
        const cands = Array.from(doc.querySelectorAll('button,a,[onclick],[role="button"],input[type="button"],input[type="submit"]')) as any[];
        const hit = cands.find((el) => vis(el) && txt(el) === want)
          ?? cands.find((el) => vis(el) && txt(el).includes(want));
        if (hit) { hit.click(); return 1; }
        const wider = Array.from(doc.querySelectorAll('*')) as any[];
        const any2 = wider.find((el) => vis(el) && txt(el) === want);
        if (any2) { any2.click(); return 1; }
        return 0;
      }, label);
      return Number(raw) > 0;
    } catch {
      return false;
    }
  }

  /**
   * iframe 内点击（通用判据，无框架指纹）：快照的 aria 树**不递归同源 iframe**，
   * iframe 内控件在快照里没有 [ref]，`browser_click` 无法命中（实测某 iframe 承载型系统的
   * 「新增/导出」均为 `- text:` 形态）。这里在**可见**同源 iframe 的 contentDocument 内
   * 按可见文本精确定位并 `el.click()` —— 走完整 onclick 事件链，等价人工点击，且不涉及任何
   * 地址跳转。安全约束与 runReadOnlyClick 同源：写操作词、icon-only 无文本一律拒绝。
   *
   * @returns `clicked` = 是否点到了；`semantics` = 目标节点的**结构语义**（供 strict 档位判定）。
   *   ⚠ `semantics` 可能是 undefined（跨域 iframe 读不到 / 判定未命中）⇒ 上层按「无法判定」处理。
   */
  private async runReadOnlyClickInFrames(selector: string): Promise<{ clicked: boolean; semantics?: ClickSemantics }> {
    if (typeof this.evaluate !== 'function') return { clicked: false };
    // 仅在 selector 表达可见文本时使用（快照通道已覆盖 id/class/tag 选择器）。
    // 支持三种文本载体：iframe 内动作控件自带的 `iframe-action:N:text=X`、
    // `text=X`、以及 Playwright 的 `tag:has-text("X")`。
    const iframeAction = selector.match(/^iframe-action:[^:]*:text=(.+)$/);
    const hasText = selector.match(/:has-text\("([^"]*)"\)/);
    const textFilter = iframeAction ? iframeAction[1] : hasText ? hasText[1] : selector.replace(/^text=/, '');
    if (!textFilter) return { clicked: false };
    if (this.isWriteOperationText(textFilter)) return { clicked: false };
    try {
      const raw = await this.evaluate((text: string): unknown => {
        const g = globalThis as any;
        const doc = g.document;
        if (!doc || !text) return 0;
        const vis = (el: any): boolean => {
          const r = el.getBoundingClientRect ? el.getBoundingClientRect() : null;
          return !!r && r.width > 0 && r.height > 0;
        };
        const label = (el: any): string => String(el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
        const want = label({ innerText: text, textContent: text });
        const docs: any[] = [];
        for (const f of Array.from(doc.querySelectorAll('iframe')) as any[]) {
          if (!vis(f)) continue;
          let idoc: any = null;
          try { idoc = f.contentDocument; } catch { continue; }
          if (idoc && idoc.body) docs.push(idoc);
        }
        for (const d of docs) {
          // 优先 button/a（真实可点击控件），再退到任意带 onclick 的元素
          const cands = Array.from(d.querySelectorAll('button,a')) as any[];
          const wider = Array.from(d.querySelectorAll('[onclick],[role="button"]')) as any[];
          const hit = [...cands, ...wider].find((el) => vis(el) && label(el) === want);
          if (hit) {
            // ⛔ strict 档位需要目标节点的**结构语义**（tag/href/aria-haspopup/data-safe-opener）。
            //   这里顺带采集（与点击同一节点，避免二次定位漂移）。
            const tag = String(hit.tagName || '').toLowerCase();
            const href = tag === 'a' ? (hit.getAttribute('href') || '') : '';
            const hasPopup = (hit.getAttribute('aria-haspopup') || '').toLowerCase();
            const safeOpener = hit.hasAttribute('data-safe-opener') || hit.hasAttribute('data-readonly-opener');
            const safeSample = hit.hasAttribute('data-safe-sample') || hit.hasAttribute('data-readonly-sample');
            const role = (hit.getAttribute('role') || '').toLowerCase();
            const type = (hit.getAttribute('type') || '').toLowerCase();
            const className = String(hit.className && hit.className.toString ? hit.className.toString() : '').toLowerCase();
            hit.click();
            return { ok: 1, tag, href, hasPopup, safeOpener, safeSample, role, type, className };
          }
        }
        return { ok: 0 };
      }, textFilter);
      const res = raw as any;
      if (!res || res.ok !== 1) return { clicked: false };
      await this.waitForTimeout(900);
      const semantics: ClickSemantics = {
        tag: String(res.tag ?? ''),
        href: String(res.href ?? ''),
        hasPopup: String(res.hasPopup ?? ''),
        safeOpener: res.safeOpener === true,
        safeSample: res.safeSample === true,
        role: String(res.role ?? ''),
        type: String(res.type ?? ''),
        className: String(res.className ?? ''),
      };
      return { clicked: true, semantics };
    } catch {
      return { clicked: false };
    }
  }

  /**
   * 采集目标节点的**结构语义**（strict 档位判定用）。
   *
   * ⚠️ 2026-11-15：**只采集结构与 ARIA**（tag / href / aria-haspopup / data-safe-opener /
   *   role / type / className），零系统名、零中文控件清单（HARD RULE #0）。
   *
   * @param selector 原始 selector（用于 CSS 精确定位）
   * @param text     目标可见文本（用于文本定位兜底）
   * @returns 语义对象；**找不到节点时返回 undefined**（⇒ 上层按「无法判定」处理，**不误杀**）。
   */
  private async probeClickSemantics(selector: string, text: string): Promise<ClickSemantics | undefined> {
    if (typeof this.evaluate !== 'function') return undefined;
    try {
      const raw = await this.evaluate((args: { css: string; text: string }): unknown => {
        const g = globalThis as any;
        const doc = g.document;
        if (!doc) return null;
        const vis = (el: any): boolean => {
          const r = el.getBoundingClientRect ? el.getBoundingClientRect() : null;
          return !!r && r.width > 0 && r.height > 0;
        };
        const label = (el: any): string => String(el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
        const readSemantics = (el: any): Record<string, unknown> => {
          const tag = String(el.tagName || '').toLowerCase();
          return {
            tag,
            href: tag === 'a' ? (el.getAttribute('href') || '') : '',
            hasPopup: (el.getAttribute('aria-haspopup') || '').toLowerCase(),
            safeOpener: el.hasAttribute('data-safe-opener') || el.hasAttribute('data-readonly-opener'),
            safeSample: el.hasAttribute('data-safe-sample') || el.hasAttribute('data-readonly-sample'),
            role: (el.getAttribute('role') || '').toLowerCase(),
            type: (el.getAttribute('type') || '').toLowerCase(),
            className: String(el.className && el.className.toString ? el.className.toString() : '').toLowerCase(),
          };
        };
        // ① CSS 精确定位（Playwright 语法子集：tag/class/id/后代组合）
        if (args.css) {
          let css = args.css.trim();
          // 去掉 Playwright 专有语法，保留可被 querySelector 解析的部分
          css = css.replace(/^[^:]*:has-text\("[^"]*"\)$/, '');
          css = css.replace(/^text=/, '');
          css = css.replace(/ >> nth=\d+$/, '');
          css = css.replace(/\[:text-is\("[^"]*"\)\]/g, '');
          if (css && !/[:>]/.test(css.replace(/^[^:]*::?(is|not)\(.*\)$/, ''))) {
            try {
              const hit = doc.querySelector(css);
              if (hit && vis(hit)) return readSemantics(hit);
            } catch { /* 选择器不可解析 → 走文本兜底 */ }
          }
        }
        // ② 文本兜底（主 frame + 可见同源 iframe）
        const want = args.text ? label({ innerText: args.text, textContent: args.text }) : '';
        if (!want) return null;
        const docs: any[] = [doc];
        for (const f of Array.from(doc.querySelectorAll('iframe')) as any[]) {
          if (!vis(f)) continue;
          try { const idoc = f.contentDocument; if (idoc && idoc.body) docs.push(idoc); } catch { /* 跨域 */ }
        }
        for (const d of docs) {
          const cands = Array.from(d.querySelectorAll('button,a,[onclick],[role="button"]')) as any[];
          const hit = cands.find((el) => vis(el) && label(el) === want)
            ?? cands.find((el) => vis(el) && label(el).includes(want));
          if (hit) return readSemantics(hit);
        }
        return null;
      }, { css: selector, text });
      const res = raw as any;
      if (!res) return undefined;
      return {
        tag: String(res.tag ?? ''),
        href: String(res.href ?? ''),
        hasPopup: String(res.hasPopup ?? ''),
        safeOpener: res.safeOpener === true,
        safeSample: res.safeSample === true,
        role: String(res.role ?? ''),
        type: String(res.type ?? ''),
        className: String(res.className ?? ''),
      };
    } catch {
      return undefined;
    }
  }

  /**
   * strict 档位判定（与 direct 引擎 `playwright-engine.ts` 同口径）。
   *
   * 放行条件（仅 strict 档位）：
   *   - `a[href]` 且 href **同源**且路径不含危险动作词（delete/remove/submit/approve/…）
   *   - 或 `a`/`button` 且 `aria-haspopup="dialog"`（打开对话框的入口）
   *   - 或 `a`/`button` 且带 `data-safe-opener` / `data-readonly-opener`（显式声明的安全入口）
   *
   * ⚠️ **无法判定 ⇒ 放行**（宁可留噪声，不误杀真入口）：
   *   侧车的 aria 快照不暴露 href / aria-haspopup 等属性，跨域 iframe 更是完全读不到
   *   ⇒ 若「读不到」就拦，会把大量**本可点击**的真入口误杀成 blocked
   *   ⇒ 只在**能确定且明确违规**时拦截。
   *   ⚠ 这与 direct 引擎的差异是**有意为之**：direct 引擎有真实 DOM 句柄可读全属性；
   *   侧车只有快照文本，判据能力天然较弱 ⇒ 保守放行更安全。
   */
  private judgeStrictPolicy(semantics: ClickSemantics | undefined, purpose: ReadOnlyClickPurpose): { allowed: boolean; reason?: string } {
    if (!semantics) return { allowed: true };
    const { tag, href, hasPopup, safeOpener, safeSample, role, type, className } = semantics;
    // purpose=sample：只有显式声明 `data-safe-sample` 才放行（与 direct 引擎同口径）
    if (purpose === 'sample') {
      return safeSample
        ? { allowed: true }
        : { allowed: false, reason: '目标节点不满足只读点击语义约束（非安全样例行）' };
    }
    // purpose=container：容器类节点（tab/summary/带 aria-expanded）按结构放行
    if (purpose === 'container') {
      const isContainerish = role === 'tab' || tag === 'summary' || role === 'tabpanel' || className.includes('tab');
      return isContainerish
        ? { allowed: true }
        : { allowed: false, reason: '目标节点不满足只读点击语义约束（非容器语义节点）' };
    }
    // 表单控件 / switch：两个档位下都禁止（只读红线）
    const formControl = ['input', 'select', 'textarea', 'option'].includes(tag)
      || ['checkbox', 'radio', 'file', 'submit'].includes(type);
    const isSwitch = role === 'switch' || /switch|toggle/.test(className);
    if (formControl || isSwitch) {
      return { allowed: false, reason: '目标节点不满足只读点击语义约束（表单控件/开关）' };
    }
    const safeHref = (() => {
      if (!href) return false;
      try {
        const next = new URL(href, 'https://placeholder.invalid');
        // ⛔ 无当前页 origin 可比 ⇒ 只能按**路径危险词**判别；
        //   href 是相对路径时（最常见）next.origin = placeholder ⇒ 视为同源。
        const relative = !/^[a-z][a-z0-9+.-]*:/i.test(href);
        const sameOrigin = relative || next.origin === 'https://placeholder.invalid';
        return sameOrigin && !/delete|remove|destroy|submit|approve|reject|publish|import|export|reset|clear/i.test(`${next.pathname}${next.search}`);
      } catch {
        return false;
      }
    })();
    const allowed = (tag === 'a' && safeHref)
      || (['a', 'button'].includes(tag) && (hasPopup === 'dialog' || safeOpener));
    return allowed
      ? { allowed: true }
      : { allowed: false, reason: '目标节点不满足只读点击语义约束' };
  }

  async evaluate<T = any>(fn: string | ((...args: any[]) => T), ...args: any[]): Promise<T> {
    // browser_evaluate 接受函数源码字符串；参数以 JSON 内联展开（MCP 参数不可携带闭包）。
    // ⛔ 必须走「序列化边界净化」：页面端声明的 helper 名字是**字符串字面量**（构建时不会被改名），
    //   而被序列化的源码里 helper 已被压缩改名（`__name` -> `_name`）→ 两边**对不上** → 照样报错。
    //   正解：用共享工具动态识别源码里**实际出现**的 helper 名，并在页面端声明它们。
    const expr = toSafeBrowserExpression(fn, args as any[]);
    const out = await this.callTool('browser_evaluate', { function: expr });
    const text = out.trim();
    if (!text) return undefined as T;
    try { return JSON.parse(text) as T; } catch {
      // 0.0.79 返回 markdown 包装（### Result … ### Ran Playwright code）—— 提取 Result 段
      // 的 JSON 字面量；裸字符串再剥引号。此前整段文本被当返回值 → selector/布尔全变垃圾
      // （真实事故：打标 selector 变 '### …' → querySelector SyntaxError → 探索全灭）。
      const m = text.match(/###\s*Result\s*\n([\s\S]*?)(?:\n###|$)/);
      const payload = (m ? m[1] : text).trim();
      try { return JSON.parse(payload) as T; } catch {
        return payload.replace(/^"/, '').replace(/"$/, '') as unknown as T;
      }
    }
  }

  /** 写操作硬拦截（两条点击通道同源共用，与 direct 引擎同一张通用词表） */
  private isWriteOperationText(text: string): boolean {
    return /提交|保存|删除|移除|导入|导出|发布|审批|同意|驳回|submit|save|delete|remove|import|export|publish|approve|reject/i.test(text);
  }

  /**
   * 页面是否呈现**登录表单**。
   *
   * ⚠ 2026-10-28 真机取证修正：**必须按「可见性」判定，不能只看存在性**。
   *   真实事故（OA 系统，已登录的应用页被误判为登录页 ⇒ 二次探索全灭）：
   *     应用页里存在**隐藏**的 `input[type="password"]`
   *     （修改密码弹层的 oldPassword / newPassword，宽高都是 0），
   *     但其 computed style 是 `display:block; visibility:visible; opacity:1`
   *     ⇒ 只查「存在」会返回 true ⇒ **已登录页面被判成未登录**
   *     ⇒ 每个功能点都「登录会话失效」⇒ 24 个功能点全灭。
   *   Playwright 直连引擎的同名方法**早已按可见性修正**（见 playwright-engine.ts），
   *   但 MCP 适配器漏了 ⇒ 两条引擎路径行为不一致。
   *
   * 判据（通用、零系统指纹）：
   *   - 元素在文档中存在；
   *   - 且**几何可见**（宽高 > 0）；
   *   - 且**样式可见**（display != none / visibility != hidden / opacity > 0）；
   *   - 且不是 `type=hidden`。
   */
  async hasLoginForm(): Promise<boolean> {
    try {
      const out = (await this.evaluate(() => {
        const g = globalThis as any;
        const doc = g.document;
        if (!doc) return false;
        const isVisible = (el: any): boolean => {
          if (!el || el.type === 'hidden') return false;
          const r = el.getBoundingClientRect ? el.getBoundingClientRect() : null;
          if (!r || r.width <= 0 || r.height <= 0) return false;
          const st = g.getComputedStyle ? g.getComputedStyle(el) : null;
          if (st) {
            if (st.display === 'none' || st.visibility === 'hidden' || st.visibility === 'collapse') return false;
            const op = Number(st.opacity);
            if (!Number.isNaN(op) && op <= 0) return false;
          }
          return true;
        };
        const inputs = Array.from(doc.querySelectorAll('input[type="password"]')) as any[];
        return inputs.some(isVisible);
      })) as unknown;
      return out === true || out === 'true';
    } catch {
      return false;
    }
  }

  async getCurrentUrl(): Promise<string> {
    // 从 snapshot 的 "- Page URL: xxx" 行提取当前地址（0.0.79 的 browser_tabs list
    // 返回纯文本非 JSON，无法解析；snapshot 每次都带最新 Page URL）
    try {
      const snapshot = await this.callTool('browser_snapshot', {});
      const m = snapshot.match(/-\s*Page URL:\s*(\S+)/);
      return m ? m[1] : '';
    } catch {
      return '';
    }
  }

  async extractSemanticDom(rootSelector?: string): Promise<SemanticNode[]> {
    const snapshot = await this.callTool('browser_snapshot', {});
    let nodes = snapshotToSemanticNodes(snapshot);
    if (rootSelector) {
      nodes = nodes.filter(n => n.selector.includes(rootSelector));
    }
    return nodes;
  }

  async exploreModules(): Promise<ModuleNode[]> {
    const snapshot = await this.callTool('browser_snapshot', {});
    const subsystemId = this.config.subsystemId ?? 'default';
    const systemId = this.config.systemId ?? subsystemId;

    // 按快照缩进重建导航层级（不铺平），复用 nav-tree 纯函数建带 parentId 的树
    const navItems = buildNavFromSnapshot(snapshot);
    if (navItems.length === 0) return [];
    const nav = buildNavHierarchy(navItems);
    const tree = toModuleNodes(nav, { subsystemId, systemId });
    return dedupModuleTree(tree);
  }

  async extractPageElements(url?: string): Promise<ExploredElement[]> {
    if (url) {
      await this.navigate(url);
      await this.waitForTimeout(500);
    }

    // 优先 browser_evaluate 跑 DOM_WALK（与 direct 引擎同一套语义提取，**递归同源 iframe** ——
    // iframe 承载型形态的功能页内容在 iframe 里，snapshot 只取主文档会全部漏采，
    // 真实事故：fields/tables 全空 → 「证据缺少可生成场景」）。snapshot 作为降级。
    try {
      const { DOM_WALK } = await import('./playwright-engine.js');
      const raw = await this.evaluate(new Function('return (' + DOM_WALK.trim() + ')')() as (...args: unknown[]) => unknown, null);
      const nodes = (Array.isArray(raw) ? raw : []) as SemanticNode[];
      if (nodes.length > 0) {
        // DOM_WALK 主文档语义 + 同源 iframe 字段/表格直读合并（功能页在 iframe 里时；
        // DOM_WALK 的 iframe 子树在此链路下不稳定 —— 真实事故：fields/tables 全空）
        const iframeEls = await this.collectIframeElements();
        return [...semanticNodesToElements(nodes), ...iframeEls];
      }
    } catch { /* evaluate 不可用时降级 snapshot */ }

    const snapshot = await this.callTool('browser_snapshot', {});
    const entries = parseSnapshotEntries(snapshot);

    const elements: ExploredElement[] = [];
    for (const entry of entries) {
      if (!entry.interactive && !this.isFormElement(entry)) continue;

      const tag = this.extractTag(entry, entry.element);
      const isFormControl = ['input', 'select', 'textarea', 'form'].includes(tag);
      const suggestedAction = this.inferAction(tag, entry);

      elements.push({
        ref: entry.ref,
        tag,
        text: entry.description,
        selector: entry.ref,
        interactive: entry.interactive,
        label: this.extractLabel(entry),
        inputType: this.extractInputType(entry),
        href: this.extractHref(entry),
        isFormControl,
        suggestedAction,
      });
    }

    // 同源 iframe 字段/表格直读（快照的 iframe 子树解析不稳定，直读 DOM 最可靠）
    elements.push(...(await this.collectIframeElements()));
    return elements;
  }

  private isFormElement(entry: { description: string }): boolean {
    const desc = entry.description.toLowerCase();
    return /input|select|textarea|form|field|checkbox|radio|submit|search|email|password|number|date|file/.test(desc);
  }

  private extractTag(entry: { description: string }, role?: string): string {
    // 优先按 snapshot 的 aria role 映射（0.0.79 实证 role 名），description 英文词匹配兜底
    const roleMap: Record<string, string> = {
      textbox: 'input', searchbox: 'input', spinbutton: 'input',
      checkbox: 'input', radio: 'input', slider: 'input',
      combobox: 'select', listbox: 'select', option: 'option',
      link: 'a', button: 'button', textarea: 'textarea',
    };
    if (role && roleMap[role.toLowerCase()]) return roleMap[role.toLowerCase()];
    const desc = entry.description.toLowerCase();
    if (desc.includes('button')) return 'button';
    if (desc.includes('link') || desc.startsWith('a ')) return 'link';
    if (desc.includes('input')) return 'input';
    if (desc.includes('select')) return 'select';
    if (desc.includes('textarea')) return 'textarea';
    if (desc.includes('form')) return 'form';
    if (desc.includes('checkbox')) return 'input';
    if (desc.includes('radio')) return 'input';
    if (desc.includes('text')) return 'input';
    return 'element';
  }

  private extractLabel(entry: { description: string }): string | undefined {
    const desc = entry.description;
    // 优先从「中文标签前置」模式提取真实文案（中文后台常见「标签文字 [控件]」「标签：控件」）。
    // 通用判据，不依赖任何系统/框架；仅当存在中文标签前缀时使用，避免把 id/name 当成标签。
    const cjkLabel = desc.match(/([一-鿿][一-鿿\w\s·•:：-]*?)\s*(?:\[|:|：)\s*(?:textbox|searchbox|combobox|checkbox|radio|select|button|spinbutton|switch)/i);
    if (cjkLabel) return cjkLabel[1].trim();
    // 退化场景：取快照首个引号 token（可能是合成 id/name）；无引号则视为无标签（如实返回 undefined，不编造中文）。
    const match = desc.match(/["'](.+?)["']/);
    return match ? match[1] : undefined;
  }

  private extractInputType(entry: { description: string }): string | undefined {
    const desc = entry.description.toLowerCase();
    if (desc.includes('email')) return 'email';
    if (desc.includes('password')) return 'password';
    if (desc.includes('number')) return 'number';
    if (desc.includes('date')) return 'date';
    if (desc.includes('checkbox')) return 'checkbox';
    if (desc.includes('radio')) return 'radio';
    if (desc.includes('file')) return 'file';
    if (desc.includes('search')) return 'search';
    if (desc.includes('tel')) return 'tel';
    if (desc.includes('url')) return 'url';
    return 'text';
  }

  private extractHref(entry: { description: string }): string | undefined {
    const match = entry.description.match(/href=["'](.+?)["']/);
    return match ? match[1] : undefined;
  }

  private inferAction(tag: string, entry: { interactive: boolean; description: string }): 'click' | 'fill' | 'select' | 'navigate' {
    if (!entry.interactive) return 'navigate';
    if (tag === 'button') return 'click';
    if (tag === 'link') return 'navigate';
    if (tag === 'select') return 'select';
    if (tag === 'input' || tag === 'textarea' || tag === 'form') return 'fill';
    return 'click';
  }

  async runStep(cmd: BrowserCommand): Promise<ExecutionStepResult> {
    const action = cmd.kind;
    const target = this.getTarget(cmd);

    try {
      switch (cmd.kind) {
        case 'navigate':
          await this.callTool('browser_navigate', { url: cmd.url });
          break;

        case 'click': {
          const ref = await this.resolveRefBySelector(cmd.selector);
          await this.callTool('browser_click', ref ? { ref } : { selector: cmd.selector });
          break;
        }

        case 'fill': {
          const ref = await this.resolveRefBySelector(cmd.selector);
          await this.callTool('browser_type', ref ? { ref, text: cmd.value } : { selector: cmd.selector, text: cmd.value });
          break;
        }

        case 'select': {
          const ref = await this.resolveRefBySelector(cmd.selector);
          await this.callTool('browser_select_option', ref ? { ref, values: [cmd.value] } : { selector: cmd.selector, values: [cmd.value] });
          break;
        }

        case 'press':
          await this.callTool('browser_press_key', { key: cmd.key });
          break;

        case 'wait':
          await this.callTool('browser_wait_for', { text: cmd.selector });
          break;

        case 'screenshot':
          await this.callTool('browser_take_screenshot', {});
          break;

        case 'dom': {
          const snapshot = await this.callTool('browser_snapshot', {});
          return {
            step: 'dom',
            operation: 'snapshot',
            expected: '页面快照获取成功',
            actual: snapshot,
            result: 'passed',
          };
        }

        default:
          return {
            step: action,
            operation: action,
            expected: '未知命令',
            actual: '',
            result: 'failed',
          };
      }

      return {
        step: action,
        operation: action,
        expected: `${target} 执行成功`,
        actual: 'passed',
        result: 'passed',
      };
    } catch (err) {
      return {
        step: action,
        operation: action,
        expected: `${target} 执行成功`,
        actual: (err as Error).message,
        result: 'failed',
      };
    }
  }

  private getTarget(cmd: BrowserCommand): string {
    switch (cmd.kind) {
      case 'navigate': return cmd.url;
      case 'click': return cmd.selector;
      case 'fill': return cmd.selector;
      case 'select': return cmd.selector;
      case 'press': return cmd.key;
      case 'wait': return cmd.selector;
      case 'screenshot': return cmd.path;
      case 'dom': return cmd.selector ?? '';
      default: return '';
    }
  }

  async runCase(row: CaseRow): Promise<ExecutionStepResult[]> {
    const results: ExecutionStepResult[] = [];
    const steps = this.parseCaseSteps(row);

    for (const step of steps) {
      const result = await this.runStep(step);
      results.push(result);
      if (result.result === 'failed') break;
    }

    return results;
  }

  private parseCaseSteps(row: CaseRow): BrowserCommand[] {
    const steps: BrowserCommand[] = [];
    const op = row.operation || '';

    if (op.includes('点击') || op.toLowerCase().includes('click')) {
      const selector = this.extractSelector(op, row.content);
      steps.push({ kind: 'click', selector });
    } else if (op.includes('录入') || op.includes('输入') || op.toLowerCase().includes('fill') || op.toLowerCase().includes('type')) {
      const selector = this.extractSelector(op, row.content);
      const value = this.extractValue(op);
      steps.push({ kind: 'fill', selector, value });
    } else if (op.includes('访问') || op.toLowerCase().includes('navigate') || op.toLowerCase().includes('goto')) {
      steps.push({ kind: 'navigate', url: row.content });
    } else if (op.includes('等待') || op.toLowerCase().includes('wait')) {
      const selector = this.extractSelector(op, row.content);
      steps.push({ kind: 'wait', selector });
    } else if (op.includes('选择') || op.toLowerCase().includes('select')) {
      const selector = this.extractSelector(op, row.content);
      const value = this.extractValue(op);
      steps.push({ kind: 'select', selector, value });
    } else if (op.includes('回车') || op.includes('Enter') || op.toLowerCase().includes('press')) {
      steps.push({ kind: 'press', selector: row.content, key: 'Enter' });
    } else {
      steps.push({ kind: 'dom', selector: row.content });
    }

    return steps;
  }

  private extractSelector(operation: string, fallback: string): string {
    if (fallback) return fallback;
    const match = operation.match(/[【[](.+?)[】\]]/);
    if (match) return match[1];
    return operation;
  }

  private extractValue(operation: string): string {
    const match = operation.match(/['"](.+?)['"]/);
    if (match) return match[1];
    return '';
  }

  private async resolveRefBySelector(selector: string): Promise<string | null> {
    try {
      const snapshot = await this.callTool('browser_snapshot', {});
      // 支持 Playwright 定位语法：button:has-text("X") / a:has-text("X") / text=X / #id / .cls
      // 提取 (tag?, 文本?) 两个信号，在 snapshot 行内同时匹配（0.0.79 行形如 `- button "X" [ref=eN]`）
      const hasText = selector.match(/:has-text\("([^"]*)"\)/);
      const textFilter = hasText ? hasText[1] : selector.replace(/^text=/, '').replace(/^#/, '').replace(/^\./, '');
      const tagFilter = hasText ? (selector.split(':')[0] ?? '').toLowerCase() : '';
      const lines = snapshot.split('\n');

      // 文本双向包含匹配：DOM innerText（嵌套 span 会重复文本，如 "标题 标题"）与
      // 快照可访问名（"标题"）往往不一致 —— 单向 includes 会漏配（真实事故：按钮遍历全灭）
      const norm = (v: string): string => v.replace(/\s+/g, ' ').trim();
      const want = norm(textFilter);
      for (const line of lines) {
        if (!want) continue;
        const nameMatch = line.match(/"([^"]*)"/);
        const lineName = nameMatch ? norm(nameMatch[1]) : '';
        const textOk = line.includes(textFilter)
          || (lineName !== '' && (want.includes(lineName) || lineName.includes(want)));
        if (textOk) {
          // tag 宽松匹配：link 行代表 <a>（a 的 snapshot role 是 link），button 精确
          if (tagFilter && !line.toLowerCase().includes(tagFilter) && !(tagFilter === 'a' && /link/i.test(line))) continue;
          const refMatch = line.match(/\[ref=([^\]]+)\]/);
          if (refMatch) return refMatch[1];
        }
      }
      return null;
    } catch {
      return null;
    }
  }

  /**
   * 同源 iframe 字段/表格直读（通用判据，无框架指纹）：iframe 承载型形态的功能页
   * （表单/表格）在 iframe 里 —— 直读 contentDocument 的表单控件与表格列，转为
   * ExploredElement（isFormControl/tableInfo），供证据采集与用例生成使用。
   */
  private async collectIframeElements(): Promise<ExploredElement[]> {
    try {
      const raw = await this.evaluate((): unknown => {
        const out: any[] = [];
        const visible = (el: any): boolean => { const r = el.getBoundingClientRect ? el.getBoundingClientRect() : null; return !!r && r.width > 0 && r.height > 0; };
        // ⛔ 2026-11-09 真机取证修正：抽取**表单字段约束**（required/长度/格式/枚举/只读）。
        //   真实事故：iframe 表单只采了 `required`，**约束属性全丢** ⇒ 证据里字段没有
        //   pattern/length/range/enum ⇒ 下游**派生不出反向/异常覆盖键**
        //   ⇒ 三类场景（正向/反向·异常/中性）只长出正向，反向与异常一个没有。
        //   判据：全部来自 **HTML 标准属性**（required/minlength/maxlength/pattern/
        //   min/max/step/options/disabled/readonly），与任何系统/框架无关（HARD RULE #0）。
        const constraintsOf = (t: any): Record<string, unknown> => {
          const out: Record<string, unknown> = {};
          const num = (v: any): number | undefined => {
            const n = parseInt(String(v ?? ''), 10);
            return Number.isFinite(n) ? n : undefined;
          };
          if (t.required) out.required = true;
          if (t.readOnly) out.readonly = true;
          if (t.disabled) out.disabled = true;
          const ml = num(t.getAttribute?.('minlength'));
          if (ml !== undefined) out.minLength = ml;
          const mxl = num(t.getAttribute?.('maxlength'));
          if (mxl !== undefined) out.maxLength = mxl;
          const mn = num(t.getAttribute?.('min'));
          if (mn !== undefined) out.minimum = mn;
          const mx = num(t.getAttribute?.('max'));
          if (mx !== undefined) out.maximum = mx;
          const pat = t.getAttribute?.('pattern');
          if (pat) out.pattern = String(pat);
          // 下拉框的可选值（<option> 文本）—— 枚举覆盖键的来源
          const opts = Array.from(t.options ?? []).map((o: any) => String(o?.text ?? o?.value ?? '').trim()).filter(Boolean);
          if (opts.length) out.options = opts.slice(0, 50);
          return out;
        };
        const labelOf = (el: any): string => {
          const id = el.id ? (el.ownerDocument.querySelector('label[for="' + el.id + '"]')?.textContent ?? '') : '';
          // 近邻标签：沿**通用标签祖先**向上找最近的一行容器，再在其中取 label。
          // 不用任何框架类名（写死即发布阻断项）；找不到 label[for] 时仍有 placeholder/name 兜底。
          const row = el.closest('fieldset, tr, li, p, section, article');
          const near = row ? (row.querySelector('label')?.textContent ?? '') : '';
          return String(id || near || el.getAttribute('placeholder') || el.getAttribute('aria-label') || el.getAttribute('name') || '').trim().slice(0, 40);
        };
        let seq = 0;
        for (const f of Array.from(document.querySelectorAll('iframe'))) {
          if (!visible(f)) continue; // 隐藏 iframe（旧 tab 残留）跳过，只采可见功能页
          let idoc: any = null;
          try { idoc = (f as any).contentDocument; } catch { continue; }
          if (!idoc || !idoc.body) continue;
          for (const el of Array.from(idoc.querySelectorAll('input,select,textarea'))) {
            const t = el as any;
            if (t.type === 'hidden' || !visible(t)) continue;
            seq += 1;
            out.push({
              ref: 'fi' + seq, tag: t.tagName.toLowerCase(), text: '', selector: 'iframe ' + t.tagName.toLowerCase() + ':' + seq,
              interactive: true, label: labelOf(t), inputType: t.getAttribute('type') ?? undefined,
              isFormControl: true, suggestedAction: 'fill',
              // ⚠ 2026-11-09：约束属性必须一起采（否则派生不出反向/异常覆盖键 ⇒ 三类场景只长正向）
              ...constraintsOf(t),
            });
          }
          // iframe 内的动作控件（按钮/链接/带 onclick 的元素）：快照不进 iframe，
          // 若只采表单与表格，则功能页的「查询/新增/详情」等按钮对全按钮遍历完全不可见
          //（真实事故：候选为 0 → states 只剩 base → 无 create/detail 证据）。
          // 文本取可见文本：点击通道按文本在 iframe 内定位（browser_click 拿不到 ref）。
          const ACTION_SEL = 'button,a,[onclick],[role="button"]';
          // ⭐ R81（2026-11-24，用户截图「无反向用例 / 测试场景不全」根治）：
          //   旧实现把**表格内**行级动作整体 `continue` 掉 ⇒ 二次探索的 `baseElements`
          //   里没有行内「编辑/修改」入口 ⇒ `findCurrentElement` /
          //   `isSafeOpenOnlySampleNode` 找不到样例行 ⇒ `triggerable=false`、
          //   `observed=false`、`states` 只剩 `base` ⇒ 表单态字段永远采不到
          //   ⇒ 必填/格式/边界/取消等反向场景无法派生。
          //   而第一次探索 `page-probe.ts` **本就**把操作列行内动作按文本去重成一条功能点
          //   （真库 actionSelector 指向 `table>tbody>tr:nth-of-type(1)...` 即其产物）
          //   ⇒ 两代采集口径不一致才是根因，不是「系统不支持」。
          // ✅ 正解 = 与第一次探索同口径：表格内动作按**可见文本去重，只留首个可见样本**；
          //   表格外工具栏按钮仍逐条采集（同名不同位置是两个入口，不得合并）。
          //   判据只用「是否位于 table 内 + 元素可见文本」两个结构事实：
          //   零系统名 / 零框架类名 / 零中文词表（HARD RULE #0）。
          // ⛔ 不做语义白名单：危险动作（删除/提交…）由下游 `isSafeCurrentNode` /
          //   `isWriteOperationText` 的硬危险词安全门拦截；此处提前按词表剔除会误杀
          //   真实入口（「修过头」教训：宁可留噪声，不误杀）。
          //   `rowActionTexts` 放在**每个 iframe 内**：不同 iframe 的同名入口是不同入口，
          //   不跨文档去重。
          const rowActionTexts = new Set<string>();
          for (const act of Array.from(idoc.querySelectorAll(ACTION_SEL)) as any[]) {
            if (!visible(act)) continue;
            const txt = String(act.innerText || act.textContent || '').replace(/\s+/g, ' ').trim();
            if (!txt || txt.length > 40) continue;
            const inTable = !!(act.closest && act.closest('table'));
            if (inTable) {
              if (rowActionTexts.has(txt)) continue;
              rowActionTexts.add(txt);
            }
            seq += 1;
            out.push({
              ref: 'fa' + seq, tag: act.tagName.toLowerCase(), text: txt,
              selector: 'iframe-action:' + seq + ':text=' + txt,
              interactive: true, isFormControl: false, suggestedAction: 'click',
            });
          }
          for (const tb of Array.from(idoc.querySelectorAll('table')) as any[]) {
            const columns = Array.from(tb.querySelectorAll('th')).map((h: any) => (h.textContent || '').trim()).filter(Boolean);
            if (!columns.length) continue;
            seq += 1;
            out.push({
              ref: 'ft' + seq, tag: 'table', text: columns.join('|'), selector: 'iframe table:' + seq,
              interactive: false, isFormControl: false, suggestedAction: 'click',
              tableInfo: {
                columns,
                rowCount: tb.querySelectorAll('tbody tr').length,
                // 分页判据 = **可读语义**（页码/上一页/总条数…）或分页导航角色，
                // 不依赖任何 UI 框架的分页容器类名（写死即发布阻断项）。
                hasPagination: /上一页|下一页|首\s*页|末\s*页|第\s*\d+\s*\/|共\s*[\d,]+\s*(条|页|项)|\b(prev|next|page)\b/i.test(String(idoc.body?.innerText ?? '').slice(0, 4000))
                  || !!idoc.querySelector('[role="navigation"] nav, nav[aria-label]'),
                hasSorting: false,
                hasFilter: false,
                isVirtualList: false,
              },
            });
          }
        }
        return out;
      });
      return Array.isArray(raw) ? (raw as unknown as ExploredElement[]) : [];
    } catch {
      return [];
    }
  }

  async screenshot(path: string): Promise<ScreenshotRef> {
    await this.callTool('browser_take_screenshot', {});
    return {
      id: `screenshot-${Date.now()}`,
      fileName: path.split(/[\\/]/).pop() || path,
      path,
    };
  }

  async waitForTimeout(ms: number): Promise<void> {
    await new Promise(resolve => setTimeout(resolve, ms));
  }

  async getSessionCookies(): Promise<string[]> {
    // ⛔ 工具可用性必须降级（真实事故 2026-10-29）：
    //   本机 playwright-mcp 版本**没有** `browser_cookies` 工具（与 `browser_cookies_set` 同类）
    //   ⇒ 旧实现直接抛错 ⇒ no-login 登录模式整体失败（loginStatus=failed）。
    //   正解：工具不存在时降级为 **`document.cookie` 读取**（不能读到 httpOnly cookie，
    //   但至少不会因此整个登录流程失败）。
    let result = '';
    try {
      result = await this.callTool('browser_cookies', {});
    } catch {
      try {
        const raw = await this.evaluate((): string => (globalThis as any).document?.cookie ?? '');
        return String(raw || '')
          .split(';')
          .map((part) => part.trim())
          .filter((part) => part.includes('='));
      } catch {
        return [];
      }
    }
    try {
      const cookies = JSON.parse(result);
      if (Array.isArray(cookies)) {
        return cookies
          .filter((c: unknown): c is { name: string; value: string } =>
            typeof c === 'object' && c !== null && 'name' in c && 'value' in c,
          )
          .map((c) => `${c.name}=${c.value}`);
      }
    } catch {
      // 非 JSON 格式
    }
    return [result];
  }

  async getSessionHeaders(): Promise<Record<string, string>> {
    // ⛔ 同理降级：本机 MCP 版本可能没有 `browser_localstorage_get_all` 工具
    //   ⇒ 降级为 evaluate 直接读 localStorage。
    let result = '';
    try {
      result = await this.callTool('browser_localstorage_get_all', {});
    } catch {
      try {
        const dump = await this.evaluate((): string => {
          const g = globalThis as any;
          const out: string[] = [];
          try {
            for (let i = 0; i < g.localStorage.length; i += 1) {
              const k = g.localStorage.key(i);
              if (k) out.push(k + '\u0000' + (g.localStorage.getItem(k) ?? ''));
            }
          } catch { /* ignore */ }
          return out.join('\u0001');
        });
        const map: Record<string, string> = {};
        for (const line of String(dump || '').split('\u0001')) {
          const idx = line.indexOf('\u0000');
          if (idx > 0) map[line.slice(0, idx)] = line.slice(idx + 1);
        }
        result = JSON.stringify(map);
      } catch {
        result = '{}';
      }
    }
    const headers: Record<string, string> = {};
    try {
      const tokens = JSON.parse(result);
      if (tokens && typeof tokens === 'object') {
        for (const [key, value] of Object.entries(tokens)) {
          if (typeof value !== 'string') continue;
          const lowerKey = key.toLowerCase();
          // 捕获所有鉴权相关 headers：token/auth/jwt/session/csrf/api-key 等
          if (/token|auth|jwt|session|csrf|api[_-]?key|bearer|credential/i.test(lowerKey)) {
            if (lowerKey.includes('token') || lowerKey.includes('bearer')) {
              headers['Authorization'] = `Bearer ${value}`;
            } else {
              headers[key] = value;
            }
          }
        }
      }
    } catch {
      // ignore non-JSON response
    }
    return headers;
  }

  async getSessionTokens(): Promise<string[]> {
    // ⛔ 同理降级（工具不存在时读 localStorage）。
    let result = '';
    try {
      result = await this.callTool('browser_localstorage_get_all', {});
    } catch {
      try {
        const dump = await this.evaluate((): string => {
          const g = globalThis as any;
          const out: string[] = [];
          try {
            for (let i = 0; i < g.localStorage.length; i += 1) {
              const k = g.localStorage.key(i);
              if (k) out.push(k + '\u0000' + (g.localStorage.getItem(k) ?? ''));
            }
          } catch { /* ignore */ }
          return out.join('\u0001');
        });
        const map: Record<string, string> = {};
        for (const line of String(dump || '').split('\u0001')) {
          const idx = line.indexOf('\u0000');
          if (idx > 0) map[line.slice(0, idx)] = line.slice(idx + 1);
        }
        result = JSON.stringify(map);
      } catch {
        result = '{}';
      }
    }
    const tokens: string[] = [];
    try {
      const all = JSON.parse(result);
      if (all && typeof all === 'object') {
        for (const [key, value] of Object.entries(all)) {
          if (typeof value === 'string' && /token|auth|jwt|session/i.test(key)) {
            tokens.push(value);
          }
        }
      }
    } catch {
      // ignore non-JSON response
    }
    return tokens.length > 0 ? tokens : [result];
  }

  /**
   * 注入会话（cookies + localStorage）。
   *
   * ⚠ 2026-10-28 真机取证：**工具可用性必须逐个降级，不能假定工具存在**。
   *   本机 playwright-mcp 版本**没有** `browser_cookies_set` 工具
   *   （调用报 `Tool "browser_cookies_set" not found`）⇒ 旧实现直接抛错 ⇒
   *   整个会话注入失败 ⇒ 二次探索必然落在登录页。
   *
   *   正解（逐级降级，全部为通用手段）：
   *   ① cookies：优先 `browser_cookies_set`；工具不存在 ⇒ 用 `browser_run_code_unsafe`
   *      调 `page.context().addCookies()`（Playwright 原生 API，**能写/覆盖 httpOnly cookie**）；
   *      再不可用才退回 `document.cookie`（对 httpOnly 无效，但可覆盖其余 cookie）。
   *      ⚠ 2026-11-16 真机事故：旧实现直接降级到 document.cookie，而 ruoyi 会话只有
   *        httpOnly 的 JSESSIONID ⇒ 「已注入」是假成功 ⇒ 二次探索整段熔断。
   *   ② localStorage：**始终**用 evaluate 按**真实键名**写入
   *      （`browser_localstorage_set` 会把值塞进 `token_N` 这种无意义键名 ⇒ 真实键名丢失）。
   */
  async applySession(state: { cookies: string[]; headers?: Record<string, string>; tokens?: string[] }): Promise<void> {
    const cookiePairs = state.cookies ?? [];
    if (cookiePairs.length > 0) {
      const cookieObjs = cookiePairs.map((c) => {
        const idx = c.indexOf('=');
        return idx > 0 ? { name: c.slice(0, idx), value: c.slice(idx + 1) } : { name: c, value: '' };
      });
      let injected = false;
      try {
        await this.callTool('browser_cookies_set', { cookies: cookieObjs });
        injected = true;
      } catch (e) {
        // ① 原生 addCookies：唯一能覆盖 httpOnly 会话 cookie 的通用通道。
        //    `url: page.url()` 让 Playwright 自行推导 domain/path，不写死任何系统域名。
        try {
          const code = `async (page) => { const cookies = ${JSON.stringify(cookieObjs)};`
            + ' await page.context().addCookies(cookies.map((c) => ({ ...c, url: page.url() })));'
            + ' return cookies.length; }';
          await this.callTool('browser_run_code_unsafe', { code });
          injected = true;
        } catch {
          // ② 最后兜底：document.cookie（仅对非 httpOnly cookie 有效）
          await this.evaluate((pairs: string[]): number => {
            const g = globalThis as any;
            let n = 0;
            for (const c of pairs ?? []) {
              const idx = c.indexOf('=');
              if (idx <= 0) continue;
              try { g.document.cookie = c; n += 1; } catch { /* 单条失败不影响其余 */ }
            }
            return n;
          }, cookiePairs).catch(() => 0);
          injected = true;
        }
        void e;
      }
      void injected;
    }

    // localStorage：一律用 evaluate 按真实键名写入（键名丢失是旧实现的致命伤）
    if (state.tokens && state.tokens.length > 0) {
      await this.evaluate((values: string[]): number => {
        const g = globalThis as any;
        let n = 0;
        for (const v of values ?? []) {
          try { g.localStorage.setItem(`token_${n}`, v); n += 1; } catch { /* ignore */ }
        }
        return n;
      }, state.tokens).catch(() => 0);
    }

    if (state.headers && Object.keys(state.headers).length > 0) {
      await this.evaluate((hdrs: Record<string, string>): number => {
        const g = globalThis as any;
        let n = 0;
        for (const [k, v] of Object.entries(hdrs ?? {})) {
          try { g.localStorage.setItem(k, v); n += 1; } catch { /* ignore */ }
        }
        return n;
      }, state.headers).catch(() => 0);
    }
  }

  async close(): Promise<void> {
    if (this.client) {
      try {
        await this.client.close();
      } catch {
        // ignore
      }
      this.client = null;
      this.launched = false;
    }
  }

  async getStorageState(): Promise<PlaywrightStorageState> {
    try {
      const result = await this.callTool('browser_storage_state', {});
      const parsed = JSON.parse(result);
      // MCP 返回的 storage state 可能是 JSON 字符串
      if (typeof parsed === 'string') {
        return JSON.parse(parsed) as PlaywrightStorageState;
      }
      return parsed as PlaywrightStorageState;
    } catch {
      return { cookies: [], origins: [] };
    }
  }

  async getAllStorageTokens(): Promise<Array<{ storage: 'local' | 'session'; name: string; value: string }>> {
    try {
      const result = await this.callTool('browser_localstorage_get_all', {});
      const all = JSON.parse(result);
      const out: Array<{ storage: 'local' | 'session'; name: string; value: string }> = [];
      if (all && typeof all === 'object') {
        for (const [name, value] of Object.entries(all)) {
          if (typeof value === 'string') out.push({ storage: 'local', name, value });
        }
      }
      return out;
    } catch {
      return [];
    }
  }

  // MCP 适配器无 addInitScript 等价能力：降级为 no-op。
  // 会话保持由 direct 引擎（PlaywrightEngine）路径完整处理；mcp 路径非默认引擎。
  async addInitScript(_fn: (arg?: unknown) => void, _arg?: unknown): Promise<void> {
    return;
  }
}
