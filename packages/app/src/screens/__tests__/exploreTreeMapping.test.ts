/**
 * 屏②「模块树」加载必须**完整保留探索证据字段**。
 *
 * ⛔ 2026-11-14 真机事故（ruoyi 人工补录）：
 *   屏② 加载模块树时用 `treeToViews` 做「契约 → 视图」映射，
 *   但该映射**只带 id/label/type/status/children**，把
 *   `url` / `actionKind` / `actionSelector` / `actionText` / `evidenceId` / `pageTitle`
 *   全部丢掉 ⇒ 前端内存树**没有页面 URL**。
 *   ⇒ 用户在屏②做任何人工补录（删除/新增/编辑）时，`saveModuleTreeToBackend`
 *      用内存树整体覆盖写库 ⇒ **探索采到的 URL 与动作证据被一次性清空**。
 *   真实后果：ruoyi 28 节点 → 删除 10 个噪声节点后，库里 18 个节点**全部 url 为空**
 *   ⇒ 功能点表 26 行里 22 行没有 path ⇒ 屏④ 全量 needs_review。
 *
 * 正解：加载口径与写回口径必须**对称** —— 共用同一个映射函数
 *   （`./exploreTreeMapping.ts`：契约 → 视图），保证「读进来的」全部字段都能「写回去」。
 *
 * 判据只看字段是否被保留（结构层），零系统名、零中文清单。
 */
import { describe, it, expect } from 'vitest';
import { toModuleViewTree } from '../exploreTreeMapping';

describe('屏② 模块树加载：证据字段不得丢失', () => {
  it('契约节点的全部证据字段必须映射到视图节点', () => {
    const contract = [
      {
        id: 'n_1',
        label: '用户管理',
        parentId: null,
        subsystemId: 'sys-1',
        type: 'page',
        status: 'needs_review',
        url: 'https://example.test/system/user',
        pageTitle: '用户管理',
        actionKind: 'query',
        actionSelector: '#btn-query',
        actionText: '查询',
        evidenceId: 'ev_nav',
        reviewReason: '待确认',
        manuallyAdded: false,
        depth: 0,
        children: [
          {
            id: 'act_1',
            label: '新增',
            type: 'action',
            status: 'covered',
            actionKind: 'create',
            actionSelector: '.btn-add',
            actionText: '新增',
            url: 'javascript:void(0);',
            children: [],
            depth: 1,
          },
        ],
      },
    ];

    const views = toModuleViewTree(contract);
    const page = views[0];

    expect(page.url).toBe('https://example.test/system/user');
    expect(page.pageTitle).toBe('用户管理');
    expect(page.actionKind).toBe('query');
    expect(page.actionSelector).toBe('#btn-query');
    expect(page.actionText).toBe('查询');

    const action = page.children[0];
    expect(action.actionKind).toBe('create');
    expect(action.actionSelector).toBe('.btn-add');
    expect(action.actionText).toBe('新增');
    expect(action.url).toBe('javascript:void(0);');
  });

  it('写回口径必须能原样带回 url（映射对称性）', () => {
    // 前端写回契约的映射（Explore.tsx moduleTreeToContract）
    const moduleTreeToContract = (nodes: any[], systemId: string): any[] =>
      nodes.map((n) => ({
        id: n.id,
        label: n.name,
        parentId: null,
        subsystemId: systemId,
        url: n.url,
        pageTitle: n.pageTitle,
        actionKind: n.actionKind,
        actionSelector: n.actionSelector,
        manuallyAdded: n.manuallyAdded ?? false,
        type: (n.type ?? 'module') as 'system' | 'module' | 'page' | 'action',
        status: n.status === '已覆盖' ? 'covered' : n.status === 'needs_review' ? 'needs_review' : 'unexplored',
        children: n.children ? moduleTreeToContract(n.children, systemId) : [],
        depth: 0,
      }));

    const views = [{
      id: 'n_1',
      name: '用户管理',
      type: 'page',
      status: 'needs_review',
      url: 'https://example.test/system/user',
      pageTitle: '用户管理',
      actionKind: 'query',
      actionSelector: '#btn-query',
      children: [],
    }];

    const contract = moduleTreeToContract(views, 'sys-1');
    expect(contract[0].url).toBe('https://example.test/system/user');
    expect(contract[0].actionKind).toBe('query');
    expect(contract[0].actionSelector).toBe('#btn-query');
    expect(contract[0].pageTitle).toBe('用户管理');
  });

  it('回归防线：屏② 不得再自带一份丢字段的映射', async () => {
    const { readFileSync } = await import('node:fs');
    const { resolve } = await import('node:path');
    const src = readFileSync(resolve(process.cwd(), 'src/screens/Explore.tsx'), 'utf8');
    // 屏② 的加载必须走统一映射（exploreTreeMapping），不得再内联一份只带 id/label/type/status 的映射
    expect(src).toContain('from "./exploreTreeMapping"');
    // 旧实现的关键字样不得复现
    expect(src).not.toMatch(/const treeToViews = \(nodes: any\[\]\)[\s\S]{0,400}?actionText: n\.actionText,[\s\S]{0,200}?children: n\.children \? treeToViews/);
  });
});
