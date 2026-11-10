/**
 * @file caseDelivery.test.ts
 * @description D-28 回归：交付三列的 `\` 不得在回写时被抹成空串（2026-11-10）
 *
 * 金标准实测（887/887、887/887、884/887）：初次测试结果/回归测试结果/测试结论
 * **一律填单反斜杠 `\`**，不得留空、不得填「通过」「Pass」「Y」「√」。
 *
 * 旧缺陷：`fromCaseView` 把 `\\` 回写成 `''`，且与 `toCaseView`（读取侧默认 `\\`）不对称
 *          ⇒ 用户在前端保存一次，金标准要求的 `\\` 就变成空。
 *
 * 本测试锁定：
 *   ① 保存一次后三列仍是 `\`（未编辑的默认占位不被抹掉）；
 *   ② 用户**显式**编辑过的值原样保留（含主动清空 ⇒ 空串）；
 *   ③ 读取侧与回写侧对称（空值两侧都回落为占位）。
 */
import { describe, expect, it } from 'vitest';
import { fromCaseView, toCaseView } from './pipeline';
import {
  DELIVERY_FIELDS,
  DELIVERY_PLACEHOLDER,
  mergeDeliveryEdited,
  normalizeDeliveryValue,
  resolveDeliveryValue,
} from './caseDelivery';
import { initialState, reducer } from '../context';
import type { AppState, CaseGroupView, MetaHeader } from '../context';

const meta: MetaHeader = {
  system: 'SYS',
  testPointId: 'SYS_USER_01',
  testPoint: '用户管理',
  testers: '',
  clientStaff: '',
  developerStaff: '',
  firstTestDate: '',
  regressionDate: '',
  conclusionRule: '',
  precondition: '',
};

function makeGroup(overrides: Partial<CaseGroupView> = {}): CaseGroupView {
  return {
    groupId: 'grp-SYS_USER_01',
    caseNo: 'SYS_USER_01',
    content: '新增',
    moduleName: '用户',
    precondition: '',
    featureId: 'SYS_USER_01',
    scenarioId: 'SYS_USER_01.create.01',
    steps: [
      {
        stepId: 'step-0',
        stepNumber: 'Step1',
        operation: '查看表单',
        expected: '表单可读',
        firstResult: '\\',
        regressionResult: '\\',
        conclusion: '\\',
      },
    ],
    ...overrides,
  };
}

describe('D-28 —— 交付三列的 \\ 回写（2026-11-10）', () => {
  it('保存一次后三列仍是 \\（默认占位不被抹成空串）', () => {
    const sheets = fromCaseView([makeGroup()], meta);
    expect(sheets).toHaveLength(1);
    const row = sheets[0].rows[0];
    expect(row.firstResult).toBe('\\');
    expect(row.regressionResult).toBe('\\');
    expect(row.conclusion).toBe('\\');
    expect(row.firstResult).not.toBe('');
  });

  it('连续保存多次仍是 \\（幂等，不会第一次保存就丢）', () => {
    let groups = [makeGroup()];
    for (let round = 0; round < 3; round += 1) {
      const sheets = fromCaseView(groups, meta);
      const row = sheets[0].rows[0];
      expect([row.firstResult, row.regressionResult, row.conclusion]).toEqual(['\\', '\\', '\\']);
      // 模拟「读回来再存」：toCaseView → fromCaseView
      groups = toCaseView(sheets).groups;
    }
  });

  it('历史遗留的空串在回写时补回占位 \\（保守方向：宁可显示占位，也不丢交付约定）', () => {
    const group = makeGroup();
    group.steps[0].firstResult = '';
    group.steps[0].regressionResult = '';
    group.steps[0].conclusion = '';
    const row = fromCaseView([group], meta)[0].rows[0];
    expect(row.firstResult).toBe('\\');
    expect(row.regressionResult).toBe('\\');
    expect(row.conclusion).toBe('\\');
  });

  it('用户显式编辑过的值原样保留（不被占位覆盖）', () => {
    const group = makeGroup();
    group.steps[0].firstResult = '已核对';
    group.steps[0].deliveryEdited = { firstResult: true };
    const row = fromCaseView([group], meta)[0].rows[0];
    expect(row.firstResult).toBe('已核对');
    // 未编辑的另两列仍是占位
    expect(row.regressionResult).toBe('\\');
    expect(row.conclusion).toBe('\\');
  });

  it('用户显式清空的列保留为空（区分「主动清空」与「未编辑的占位」）', () => {
    const group = makeGroup();
    group.steps[0].conclusion = '';
    group.steps[0].deliveryEdited = { conclusion: true };
    const row = fromCaseView([group], meta)[0].rows[0];
    expect(row.conclusion).toBe('');
    expect(row.firstResult).toBe('\\');
  });

  it('读取侧与回写侧对称：空值两侧都回落为占位 \\', () => {
    const view = toCaseView([
      {
        sheetName: '用户',
        meta: {
          systemName: 'SYS',
          testPointId: 'SYS_USER_01',
          testPoint: '用户管理',
          testers: '',
          clientStaff: '',
          developerStaff: '',
          firstTestDate: '',
          regressionDate: '',
          conclusionRule: '',
          precondition: '',
        },
        rows: [
          {
            caseNo: 'SYS_USER_01',
            content: '新增',
            step: 'Step1',
            operation: '查看表单',
            expected: '表单可读',
            firstResult: '',
            regressionResult: '',
            conclusion: '',
            id: 'row-1',
            featureId: 'SYS_USER_01',
            targetTestPoint: '新增',
          },
        ],
      },
    ]);
    expect(view.groups[0].steps[0].firstResult).toBe('\\');
    expect(view.groups[0].steps[0].regressionResult).toBe('\\');
    expect(view.groups[0].steps[0].conclusion).toBe('\\');
    expect(view.rows[0].firstResult).toBe('\\');
  });
});

