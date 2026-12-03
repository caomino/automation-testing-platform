/**
 * @file optionTextAsFieldName.test.ts
 * @description R50 红测试：`<select>` 的**选项拼接文本**不得被当成字段名写进用例。
 *
 * ## 真机事实（2026-11-22 只读解析真库 74 份证据 + 当前代产物）
 *   采集侧把 `<select>` 的 textContent（所有 option 用换行拼起来）当 `field.name`，
 *   同时把真实选项放在 `field.options`。生成侧 `queryFamilyVariants` 拿 `displayName(name)`
 *   当控件名 ⇒ 产物出现：
 *     「随机在【今日 昨日 明日 本周 上一周 下一周 本月 上一月】下拉框选择一条数据」
 *     「在【*撤回原因： 必填】查询条件中录入系统中不存在的值」
 *   ⇒ 用例里的「控件」根本不存在，人无法执行（FR-09 r3 四要素：真实页面 / 字段 / 控件 / 动作）。
 *
 * ## 判据通用性（HARD RULE #0）
 *   只看结构事实：`field.options.length > 0` 且 `field.name` 含换行/制表符
 *   ⇒ 这个 name 是**选项列表的拼接**，不是控件标签。零系统名、零中文词表、零语言假设。
 *   ⇒ 改用 `field.options` 里的**真实选项值**措辞，不丢证据、不删 Step、不虚构控件名。
 *   ⚠ 不带 options 的含换行字段仍是历史形态，`normalizeDisplayWhitespace` 的冻结行为不回归。
 */
import { describe, expect, it } from 'vitest';
import { generateActionScenarios, type ActionScenarioContext } from './actionScenarioEngine';
import type { FeatureEvidence, FeatureProfile } from '@test-platform/contracts';

const PROFILE: FeatureProfile = {
  featureId: 'FP_OPT', testPoint: '查询', actionKind: 'query',
  pageUrl: 'https://example.test/list',
} as unknown as FeatureProfile;

const CTX: ActionScenarioContext = {
  featureName: '', subModule: '', testPoint: '查询', pageName: '页面甲',
};

function evidence(): FeatureEvidence {
  return {
    featureId: 'FP_OPT', actionKind: 'query', states: ['base'],
    fields: [
      {
        name: '今日\n        昨日\n        明日\n        本周',
        ref: 'sel1', selector: 'select',
        options: ['今日', '昨日', '明日', '本周'],
      },
      { name: '申请人', ref: 'f2', selector: '#applicant' },
    ],
    tables: [{ columns: ['序号', '申请人'], rowCount: 3 }],
    actionEntries: [{ actionKind: 'query', text: '查询', observed: true, triggerable: true }],
    containers: [], evidenceLevel: 'observed', needsReview: false,
    coverageKeys: ['query.field.申请人', 'query.field.今日\n        昨日\n        明日\n        本周'],
  } as unknown as FeatureEvidence;
}

describe('R50：下拉选项拼接文本不得冒充字段名', () => {
  it('产物里不得出现「整串选项文本」被当作控件名（【今日 昨日 明日 本周】）', () => {
    const rows = generateActionScenarios(PROFILE, evidence(), CTX);
    const all = rows.map((r) => `${r.operation} ${r.expected}`).join('\n');
    expect(all).not.toContain('【今日 昨日 明日 本周】');
    expect(all).not.toContain('昨日 明日 本周】');
  });

  it('仍使用证据里真实存在的选项值，且不丢 Step、不写空括号', () => {
    const rows = generateActionScenarios(PROFILE, evidence(), CTX);
    expect(rows.length).toBeGreaterThan(0);
    const all = rows.map((r) => r.operation).join('\n');
    expect(all).toContain('今日');
    for (const row of rows) {
      expect(row.operation).not.toContain('【】');
      expect(row.operation).not.toMatch(/\n/);
    }
  });

  it('真实可录入字段仍被指名（FR-09 r3：真实字段 / 真实动作）', () => {
    const rows = generateActionScenarios(PROFILE, evidence(), CTX);
    const all = rows.map((r) => `${r.operation} ${r.expected}`).join('\n');
    expect(all).toContain('申请人');
    expect(all).toContain('查询');
  });

  it('⛔ 回归锁：无 options 的含换行字段保持既有归一行为，不被新判据误杀', () => {
    const legacy = {
      ...evidence(),
      fields: [{ name: '全部日期\n项目日期\n合同归档日期', ref: 'sel1', selector: 'select' }],
      coverageKeys: ['query.field.全部日期\n项目日期\n合同归档日期'],
    } as unknown as FeatureEvidence;
    const rows = generateActionScenarios(PROFILE, legacy, CTX);
    expect(rows.some((r) => r.operation.includes('全部日期'))).toBe(true);
  });

  it('form.enum 族同样不得把选项拼接文本写成控件名（真机导出件残留 10 行）', () => {
    const createProfile = {
      ...PROFILE, testPoint: '新增', actionKind: 'create',
    } as unknown as FeatureProfile;
    const rawName = '全部日期\n项目日期\n合同归档日期';
    const formEvidence = {
      ...evidence(),
      actionKind: 'create',
      states: ['base', 'create'],
      fields: [{
        name: rawName, ref: 'sel1', selector: 'select',
        options: ['全部日期', '项目日期', '合同归档日期'],
      }],
      actionEntries: [{ actionKind: 'create', text: '新增', observed: true, triggerable: true }],
      coverageKeys: ['create.ready', `create.enum.${rawName}`],
    } as unknown as FeatureEvidence;
    const rows = generateActionScenarios(createProfile, formEvidence, { ...CTX, testPoint: '新增' });
    const enumRow = rows.find((r) => r.coverageKey === 'form.enum');
    expect(enumRow).toBeDefined();
    expect(enumRow!.operation).not.toContain('【全部日期 项目日期 合同归档日期】');
    // 真实选项值仍在（信息不丢失）
    expect(enumRow!.operation).toContain('全部日期');
  });
});
