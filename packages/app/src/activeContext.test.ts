/**
 * @file activeContext.test.ts
 * @description 回归锁：2026-11-06 真实事故 —— 用户切到 oa 后刷新跳回空数据默认项目，
 *   屏④ 显示「0 个用例分组」，而库里 19 sheets/479 行一直在。
 */
import { beforeEach, describe, expect, it } from 'vitest';
import {
  readActiveContext,
  writeActiveContext,
  resolveActiveProject,
  countProjectCases,
} from './context';

const KEY = 'test-platform.active-context';

beforeEach(() => {
  localStorage.removeItem(KEY);
});

describe('active context 持久化', () => {
  it('写入后可读回同一 projectId/systemId', () => {
    writeActiveContext('project-oa', 'system-oa');
    expect(readActiveContext()).toEqual({ projectId: 'project-oa', systemId: 'system-oa' });
  });

  it('损坏 JSON / 缺字段 ⇒ 返回 null，不抛异常', () => {
    localStorage.setItem(KEY, '{ broken');
    expect(readActiveContext()).toBeNull();
    localStorage.setItem(KEY, JSON.stringify({ projectId: 'p' }));
    expect(readActiveContext()).toBeNull();
  });

  it('未写入 ⇒ null', () => {
    expect(readActiveContext()).toBeNull();
  });
});

describe('resolveActiveProject（刷新恢复）', () => {
  const projects = [
    { id: 'p-default', activeSystemId: 's-default', systems: [{ id: 's-default' }] },
    { id: 'p-oa', activeSystemId: 's-oa', systems: [{ id: 's-oa' }] },
  ];

  it('⭐ saved 指向第二个项目 ⇒ 刷新后仍选第二个（旧实现会跳回 projects[0]）', () => {
    const r = resolveActiveProject(projects, { projectId: 'p-oa', systemId: 's-oa' });
    expect(r.project?.id).toBe('p-oa');
    expect(r.systemId).toBe('s-oa');
  });

  it('saved 指向已删除项目 ⇒ 回退到 DB 的 activeSystemId 对应项目', () => {
    const r = resolveActiveProject(projects, { projectId: 'gone', systemId: 'gone' });
    expect(r.project?.id).toBe('p-default');
    expect(r.systemId).toBe('s-default');
  });

  it('无 saved ⇒ 保持既有默认行为（第一个 activeSystemId 有效的项目）', () => {
    const r = resolveActiveProject(projects, null);
    expect(r.project?.id).toBe('p-default');
    expect(r.systemId).toBe('s-default');
  });

  it('空项目列表 ⇒ 不抛异常', () => {
    expect(resolveActiveProject([], null)).toEqual({ project: undefined, systemId: undefined });
  });
});

describe('countProjectCases（项目管理页用例数）', () => {
  it('累加项目下所有系统的 caseTable 行数（旧实现硬编码 0）', () => {
    const project = { systems: [{ id: 's1' }, { id: 's2' }] };
    const systemData = {
      s1: { caseTable: [{ rows: [{}, {}, {}] }, { rows: [{}] }] },
      s2: { caseTable: [{ rows: [{}, {}] }] },
      s3: { caseTable: [{ rows: [{}, {}, {}, {}] }] },
    };
    expect(countProjectCases(project, systemData)).toBe(6);
  });

  it('无系统 / 无 caseTable / 结构异常 ⇒ 0，不抛异常', () => {
    expect(countProjectCases(undefined, {})).toBe(0);
    expect(countProjectCases({ systems: [{ id: 'x' }] }, { x: {} })).toBe(0);
    expect(countProjectCases({ systems: [{ id: 'x' }] }, { x: { caseTable: 'bad' } })).toBe(0);
    expect(countProjectCases({ systems: [{ id: 'x' }] }, undefined)).toBe(0);
  });
});
