/**
 * @file manualSupplement.test.ts
 * @description 人工补录契约 v1.1 新增字段测试（kind / parentMenu / menuUrl）
 *   设计依据：docs/designs/人工补充-两段式-design.md §3.2
 *   TDD：先红（字段不存在）→ 实现 → 绿
 */

import { describe, it, expect } from 'vitest';
import { ClickStepSchema, ClickPathSchema } from '../schemas/ExploreSchema.js';

describe('人工补录契约 v1.1：ClickStep 新增可选字段', () => {
  it('旧形状（无新字段）仍可解析 —— 向后兼容', () => {
    const parsed = ClickStepSchema.parse({
      selector: '#a',
      text: '用户管理',
      url: 'https://demo.test/system/user',
      timestamp: 1,
    });
    expect(parsed.kind).toBeUndefined();
    expect(parsed.parentMenu).toBeUndefined();
  });

  it('新形状：kind=action + parentMenu 被保留（最小颗粒度到按钮/功能）', () => {
    const parsed = ClickStepSchema.parse({
      selector: '#btn-add',
      text: '新增',
      url: 'https://demo.test/system/user',
      timestamp: 2,
      kind: 'action',
      parentMenu: '用户管理',
    });
    expect(parsed.kind).toBe('action');
    expect(parsed.parentMenu).toBe('用户管理');
  });

  it('kind=menu 合法', () => {
    const parsed = ClickStepSchema.parse({
      selector: '#menu-user',
      text: '用户管理',
      url: 'https://demo.test/system/user',
      timestamp: 3,
      kind: 'menu',
    });
    expect(parsed.kind).toBe('menu');
  });

  it('kind 非法值被拒绝', () => {
    expect(() =>
      ClickStepSchema.parse({
        selector: '#x',
        text: 'x',
        url: 'https://demo.test/',
        timestamp: 4,
        kind: 'foo',
      }),
    ).toThrow();
  });
});

describe('人工补录契约 v1.1：ClickPath 新增 menuUrl', () => {
  it('menuUrl 被保留（菜单页自身地址，与按钮 url 区分）', () => {
    const parsed = ClickPathSchema.parse({
      steps: [{ selector: '#a', text: '用户管理', url: 'https://demo.test/system/user', timestamp: 1, kind: 'menu' }],
      inferredModule: '系统管理',
      confidence: 0.95,
      menuUrl: 'https://demo.test/system/user',
    });
    expect(parsed.menuUrl).toBe('https://demo.test/system/user');
  });

  it('缺 menuUrl 仍可解析', () => {
    const parsed = ClickPathSchema.parse({
      steps: [{ selector: '#a', text: 'x', url: 'https://demo.test/', timestamp: 1 }],
      inferredModule: 'm',
      confidence: 0.5,
    });
    expect(parsed.menuUrl).toBeUndefined();
  });
});

/**
 * v1.2 新增可选字段测试（actionKind / actionSelector / actionText / pageActions）。
 *
 * 目的（docs/designs/人工探索-按钮级对齐-design.md §3 + §5-S4）：
 *   人工产出的 action 节点必须与自动探索产出的 action 节点**字段同构**，
 *   用例阶段才能统一处理、不重新猜语义。
 */
describe('人工补录契约 v1.2：ClickStep 动作字段与页面按钮快照', () => {
  it('旧形状（无 v1.2 字段）仍可解析 —— 向后兼容', () => {
    const parsed = ClickStepSchema.parse({
      selector: '#a',
      text: '用户管理',
      url: 'https://demo.test/system/user',
      timestamp: 1,
    });
    expect(parsed.actionKind).toBeUndefined();
    expect(parsed.actionSelector).toBeUndefined();
    expect(parsed.actionText).toBeUndefined();
    expect(parsed.pageActions).toBeUndefined();
  });

  it('actionKind + actionSelector + actionText 被保留（与 ModuleNode 同义同源）', () => {
    const parsed = ClickStepSchema.parse({
      selector: '#btn-add',
      text: '添加',
      url: 'https://demo.test/system/user',
      timestamp: 2,
      kind: 'action',
      parentMenu: '用户管理',
      actionKind: 'create',
      actionSelector: '#btn-add',
      actionText: '添加',
    });
    expect(parsed.actionKind).toBe('create');
    expect(parsed.actionSelector).toBe('#btn-add');
    expect(parsed.actionText).toBe('添加');
  });

  it('actionKind 非法值被拒绝', () => {
    expect(() =>
      ClickStepSchema.parse({
        selector: '#x',
        text: 'x',
        url: 'https://demo.test/',
        timestamp: 4,
        actionKind: 'foo',
      }),
    ).toThrow();
  });

  it('pageActions 快照被保留（人工点菜单即收下该页真实按钮）', () => {
    const parsed = ClickStepSchema.parse({
      selector: '#menu-user',
      text: '用户管理',
      url: 'https://demo.test/system/user',
      timestamp: 5,
      kind: 'menu',
      pageActions: [
        {
          text: '添加',
          selector: '#btn-add',
          url: 'https://demo.test/system/user',
          actionKind: 'create',
          actionLabel: '新增',
        },
        {
          text: '导出',
          selector: '#btn-export',
          url: 'https://demo.test/system/user',
          actionKind: 'export',
          actionLabel: '导出',
        },
      ],
    });
    expect(parsed.pageActions).toHaveLength(2);
    expect(parsed.pageActions?.[0]?.actionKind).toBe('create');
    expect(parsed.pageActions?.[1]?.selector).toBe('#btn-export');
  });

  it('pageActions 内 actionKind 非法值被拒绝', () => {
    expect(() =>
      ClickStepSchema.parse({
        selector: '#menu-user',
        text: '用户管理',
        url: 'https://demo.test/system/user',
        timestamp: 6,
        kind: 'menu',
        pageActions: [{ text: 'x', selector: '#x', actionKind: 'not-a-kind' }],
      }),
    ).toThrow();
  });
});
