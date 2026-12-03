/**
 * @file explorationHeartbeat.test.ts
 * @description 2026-11-14 真机事故回归：case 阶段二次探索心跳必须在**所有路径**上停止。
 *
 * 事故：`clearInterval(heartbeat)` 写在 `if (missingFeatureIds.size > 0 && ...)` 内部，
 * `missing=0` 时整段跳过 ⇒ 心跳无限打印（实测 686s / 预算 120000ms 仍在跑）。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createExplorationHeartbeat } from './explorationHeartbeat.js';

afterEach(() => { vi.useRealTimers(); });

describe('createExplorationHeartbeat', () => {
  it('按间隔打心跳，日志含已用秒数与预算', () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const log = vi.fn();
    createExplorationHeartbeat({ startedAt: 0, budgetMs: 120_000, log });
    vi.advanceTimersByTime(10_000);
    expect(log).toHaveBeenCalledTimes(2);
    expect(log.mock.calls[1][0]).toContain('已用 10s');
    expect(log.mock.calls[1][0]).toContain('120000ms');
  });

  it('⭐ stop() 之后不再打任何心跳（missing=0 分支也必须能停）', () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const log = vi.fn();
    const hb = createExplorationHeartbeat({ startedAt: 0, budgetMs: 120_000, log });
    vi.advanceTimersByTime(5_000);
    expect(log).toHaveBeenCalledTimes(1);
    hb.stop();
    vi.advanceTimersByTime(600_000);
    expect(log).toHaveBeenCalledTimes(1);
  });

  it('stop() 幂等，重复调用不抛异常', () => {
    vi.useFakeTimers();
    const hb = createExplorationHeartbeat({ startedAt: 0, budgetMs: 1_000, log: vi.fn() });
    expect(() => { hb.stop(); hb.stop(); }).not.toThrow();
  });
});
