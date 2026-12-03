/**
 * R80/S2（2026-11-24 真机 AI ON batch_30f587f3…）：3 个功能点 ai_failed，
 * 全部是「类别=传输；AI 调用异常：fetch failed」——外部 AI 服务**网络瞬断**，
 * 不是安全门误杀、不是业务 4xx/5xx。
 *
 * PRD §16 第 7 条要求「AI 调用失败必须可见，不得伪装成 AI 成功、
 * 不得同一次任务自动回退无 AI」。
 * ✅ 正解：**仅对 fetch 抛出的网络层异常做有界重试**。
 *   重试成功 = 真实成功（不是伪装）；重试耗尽仍抛原错误 ⇒ 上层仍标 ai_failed（可见）。
 * ⛔ 不对 HTTP 4xx/5xx 响应重试（402 余额不足 / 401 鉴权失效 / 429 限流重试无意义，
 *    且会破坏 R71「错误体必须可读」的冻结断言）。
 * ⛔ 不对 response.json() 解析失败重试。
 * 判据零系统名 / 零厂商名（HARD RULE #0）。
 */
import { describe, expect, it, vi, afterEach } from 'vitest';
import { createAIClient, type AIProviderConfig } from './index';

const config: AIProviderConfig = {
  id: 'cfg', name: 'test', vendor: 'custom',
  baseUrl: 'https://ai.example.test/v1', apiKeyRef: 'key',
  model: 'model-x', enabled: true,
};

const okResponse = (text: string) => ({
  ok: true,
  status: 200,
  json: async () => ({ choices: [{ message: { content: text } }] }),
}) as unknown as Response;

afterEach(() => vi.unstubAllGlobals());

describe('R80/S2 网络层瞬断有界重试（不伪装成功、不放宽失败可见性）', () => {
  it('fetch 首次抛网络异常、重试成功 ⇒ 返回真实 AI 结果（fetch 调用 2 次）', async () => {
    const fetchMock = vi.fn()
      .mockRejectedValueOnce(new TypeError('fetch failed'))
      .mockResolvedValueOnce(okResponse('真实润色结果'));
    vi.stubGlobal('fetch', fetchMock);

    const res = await createAIClient(config).complete({ prompt: 'Hi' });
    expect(res.text).toBe('真实润色结果');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('⛔ 重试耗尽仍抛原网络错误 ⇒ 仍如实失败（有界，不无限重试）', async () => {
    const fetchMock = vi.fn().mockRejectedValue(new TypeError('ECONNRESET'));
    vi.stubGlobal('fetch', fetchMock);

    await expect(createAIClient(config).complete({ prompt: 'Hi' })).rejects.toThrow('ECONNRESET');
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('⛔ HTTP 402 业务响应不重试，错误体详情保持可读（R71 冻结断言）', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: false, status: 402,
      json: async () => ({ error: { message: 'insufficient balance' } }),
    });
    vi.stubGlobal('fetch', fetchMock);

    await expect(createAIClient(config).complete({ prompt: 'Hi' })).rejects.toThrow(/402.*insufficient balance/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('⛔ HTTP 5xx 不重试；response.json() 解析失败也不重试', async () => {
    const fetch5xx = vi.fn().mockResolvedValue({
      ok: false, status: 500, json: async () => ({ error: 'server down' }),
    });
    vi.stubGlobal('fetch', fetch5xx);
    await expect(createAIClient(config).complete({ prompt: 'Hi' })).rejects.toThrow(/500/);
    expect(fetch5xx).toHaveBeenCalledTimes(1);

    const fetchBadJson = vi.fn().mockResolvedValue({
      ok: true, status: 200, json: async () => { throw new Error('Unexpected token'); },
    });
    vi.stubGlobal('fetch', fetchBadJson);
    await expect(createAIClient(config).complete({ prompt: 'Hi' })).rejects.toThrow('Unexpected token');
    expect(fetchBadJson).toHaveBeenCalledTimes(1);
  });
});
