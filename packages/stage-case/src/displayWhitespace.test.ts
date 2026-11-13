/**
 * @file displayWhitespace.test.ts
 * @description 锁住「展示名内部空白归一」——2026-11-13 真机事故回归。
 *
 * ⭐ 真机事故（实测，非推测）：OA 产物 **8/79 行**的 operation 含 `\n`，样例：
 *   `在【项目总览】页面，随机在【全部日期\n      项目日期\n      合同归档日期】下拉框选择一条数据`
 *   ⇒ 用例正文出现断行乱码，`【…】` 标签结构被破坏。
 *
 * 根因：`<select>` 等控件的可见文本把**所有选项**用换行拼在一起，
 *   采集侧把它当成字段名 ⇒ 展示层原样带出换行。
 *
 * ⭐ 修法：**只压平排版空白，不删内容** —— 换行不可能是标签的有意表达。
 * ⚠ 只用于**展示**：覆盖键拼装与证据匹配仍用原始名。
 */
import { describe, it, expect } from 'vitest';
import { normalizeDisplayWhitespace, stripTrailingPunctuation } from './companyStyle';
import { generateActionScenarios } from './actionScenarioEngine';
import type { FeatureEvidence, FeatureProfile } from '@test-platform/contracts';

describe('normalizeDisplayWhitespace（展示名内部空白归一）', () => {
  it('换行压成单空格', () => {
    expect(normalizeDisplayWhitespace('全部日期\n项目日期\n合同归档日期')).toBe('全部日期 项目日期 合同归档日期');
  });

  it('带缩进的换行同样压平', () => {
    expect(normalizeDisplayWhitespace('全部日期\n      项目日期\n      合同归档日期'))
      .toBe('全部日期 项目日期 合同归档日期');
  });

  it('连续空格 / 制表符压成单空格', () => {
    expect(normalizeDisplayWhitespace('合同   编号')).toBe('合同 编号');
    expect(normalizeDisplayWhitespace('合同\t编号')).toBe('合同 编号');
    expect(normalizeDisplayWhitespace('  合同编号  ')).toBe('合同编号');
  });

  it('中文标签不被改动（除空白外原样保留）', () => {
    expect(normalizeDisplayWhitespace('流程名称')).toBe('流程名称');
    expect(normalizeDisplayWhitespace('院区/科室')).toBe('院区/科室');
  });

  it('空值安全', () => {
    expect(normalizeDisplayWhitespace('')).toBe('');
    expect(normalizeDisplayWhitespace(undefined as unknown as string)).toBe('');
  });
});

describe('展示名 = 尾随标点归一 + 内部空白归一（组合口径）', () => {
  it('两者可叠加且互不干扰', () => {
    const raw = '全部日期\n      项目日期\n      合同归档日期:';
    // 先去尾随标点、再压空白（actionScenarioEngine.displayName 的实际顺序）
    expect(normalizeDisplayWhitespace(stripTrailingPunctuation(raw)))
      .toBe('全部日期 项目日期 合同归档日期');
  });

  it('尾随标点归一行为不回归', () => {
    expect(stripTrailingPunctuation('流程名称:')).toBe('流程名称');
    expect(stripTrailingPunctuation('院区/科室')).toBe('院区/科室');
  });
});

describe('端到端：含换行的字段名不得把换行带进用例正文', () => {
  const profile: FeatureProfile = {
    featureId: 'OA_XMGL_XMZL_04',
    testPoint: '查询',
    actionKind: 'query',
    pageUrl: 'https://demo.example.com/project/overview',
    sourceLabel: '查询',
    source: 'web',
  } as FeatureProfile;

  const evidence = (): FeatureEvidence => ({
    featureId: 'OA_XMGL_XMZL_04',
    systemId: 'oa',
    featureRevision: 'rev_1',
    pageEntry: 'https://demo.example.com/project/overview',
    // ⭐ 真机形态：<select> 的选项被换行拼在一起，当成了字段名
    fields: [{ name: '全部日期\n      项目日期\n      合同归档日期', selector: 'select', ref: 'sel1' }],
    tables: [],
    actionEntries: [],
    containers: [],
    states: ['base'],
    coverageKeys: [],
    uncovered: [],
    evidenceLevel: 'observed',
    needsReview: false,
  } as unknown as FeatureEvidence);

  it('生成的场景文案里不含换行', () => {
    const candidates = generateActionScenarios(profile, evidence(), {
      subModule: '项目管理', featureName: '项目总览', testPoint: '查询',
    });
    expect(candidates.length).toBeGreaterThan(0);
    for (const candidate of candidates) {
      expect(candidate.operation).not.toMatch(/\n/);
      expect(candidate.operation).not.toMatch(/\n/);
    }
    // 字段内容仍在（只是排版被压平），不丢信息
    expect(candidates.some((c) => c.operation.includes('全部日期'))).toBe(true);
  });
});
