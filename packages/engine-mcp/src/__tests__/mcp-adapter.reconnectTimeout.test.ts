/**
 * R31 回归（2026-11-16）：MCP 工具超时后的「重建连接」自身不得成为新的永久挂点。
 *
 * 真机事故：僵死 transport 的 close() / 新 client 的 connect() 都是裸 await，
 * 30s 本地超时虽已 reject，但重连走不完 ⇒ 上层永远等不到返回（741s+ 零日志）。
 * 正解：close 限 5s、launch 限 30s，超时直接抛失败。
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { McpPlaywrightAdapter } from '../mcp-adapter.js';

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('McpPlaywrightAdapter.callTool 超时重连的硬上限', () => {
  it('close() 与 launch() 都永久挂起时，重连仍在有限时间内失败返回', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    const adapter: any = new McpPlaywrightAdapter({ mcpToolTimeoutMs: 20 } as any);
    const never = new Promise<never>(() => {});
    adapter.client = { callTool: () => never, close: () => never };
    adapter.launched = true;
    adapter.launch = () => never;

    const pending = adapter.callTool('browser_evaluate', {}).then(
      () => 'RESOLVED',
      (e: Error) => e.message,
    );

    // 20ms 工具超时 + 5s 关闭上限 + 30s 重连上限，全部用虚拟时钟推进
    await vi.advanceTimersByTimeAsync(20 + 5_000 + 30_000 + 500);
    const outcome = await pending;

    expect(outcome).not.toBe('RESOLVED');
    expect(String(outcome)).toMatch(/重建 MCP 连接失败|超时/);
  });

  it('连接健康时工具调用正常返回（不误伤正常路径）', async () => {
    const adapter: any = new McpPlaywrightAdapter({ mcpToolTimeoutMs: 5_000 } as any);
    adapter.client = {
      callTool: async () => ({ content: [{ type: 'text', text: 'ok' }], isError: false }),
      close: async () => {},
    };
    adapter.launched = true;

    const out = await adapter.callTool('browser_evaluate', {});
    expect(out).toBe('ok');
  });
});
