/** R31 回归：名称兜底的引擎调用级硬超时。 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import type { McpEngine } from '@test-platform/engine-mcp';
import { guardedEngine, withEngineCallTimeout } from '../engineCallTimeout.js';

afterEach(() => { vi.useRealTimers(); });

describe('guardedEngine（名称兜底里任何裸 await 都不得永久挂起）', () => {
  it('挂起的方法调用在超时后 reject，其它方法仍可正常使用', async () => {
    vi.useFakeTimers();
    const raw = {
      getCurrentUrl: () => new Promise<string>(() => {}),
      waitForTimeout: async () => undefined,
    } as unknown as McpEngine;
    const engine = guardedEngine(raw, 50);

    const pending = engine.getCurrentUrl().then(() => 'RESOLVED', (e: Error) => e.message);
    await vi.advanceTimersByTimeAsync(60);
    expect(String(await pending)).toMatch(/引擎调用超时/);
    expect(await engine.waitForTimeout(1)).toBeUndefined();
  });

  it('正常调用原样返回结果，不误伤', async () => {
    const raw = { getCurrentUrl: async () => 'https://x.com/page' } as unknown as McpEngine;
    expect(await guardedEngine(raw, 1000).getCurrentUrl()).toBe('https://x.com/page');
  });

  it('非函数属性原样透传', () => {
    const raw = { launched: true } as unknown as McpEngine;
    expect((guardedEngine(raw) as any).launched).toBe(true);
  });

  it('withEngineCallTimeout 在 operation 先返回时清理计时器', async () => {
    vi.useFakeTimers();
    const out = await withEngineCallTimeout(Promise.resolve('ok'), 5000);
    expect(out).toBe('ok');
    expect(vi.getTimerCount()).toBe(0);
  });
});
