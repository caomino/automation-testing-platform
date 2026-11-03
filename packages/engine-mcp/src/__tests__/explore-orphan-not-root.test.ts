/**
 * @file explore-orphan-not-root.test.ts
 * @description ⛔ 2026-11-03 真实 OA 生产事故回归锁：
 *   「**父级已消失的孤儿项**」与「**深层采集噪声**」都不得被提升为顶层菜单。
 *
 * ## 真实事故（用户复测截图）
 *   真实 OA（AdminLTE + tab-iframe）生产探索的树顶层出现：
 *     · 「全屏显示」「便签」「曹敏」  ← 顶栏部件（用户要求：除了菜单之外的东西都要屏蔽）
 *     · **两个「客户管理」**            ← 重复的一级菜单
 *     · 「客户信息」「联系人」          ← 深层采集的残留项
 *   ⇒ 这些都不是真一级菜单。
 *
 * ## 成因（结构性，零类名 / 零文案清单 / 零系统名）
 *   深层采集通道（`expandAndCollect` 等）在 **DOM 重建**后抓到的项：
 *     ① `selector` 已变（不再是第一轮记录的那个）⇒ 不在「顶层遍历序列」里
 *        ⇒ 若它没有 `parentSelector`，就会被当成**顶层项**放进树；
 *     ② `parentSelector` 指向的父级**已在行为判定中被剔除**（判死 / 拒绝）
 *        ⇒ `buildNavHierarchy` 找不到父级 ⇒ **把它提升为根节点**（孤儿兜底）
 *        ⇒ 等于凭空造出一个一级菜单。
 *
 * ## 本锁断言（直接针对纯函数 `selectAliveItems`，精确构造事故场景）
 *   ① 深层采集噪声（selector 已变 + 无父）⇒ 不得进树；
 *   ② 孤儿项（父级已死）⇒ 不得进树；
 *   ③ 真一级菜单（有父且父存活 / 自己被遍历验证过）⇒ **必须保留**（零误杀）。
 */
import { describe, it, expect } from 'vitest';
import { selectAliveItems } from '../menu-explorer.js';

interface Item {
  selector: string;
  parentSelector: string | null;
  label: string;
}

describe('首次探索 · 孤儿项与深层噪声不得提升为顶层菜单（2026-11-03 真实 OA 生产事故）', () => {
  it('深层噪声 + 孤儿项被剔除；真菜单全部保留', () => {
    const items: Item[] = [
      // ── 真一级菜单（自己被顶层遍历过 ⇒ 独立入口）────────────────────────
      { selector: 'top:我的办公', parentSelector: null, label: '我的办公' },
      { selector: 'top:项目管理', parentSelector: null, label: '项目管理' },
      // ── 真一级菜单的子项（父级存活 ⇒ 正常挂在父级下）────────────────────
      { selector: 'sub:我的流程', parentSelector: 'top:我的办公', label: '我的流程' },
      { selector: 'sub:已办任务', parentSelector: 'top:我的办公', label: '已办任务' },
      // ── 深层采集噪声①：selector 已变（不在顶层遍历序列）+ 无父 ──────────────
      { selector: 'deep:全屏显示#v2', parentSelector: null, label: '全屏显示' },
      { selector: 'deep:曹敏#v2', parentSelector: null, label: '曹敏' },
      // ── 深层采集噪声②：父级已死（判死）⇒ 孤儿 ───────────────────────────
      { selector: 'deep:便签#v2', parentSelector: 'dead:便签', label: '便签' },
      { selector: 'deep:客户信息#v2', parentSelector: 'dead:客户管理', label: '客户信息' },
    ];

    // 第一轮顶层遍历序列（只有真一级菜单）+ 已通过行为验证的项
    const topLevel = new Set(['top:我的办公', 'top:项目管理']);
    const verified = new Set<string>([]);

    const { alive, droppedRoots, droppedOrphans } = selectAliveItems(
      items,
      topLevel,
      verified,
    );
    const labels = alive.map((i) => i.label);

    // ① 深层采集噪声（无父 + 不在顶层遍历序列）⇒ 不得进树
    expect(labels, `深层噪声混进了树: ${labels.join(', ')}`).not.toContain('全屏显示');
    expect(labels, `深层噪声混进了树: ${labels.join(', ')}`).not.toContain('曹敏');
    expect(droppedRoots, '深层噪声未被计入 droppedRoots').toBeGreaterThan(0);

    // ② 孤儿项（父级已死）⇒ 不得进树
    expect(labels, `孤儿项被提升为顶层: ${labels.join(', ')}`).not.toContain('便签');
    expect(labels, `孤儿项被提升为顶层: ${labels.join(', ')}`).not.toContain('客户信息');
    expect(droppedOrphans, '孤儿项未被计入 droppedOrphans').toBeGreaterThan(0);

    // ③ 真菜单全部保留（零误杀）
    expect(labels, '真一级菜单「我的办公」丢失').toContain('我的办公');
    expect(labels, '真一级菜单「项目管理」丢失').toContain('项目管理');
    expect(labels, '真子项「我的流程」丢失').toContain('我的流程');
    expect(labels, '真子项「已办任务」丢失').toContain('已办任务');
  });

  it('自己被行为验证过的项 ⇒ 即使父级已死也保留（避免误杀真菜单）', () => {
    const items: Item[] = [
      { selector: 'dead:父级', parentSelector: null, label: '父级' },
      // 它自己通过了行为验证 ⇒ 是真菜单 ⇒ 不能因父级消失而丢
      { selector: 'v:真菜单', parentSelector: 'dead:父级', label: '真菜单' },
    ];
    const topLevel = new Set<string>([]);
    const verified = new Set(['v:真菜单']);

    const { alive } = selectAliveItems(items, topLevel, verified);
    expect(alive.map((i) => i.label), '已验证的真菜单被误杀').toContain('真菜单');
  });
});
