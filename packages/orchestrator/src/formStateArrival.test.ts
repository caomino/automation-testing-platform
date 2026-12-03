/**
 * @file formStateArrival.test.ts
 * @description R62 TDD：真机（2026-11-23，OA 公户借款/现金借款）取证 ——
 *   二次探索打开的功能点入口 URL **就是新建借款表单本身**，页面上
 *   `#loadNo / #loadDate / #loadName / #deptName / #loadAmount / 提交 / 关闭` 都在，
 *   但 `新建借款` 按钮已不在当前视图 ⇒ `actionNode=NONE` ⇒ `observed=false`
 *   ⇒ `states` 不含 create ⇒ `deriveCoverageKeys` 的必填/格式/长度/枚举族全部不派生
 *   ⇒ 用例只剩「列表展示 + 查询不存在值」，用户反馈「测试场景一点不齐全」。
 *
 *   ✅ 正解（行为 > 结构）：页面**已经处于表单态**这一行为事实，优先于
 *      「动作入口按钮必须仍在 DOM」这一结构要求。
 *   ⛔ 判据只看 DOM 结构（入口节点是否存在 + 可录入控件数量/形态），
 *      零系统名 / 零页面名 / 零中文控件文案清单（HARD RULE #0）。
 */
import { describe, it, expect, vi } from 'vitest';
import type { ExploredElement } from '@test-platform/contracts';
type McpEngine = Parameters<typeof exploreFeatureEvidence>[0];
import { exploreFeatureEvidence, hasArrivedAtFormState } from './featureEvidenceExplorer';

function control(selector: string, overrides: Partial<ExploredElement> = {}): ExploredElement {
  return {
    ref: selector,
    tag: 'input',
    selector,
    text: '',
    label: selector.replace('#', ''),
    interactive: true,
    isFormControl: true,
    inputType: 'text',
    suggestedAction: 'fill',
    ...overrides,
  } as ExploredElement;
}

function button(selector: string): ExploredElement {
  return {
    ref: selector, tag: 'button', selector, text: '提交', interactive: true,
    isFormControl: false, suggestedAction: 'click',
  } as ExploredElement;
}

describe('R62 表单态到达判据', () => {
  it('入口按钮不在 DOM + 当前页有 ≥3 个可录入控件 ⇒ 判定已到达表单态', () => {
    const elements = [
      control('#f1'), control('#f2'), control('#f3'), control('#f4'),
      button('#submit'),
    ];
    expect(hasArrivedAtFormState(undefined, elements)).toBe(true);
  });

  it('⛔ 入口按钮仍在 DOM ⇒ 走原有 observed 通道，不得判为表单态', () => {
    const entry = button('#new');
    const elements = [entry, control('#f1'), control('#f2'), control('#f3')];
    expect(hasArrivedAtFormState(entry, elements)).toBe(false);
  });

  it('⛔ 只有 1~2 个查询框的列表页不得被误判为表单态', () => {
    expect(hasArrivedAtFormState(undefined, [control('#q1'), button('#search')])).toBe(false);
    expect(hasArrivedAtFormState(undefined, [control('#q1'), control('#q2'), button('#search')])).toBe(false);
  });

  it('⛔ 隐藏域 / 按钮型 input / 禁用控件 / form 容器不计入可录入控件', () => {
    const elements = [
      control('#hidden', { inputType: 'hidden' }),
      control('#submit', { inputType: 'submit' }),
      control('#off', { disabled: true }),
      control('#form', { tag: 'form' }),
      control('#ok'),
    ];
    expect(hasArrivedAtFormState(undefined, elements)).toBe(false);
  });

  it('空页面 / 纯表格页不得误判', () => {
    expect(hasArrivedAtFormState(undefined, [])).toBe(false);
    expect(hasArrivedAtFormState(undefined, [button('#b1'), button('#b2'), button('#b3')])).toBe(false);
  });

  it('⛔ 表单页用 table 布局（带 th 标签与多行）仍必须判为表单态（撤回误杀防线的回归锁）', () => {
    const layoutTable: ExploredElement = {
      ref: '#layout', tag: 'table', selector: '#layout', text: '', interactive: false,
      isFormControl: false, suggestedAction: 'navigate',
      tableInfo: { columns: ['借款单据号', '借款日期'], rowCount: 4 },
    } as unknown as ExploredElement;
    const elements = [layoutTable, control('#f1'), control('#f2'), control('#f3')];
    expect(hasArrivedAtFormState(undefined, elements)).toBe(true);
  });
});

/**
 * 端到端锁：入口 URL 就是表单页时，采集侧必须真的把 create 状态与
 * 必填/格式/长度族写进证据，否则下游生成侧永远只有「列表 + 查不存在值」。
 */
describe('R62 表单态到达 → 覆盖键派生', () => {
  const FORM_PAGE: ExploredElement[] = [
    control('#loadNo', { label: '借款单据号', required: true }),
    control('#loadAmount', { label: '借款金额', pattern: '^[0-9]+$', maxLength: 12 }),
    control('#loadDate', { label: '借款日期' }),
    control('#remark', { label: '备注' }),
    button('#submit'),
  ];

  function formPageEngine(): McpEngine {
    return {
      navigate: vi.fn().mockResolvedValue(undefined),
      runStep: vi.fn().mockResolvedValue(undefined),
      runReadOnlyClick: vi.fn().mockResolvedValue({ status: 'performed', beforeUrl: 'https://x.test/fina/load', afterUrl: 'https://x.test/fina/load', urlChanged: false }),
      waitForTimeout: vi.fn().mockResolvedValue(undefined),
      extractPageElements: vi.fn().mockResolvedValue(FORM_PAGE),
      getCurrentUrl: vi.fn().mockResolvedValue('https://x.test/fina/load'),
      evaluate: vi.fn().mockResolvedValue(true),
    } as unknown as McpEngine;
  }

  it('入口按钮不在 DOM 但页面已是表单 ⇒ states 含 create，coverageKeys 含必填/格式/长度族', async () => {
    const res = await exploreFeatureEvidence(formPageEngine(), {
      featureId: 'F_FORM_ARRIVAL',
      actionKind: 'create',
      url: 'https://x.test/fina/load',
      actionSelector: '#newLoan',
      actionText: '新建借款',
    });
    const keys = res.evidence.coverageKeys;
    expect(res.evidence.states).toContain('create');
    expect(keys).toContain('create.ready');
    expect(keys).toContain('create.required.借款单据号');
    expect(keys).toContain('create.pattern.借款金额');
    expect(keys).toContain('create.length.借款金额');
  });

  it('⛔ 页面只有 1 个查询框时不得凭空记 create 状态', async () => {
    const listPage = [control('#q'), button('#search')];
    const engine = formPageEngine();
    (engine.extractPageElements as any).mockResolvedValue(listPage);
    const res = await exploreFeatureEvidence(engine, {
      featureId: 'F_LIST_ONLY',
      actionKind: 'create',
      url: 'https://x.test/list',
      actionSelector: '#newLoan',
      actionText: '新建借款',
    });
    expect(res.evidence.states).not.toContain('create');
  });
});
