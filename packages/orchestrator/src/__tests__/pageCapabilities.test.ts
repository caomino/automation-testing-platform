/**
 * @file pageCapabilities.test.ts
 * @description 批3（T3-01）：页面**能力集**（列表展示 / 筛选查询）——「表格 + 筛选表单」的页面
 *              不再丢失查询维度（用户诉求③：列表中应该包含查询）。
 *
 * ## 背景（真实缺陷）
 * 旧实现按「有表格 ⇒ list，否则有表单 ⇒ query」**互斥**判页面身份：
 * 一个既带数据表格、又带筛选表单的页面被判成纯 list ⇒ 筛选表单被整个吞掉，
 * 覆盖键里既没有 `query.field.*`，也没有任何表达「本页有筛选能力」的键 ⇒
 * 下游用例生成阶段**完全不知道**这个页面可以查询。
 *
 * ## 本批的判据（结构事实，零文案指纹）
 * - 「列表展示」能力 = 快照里存在**带列的数据表格**；
 * - 「筛选查询」能力 = 同一快照里存在**表格容器之外的具名表单控件**。
 *
 * ⛔ 判据里**不出现**「查询/重置/搜索/筛选」等中文文案：那是文案指纹，换个系统就失效
 *   （HARD RULE #0）。控件的**可读名**只用于**文案生成**，不参与能力判定 —— 本文件
 *   用「筛选控件改名但结构不变，能力集必须完全一致」把这一点钉死。
 *
 * ## 覆盖的四种情形
 * 1. 表格 + 筛选表单 ⇒ **同时**具备两种能力（旧的互斥判据在这里退化为「只有 list」）；
 * 2. 只有表格 ⇒ 只有列表能力（表格自带筛选归 `list.search`，不算页面级查询能力）；
 * 3. 只有表单 ⇒ 只有查询能力；
 * 4. 判据与任何按钮文案无关。
 */
import { describe, it, expect, vi } from 'vitest';
import type { McpEngine, ExploredElement } from '@test-platform/contracts';
import { exploreFeatureEvidence, detectPageCapabilities } from '../featureEvidenceExplorer.js';

/** 造一个具名输入框（结构事实：tag=input / isFormControl=true） */
function textInput(ref: string, name: string, selector = `#${ref}`): ExploredElement {
  return {
    ref, tag: 'input', selector, text: '', label: name, interactive: true,
    inputType: 'text', isFormControl: true, suggestedAction: 'fill',
  } as unknown as ExploredElement;
}

/** 造一个按钮（结构事实：tag=button / isFormControl=false） */
function button(ref: string, name: string): ExploredElement {
  return {
    ref, tag: 'button', selector: `#${ref}`, text: name, label: name, interactive: true,
    isFormControl: false, suggestedAction: 'click',
  } as unknown as ExploredElement;
}

/** 造一个带列的数据表格 */
function dataTable(ref = 'tbl', columns: string[] = ['编号', '名称']): ExploredElement {
  return {
    ref, tag: 'table', selector: `#${ref}`, text: '', interactive: false,
    isFormControl: false, suggestedAction: 'click',
    tableInfo: {
      columns, rowCount: 3, hasPagination: true, hasSorting: false,
      hasFilter: false, filterFields: [],
    },
  } as unknown as ExploredElement;
}

/** 引擎桩：只返回给定元素列表 */
function engineOf(elements: ExploredElement[]): McpEngine {
  return {
    navigate: vi.fn().mockResolvedValue(undefined),
    runStep: vi.fn().mockResolvedValue(undefined),
    runReadOnlyClick: vi.fn().mockResolvedValue({ status: 'performed', beforeUrl: 'https://x.com/list', afterUrl: 'https://x.com/list' }),
    waitForTimeout: vi.fn().mockResolvedValue(undefined),
    extractPageElements: vi.fn().mockResolvedValue(elements),
    getCurrentUrl: vi.fn().mockResolvedValue('https://x.com/list'),
    evaluate: vi.fn().mockResolvedValue(true),
  } as unknown as McpEngine;
}

describe('批3 T3-01：页面能力集判定（结构判据）', () => {
  it('表格 + 筛选表单 ⇒ 同时具备「列表展示」与「筛选查询」两种能力', () => {
    const capabilities = detectPageCapabilities([
      textInput('f1', '院区'),
      textInput('f2', '名称'),
      dataTable(),
    ]);

    expect(capabilities.hasList).toBe(true);
    expect(capabilities.hasQuery).toBe(true);
    // 筛选字段集合：保序去重，供下游派生查询族键与生成文案
    expect(capabilities.filterFields).toEqual(['院区', '名称']);
  });

  it('只有表格 ⇒ 只有列表能力（表格自带筛选字段不计入页面级查询能力）', () => {
    const table = dataTable();
    // 表格头部自带的筛选控件（归 list.search 族，不重复计入页面级维度）
    table.tableInfo = { ...table.tableInfo!, hasFilter: true, filterFields: ['关键字'] };

    const capabilities = detectPageCapabilities([table, textInput('f1', '关键字')]);

    expect(capabilities.hasList).toBe(true);
    expect(capabilities.hasQuery).toBe(false);
    expect(capabilities.filterFields).toEqual([]);
  });

  it('只有表单（无表格）⇒ 只有筛选查询能力', () => {
    const capabilities = detectPageCapabilities([textInput('f1', '名称')]);

    expect(capabilities.hasList).toBe(false);
    expect(capabilities.hasQuery).toBe(true);
    expect(capabilities.filterFields).toEqual(['名称']);
  });

  it('表格行内的控件不算页面级筛选控件（祖先标签链判据）', () => {
    const inCell = textInput('f1', '行内值', 'tbody > tr > td > input');
    const capabilities = detectPageCapabilities([dataTable(), inCell]);

    expect(capabilities.hasList).toBe(true);
    expect(capabilities.hasQuery).toBe(false);
  });

  it('form 容器本身不作为筛选字段（它的可读名是整段表单文本）', () => {
    const form = {
      ref: 'f0', tag: 'form', selector: '#f0', text: '院区 名称', label: '院区 名称',
      interactive: false, isFormControl: true, suggestedAction: 'click',
    } as unknown as ExploredElement;

    const capabilities = detectPageCapabilities([form, textInput('f1', '名称')]);

    expect(capabilities.filterFields).toEqual(['名称']);
  });

  it('无可读名的控件被诚实丢弃（不臆造筛选字段）', () => {
    const nameless = {
      ref: 'fi3', tag: 'input', selector: '#fi3', text: '', interactive: true,
      inputType: 'text', isFormControl: true, suggestedAction: 'fill',
    } as unknown as ExploredElement;

    const capabilities = detectPageCapabilities([nameless]);

    expect(capabilities.hasQuery).toBe(false);
    expect(capabilities.filterFields).toEqual([]);
  });
});

