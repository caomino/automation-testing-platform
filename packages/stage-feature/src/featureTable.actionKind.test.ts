import { describe, expect, it } from 'vitest';
import { buildFeatureTable } from './featureTable';
import type { ModuleNode } from '@test-platform/contracts';

/**
 * 回归测试：动作类型（actionKind）推导优先级（2026-10-26）。
 *
 * 根因：探索侧写入的 `actionKind='other'` 会一票否决功能点侧的文本兜底分类
 * → 覆盖键退化为 `other.entry` → 用例退化为「查看结构化设计证据（other.entry）」占位文案。
 *
 * 正确口径：**other = 「尚未识别」，不是「已判定为其他」** ——
 * 探索侧给 other 时必须用功能点侧词典按文本重判；两边都判不出才落到 other。
 *
 * ⚠ 2026-11-12 口径统一（与 engine-mcp `classifyActionType` 单一真源对齐）：
 *   「预览/查看」改归 query（不再 detail）、「重置/清空」归 reset（不再 other）。
 *   对应测试期望同步更新；字面词表的已知局限见 actionKind.ts 注释。
 */

function node(
  id: string,
  label: string,
  type: ModuleNode['type'],
  depth: number,
  extra: Partial<ModuleNode> = {},
): ModuleNode {
  return {
    id, label, type, depth,
    parentId: null,
    subsystemId: 'sys1',
    status: 'unexplored',
    children: [],
    ...extra,
  };
}

/** 构造 system → module → page → action 的树，action 节点带指定 actionKind */
function treeWithAction(actionKind: ModuleNode['actionKind'] | undefined, label: string): ModuleNode[] {
  return [
    node('m1', '系统管理', 'module', 0, {
      children: [
        node('p1', '用户管理', 'page', 1, {
          url: 'https://demo.example.com/system/user',
          children: [
            node('a1', label, 'action', 2, {
              actionKind,
              actionText: label,
              url: 'javascript:void(0)',
            }),
          ],
        }),
      ],
    }),
  ];
}

describe('actionKind 推导优先级（探索侧 other 不再一票否决）', () => {
  it('探索侧给出 other 时，用功能点侧词典按文本重判（新建→create）', () => {
    const res = buildFeatureTable(treeWithAction('other', '新建AI智能视频制作任务'), 'SYS', false);
    expect(res.featureProfiles[0].actionKind).toBe('create');
  });

  it('探索侧给出 other 时，「删除废弃工程」→ delete', () => {
    const res = buildFeatureTable(treeWithAction('other', '删除废弃工程'), 'SYS', false);
    expect(res.featureProfiles[0].actionKind).toBe('delete');
  });

  it('探索侧给出 other 时，「查询视频列表」→ query', () => {
    const res = buildFeatureTable(treeWithAction('other', '查询视频列表'), 'SYS', false);
    expect(res.featureProfiles[0].actionKind).toBe('query');
  });

  it('探索侧给出 other 时，「一键导出并下载高清视频」→ export', () => {
    const res = buildFeatureTable(treeWithAction('other', '一键导出并下载高清视频'), 'SYS', false);
    expect(res.featureProfiles[0].actionKind).toBe('export');
  });

  it('探索侧给出 other 时，「上传原始视频素材」→ import', () => {
    const res = buildFeatureTable(treeWithAction('other', '上传原始视频素材'), 'SYS', false);
    expect(res.featureProfiles[0].actionKind).toBe('import');
  });

  it('探索侧给出 other 时，「在线预览视频合成效果」→ query（统一口径：预览属 query，不再 detail）', () => {
    const res = buildFeatureTable(treeWithAction('other', '在线预览视频合成效果'), 'SYS', false);
    expect(res.featureProfiles[0].actionKind).toBe('query');
  });

  it('探索侧给出有效分类时原样透传（不被重判覆盖）', () => {
    const res = buildFeatureTable(treeWithAction('query', '删除废弃工程'), 'SYS', false);
    expect(res.featureProfiles[0].actionKind).toBe('query');
  });

  it('两侧都判不出时才落 other（不猜测）', () => {
    // 2026-11-12：「重置密码」已命中 reset，不再适合当 other 兜底样本，
    // 换成不含任何通用动词的文本，保证这条测试仍然锁住「不猜测」语义。
    const res = buildFeatureTable(treeWithAction('other', '生成分享链接'), 'SYS', false);
    expect(res.featureProfiles[0].actionKind).toBe('other');
  });

  // ── 2026-11-12 统一口径回归锁（与 engine-mcp classifyActionType 单一真源对齐）──
  it('统一口径：「重置密码」命中 reset（原为 other）', () => {
    // ⚠ 锁的是「字面统一」这一行为，不是语义正确性：词表无法区分
    //   「清空查询条件」与「重置密码」，二者都按字面命中 /重置|清空/ ⇒ reset。
    //   已知局限见 actionKind.ts 的 classifyActionLabel 注释。
    const res = buildFeatureTable(treeWithAction('other', '重置密码'), 'SYS', false);
    expect(res.featureProfiles[0].actionKind).toBe('reset');
  });

  it('统一口径：「清空查询条件」命中 reset（reset 的本义，且 reset 规则须先于 query）', () => {
    const res = buildFeatureTable(treeWithAction('other', '清空查询条件'), 'SYS', false);
    expect(res.featureProfiles[0].actionKind).toBe('reset');
  });

  it('探索侧未给 actionKind 时同样按文本兜底分类', () => {
    const res = buildFeatureTable(treeWithAction(undefined, '修改脚本内容'), 'SYS', false);
    expect(res.featureProfiles[0].actionKind).toBe('update');
  });

  it('other 不再主导：多个真实按钮不会被批量判成 other', () => {
    const labels = ['新增用户', '修改用户', '删除用户', '查询用户', '导出用户'];
    const tree = [
      node('m1', '系统管理', 'module', 0, {
        children: [
          node('p1', '用户管理', 'page', 1, {
            url: 'https://demo.example.com/system/user',
            children: labels.map((label, i) => node(`a${i}`, label, 'action', 2, {
              actionKind: 'other',
              actionText: label,
              url: 'javascript:void(0)',
            })),
          }),
        ],
      }),
    ];
    const res = buildFeatureTable(tree, 'SYS', false);
    const kinds = res.featureProfiles.map((p) => p.actionKind);
    expect(kinds).toEqual(['create', 'update', 'delete', 'query', 'export']);
    expect(kinds.filter((k) => k === 'other')).toHaveLength(0);
  });
});
