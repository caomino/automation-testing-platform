/**
 * @file trailingPunctuation.test.ts
 * @description 批8（D-06b）回归：证据字段名带**尾随装饰标点**时，交付文案不带尾随标点。
 *
 * ## 真实缺陷
 *   实机证据里表单字段名是页面 label 原文：`流程名称:` / `项目名称：`
 *   ⇒ 渲染出的「在【流程名称:】查询条件中…」像一句语法错误。
 *   公司金标准里字段名**不带尾随标点**（`【院区/科室】` / `【名称】`）。
 *
 * ## 判据（类，不是清单）
 *   尾随**装饰性标点类** = Unicode General_Category `Po`（其他标点）∪ `Pd`（连接标点）
 *   —— 见 `companyStyle.stripTrailingPunctuation` 的完整论证。
 *   ⛔ 只处理**尾随**一段：名称中间的标点是语义分隔符（`院区/科室`）必须保留。
 *   ⛔ **至少保留一个字符**：纯标点的名字不能被清空（清空 = 名字消失 = 假内容）。
 *
 * ## 覆盖面
 *   ① 展示路径归一（字段名 / 列名 / 控件名 / 覆盖键后缀）；
 *   ② **匹配路径不归一**（覆盖键仍用原始名 ⇒ 键与证据对得上）。
 */
import { describe, expect, it } from 'vitest';
import { generateActionScenarios } from './actionScenarioEngine';
import { normalizeCoverageKeyFamilies } from './coverageKeyFamily';
import { stripTrailingPunctuation } from './companyStyle';
import type { FeatureEvidence, FeatureProfile } from '@test-platform/contracts';

function profile(overrides: Partial<FeatureProfile> = {}): FeatureProfile {
  return {
    featureId: 'OA_WDBG_WDLC_02',
    testPoint: '查询',
    actionKind: 'query',
    pageUrl: 'https://demo.example.com/bpm/process/myProcess',
    sourceLabel: '查询',
    source: 'web',
    ...overrides,
  };
}

function evidence(overrides: Partial<FeatureEvidence> = {}): FeatureEvidence {
  return {
    featureId: 'OA_WDBG_WDLC_02',
    actionKind: 'query',
    states: ['base'],
    fields: [],
    tables: [],
    actionEntries: [],
    containers: [],
    evidenceLevel: 'observed',
    coverageKeys: [],
    needsReview: false,
    uncovered: [],
    ...overrides,
  } as FeatureEvidence;
}

const ctx = { subModule: '我的流程', featureName: '我的流程', testPoint: '查询' };

describe('D-06b 尾随装饰标点：类判据（Unicode Po ∪ Pd）', () => {
  it('去掉尾随的标点类字符（冒号 / 逗号 / 顿号 / 斜杠 / 连字符）', () => {
    expect(stripTrailingPunctuation('流程名称:')).toBe('流程名称');
    expect(stripTrailingPunctuation('项目名称：')).toBe('项目名称');
    expect(stripTrailingPunctuation('申请日期,')).toBe('申请日期');
    expect(stripTrailingPunctuation('保证金分类、')).toBe('保证金分类');
    expect(stripTrailingPunctuation('院区/科室/')).toBe('院区/科室');
    expect(stripTrailingPunctuation('名称-')).toBe('名称');
  });

  it('中间的标点原样保留（`院区/科室` 的斜杠是语义分隔符，不是装饰）', () => {
    expect(stripTrailingPunctuation('院区/科室')).toBe('院区/科室');
    expect(stripTrailingPunctuation('名称：流程')).toBe('名称：流程');
  });

  it('括号属于名字本体，不去（`名称（旧）` 去掉括号就变了名字）', () => {
    expect(stripTrailingPunctuation('名称（旧）')).toBe('名称（旧）');
  });

  it('纯标点的名字不被清空（清空 = 名字消失 = 产出没法执行的假内容）', () => {
    expect(stripTrailingPunctuation(':')).toBe(':');
    expect(stripTrailingPunctuation('：')).toBe('：');
    expect(stripTrailingPunctuation('   ')).toBe('');
    expect(stripTrailingPunctuation('')).toBe('');
  });
});

describe('D-06b 端到端：字段名带尾随冒号时，文案里不带', () => {
  it('查询变体里的字段名已归一（`流程名称:` → `流程名称`）', () => {
    const ev = evidence({
      fields: [{ ref: 'fi1', selector: 'iframe select:1', name: '流程名称:' }],
      coverageKeys: ['query.fields'],
    });
    const candidates = generateActionScenarios(profile(), ev, ctx);
    const text = candidates.map((c) => `${c.operation} ${c.expected}`).join('\n');
    expect(text).toContain('【流程名称】');
    expect(text).not.toContain('流程名称:');
  });

  it('名字中间的标点保留（`院区/科室` 不变）', () => {
    const ev = evidence({
      fields: [{ ref: 'fi1', selector: 'iframe select:1', name: '院区/科室' }],
      coverageKeys: ['query.fields'],
    });
    const candidates = generateActionScenarios(profile(), ev, ctx);
    const text = candidates.map((c) => `${c.operation} ${c.expected}`).join('\n');
    expect(text).toContain('【院区/科室】');
  });

  it('纯标点的字段名不被清空（文案里不留空括号）', () => {
    const ev = evidence({
      fields: [{ ref: 'fi1', selector: 'iframe select:1', name: ':' }],
      coverageKeys: ['query.fields'],
    });
    const candidates = generateActionScenarios(profile(), ev, ctx);
    const text = candidates.map((c) => `${c.operation} ${c.expected}`).join('\n');
    expect(text).not.toContain('【】');
    expect(text).not.toContain('[]');
  });

  it('覆盖键与证据匹配仍用**原始名**（归一只发生在展示侧）', () => {
    const ev = evidence({
      actionKind: 'create',
      fields: [{ ref: 'fi1', selector: 'input', name: '流程名称:', required: true }],
    });
    const candidates = generateActionScenarios(
      profile({ actionKind: 'create', testPoint: '新增' }),
      ev,
      { ...ctx, testPoint: '新增' },
    );
    const required = candidates.find((c) => c.coverageKey === 'exception.required');
    // ⚠ 2026-11-13：反向场景独立成条后，必填分支折叠成**族键**（`exception.required`），
    //   原始字段名（含尾随标点）保留在**族成员标签**里 ⇒ 匹配仍用原始名，展示仍归一。
    expect(required?.coverageKey).toBe('exception.required');
    expect(required?.operation).toContain('【流程名称】');
    expect(required?.operation).not.toContain('流程名称:');
  });

  it('族成员标签保留**原始字段名**（含尾随标点）⇒ 匹配路径仍用原始名', () => {
    // ⚠ 2026-11-13：覆盖键折叠成族键后，「用原始名与证据匹配」这条契约
    //   落在**族成员标签**上（标签即原始名，未做展示归一）。
    const families = normalizeCoverageKeyFamilies(['create.required.流程名称:']);
    expect(families[0].familyKey).toBe('exception.required');
    expect(families[0].labels).toEqual(['流程名称:']);
  });
});
