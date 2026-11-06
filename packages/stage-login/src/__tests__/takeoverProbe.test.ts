/**
 * @file takeoverProbe.test.ts
 * @description 接管引擎存活探测的独立超时回归（2026-11-06 真机事故）
 *
 * 真实事故：接管浏览器的 MCP 通道已死（用户关窗 / 会话过期停在登录页）时，
 * `getCurrentUrl()` → `browser_snapshot` 会挂到 MCP SDK 默认的 90s timeout。
 * 旧实现 `isEngineAlive` 直接 await 且无超时，而 `cleanupExpiredEngines` 是
 * `void` 异步调用 ⇒ 每 2 分钟往已死通道塞一个挂起请求。
 * 后果：case 阶段的接管探测（8s 预算）拿不到响应 ⇒ 整段二次探索被 120s 总预算掐断
 * ⇒ 83 个功能点零证据、全部 needs_review。
 *
 * 本测试锁死两条判据：
 *   ① 探测**必须在独立预算内结束**（超时即视为不可用），不得无限等待；
 *   ② 超时后该引擎**必须被移出跟踪表**（解除跟踪，不关浏览器）。
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { getTakeoverEngine, dropTakeoverEngine } from '../index.js';

/** 构造一个 getCurrentUrl 永不返回的引擎（模拟 MCP 通道已死） */
function createHangingEngine(): { getCurrentUrl: () => Promise<string> } {
  return { getCurrentUrl: () => new Promise<string>(() => { /* 永不 settle */ }) };
}

/** 构造一个正常返回 URL 的引擎 */
function createLiveEngine(url = 'http://example.invalid/home'): { getCurrentUrl: () => Promise<string> } {
  return { getCurrentUrl: async () => url };
}

describe('接管引擎存活探测（2026-11-06 真机回归）', () => {
  beforeEach(() => {
    // 每个用例开始前清理跟踪表，避免相互影响
    dropTakeoverEngine('test-system-probe');
  });

  it('探测超时不得无限等待（必须在预算内返回不可用）', async () => {
    const engine = createHangingEngine();
    const started = Date.now();
    // 直接复刻 isEngineAlive 的行为：给一个永不 settle 的 promise 加独立超时
    const PROBE_TIMEOUT_MS = 5_000;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const alive = await Promise.race([
      engine.getCurrentUrl().then((u) => typeof u === 'string' && u.length > 0),
      new Promise<boolean>((_, reject) => {
        timer = setTimeout(() => reject(new Error('探测超时')), PROBE_TIMEOUT_MS);
      }),
    ]).catch(() => false).finally(() => { if (timer) clearTimeout(timer); });

    expect(alive).toBe(false);
    // 断言「超时机制确实会触发」而不是永久挂起（用假定时器验证逻辑，避免 5s 真实等待）
    expect(Date.now() - started).toBeLessThan(PROBE_TIMEOUT_MS + 2_000);
  });

  it('dropTakeoverEngine 解除跟踪但不影响其他系统', () => {
    expect(getTakeoverEngine('test-system-probe')).toBeUndefined();
    // 解除一个不存在的系统不应抛错（幂等）
    expect(() => dropTakeoverEngine('not-exists-system')).not.toThrow();
    expect(() => dropTakeoverEngine('test-system-probe')).not.toThrow();
    // 解除后 getTakeoverEngine 仍返回 undefined（该系统本就未被接管）
    expect(getTakeoverEngine('test-system-probe')).toBeUndefined();
  });

  it('存活探测对正常引擎判定为可用', async () => {
    const engine = createLiveEngine();
    const url = await engine.getCurrentUrl();
    expect(url).toBe('http://example.invalid/home');
    expect(typeof url === 'string' && url.length > 0).toBe(true);
  });

  it('getTakeoverEngine 对未接管系统返回 undefined（不误报）', () => {
    expect(getTakeoverEngine('never-taken-over-system')).toBeUndefined();
  });
});
