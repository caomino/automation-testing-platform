/**
 * @file entryMatchPrecision.test.ts
 * @description 回归测试：2026-11-15 ruoyi 真机取证 —— 二次探索「入口未触发」的两条机制性根因。
 *
 * 现场（真实 ruoyi demo.ruoyi.vip/system/role，DOM_WALK 修复后仍复现）：
 *   ① **文本兜底取第一个匹配** ⇒ 命中**祖先容器**而非动作控件
 *      （真机实测：「新增」有 6 个候选，第一个是 `DIV#toolbar`（text='新增\n\t  '），
 *        它是容器不是按钮 ⇒ 点它不会打开表单 ⇒ create 状态永远采不到）。
 *      正解：候选里优先「文本精确相等 + 可交互」，其次「可交互」。
 *   ② **update 类样例行只认 data-safe-sample 显式属性** ⇒ 真实系统没有该属性
 *      ⇒ 每个 update 类功能点必然 no_safe_sample ⇒ 编辑态字段永远采不到。
 *      正解：允许**只读打开语义**的动作（修改/编辑/变更/详情/查看…）作为样例入口，
 *            但**硬危险词**（删除/导出/提交/保存…）一律不放行。
 *
 * 判据只用元素自身文本 + 交互性 + 动作语义（零系统名、零控件清单，HARD RULE #0）。
 */
import { describe, it, expect } from 'vitest';
import { findCurrentElement } from '../featureEvidenceExplorer.js';
import type { ExploredElement } from '@test-platform/contracts';

function el(partial: Partial<ExploredElement> & { tag: string; text: string; selector: string }): ExploredElement {
  return {
    ref: partial.selector,
    interactive: false,
    label: undefined,
    inputType: undefined,
    href: undefined,
    isFormControl: false,
    suggestedAction: 'click',
    ...partial,
  } as unknown as ExploredElement;
}

describe('入口定位精确化（2026-11-15 真机修正）', () => {
  it('祖先容器与动作控件同含动作文本时 ⇒ 选中「文本精确相等且可交互」的动作控件', () => {
    const elements = [
      el({ tag: 'div', text: '新增\n\t          ', selector: '#toolbar', interactive: true }),
      el({ tag: 'a', text: '新增', selector: 'div > div > div > a', interactive: true }),
      el({ tag: 'a', text: '修改', selector: 'div > div > div > a:nth-of-type(2)', interactive: true }),
    ];
    const picked = findCurrentElement(elements, 'div#toolbar>a.btn.btn-success:nth-of-type(1)', '新增');
    expect(picked?.tag).toBe('a');
    expect(picked?.text).toBe('新增');
  });

  it('selector 精确命中时 ⇒ 直接返回该节点（不进入文本回退）', () => {
    const elements = [
      el({ tag: 'div', text: '新增', selector: '#toolbar' }),
      el({ tag: 'a', text: '新增', selector: 'div#toolbar>a.btn.btn-success:nth-of-type(1)', interactive: true }),
    ];
    const picked = findCurrentElement(elements, 'div#toolbar>a.btn.btn-success:nth-of-type(1)', '新增');
    expect(picked?.selector).toBe('div#toolbar>a.btn.btn-success:nth-of-type(1)');
  });

  it('selector 命中但**文本不符** ⇒ 不得返回该节点（同一 selector 的兄弟节点会误命中）', () => {
    // 真机：stableSelector 对无 id/name 元素只返回标签名路径 ⇒ 同层级兄弟节点 selector 完全相同。
    const elements = [
      el({ tag: 'a', text: '删除', selector: 'div > div > div > a', interactive: true }),
      el({ tag: 'a', text: '编辑', selector: 'div > div > div > a', interactive: true }),
    ];
    const picked = findCurrentElement(elements, 'div > div > div > a', '编辑');
    expect(picked?.text).toBe('编辑');
  });

  it('没有可交互候选时 ⇒ 退回任意候选（保持旧行为，不让功能点直接失败）', () => {
    const elements = [el({ tag: 'span', text: '新增提示', selector: 'span' })];
    const picked = findCurrentElement(elements, 'x-not-exist', '新增');
    expect(picked).toBeDefined();
    expect(picked?.tag).toBe('span');
  });

  it('无动作文本且 selector 失配 ⇒ 返回 undefined（不猜）', () => {
    const elements = [el({ tag: 'a', text: '新增', selector: 'a', interactive: true })];
    expect(findCurrentElement(elements, 'x-not-exist')).toBeUndefined();
  });

  it('动作文本为空白 ⇒ 不做文本回退（避免空串命中一切）', () => {
    const elements = [el({ tag: 'a', text: '任意', selector: 'a', interactive: true })];
    expect(findCurrentElement(elements, 'x-not-exist', '   ')).toBeUndefined();
  });
});
