/**
 * @file featureEvidenceExplorer.leakedToken.test.ts
 * @description T1-05 回归：合成序号 token（如 fi3 / user2 / col1）不得泄漏为字段名。
 *
 * 真实事故：iframe 内表单控件的 ref 由采集器按序号生成（'fi' + 序号），
 * 该控件标签为空时以「空名」入库，下游按 ref 回退 ⇒ 产出 `query.field.fi3`，
 * 把临时 token 直接写进用例字段名。
 *
 * 判据是**形态性质**（合成 token 的结构特征），⛔ 不含 fi3/user2 等任何具体串（HARD RULE #0）。
 */
import { describe, it, expect, vi } from 'vitest';
import type { McpEngine, ExploredElement } from '@test-platform/contracts';
import { exploreFeatureEvidence, isLeakedToken } from '../featureEvidenceExplorer.js';

describe('T1-05：isLeakedToken 识别合成序号 token', () => {
  it('「短前缀 + 纯数字」形态的合成名被识别为泄漏 token', () => {
    expect(isLeakedToken('fi3')).toBe(true);
    expect(isLeakedToken('user2')).toBe(true);
    expect(isLeakedToken('col1')).toBe(true);
    // 带分隔符的同构形态同样命中（形态判据，不绑定具体前缀）
    expect(isLeakedToken('fi-3')).toBe(true);
    expect(isLeakedToken('user_2')).toBe(true);
    expect(isLeakedToken('ab12')).toBe(true);
  });

  it('正常中文名不被误伤', () => {
    expect(isLeakedToken('姓名')).toBe(false);
    expect(isLeakedToken('用户名称')).toBe(false);
    expect(isLeakedToken('请输入用户名')).toBe(false);
    expect(isLeakedToken('查询条件')).toBe(false);
    expect(isLeakedToken('status状态')).toBe(false);
    // 含中文的长标签同样不算泄漏
    expect(isLeakedToken('这是一个非常非常长的中文标签用来测试长度上限判断逻辑是否正确无误')).toBe(false);
  });

  it('既有纯英文标识 token 判定不回归', () => {
    expect(isLeakedToken('theSelect')).toBe(true);
    expect(isLeakedToken('btSelectItem')).toBe(true);
    expect(isLeakedToken('btSelectAll')).toBe(true);
    expect(isLeakedToken('userName')).toBe(true);
    expect(isLeakedToken(undefined)).toBe(false);
    expect(isLeakedToken('')).toBe(false);
  });

  it('非 ASCII 的选择器形态不被当成 token（保持既有行为）', () => {
    expect(isLeakedToken('#name')).toBe(false);
    expect(isLeakedToken('input[name=x]')).toBe(false);
  });
});

/** 只含一个「无标签 + 合成 ref」表单控件的引擎桩（通道与既有回归用例保持一致） */
function engineWithNamelessControl(ref: string): McpEngine {
  const elements: ExploredElement[] = [
    {
      ref, tag: 'input', selector: `iframe input:${ref}`, text: '', interactive: true,
      inputType: 'text', isFormControl: true, suggestedAction: 'fill',
    } as unknown as ExploredElement,
    {
      ref: 'real', tag: 'input', selector: '#real', text: '姓名', label: '姓名', interactive: true,
      inputType: 'text', isFormControl: true, suggestedAction: 'fill',
    } as unknown as ExploredElement,
  ];
  return {
    navigate: vi.fn().mockResolvedValue(undefined),
    runStep: vi.fn().mockResolvedValue(undefined),
    runReadOnlyClick: vi.fn().mockResolvedValue({ status: 'performed', beforeUrl: 'https://x.com/users', afterUrl: 'https://x.com/users#dialog' }),
    waitForTimeout: vi.fn().mockResolvedValue(undefined),
    extractPageElements: vi.fn().mockResolvedValue(elements),
    getCurrentUrl: vi.fn().mockResolvedValue('https://x.com/users'),
    evaluate: vi.fn().mockResolvedValue(true),
  } as unknown as McpEngine;
}

describe('T1-05：合成 ref 不得泄漏进覆盖键', () => {
  it('无标签且 ref 为合成 token 的表单控件不进证据，也不产出 query.field.<token>', async () => {
    const res = await exploreFeatureEvidence(engineWithNamelessControl('fi3'), {
      featureId: 'tp_query', actionKind: 'query', url: 'https://x.com/users',
    });

    // 合成 token 的控件被丢弃（无可读身份 ⇒ 诚实降级）
    expect(res.evidence.fields.map((field) => field.name)).not.toContain('fi3');
    expect(res.evidence.fields.map((field) => field.ref)).not.toContain('fi3');
    // 有可读中文标签的字段照常采集
    expect(res.evidence.fields.map((field) => field.name)).toContain('姓名');

    // 覆盖键里不得出现 token
    const keys = res.evidence.coverageKeys ?? [];
    expect(keys.some((key) => /fi3/.test(key))).toBe(false);
    expect(keys.some((key) => /query\.field\./.test(key) && /[^一-龥]/.test(key.replace(/^query\.field\./, '')))).toBe(false);
  });

  it('合成 ref 形态变化（fi-3 / user2）同样被拦住', async () => {
    for (const ref of ['fi-3', 'user2', 'col1']) {
      const res = await exploreFeatureEvidence(engineWithNamelessControl(ref), {
        featureId: 'tp_query', actionKind: 'query', url: 'https://x.com/users',
      });
      const keys = res.evidence.coverageKeys ?? [];
      expect(keys.some((key) => key.includes(ref))).toBe(false);
      expect(res.evidence.fields.map((field) => field.name)).not.toContain(ref);
    }
  });
});