describe('批3 T3-01：判据与按钮文案无关（⛔ 零文案指纹）', () => {
  it('筛选控件改名但结构不变 ⇒ 能力集完全一致', () => {
    // A 组：控件名带"业务"味；B 组：控件名换成另一种措辞（同样不含任何查询/重置/搜索/筛选字样）
    const a = detectPageCapabilities([textInput('f1', '院区'), textInput('f2', '名称'), dataTable()]);
    const b = detectPageCapabilities([textInput('f1', '所属单位'), textInput('f2', '关键字'), dataTable()]);

    expect(b.hasList).toBe(a.hasList);
    expect(b.hasQuery).toBe(a.hasQuery);
    expect(b.filterFields.length).toBe(a.filterFields.length);
  });

  it('只有按钮带"查询/重置"字样时**不**产生筛选能力（按钮不是表单控件）', () => {
    const capabilities = detectPageCapabilities([
      dataTable(),
      button('b1', '查询'),
      button('b2', '重置'),
      button('b3', '搜索'),
    ]);

    expect(capabilities.hasList).toBe(true);
    expect(capabilities.hasQuery).toBe(false);
    expect(capabilities.filterFields).toEqual([]);
  });

  it('按钮带"查询/重置"字样不改变表格页的能力集（A/B 对照）', () => {
    const withoutButton = detectPageCapabilities([textInput('f1', '院区'), dataTable()]);
    const withButton = detectPageCapabilities([textInput('f1', '院区'), dataTable(), button('b1', '查询')]);

    expect(withButton.hasQuery).toBe(withoutButton.hasQuery);
    expect(withButton.hasList).toBe(withoutButton.hasList);
    expect(withButton.filterFields).toEqual(withoutButton.filterFields);
  });
});

describe('批3 T3-01：覆盖键层面的 A/B（列表页不再丢失筛选维度）', () => {
  it('表格 + 筛选表单的列表页 ⇒ 既有 list.* 键，也保留 list.query.field.* 键', async () => {
    const res = await exploreFeatureEvidence(
      engineOf([textInput('f1', '院区'), textInput('f2', '名称'), dataTable()]),
      { featureId: 'tp_list', actionKind: 'list', url: 'https://x.com/list' },
    );

    const keys = res.evidence.coverageKeys ?? [];
    // 列表维度没有丢
    expect(keys).toContain('list.display');
    // 筛选维度也没丢（旧的互斥判据下这一段是空的）
    expect(keys).toContain('list.query.field.院区');
    expect(keys).toContain('list.query.field.名称');
    // 筛选维度不得污染 query 族（query 族留给独立查询用例组）
    expect(keys.some((key) => key.startsWith('query.field.'))).toBe(false);
  });

  it('纯表格页（无筛选表单）⇒ 只有 list.* 键，没有 list.query.* 键', async () => {
    const res = await exploreFeatureEvidence(
      engineOf([dataTable()]),
      { featureId: 'tp_list', actionKind: 'list', url: 'https://x.com/list' },
    );

    const keys = res.evidence.coverageKeys ?? [];
    expect(keys).toContain('list.display');
    expect(keys.some((key) => key.startsWith('list.query.'))).toBe(false);
  });

  it('纯表单页（无表格）⇒ 只有 query.field.* 键', async () => {
    const res = await exploreFeatureEvidence(
      engineOf([textInput('f1', '院区'), textInput('f2', '名称')]),
      { featureId: 'tp_query', actionKind: 'query', url: 'https://x.com/list' },
    );

    const keys = res.evidence.coverageKeys ?? [];
    expect(keys).toContain('query.field.院区');
    expect(keys).toContain('query.field.名称');
    expect(keys.some((key) => key.startsWith('list.'))).toBe(false);
  });

  it('profile 未分类时按能力集反推 actionKind（表格 + 筛选表单 ⇒ list，且筛选维度仍在）', async () => {
    const res = await exploreFeatureEvidence(
      engineOf([textInput('f1', '院区'), dataTable()]),
      { featureId: 'tp_unknown', url: 'https://x.com/list' },
    );

    expect(res.evidence.actionKind).toBe('list');
    const keys = res.evidence.coverageKeys ?? [];
    expect(keys).toContain('list.display');
    expect(keys).toContain('list.query.field.院区');
  });

  it('profile 未分类时只有表单 ⇒ query', async () => {
    const res = await exploreFeatureEvidence(
      engineOf([textInput('f1', '院区')]),
      { featureId: 'tp_unknown', url: 'https://x.com/list' },
    );

    expect(res.evidence.actionKind).toBe('query');
    expect(res.evidence.coverageKeys ?? []).toContain('query.field.院区');
  });
});
