/**
 * R30 回归：侧车会话注入必须能写入 httpOnly cookie。
 *
 * 真机事故（2026-11-16，ruoyi 全量 142 点）：
 *   `browser_cookies_set` 在本机 @playwright/mcp 0.0.79 不存在 ⇒ applySession 降级到
 *   `document.cookie`。但 ruoyi 会话只有 `JSESSIONID`（httpOnly），JS 写不进去
 *   ⇒ 「会话注入完成：已注入」是假成功 ⇒ 注入后仍判 onLogin=true ⇒ 二次探索整段熔断
 *   ⇒ 63 个功能点被写成「会话失效，停在登录页」的 needs_review。
 *
 * 正解：降级路径优先用 `browser_run_code_unsafe` 调 `page.context().addCookies()`
 * （Playwright 原生 API 可覆盖 httpOnly cookie），最后才兜底 document.cookie。
 */
import { describe, it, expect } from 'vitest';
import { McpPlaywrightAdapter } from '../mcp-adapter.js';

function makeAdapter(overrides: { failTools?: string[] } = {}) {
  const adapter: any = new McpPlaywrightAdapter({} as any);
  const calls: Array<{ name: string; params: any }> = [];
  const evaluated: unknown[] = [];
  adapter.callTool = async (name: string, params: any) => {
    calls.push({ name, params });
    if ((overrides.failTools ?? []).includes(name)) throw new Error(`tool unavailable: ${name}`);
    return { content: [{ type: 'text', text: 'ok' }] };
  };
  adapter.evaluate = async (...args: unknown[]) => { evaluated.push(args); return 0; };
  return { adapter, calls, evaluated };
}

describe('McpPlaywrightAdapter.applySession 的 httpOnly 会话注入', () => {
  it('browser_cookies_set 不可用时，改用原生 addCookies 而非 document.cookie', async () => {
    const { adapter, calls, evaluated } = makeAdapter({ failTools: ['browser_cookies_set'] });

    await adapter.applySession({ cookies: ['JSESSIONID=session-abc', 'rememberMe=token-xyz'] });

    const native = calls.find((c) => c.name === 'browser_run_code_unsafe');
    expect(native, '必须走 browser_run_code_unsafe').toBeDefined();
    expect(String(native?.params?.code)).toContain('page.context().addCookies');
    expect(String(native?.params?.code)).toContain('JSESSIONID');
    expect(String(native?.params?.code)).toContain('session-abc');
    expect(String(native?.params?.code)).toContain('token-xyz');
    // document.cookie 兜底不应在原生通道可用时执行
    expect(evaluated).toHaveLength(0);
  });

  it('browser_cookies_set 可用时仍优先用它', async () => {
    const { adapter, calls } = makeAdapter();
    await adapter.applySession({ cookies: ['A=1'] });
    expect(calls.map((c) => c.name)).toEqual(['browser_cookies_set']);
  });

  it('原生 addCookies 也不可用时才回退 document.cookie，且不抛错', async () => {
    const { adapter, calls, evaluated } = makeAdapter({
      failTools: ['browser_cookies_set', 'browser_run_code_unsafe'],
    });
    await expect(adapter.applySession({ cookies: ['A=1'] })).resolves.toBeUndefined();
    expect(calls.map((c) => c.name)).toEqual(['browser_cookies_set', 'browser_run_code_unsafe']);
    expect(evaluated.length).toBeGreaterThan(0);
  });
});