describe('D-28 —— 状态层「显式编辑」标记（编辑 → 保存 全链路）', () => {
  function stateWithGroup(): AppState {
    return { ...initialState, caseGroups: [makeGroup()] };
  }

  it('CASE_STEP_UPDATE 命中交付列 ⇒ 打上「已编辑」标记', () => {
    const next = reducer(stateWithGroup(), {
      type: 'CASE_STEP_UPDATE',
      groupId: 'grp-SYS_USER_01',
      stepId: 'step-0',
      patch: { conclusion: '' },
    });
    expect(next.caseGroups[0].steps[0].deliveryEdited).toEqual({ conclusion: true });
    expect(next.caseGroups[0].steps[0].conclusion).toBe('');
  });

  it('编辑非交付列不会误标（避免把占位当成用户意图）', () => {
    const next = reducer(stateWithGroup(), {
      type: 'CASE_STEP_UPDATE',
      groupId: 'grp-SYS_USER_01',
      stepId: 'step-0',
      patch: { operation: '新操作' },
    });
    expect(next.caseGroups[0].steps[0].deliveryEdited).toEqual({});
  });

  it('用户清空后保存 ⇒ 清空被保留，其余两列仍是占位 \\', () => {
    const next = reducer(stateWithGroup(), {
      type: 'CASE_STEP_UPDATE',
      groupId: 'grp-SYS_USER_01',
      stepId: 'step-0',
      patch: { conclusion: '' },
    });
    const row = fromCaseView(next.caseGroups, meta)[0].rows[0];
    expect(row.conclusion).toBe('');
    expect(row.firstResult).toBe('\\');
    expect(row.regressionResult).toBe('\\');
  });

  it('没有编辑过就保存 ⇒ 三列仍是 \\（默认占位不丢）', () => {
    const row = fromCaseView(stateWithGroup().caseGroups, meta)[0].rows[0];
    expect(row.firstResult).toBe('\\');
    expect(row.regressionResult).toBe('\\');
    expect(row.conclusion).toBe('\\');
  });
});

describe('交付三列约定的单一真源（caseDelivery.ts）', () => {  it('交付三列就是那三列', () => {
    expect([...DELIVERY_FIELDS]).toEqual(['firstResult', 'regressionResult', 'conclusion']);
    expect(DELIVERY_PLACEHOLDER).toBe('\\');
  });

  it('normalizeDeliveryValue：空 ⇒ 占位，非空原样', () => {
    expect(normalizeDeliveryValue(undefined)).toBe('\\');
    expect(normalizeDeliveryValue('')).toBe('\\');
    expect(normalizeDeliveryValue('  ')).toBe('\\');
    expect(normalizeDeliveryValue('\\')).toBe('\\');
    expect(normalizeDeliveryValue('已核对')).toBe('已核对');
  });

  it('resolveDeliveryValue：已编辑 ⇒ 原样（可为空）；未编辑 ⇒ 占位', () => {
    expect(resolveDeliveryValue('\\', false)).toBe('\\');
    expect(resolveDeliveryValue('', false)).toBe('\\');
    expect(resolveDeliveryValue('', true)).toBe('');
    expect(resolveDeliveryValue('已核对', true)).toBe('已核对');
    expect(resolveDeliveryValue(undefined, true)).toBe('');
  });

  it('mergeDeliveryEdited：补丁里出现交付列 ⇒ 标记为已编辑', () => {
    expect(mergeDeliveryEdited(undefined, { firstResult: 'x' })).toEqual({ firstResult: true });
    expect(mergeDeliveryEdited({ firstResult: true }, { conclusion: '' })).toEqual({
      firstResult: true,
      conclusion: true,
    });
    expect(mergeDeliveryEdited(undefined, { operation: 'x' })).toEqual({});
    expect(mergeDeliveryEdited(undefined, undefined)).toEqual({});
  });
});
