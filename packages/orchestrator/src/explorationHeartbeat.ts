/**
 * @file explorationHeartbeat.ts
 * @description case 阶段二次探索的心跳工具：把「创建 + 无条件停止」收敛到一处。
 *
 * ⛔ 2026-11-14 真机事故：旧实现把 `clearInterval` 放在 `if (missing > 0)` 分支内，
 *    `missing=0` 时心跳永不停止（实测 686s / 预算 120000ms 仍在打印）。
 *    现在调用方在分支外无条件 `heartbeat.stop()`，由本模块保证幂等。
 */
export interface ExplorationHeartbeat {
  /** 停止心跳；可重复调用。 */
  stop(): void;
}

export interface HeartbeatOptions {
  /** 探索开始时间（Date.now() 毫秒）。 */
  startedAt: number;
  /** 本次探索总预算（毫秒），仅用于日志展示。 */
  budgetMs: number;
  /** 日志输出；默认 console.log（MCP 子进程里 warn 看不到）。 */
  log?: (message: string) => void;
  /** 心跳间隔，默认 5s；测试可注入小值。 */
  intervalMs?: number;
}

export function createExplorationHeartbeat(options: HeartbeatOptions): ExplorationHeartbeat {
  const { startedAt, budgetMs, intervalMs = 5_000 } = options;
  const log = options.log ?? ((message: string) => console.log(message));
  const timer = setInterval(() => {
    log(`[case] 二次探索进行中…（已用 ${Math.round((Date.now() - startedAt) / 1000)}s / 预算 ${budgetMs}ms）`);
  }, intervalMs);
  // unref：心跳不应阻止进程退出。
  (timer as unknown as { unref?: () => void }).unref?.();
  let stopped = false;
  return {
    stop(): void {
      if (stopped) return;
      stopped = true;
      clearInterval(timer);
    },
  };
}
