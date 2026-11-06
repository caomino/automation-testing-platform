/**
 * @file goldStandardAlignment.test.ts
 * @description 屏④ 失败明细聚合的金标准对齐回归（2026-11-06）
 *
 * 真机事故：90 条 needs_review 明细被红字**逐条平铺**在首屏，
 * 真正的用例表格被挤到屏幕下方 ⇒ 用户以为「生成出来的东西很烂」。
 * 正解：按原因归类聚合，首屏只显示「N 个功能点未生成用例，归为 M 类原因」。
 */
import { describe, it, expect } from 'vitest';
import { aggregateBlockingReasons, summarizeBlockingReasons } from './blockingSummary';

describe('屏④ 失败明细聚合（对齐金标准呈现，2026-11-06）', () => {
  it('90 条失败明细 → 少数几类，首屏行数 = 类别数', () => {
    const messages = [
      ...Array.from({ length: 40 }, () => '未定位到功能点入口：主模块「A」→ 子模块「B」→ 功能「C」'),
      ...Array.from({ length: 30 }, () => '证据缺少可生成场景的字段/入口/表格/设计信息'),
      ...Array.from({ length: 20 }, () => '无可生成的覆盖场景'),
    ];
    const groups = aggregateBlockingReasons(messages);
    expect(groups).toHaveLength(3);
    expect(groups.reduce((sum, g) => sum + g.count, 0)).toBe(90);
    expect(summarizeBlockingReasons(groups)).toBe('90 个功能点未生成用例，归为 3 类原因');
  });

  it('全部同类时只占一行', () => {
    const messages = Array.from({ length: 90 }, (_, i) => `未定位到功能点入口：功能「F${i}」`);
    const groups = aggregateBlockingReasons(messages);
    expect(groups.length).toBe(1);
    expect(groups[0].count).toBe(90);
  });

  it('每族的逐条明细仍完整保留（展开后可见）', () => {
    const messages = ['未定位到功能点入口：功能「A」', '未定位到功能点入口：功能「B」'];
    const groups = aggregateBlockingReasons(messages);
    expect(groups[0].items).toEqual(messages);
  });
});
