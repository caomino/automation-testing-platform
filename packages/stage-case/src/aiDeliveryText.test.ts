/**
 * @file aiDeliveryText.test.ts
 * @description R84 TDD：交付用例正文**零编码损坏字符**。
 *
 * 真机取证（batch_55bef58d…）：AI 原始响应 `…共 9 列，列表区域内容完整呈现…` 完全干净，
 * 平台确定性候选也干净，但交付用例里「列」字变成了 2 个 U+FFFD
 * ⇒ 损坏可能发生在生成之后的任意一环，只拦 AI 输出不够。
 * ⇒ 在 AI 文案进入产物的唯一入口 mergeAiText 加硬闸：
 *      AI 文案坏了 ⇒ 回退确定性候选；候选也坏 ⇒ 删除损坏码元。
 * ⛔ 不改变 T6-02 冻结契约：仍只取 operation / expected，结构字段一律来自候选。
 */
import { describe, it, expect, vi } from 'vitest';
import type { CaseInput, FeatureEvidence } from '@test-platform/contracts';
import { mergeAiText, run } from './index';
import type { CaseAIClient } from './aiCaseRows';

const R = '\uFFFD';
const BASE = {
  operation: '在【薪酬查看】页面，点击【列表】进入列表区域并核对表头内容',
  expected: '进入列表区域，表头依次展示序号、员工姓名、所属部门，共 9 列，列表区域内容完整呈现，可返回原页面',
};
const CANDIDATE = {
  operation: '在【薪酬管理的列表】页面，点击【列表】进入该入口对应的视图并核对页面内容',
  expected: '进入【列表】对应的视图，列表展示序号、员工姓名、所属部门等 9 列，可返回原页面',
};

describe('R84 交付文案零编码损坏（mergeAiText 唯一入口）', () => {
  it('AI 文案干净 ⇒ 逐字保留（不破坏 T6-02 冻结契约）', () => {
    expect(mergeAiText(CANDIDATE, BASE)).toEqual(BASE);
  });

  it('AI 文案含 U+FFFD ⇒ 该字段回退干净的确定性候选', () => {
    const dirty = `${BASE.expected.slice(0, 30)}${R}${R}${BASE.expected.slice(31)}`;
    const merged = mergeAiText(CANDIDATE, { operation: BASE.operation, expected: dirty });
    expect(merged.operation).toBe(BASE.operation);
    expect(merged.expected).toBe(CANDIDATE.expected);
    expect(merged.expected).not.toContain(R);
  });

  it('候选也损坏 ⇒ 删除损坏码元，绝不把替换字符交给页面', () => {
    const merged = mergeAiText(
      { operation: `在【${R}页面】核对`, expected: `列表${R}展示` },
      null,
    );
    expect(merged.operation).not.toContain(R);
    expect(merged.expected).not.toContain(R);
    expect(merged.operation).toContain('页面');
  });

  it('合法代理项对（扩展字符）不得被误删', () => {
    const emoji = '\u{1F600}';
    const merged = mergeAiText(CANDIDATE, {
      operation: `在【页面${emoji}】核对字段`,
      expected: BASE.expected,
    });
    expect(merged.operation).toContain(emoji);
    expect(merged.expected).toBe(BASE.expected);
  });

  it('不可打印控制字符同样触发回退，产物里不得残留控制字符', () => {
    const merged = mergeAiText(CANDIDATE, {
      operation: `在【页面】核对\u0001字段`,
      expected: BASE.expected,
    });
    expect(merged.operation).toBe(CANDIDATE.operation);
    expect(merged.operation).not.toContain('\u0001');
  });

  it('端到端：AI 返回含乱码 ⇒ 产物零乱码、status=generated、无 blocking', async () => {
    const meta = {
      systemName: 'SYS', testPointId: '', testPoint: '', testers: '', clientStaff: '',
      developerStaff: '', firstTestDate: '', regressionDate: '', conclusionRule: '',
      precondition: '已登录',
    };
    const ev: FeatureEvidence = {
      featureId: 'MOD_SUB_PAGE_01', actionKind: 'list', states: ['base'],
      fields: [{ ref: '#f', selector: '#f', name: '员工姓名', inputType: 'text' }],
      tables: [{ ref: '#t', selector: '#t', columns: ['序号', '员工姓名', '所属部门'], rowCount: 2 }],
      actionEntries: [{ actionKind: 'list', ref: 'a', selector: 'a', text: '列表', triggerable: false, observed: true }],
      containers: [], coverageKeys: ['list.display'],
      evidenceLevel: 'observed', needsReview: false, uncovered: [],
    } as unknown as FeatureEvidence;
    const input = {
      featureTable: [[['1', '功能性测试', '1.0.0', 'SYS', '模块', '子模块', '页面-列表', '列表', 'MOD_SUB_PAGE_01']]],
      scope: 'all', metaConfig: meta,
      featureProfiles: [{ featureId: 'MOD_SUB_PAGE_01', testPoint: '列表', actionKind: 'list' }],
      featureEvidence: { MOD_SUB_PAGE_01: ev },
      aiConfig: { enabled: true, configId: 'cfg-1' },
    } as unknown as CaseInput;
    const aiClient: CaseAIClient = {
      complete: vi.fn(async () => ({
        text: JSON.stringify({
          operation: BASE.operation,
          expected: `${BASE.expected.slice(0, 20)}${R}${R}${BASE.expected.slice(21)}`,
        }),
      })),
    } as unknown as CaseAIClient;
    const out = await run(input, { aiClient });
    expect(out.featureResults?.[0]?.status).toBe('generated');
    expect(out.qualityGateIssues.filter((i) => i.blocking)).toEqual([]);
    expect(JSON.stringify(out)).not.toContain(R);
  });
});
