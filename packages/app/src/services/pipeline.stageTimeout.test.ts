/**
 * R30 回归：case 阶段前端请求超时不得短于后端二次探索总预算。
 *
 * 真机事故（2026-11-16，ruoyi 全量 142 点）：
 *   前端 callBackend('case') 30 分钟 AbortController 超时 ⇒ 先断开请求；
 *   后端继续跑满 60 分钟预算、生成内核返回、三张表落库，但响应无人接收；
 *   屏④ 停留在上一代 8 个用例，脚本等 150 分钟仍显示「(超时)」。
 *
 * 正解：前端等待时间必须覆盖后端最大预算（5 小时）+ 生成/落库余量。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createPipelineService, STAGE_TIMEOUT_MS } from './pipeline';

const FIVE_HOURS_MS = 5 * 60 * 60_000;

describe('case 阶段前端请求超时', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('超时阈值必须大于后端二次探索 5 小时上限', () => {
    expect(STAGE_TIMEOUT_MS.case).toBeGreaterThan(FIVE_HOURS_MS);
  });

  it('后端长任务超过 30 分钟时，前端不得提前 abort 请求', async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn((_input: RequestInfo | URL, _init?: RequestInit) => new Promise<Response>(() => {}));
    vi.stubGlobal('fetch', fetchMock);

    const service = createPipelineService();
    void service.runStageCase({} as never);
    await vi.advanceTimersByTimeAsync(31 * 60_000);

    const init = fetchMock.mock.calls[0]?.[1] as RequestInit | undefined;
    expect(init?.signal?.aborted).toBe(false);
  });

  it('后端跑满 5 小时预算时，前端仍应保持连接等待响应', async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn((_input: RequestInfo | URL, _init?: RequestInit) => new Promise<Response>(() => {}));
    vi.stubGlobal('fetch', fetchMock);

    const service = createPipelineService();
    void service.runStageCase({} as never);
    await vi.advanceTimersByTimeAsync(FIVE_HOURS_MS);

    const init = fetchMock.mock.calls[0]?.[1] as RequestInit | undefined;
    expect(init?.signal?.aborted).toBe(false);
  });
});
