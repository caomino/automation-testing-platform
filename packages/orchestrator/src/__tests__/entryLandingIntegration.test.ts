/**
 * @file entryLandingIntegration.test.ts
 * @description R48 集成锁：判据必须真的接进 `mergeFeatureEvidence`，
 *              「名称兜底采到的入口页壳页证据」不得覆盖路径探索已采好的目标页证据。
 */
import { describe, expect, it } from 'vitest';
import type { FeatureEvidence, FeatureProfile } from '@test-platform/contracts';
import { mergeFeatureEvidence } from '../index.js';

const ENTRY = 'http://host.example/portal/index';
const TARGET = 'http://host.example/portal/feature/load';

function evidence(pageUrl: string, extra: Partial<FeatureEvidence> = {}): FeatureEvidence {
  return {
    featureId: 'F_01',
    actionKind: 'list',
    pageUrl,
    states: ['base'],
    fields: [{ ref: '#name', selector: '#name', name: '名称' } as any],
    tables: [],
    actionEntries: [],
    containers: [],
    evidenceLevel: 'observed',
    coverageKeys: ['list.display'],
    needsReview: false,
    uncovered: [],
    ...extra,
  };
}

const profiles = [{ featureId: 'F_01', pageUrl: TARGET } as unknown as FeatureProfile];

describe('mergeFeatureEvidence — R48 入口页壳页不得覆盖目标页证据', () => {
  it('existing 在目标页、incoming 落在入口页 ⇒ 保留 existing（有内容也覆盖不了）', () => {
    const current = evidence(TARGET);
    const incoming = evidence(ENTRY);
    const merged = mergeFeatureEvidence({ F_01: current }, { F_01: incoming }, profiles, profiles);
    expect(merged.F_01.pageUrl).toBe(TARGET);
    expect(merged.F_01).toBe(current);
  });

  it('两者都在目标页 ⇒ 本轮新证据优先（防陈旧用例，旧语义不变）', () => {
    const current = evidence(TARGET);
    const incoming = evidence(TARGET, { coverageKeys: ['list.display', 'list.headers'] });
    const merged = mergeFeatureEvidence({ F_01: current }, { F_01: incoming }, profiles, profiles);
    expect(merged.F_01).toBe(incoming);
  });

  it('未提供档案目标 URL 时判据不生效（缺省零行为变化）', () => {
    const current = evidence(TARGET);
    const incoming = evidence(ENTRY);
    const merged = mergeFeatureEvidence({ F_01: current }, { F_01: incoming });
    expect(merged.F_01).toBe(incoming);
  });

  it('incoming 是空壳失败标注、existing 是好证据 ⇒ 仍按既有规则保留 existing', () => {
    const current = evidence(TARGET);
    const bad = evidence(ENTRY, { fields: [], tables: [], actionEntries: [], entryLocated: false } as any);
    const merged = mergeFeatureEvidence({ F_01: current }, { F_01: bad }, profiles, profiles);
    expect(merged.F_01).toBe(current);
  });

  it('existing 就是入口页壳页、incoming 是目标页证据 ⇒ 允许覆盖（修复历史污染）', () => {
    const current = evidence(ENTRY);
    const incoming = evidence(TARGET);
    const merged = mergeFeatureEvidence({ F_01: current }, { F_01: incoming }, profiles, profiles);
    expect(merged.F_01).toBe(incoming);
  });
});
