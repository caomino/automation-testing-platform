/**
 * @file caseMetaPatch.test.ts
 * @description PRD §6.3「应用配置到 Excel」行为契约（2026-11-14 真机补齐三按钮时发现的缺陷）。
 *
 * 缺陷背景：屏④ `metaForm` 用 `useState(metaHeader)` 初始化且从不回同步，
 * 切系统 / 导入 Excel / 线上编辑 meta 之后，点「应用配置到 Excel」会把**上一个系统的旧值**
 * 甚至空值写回当前系统，属于数据污染。
 *
 * PRD 原文：「空值不得覆盖已有值（除非用户清空）」⇒ 用 `touched` 显式标记用户编辑过的字段，
 * 只有被用户亲手清空的字段才允许写空串；否则空值一律跳过。
 */
import { describe, expect, it } from 'vitest';
import { diffMetaPatch, META_PATCH_FIELDS } from './caseMetaPatch';
import type { MetaHeader } from '../context';

const base: MetaHeader = {
  system: '系统甲', testPointId: 'SYS_A_MOD', testPoint: '用户管理',
  testers: '张三', clientStaff: '李四', developerStaff: '',
  firstTestDate: '2026-11-14', regressionDate: '',
  conclusionRule: '与预期一致则通过', precondition: '已登录',
};

describe('diffMetaPatch — 空值不得覆盖已有值，除非用户主动清空', () => {
  it('表单与当前配置完全一致 ⇒ 空 patch（不写库、不污染）', () => {
    expect(diffMetaPatch(base, { ...base })).toEqual({});
  });

  it('只改一个字段 ⇒ patch 只含该字段，其余原值不受影响', () => {
    expect(diffMetaPatch(base, { ...base, testers: '王五' })).toEqual({ testers: '王五' });
  });

  it('两边都为空 ⇒ 不产生 patch', () => {
    expect(diffMetaPatch(base, { ...base, developerStaff: '' })).toEqual({});
  });

  it('用户主动清空某字段（touched 命中）⇒ 允许写空串', () => {
    expect(diffMetaPatch(base, { ...base, testers: '' }, new Set(['testers'])))
      .toEqual({ testers: '' });
  });

  it('未 touched 的字段不会被清空，即使表单里是空串', () => {
    expect(diffMetaPatch(base, { ...base, testers: '' })).toEqual({});
  });

  it('⭐ 过期表单（另一个系统的旧值）不会抹掉当前系统的任何已有值', () => {
    // 场景：metaForm 停留在系统乙（多个字段为空），当前系统甲有值。
    // 若实现为「整个 form 直接覆盖」，甲的 testers/firstTestDate/conclusionRule 会被抹掉。
    const stale: MetaHeader = {
      system: '系统乙', testPointId: '', testPoint: '',
      testers: '', clientStaff: '', developerStaff: '',
      firstTestDate: '', regressionDate: '', conclusionRule: '', precondition: '',
    };
    const patch = diffMetaPatch(base, stale);
    // system 是可见的非空改动 ⇒ 允许更新；其余空值一律不覆盖
    expect(patch).toEqual({ system: '系统乙' });
  });

  it('META_PATCH_FIELDS 覆盖 MetaHeader 全部 10 个字段，不多不少', () => {
    expect([...META_PATCH_FIELDS].sort()).toEqual(Object.keys(base).sort());
  });
});
