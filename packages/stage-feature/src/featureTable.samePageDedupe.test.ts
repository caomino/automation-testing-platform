import { describe, expect, it } from 'vitest';
import { buildFeatureTable } from './featureTable';
import type { ModuleNode } from '@test-platform/contracts';

/**
 * 根因 A 回归（2026-11-16 OA 真机重复问题）：
 * 同一功能页被两条不同菜单路径重复归组 ⇒ 功能点表出现
 * 「同页面 + 同测试点 + 同动作语义、但两套 testPointId」的重复行，
 * 用例阶段因此把同一套场景复制成两组逐字相同的用例。
 *
 * 判据只用结构事实（可导航页面 URL + actionKind 枚举 + 叶子标签同一性），
 * ⛔ 零系统名 / 零域名 / 零中文文案清单（HARD RULE #0）。
 */

type NodeType = ModuleNode['type'];

function n(
  id: string,
  label: string,
  type: NodeType,
  depth: number,
  url: string | undefined,
  children: ModuleNode[] = [],
  actionKind?: ModuleNode['actionKind'],
): ModuleNode {
  return {
    id, label, type, depth, url, children,
    actionKind,
    manuallyAdded: false,
    parentId: null,
    subsystemId: 'sys1',
    status: 'unexplored',
  };
}

/** 两个不同一级菜单，各自挂一个指向同一 URL 的功能页，页内两个动作 */
function treeWithTwoPaths(pageUrl2: string, kinds: [ModuleNode['actionKind'], ModuleNode['actionKind']]): ModuleNode[] {
  const page = (prefix: string, url: string): ModuleNode => n(`${prefix}_page`, '申请页', 'page', 1, url, [
    n(`${prefix}_list`, '列表', 'action', 2, 'javascript:void(0)', [], kinds[0]),
    n(`${prefix}_add`, '新增', 'action', 2, 'javascript:void(0)', [], kinds[1]),
  ]);
  return [
    n('m1', '一级菜单A', 'module', 0, undefined, [page('a', 'https://example.test/apply')]),
    n('m2', '一级菜单B', 'module', 0, undefined, [page('b', pageUrl2)]),
  ];
}

describe('同页同测试点重复归组合并（根因 A）', () => {
  it('两条菜单路径指向同一页面且动作语义相同 ⇒ 只保留 DFS 首次出现的一组功能点', () => {
    const res = buildFeatureTable(
      treeWithTwoPaths('https://example.test/apply', ['list', 'create']),
      '任意系统', false,
    );
    const rows = res.featureTable.flat();
    expect(rows).toHaveLength(2);
    expect(res.featureIds).toHaveLength(2);
    expect(rows.map((r) => r[7])).toEqual(['列表', '新增']);
  });

  it('不同页面即使测试点与动作语义完全相同 ⇒ 不得合并（防误杀）', () => {
    const res = buildFeatureTable(
      treeWithTwoPaths('https://example.test/other-page', ['list', 'create']),
      '任意系统', false,
    );
    expect(res.featureTable.flat()).toHaveLength(4);
  });

  it('同一页面但动作语义不同 ⇒ 不得合并（不同测试点各自保留）', () => {
    const different = treeWithTwoPaths('https://example.test/apply', ['list', 'create']);
    // 第二棵树的两个动作改成别的语义，模拟同页不同按钮
    const second = different[1].children[0].children;
    second[0].actionKind = 'query';
    second[1].actionKind = 'delete';
    const res = buildFeatureTable(different, '任意系统', false);
    expect(res.featureTable.flat()).toHaveLength(4);
  });

  it('页面 URL 缺失或伪地址 ⇒ 不去重（宁可留噪声，不误杀未知系统）', () => {
    const noUrl: ModuleNode[] = [
      n('m1', '一级菜单A', 'module', 0, undefined, [
        n('p1', '申请页', 'page', 1, undefined, [
          n('a1', '列表', 'action', 2, 'javascript:void(0)', [], 'list'),
        ]),
      ]),
      n('m2', '一级菜单B', 'module', 0, undefined, [
        n('p2', '申请页', 'page', 1, undefined, [
          n('a2', '列表', 'action', 2, 'javascript:void(0)', [], 'list'),
        ]),
      ]),
    ];
    const res = buildFeatureTable(noUrl, '任意系统', false);
    expect(res.featureTable.flat()).toHaveLength(2);
  });
});
