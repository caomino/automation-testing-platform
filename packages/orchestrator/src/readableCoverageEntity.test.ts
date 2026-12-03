/**
 * @file readableCoverageEntity.test.ts
 * @description R82（2026-11-24）真机取证：batch_993bfbf9 导出件与真库 featureEvidence 里
 *   出现 `list.column.2026-11-18 23:16:05`、`list.query.field.今日 昨日 明日 本周…`、
 *   `query.field.span > ul > li > input`、`query.field.请选择时间,格式：yyyy-MM-dd HH:mm:ss`
 *   ⇒ 数据值 / 容器文本 / CSS 选择器 / 占位提示语被当成字段名写进用例，
 *   用户截图「生成内容与实际不符」。
 *
 * ✅ 正解 = 覆盖键派生层统一过「可读实体名」判据（单一真源），
 *    只拦**明确形态异常**；中文短语型数据值与真列名形态相同 ⇒ **保留**（宁可留噪声，不误杀）。
 *    ⚠ 本层只派生键，不删 featureEvidence.fields/tables ⇒ 不会把 generated 掉成 evidence_missing。
 */
import { describe, it, expect } from 'vitest';
import { readableCoverageEntity } from './featureEvidenceExplorer.js';

describe('R82 覆盖键实体名：真列名保留、明确形态异常拦截', () => {
  it('真实短列名（中文 / 英文 / 带单位）必须保留', () => {
    expect(readableCoverageEntity('流程名称')).toBe('流程名称');
    expect(readableCoverageEntity('合同金额')).toBe('合同金额');
    expect(readableCoverageEntity('Start Date')).toBe('Start Date');
    expect(readableCoverageEntity('金额(元)')).toBe('金额(元)');
    expect(readableCoverageEntity('  序号  ')).toBe('序号');
  });

  it('多行文本归一化后仍可读的短名保留（不误杀）', () => {
    expect(readableCoverageEntity('项目\n名称')).toBe('项目 名称');
  });

  it('⛔ 日期/时间型数据值不得当列名', () => {
    expect(readableCoverageEntity('2026-11-18 23:16:05')).toBe('');
    expect(readableCoverageEntity('2026/11/18')).toBe('');
  });

  it('⛔ 纯数字 / 金额型数据值不得当列名', () => {
    expect(readableCoverageEntity('1')).toBe('');
    expect(readableCoverageEntity('12,345.00')).toBe('');
    expect(readableCoverageEntity('10:30')).toBe('');
  });

  it('⛔ CSS 选择器 / DOM 标识符不得当字段名', () => {
    expect(readableCoverageEntity('span > ul > li > input')).toBe('');
    expect(readableCoverageEntity('div[data-x]')).toBe('');
    expect(readableCoverageEntity('btSelectAll')).toBe('btSelectAll'); // 纯 ASCII 标识符不属本层，交 isLeakedToken
  });

  it('⛔ 超长容器文本 / 占位提示语不得当字段名', () => {
    expect(readableCoverageEntity('请选择时间,格式：yyyy-MM-dd HH:mm:ss')).toBe('');
    expect(readableCoverageEntity('今日 昨日 明日 本周 上一周 下一周 本月 上一月')).toBe('');
    expect(readableCoverageEntity('请选择... 史强 尉凯 童琳 赵开源 王五 李四 张三 赵六')).toBe('');
  });

  it('⛔ 空值 / 纯空白不得派生任何键', () => {
    expect(readableCoverageEntity('')).toBe('');
    expect(readableCoverageEntity('   ')).toBe('');
    expect(readableCoverageEntity(undefined as unknown as string)).toBe('');
  });

  it('⭐ 中文短语型数据值与真列名形态相同 ⇒ 必须保留（第五次「修过头」防线）', () => {
    // 这类噪声的根治点在 DOM 表头识别（只认 <th>），不在字面层硬删；
    // 字面硬删会连带误杀真实中文列名。
    expect(readableCoverageEntity('汉阴县智融大数据集团有限公司')).toBe('汉阴县智融大数据集团有限公司');
    expect(readableCoverageEntity('工资确认')).toBe('工资确认');
    expect(readableCoverageEntity('潜在客户')).toBe('潜在客户');
  });
});
