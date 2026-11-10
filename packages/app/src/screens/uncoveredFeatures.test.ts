/**
 * @file uncoveredFeatures.test.ts
 * @description 批7（T7-02）：功能点级「未产出用例」的可见提示（纯函数单测）。
 *
 * ⛔ 本文件不含任何系统名/域名/类名/系统专属文案（HARD RULE #0）。
 */
import { describe, expect, it } from 'vitest';
import { summarizeUncoveredFeatures, summarizeUncoveredText } from './uncoveredFeatures';

describe('批7（T7-02）：未产出用例的功能点汇总', () => {
  it('统计未产出用例的功能点，并给出状态分布与原因摘要', () => {
    const summary = summarizeUncoveredFeatures([
      {
        batchId: 'b1',
        featureResults: [
          { featureId: 'F_01', status: 'generated', reasons: [] },
          { featureId: 'F_02', status: 'needs_review', reasons: ['无可生成的覆盖场景'] },
          { featureId: 'F_03', status: 'evidence_missing', reasons: ['未定位到功能点入口：页面不可见'] },
        ],
      },
    ]);
    expect(summary.count).toBe(2);
    expect(summary.byStatus).toEqual([
      { status: 'evidence_missing', count: 1 },
      { status: 'needs_review', count: 1 },
    ]);
    expect(summary.reasonSummary.join('；')).toContain('无可生成的覆盖场景');
    expect(summary.items.join('；')).toContain('F_02');
    expect(summary.items.join('；')).toContain('F_03');
    // 已生成的功能点不进未覆盖统计
    expect(summary.items.join('；')).not.toContain('F_01');
  });

  it('skipped_existing（已存在，跳过）不算「未产出用例」', () => {
    const summary = summarizeUncoveredFeatures([
      { batchId: 'b1', featureResults: [{ featureId: 'F_01', status: 'skipped_existing', reasons: ['已存在'] }] },
    ]);
    expect(summary.count).toBe(0);
    expect(summarizeUncoveredText(summary)).toBe('');
  });

  it('同一功能点只认最新批次的结果', () => {
    const summary = summarizeUncoveredFeatures([
      // 新 → 旧
      { batchId: 'b2', featureResults: [{ featureId: 'F_01', status: 'generated', reasons: [] }] },
      { batchId: 'b1', featureResults: [{ featureId: 'F_01', status: 'evidence_missing', reasons: ['旧批次原因'] }] },
    ]);
    expect(summary.count).toBe(0);
  });

  it('只统计当前功能点表里的功能点（换代后不残留旧代提示）', () => {
    const summary = summarizeUncoveredFeatures(
      [
        {
          batchId: 'b1',
          featureResults: [
            { featureId: 'F_NEW', status: 'evidence_missing', reasons: ['当前代原因'] },
            { featureId: 'F_OLD', status: 'evidence_missing', reasons: ['旧代原因'] },
          ],
        },
      ],
      { currentFeatureIds: new Set(['F_NEW']) },
    );
    expect(summary.count).toBe(1);
    expect(summary.items.join('；')).toContain('F_NEW');
    expect(summary.items.join('；')).not.toContain('F_OLD');
  });

  it('没有批次明细时返回空摘要（不报错、不显示提示）', () => {
    expect(summarizeUncoveredFeatures([]).count).toBe(0);
    expect(summarizeUncoveredFeatures([{ batchId: 'b1' }]).count).toBe(0);
  });

  it('首屏文案含数量与状态分布，且不含任何系统名', () => {
    const summary = summarizeUncoveredFeatures([
      { batchId: 'b1', featureResults: [{ featureId: 'F_01', status: 'ai_failed', reasons: ['AI 调用失败（类别=传输）'] }] },
    ]);
    const text = summarizeUncoveredText(summary);
    expect(text).toContain('1');
    expect(text).toContain('未产出用例');
    expect(text).toContain('ai_failed');
  });
});
