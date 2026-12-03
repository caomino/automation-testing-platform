/**
 * 入口层根因回归（2026-11-15 真机取证）。
 *
 * 事故形态：`entry_only` 下菜单点击**静默没落地**（真机日志：
 * 「菜单段「代码生成」跨文档点击后未见落地信号 … 按现状采证」），
 * 但 `exploreFeatureEvidence` 仍然在当前页（/index 首页）采了一轮，
 * 把「#version / 首页新增通知公告消息」当成该功能点的证据写进产物 ⇒ 证据=有、用例却全灭。
 * 落地校验只用于「重试一次点击」，**从不阻止采集**，这是入口层「采集不到」的直接原因。
 *
 * 正解（守得住「只点不跳」，也不误杀未知系统）：
 *   · 只想在本功能点**首次进入**做落地校验（`verifyEntryLanding`），且只在跨路径进入时启用；
 *   · 落地信号可读且前后完全一致 ⇒ 判定没进目标页 ⇒ 返回 `entryLocated=false` 的诚实标注，
 *     **绝不把入口首页内容写成本功能点的证据**，也绝不按 URL 跳转（用户裁定不变）；
 *   · 引擎读不到信号（无 evaluate）⇒ 完全不判，保持旧行为（未知系统零影响）。
 */
import { describe, expect, it, vi } from 'vitest';
import { exploreFeatureEvidence } from '../featureEvidenceExplorer.js';
import type { McpEngine } from '@test-platform/engine-mcp';
import type { ExploredElement } from '@test-platform/contracts';

const ENTRY_ELEMENT: ExploredElement = {
  ref: '#entry',
  tag: 'a',
  selector: '#entry',
  text: '进入列表',
  interactive: true,
  isFormControl: false,
  suggestedAction: 'navigate',
} as unknown as ExploredElement;

const HOME_ELEMENTS: ExploredElement[] = [
  ENTRY_ELEMENT,
  {
    ref: '#home-table', tag: 'table', selector: '#home-table', text: '首页公告',
    interactive: false, isFormControl: false, suggestedAction: 'navigate',
  } as unknown as ExploredElement,
];

/** landingSignals：每次 readLandingSignal 调用返回的字符串（按顺序取）。 */
function makeEngine(landingSignals: (string | undefined)[]): McpEngine {
  const queue = [...landingSignals];
  return {
    launch: vi.fn().mockResolvedValue(undefined),
    navigate: vi.fn().mockResolvedValue(undefined),
    getCurrentUrl: vi.fn().mockResolvedValue('https://example.invalid/index'),
    extractPageElements: vi.fn().mockResolvedValue(HOME_ELEMENTS),
    extractSemanticDom: vi.fn().mockResolvedValue([]),
    runReadOnlyClick: vi.fn().mockResolvedValue({ status: 'performed' }),
    waitForTimeout: vi.fn().mockResolvedValue(undefined),
    // readLandingSignal 传的是零参函数且函数体含 stripHash；其余探针一律返回 0。
    evaluate: vi.fn(async (fn: unknown) => {
      const src = typeof fn === 'function' ? String(fn) : '';
      if (src.includes('stripHash')) return queue.length > 0 ? queue.shift() : undefined;
      return 0;
    }),
  } as unknown as McpEngine;
}

const opts = {
  featureId: 'ENTRY_01',
  systemId: 'sys-entry',
  featureRevision: 'rev-1',
  actionKind: 'list' as const,
  clickSelector: '#entry',
  actionText: '进入列表',
  entryClick: true,
  entryUrl: 'https://example.invalid/index',
  pageUrl: 'https://example.invalid/list',
  pageEntry: 'https://example.invalid/index',
  url: 'https://example.invalid/list',
  targetPageUrl: 'https://example.invalid/list',
  verifyEntryLanding: true,
};

describe('入口落地真值：没进目标页就不得把入口首页内容写成证据', () => {
  it('落地信号前后完全一致 ⇒ entryLocated=false 且不带任何采集内容', async () => {
    const engine = makeEngine(['top=https://example.invalid/index;doc=0:', 'top=https://example.invalid/index;doc=0:']);

    const res = await exploreFeatureEvidence(engine, opts);

    expect(res.evidence.entryLocated).toBe(false);
    expect(res.evidence.needsReview).toBe(true);
    expect(res.evidence.fields).toHaveLength(0);
    expect(res.evidence.tables).toHaveLength(0);
    expect(res.evidence.actionEntries).toHaveLength(0);
    // 只点不跳：绝不因为没落地就按地址导航。
    expect(engine.navigate).not.toHaveBeenCalled();
  });

  it('防误杀：落地信号确实变化 ⇒ 照常采证，不标 entryLocated=false', async () => {
    const engine = makeEngine([
      'top=https://example.invalid/index;doc=0:',
      'top=https://example.invalid/index;frame=https://example.invalid/list;doc=2:列表',
    ]);

    const res = await exploreFeatureEvidence(engine, opts);

    expect(res.evidence.entryLocated).not.toBe(false);
  });

  it('防误杀：引擎读不到落地信号 ⇒ 完全不判，保持旧行为', async () => {
    const engine = makeEngine([undefined, undefined]);

    const res = await exploreFeatureEvidence(engine, opts);

    expect(res.evidence.entryLocated).not.toBe(false);
  });

  it('防误杀：未开启落地校验（非跨路径进入）⇒ 行为不变', async () => {
    const engine = makeEngine(['top=https://example.invalid/index;doc=0:']);

    const res = await exploreFeatureEvidence(engine, { ...opts, verifyEntryLanding: false });

    expect(res.evidence.entryLocated).not.toBe(false);
  });
});
