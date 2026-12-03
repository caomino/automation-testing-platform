/**
 * @file blockingSummary.test.ts
 * @description 失败明细归类聚合的单测（2026-11-06）
 */
import { describe, it, expect } from 'vitest';
import { aggregateBlockingReasons, summarizeBlockingReasons } from './blockingSummary';

describe('失败明细归类聚合', () => {
  it('把同类明细合并成一个族并给计数', () => {
    const groups = aggregateBlockingReasons([
      'OA_XX_01 needs_review｜未定位到功能点入口：主模块「A」→ 子模块「B」→ 功能「C」',
      'OA_XX_02 needs_review｜未定位到功能点入口：主模块「A」→ 子模块「B」→ 功能「D」',
    ]);
    expect(groups).toHaveLength(1);
    expect(groups[0].key).toBe('no_entry');
    expect(groups[0].count).toBe(2);
    expect(groups[0].items).toHaveLength(2);
  });

  it('按条数降序排序', () => {
    const groups = aggregateBlockingReasons([
      '证据缺少可生成场景的字段/入口/表格/设计信息',
      '无可生成的覆盖场景',
      '无可生成的覆盖场景',
    ]);
    expect(groups.map((g) => g.count)).toEqual([2, 1]);
  });

  it('识别会话失效类', () => {
    const groups = aggregateBlockingReasons(['未登录：入口落在登录页。请在弹出的 Chrome 窗口中完成登录']);
    expect(groups[0].key).toBe('login_expired');
  });

  it('识别浏览器实例不可用类', () => {
    const groups = aggregateBlockingReasons(['无法执行功能点级只读探索：浏览器实例不可用']);
    expect(groups[0].key).toBe('browser_unavailable');
  });

  it('未知原因归入兜底族而不是丢失', () => {
    const groups = aggregateBlockingReasons(['某个从未见过的新原因']);
    expect(groups).toHaveLength(1);
    expect(groups[0].key).toBe('other');
    expect(groups[0].count).toBe(1);
    expect(groups[0].items[0]).toBe('某个从未见过的新原因');
  });

  it('识别「未生成用例」前缀（功能点无证据因而没生成）', () => {
    const groups = aggregateBlockingReasons([
      'OA_WDBG_00 未生成用例：未定位到功能点入口：主模块「我的办公」→ 子模块「我的流程」',
    ]);
    expect(groups[0].key).toBe('not_generated');
    expect(groups[0].count).toBe(1);
  });

  it('「未生成用例」与其它前缀不会互相误判', () => {
    const groups = aggregateBlockingReasons([
      'OA_X 未生成用例：证据不足',
      'OA_Y 未定位到功能点入口：功能「Z」',
    ]);
    expect(groups.map((g) => g.key).sort()).toEqual(['no_entry', 'not_generated']);
  });

  it('空输入返回空数组且摘要为空', () => {
    expect(aggregateBlockingReasons([])).toEqual([]);
    expect(summarizeBlockingReasons([])).toBe('');
  });

  it('忽略空字符串与空白项', () => {
    const groups = aggregateBlockingReasons(['', '   ', '无可生成的覆盖场景']);
    expect(groups).toHaveLength(1);
    expect(groups[0].count).toBe(1);
  });

  it('摘要文案给出总数与类别数', () => {
    const groups = aggregateBlockingReasons([
      '无可生成的覆盖场景',
      '证据缺少可生成场景的字段/入口/表格/设计信息',
      '证据缺少可生成场景的字段/入口/表格/设计信息',
    ]);
    expect(summarizeBlockingReasons(groups)).toBe('3 个功能点未生成用例，归为 2 类原因');
  });

  it('⛔ R53 回归锁：总数按「未产出用例的功能点数」，不得把原因明细条数当功能点数', () => {
    // 真机：4 个 needs_review 功能点共产生 12 条明细（含质量门 / 覆盖清单），
    // 旧实现把 12 直接说成「12 个功能点未生成用例」⇒ 与真库 4 条口径矛盾。
    const groups = aggregateBlockingReasons(Array.from({ length: 12 }, () => '无可生成的覆盖场景'));
    expect(summarizeBlockingReasons(groups, 4)).toBe('4 个功能点未生成用例，归为 1 类原因');
  });

  it('未传功能点数时保持既有离线口径（冻结断言不破）', () => {
    const groups = aggregateBlockingReasons(['无可生成的覆盖场景', '无可生成的覆盖场景']);
    expect(summarizeBlockingReasons(groups)).toBe('2 个功能点未生成用例，归为 1 类原因');
  });

  it('⛔ R74 回归锁：未产出用例功能点为 0 时，不得显示「0 个功能点未生成用例」', () => {
    const groups = aggregateBlockingReasons(['存在空白的八列用例字段']);
    const text = summarizeBlockingReasons(groups, 0);
    expect(text).not.toContain('0 个功能点未生成用例');
    expect(text).toContain('1 条生成质量明细待复核');
  });

  it('分类规则不含任何系统名或功能点 ID（零系统指纹）', () => {
    const forbidden = ['ruoyi', 'bpms', 'adminlte', 'OA_', 'RuoYi', 'element-ui', 'antd'];
    // 用一条含系统名的消息验证它仍按**结构前缀**归类，而不是被系统名影响
    const groups = aggregateBlockingReasons(['OA_WDBG_00 needs_review 未定位到功能点入口：x']);
    expect(groups[0].key).toBe('no_entry');
    for (const word of forbidden) {
      expect(groups[0].title.toLowerCase().includes(word.toLowerCase())).toBe(false);
    }
  });

  it('同一输入的聚合结果稳定（顺序可复现）', () => {
    const messages = ['无可生成的覆盖场景', '未定位到功能点入口', '证据缺少可生成场景的字段/入口/表格/设计信息'];
    const a = aggregateBlockingReasons(messages).map((g) => g.key);
    const b = aggregateBlockingReasons(messages).map((g) => g.key);
    expect(a).toEqual(b);
  });
});
