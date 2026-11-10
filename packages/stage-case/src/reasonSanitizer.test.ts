/**
 * @file reasonSanitizer.test.ts
 * @description 批7（T7-04）：**失败原因乱码清洗**回归。
 *
 * ## 背景（真实事故）
 *   实库 `case_generation_results` 有 **6 条**失败原因含 **U+FFFD 替换字符**，形如
 *   `未��位到功能点入口：主模块「…」→ …` ⇒ 用户看到的是乱码，读不懂原因、也无法据此排查。
 *
 * ## 本文件的断言
 *   ① 不可读字符（U+FFFD / 孤立代理项 / 控制字符）被**清洗**，且**不静默删掉**；
 *   ② 连续替换字符合并为一个占位（避免 `〔不可读字符〕〔不可读字符〕` 噪声）；
 *   ③ 端到端：证据里的损坏复核原因 ⇒ 落库前的功能点级 reasons 与行级 reviewReason 都是干净的。
 *
 * ⛔ 本文件不含任何系统名/域名/类名/系统专属文案（HARD RULE #0）。
 */
import { describe, it, expect } from 'vitest';
import type { CaseInput, FeatureEvidence, FeatureRow, MetaHeader } from '@test-platform/contracts';
import { run } from './index';
import { UNREADABLE_MARKER, hasUnreadableChars, sanitizeText, sanitizeTexts } from './textSanitizer';

const meta: MetaHeader = {
  systemName: 'SYS',
  testPointId: '',
  testPoint: '',
  testers: '',
  clientStaff: '',
  developerStaff: '',
  firstTestDate: '',
  regressionDate: '',
  conclusionRule: '',
  precondition: '已登录',
};

function fp(testPoint: string, testPointId: string): FeatureRow {
  return ['1', '功能性测试', '3.1', 'SYS', 'M', 'S', 'F', testPoint, testPointId];
}

describe('批7（T7-04）：不可读字符判定与清洗', () => {
  it('认得出 U+FFFD / 孤立代理项 / 控制字符', () => {
    expect(hasUnreadableChars('未��位到功能点入口')).toBe(true);
    expect(hasUnreadableChars(`孤立${String.fromCharCode(0xd800)}代理项`)).toBe(true);
    expect(hasUnreadableChars('带\u0007控制符')).toBe(true);
    expect(hasUnreadableChars('正常文本')).toBe(false);
    expect(hasUnreadableChars('')).toBe(false);
  });

  it('U+FFFD 被换成可读占位，且连续段合并为一个', () => {
    const cleaned = sanitizeText('未��位到功能点入口');
    expect(cleaned).toBe(`未${UNREADABLE_MARKER}位到功能点入口`);
    expect(cleaned).not.toContain('\uFFFD');
    // ⛔ 不静默删掉：上下文仍在
    expect(cleaned).toContain('位到功能点入口');
  });

  it('孤立代理项被替换，合法代理项对原样保留', () => {
    const lone = `前缀${String.fromCharCode(0xd800)}后缀`;
    expect(sanitizeText(lone)).toBe(`前缀${UNREADABLE_MARKER}后缀`);
    const emoji = '前缀😀后缀';
    expect(sanitizeText(emoji)).toBe(emoji);
  });

  it('不可打印控制字符被剔除，制表/换行保留', () => {
    expect(sanitizeText('a\u0000b\u0007c')).toBe('abc');
    expect(sanitizeText('a\tb\nc')).toBe('a\tb\nc');
  });

  it('清洗后不得变成空串（原因不会凭空消失）', () => {
    expect(sanitizeTexts(['\u0000\u0001'])).toEqual([UNREADABLE_MARKER]);
    expect(sanitizeTexts(['正常原因'])).toEqual(['正常原因']);
    expect(sanitizeTexts([''])).toEqual([]);
  });
});

describe('批7（T7-04）：端到端 —— 损坏的失败原因入库前被清洗', () => {
  it('证据里的损坏复核原因 ⇒ 功能点级 reasons 与行级 reviewReason 都干净', async () => {
    const evidence: FeatureEvidence = {
      featureId: 'F_MOJI',
      actionKind: 'update',
      states: [],
      fields: [],
      tables: [],
      actionEntries: [],
      containers: [],
      evidenceLevel: 'needs_review',
      coverageKeys: [],
      needsReview: true,
      uncovered: [],
      // ⚠ 实库同型乱码：「定」被解成了两个 U+FFFD
      reviewReason: '未��位到功能点入口：逐级进入后仍无可见可点击入口',
    };
    const input: CaseInput = {
      featureTable: [[fp('修改', 'F_MOJI')]],
      scope: 'all',
      metaConfig: meta,
      featureProfiles: [{ featureId: 'F_MOJI', testPoint: '修改', actionKind: 'update' }],
      featureEvidence: { F_MOJI: evidence },
    };
    const out = await run(input);

    const result = out.featureResults!.find((item) => item.featureId === 'F_MOJI')!;
    expect(result.status).toBe('needs_review');
    expect(result.reasons.length).toBeGreaterThan(0);
    for (const reason of result.reasons) {
      expect(reason).not.toContain('\uFFFD');
      expect(hasUnreadableChars(reason)).toBe(false);
    }
    // ⛔ 不静默删掉：损坏位置以可读占位呈现，其余上下文保留
    const joined = result.reasons.join('；');
    expect(joined).toContain(UNREADABLE_MARKER);
    expect(joined).toContain('位到功能点入口');
  });
});
