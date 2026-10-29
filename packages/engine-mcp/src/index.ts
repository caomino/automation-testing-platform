/**
 * @file index.ts
 * @description engine-mcp 导出 + 工厂
 * @frozen v1.3 — 默认使用 MCP 适配器（契约要求），direct 模式保留作降级方案
 */
import type { EngineConfig, McpEngine, EngineType } from './types.js';
import { PlaywrightEngine } from './playwright-engine.js';
import { McpPlaywrightAdapter } from './mcp-adapter.js';

export * from './types.js';
export { PlaywrightEngine } from './playwright-engine.js';
export { McpPlaywrightAdapter } from './mcp-adapter.js';
export { snapshotToSemanticNodes, parseSnapshotEntries, findInteractiveNodes, findNodesByTag } from './snapshot-converter.js';
/**
 * 页面探针（**单一真源**，2026-10-26 正式导出）。
 *
 * 为什么放在 engine-mcp 而不是 stage-explore：「就地采集」发生在 menu-explorer 的**点击现场**
 * （engine 层），而 stage-explore 依赖 engine-mcp（依赖方向 engine-mcp ← stage-explore）
 * → 共享实现必须下沉到 engine-mcp，否则形成循环依赖。
 *
 * 导出内容：
 *  - `getActionExtractScript`     页面内按钮抽取脚本（detect-only，绝不点击）
 *  - `getContentFingerprintScript` 内容区指纹脚本（落地判定用，聚焦内容区、排除导航区）
 *  - `classifyActionType` / `rawActionsToSpecs` 动作语义分类（唯一词表）
 *
 * ⚠ stage-explore 的 `pageActionExplorer` 必须引用这里，**不得**再维护第二份实现
 * （历史上两份脚本漂移：iframe 场景按错的几何基准采按钮 → 按钮全灭）。
 */
export {
  getActionExtractScript,
  getContentFingerprintScript,
  getManualRecorderScript,
  classifyActionType,
  rawActionsToSpecs,
  pickLandedIframe,
  type ActionSpec,
  type RawAction,
} from './page-probe.js';

/**
 * 工厂函数：根据 config.engineType 创建对应引擎
 * - 'direct'（默认）：Playwright 直连，稳定可靠，适合登录/探索/执行全链路
 * - 'mcp'：通过 McpPlaywrightAdapter 封装 @playwright/mcp，适合 AI 代理辅助场景
 * 
 * v1.5 变更：默认值从 'mcp' 改为 'direct'，避免 MCP 协议超时问题
 */
export function createEngine(config: EngineConfig): McpEngine {
  const engineType: EngineType = config.engineType || 'direct';
  switch (engineType) {
    case 'mcp':
      return new McpPlaywrightAdapter(config);
    case 'direct':
    default:
      return new PlaywrightEngine(config);
  }
}
