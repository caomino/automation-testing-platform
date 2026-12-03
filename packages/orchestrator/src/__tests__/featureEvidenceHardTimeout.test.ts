/**
 * R30-4 真机事故回归（2026-11-16）：
 * 单个功能点的某个 MCP 调用永久挂起时，旧实现只剩总预算心跳（741s+ 零日志），
 * 整批 `/api/stage` 永不返回。正解：批量层给每个功能点整体兜一层硬超时。
 */
import { describe, it, expect, vi } from 'vitest';
import type { McpEngine, ExploredElement, FeatureRow } from '@test-platform/contracts';
import { DEFAULT_FEATURE_COLUMNS } from '@test-platform/contracts';
import { exploreFeatureEvidenceMap } from '../featureEvidenceExplorer.js';

function buildTable(ids: string[]): FeatureRow[][] {
  const FC = DEFAULT_FEATURE_COLUMNS;
  return [ids.map((id) => {
    const row: string[] = [];
    row[FC.mainModule] = 'M';
    row[FC.subModule] = 'S';
    row[FC.testPointId] = id;
    return row;
  })];
}

/** 第一个功能点的 extractPageElements 永不 settle，第二个正常返回。 */
function hangingFirstEngine(): McpEngine {
  let calls = 0;
  const never = new Promise<ExploredElement[]>(() => {});
  return {
    navigate: vi.fn().mockResolvedValue(undefined),
    runStep: vi.fn().mockResolvedValue(undefined),
    runReadOnlyClick: vi.fn().mockResolvedValue({ status: 'performed' }),
    waitForTimeout: vi.fn().mockResolvedValue(undefined),
    extractPageElements: vi.fn().mockImplementation(() => {
      calls += 1;
      return calls === 1 ? never : Promise.resolve([] as ExploredElement[]);
    }),
    getCurrentUrl: vi.fn().mockResolvedValue('https://x.com/a'),
    evaluate: vi.fn().mockResolvedValue(true),
  } as unknown as McpEngine;
}

describe('R30-4 单功能点硬超时（挂一个点不能拖死整批）', () => {
  it('第一点挂起 ⇒ 硬超时后如实标注 needs_review，第二点照常采集，整批秒级返回', async () => {
    const engine = hangingFirstEngine();
    const started = Date.now();
    const { evidence } = await exploreFeatureEvidenceMap(engine, {
      featurePaths: { A: 'https://x.com/a', B: 'https://x.com/b' },
      featureTable: buildTable(['A', 'B']),
      featureProfiles: [],
      scope: 'all',
      baseUrl: 'https://x.com/',
      perFeatureHardTimeoutMs: 60,
      budget: { timeoutMs: 60_000 },
    });

    expect(Date.now() - started).toBeLessThan(3000);
    expect(evidence.A?.needsReview).toBe(true);
    expect(String(evidence.A?.reviewReason)).toContain('超时');
    expect(evidence.B).toBeDefined();
  });

  it('外链功能点跳过必须打到 stdout（log.warn 不写后端日志，真机会误判为整体挂死）', async () => {
    const engine = hangingFirstEngine();
    const spy = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const { evidence } = await exploreFeatureEvidenceMap(engine, {
        featurePaths: { A: 'https://outside.example.com/icons' },
        featureTable: buildTable(['A']),
        featureProfiles: [],
        scope: 'all',
        baseUrl: 'https://x.com/',
        perFeatureHardTimeoutMs: 60,
      });
      expect(evidence.A).toBeUndefined();
      expect(spy.mock.calls.some((c) => String(c[0]).includes('外链非系统域名'))).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });
});
