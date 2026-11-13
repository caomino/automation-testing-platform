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

  it('⚠ kebab-case（cost-form）**不被**形态判据拦 —— 由采集循环的可见性判据处理', () => {
    // 核心断言：形态判据**不**处理 kebab-case。
    // 理由：真实英文可读标签也可能是 kebab-case（start-date）⇒ 无条件黑名单会误杀。
    // 规范 docs/二次探索与用例生成-全系统适配规范.md §1 明确把「用纯英文判脏」列为禁止项，
    // 正解是「有无可读标签」⇒ 页面上看得见才算人写的标签。
    expect(isLeakedToken('cost-form')).toBe(false);
    expect(isLeakedToken('start-date')).toBe(false);
  });
});

/**
 * 2026-11-13 真机事故回归：DOM `name` 属性（页面上不可见的机器标识符）泄漏为字段名。
 *
 * 采集器 label 优先级链最后兜底是 DOM `name`（semantic-elements.ts `toExploredElement`）：
 *   ariaLabel ‖ labelByFor ‖ labelByAria ‖ labelFor ‖ placeholder ‖ node.name
 * ⇒ 产出 cost-form / worked-form / empInfo-form 等字段名，
 *   实测 **43/79 行**用例含此类英文 token（用户原话「测试用例中出现不明英文」）。
 *
 * 修法（采集侧）：**页面上可见才算人写的可读标签**；不可见的分隔符形态标识符一律丢弃。
 */
function engineWithLabelSource(opts: {
  /** 该控件的 label（模拟采集器合并后的结果） */
  label?: string;
  /** 页面可见文本（例如 <label>start-date</label> 的文本） */
  visibleTexts?: string[];
}): McpEngine {
  const elements: ExploredElement[] = [
    ...(opts.visibleTexts ?? []).map((t, i) => ({
      ref: `label-${i}`, tag: 'label', selector: `label:nth-of-type(${i + 1})`, text: t,
      interactive: false, isFormControl: false, suggestedAction: 'navigate',
    } as unknown as ExploredElement)),
    {
      ref: 'ctl', tag: 'input', selector: '#ctl', text: '', label: opts.label,
      interactive: true, inputType: 'text', isFormControl: true, suggestedAction: 'fill',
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

describe('2026-11-13：不可见的 DOM 标识符不得成为字段名', () => {
  it('页面上看不见的 kebab-case 标识符被丢弃', async () => {
    const res = await exploreFeatureEvidence(
      engineWithLabelSource({ label: 'cost-form' }),
      { featureId: 'tp_query', actionKind: 'query', url: 'https://x.com/users' },
    );
    expect(res.evidence.fields.map((f) => f.name)).not.toContain('cost-form');
    const keys = res.evidence.coverageKeys ?? [];
    expect(keys.some((k) => k.includes('cost-form'))).toBe(false);
  });

  it('页面上**看得见**的 kebab-case 英文标签必须保留（不得误杀英文 UI）', async () => {
    const res = await exploreFeatureEvidence(
      engineWithLabelSource({ label: 'start-date', visibleTexts: ['start-date'] }),
      { featureId: 'tp_query', actionKind: 'query', url: 'https://x.com/users' },
    );
    expect(res.evidence.fields.map((f) => f.name)).toContain('start-date');
  });

  it('中文标签一律保留（可见性判据不得影响中文）', async () => {
    const res = await exploreFeatureEvidence(
      engineWithLabelSource({ label: '流程名称' }),
      { featureId: 'tp_query', actionKind: 'query', url: 'https://x.com/users' },
    );
    expect(res.evidence.fields.map((f) => f.name)).toContain('流程名称');
  });

  it('snake_case 形态由形态判据处理（形态①已含 _）—— 可见性判据只补 kebab-case', async () => {
    // `cost_form` 含 `_` ⇒ 命中 isLeakedToken 形态①（纯英文标识符）⇒ 采集侧已丢弃，
    // 与是否可见无关。⚠ 代价：真实的英文 snake_case 可读标签也会被误杀 —— 这是**既有行为**，
    //   本次不扩大改动面（规范 §1 要求「有无可读标签」，彻底解法需采集侧透传标签来源）。
    const dropped = await exploreFeatureEvidence(
      engineWithLabelSource({ label: 'cost_form' }),
      { featureId: 'tp_query', actionKind: 'query', url: 'https://x.com/users' },
    );
    expect(dropped.evidence.fields.map((f) => f.name)).not.toContain('cost_form');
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
