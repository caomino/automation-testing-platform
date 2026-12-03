/**
 * @file engineCallTimeout.ts
 * @description 引擎调用边界的硬超时（名称兜底静默长跑的根治件）。
 *
 * R31 真机事故（2026-11-16）：`exploreByFeatureNames` 内有大量裸 `await engine.*`
 * （getCurrentUrl / evaluate / extractSemanticDom / runReadOnlyClick / waitForTimeout…），
 * 其中任一 MCP 通道僵死都会让整段名称兜底静默挂住；外层总预算只能干等熔断。
 * 正解：在**引擎边界**统一兜超时 —— 单点调用挂住只影响这一步，循环还能继续，
 * 异常由各调用点既有 catch 兜住。判据是纯调用时长，零系统名 / 零控件清单。
 */
import type { McpEngine } from '@test-platform/engine-mcp';

/** 给任意一次异步引擎调用加硬超时（纯本地计时器，不依赖 MCP SDK 的 timeout）。 */
export function withEngineCallTimeout<T>(operation: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    operation,
    new Promise<T>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`引擎调用超时（${ms}ms）`)), ms);
    }),
  ]).finally(() => { if (timer) clearTimeout(timer); });
}

/** 把 engine 包装成「每个方法调用都带硬超时」的代理。 */
export function guardedEngine(engine: McpEngine, ms = 30_000): McpEngine {
  return new Proxy(engine, {
    get(target, prop) {
      const value = Reflect.get(target, prop);
      if (typeof value !== 'function') return value;
      return (...args: unknown[]) =>
        withEngineCallTimeout(Promise.resolve(value.apply(target, args)), ms);
    },
  }) as McpEngine;
}
