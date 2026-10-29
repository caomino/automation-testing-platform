/**
 * @file pendingHierarchy.test.ts
 * @description 待入树层级推导测试 —— 重点复现"同级 tab 被误串成深链"的回归
 */
import { describe, it, expect } from 'vitest';
import { derivePendingHierarchy, normUrlForHierarchy, orderForPromote, type ClickStepInput } from '../services/pendingHierarchy';
import { groupPendingByMenu } from '../screens/Explore';
import type { PendingTreeItem } from '../context';

const S = (o: Partial<ClickStepInput>): ClickStepInput => ({ kind: 'menu', domLevel: 1, ...o });

describe('层级推导：点击顺序 ≠ 层级（回归 ruoyi 实测问题）', () => {
  it('依次点 4 个同级 tab（同 domLevel、URL 无关）→ 全部顶层，不串成深链', () => {
    // 复现用户截图：首页 / 用户管理 / 角色管理 / 菜单管理 依次点击
    const steps: ClickStepInput[] = [
      S({ text: '首页', url: 'https://demo.ruoyi.vip/index', domLevel: 1 }),
      S({ text: '用户管理', url: 'https://demo.ruoyi.vip/system/user', domLevel: 1 }),
      S({ text: '角色管理', url: 'https://demo.ruoyi.vip/system/role', domLevel: 1 }),
      S({ text: '菜单管理', url: 'https://demo.ruoyi.vip/system/menu', domLevel: 1 }),
    ];
    const items = derivePendingHierarchy(steps, 0, '若依');
    expect(items.map((i) => i.depth)).toEqual([0, 0, 0, 0]);
    expect(items.map((i) => i.parentSeq)).toEqual([null, null, null, null]);
    expect(items.map((i) => i.label)).toEqual(['首页', '用户管理', '角色管理', '菜单管理']);
  });

  it('DOM 层级更深 → 判为子级', () => {
    const steps: ClickStepInput[] = [
      S({ text: '系统管理', url: 'https://x/#/a', domLevel: 1 }),
      S({ text: '用户管理', url: 'https://x/#/b', domLevel: 2 }), // 更深 ⇒ 子级
    ];
    const items = derivePendingHierarchy(steps, 0, 'M');
    expect(items[1].parentSeq).toBe(items[0].seq);
    expect(items[1].depth).toBe(1);
  });

  it('URL 是严格子路径 → 判为子级（fantastic 多级导航场景）', () => {
    const steps: ClickStepInput[] = [
      S({ text: '多级导航', url: 'https://f/basic-example/#/multilevel_menu_example', domLevel: 1 }),
      S({ text: '导航1', url: 'https://f/basic-example/#/multilevel_menu_example/page', domLevel: 1 }),
    ];
    const items = derivePendingHierarchy(steps, 0, 'F');
    expect(items[1].parentSeq).toBe(items[0].seq);
    expect(items[1].depth).toBe(1);
  });

  it('URL 相同（tab 复用换内容）→ 同级，不造层级', () => {
    const steps: ClickStepInput[] = [
      S({ text: 'A', url: 'https://x/#/same', domLevel: 1 }),
      S({ text: 'B', url: 'https://x/#/same', domLevel: 1 }),
    ];
    const items = derivePendingHierarchy(steps, 0, 'M');
    expect(items[1].depth).toBe(0);
  });

  it('页面按钮归属最近点过的菜单（语义归属，不是层级推断）', () => {
    const steps: ClickStepInput[] = [
      S({ text: '用户管理', url: 'https://x/system/user', domLevel: 1 }),
      { kind: 'action', text: '新增', url: 'https://x/system/user', parentMenu: '用户管理', actionKind: 'create', domLevel: 1 },
      { kind: 'action', text: '导出', url: 'https://x/system/user', parentMenu: '用户管理', actionKind: 'export', domLevel: 1 },
    ];
    const items = derivePendingHierarchy(steps, 0, 'M');
    expect(items[1].parentSeq).toBe(items[0].seq);
    expect(items[2].parentSeq).toBe(items[0].seq); // 两个按钮都挂同一个菜单，不互相嵌套
    expect(items[1].depth).toBe(1);
    expect(items[2].depth).toBe(1);
    expect(items[1].actionKind).toBe('create');
    expect(items[2].module).toBe('用户管理');
  });

  it('未点过菜单直接点按钮 → 顶层（不编造父级）', () => {
    const steps: ClickStepInput[] = [{ kind: 'action', text: '新增', url: 'https://x/a' }];
    const items = derivePendingHierarchy(steps, 0, 'M');
    expect(items[0].parentSeq).toBeNull();
    expect(items[0].depth).toBe(0);
  });

  it('seq 基于 baseSeq 连续递增', () => {
    const steps = [S({ text: 'A' }), S({ text: 'B' })];
    const items = derivePendingHierarchy(steps, 10, 'M');
    expect(items.map((i) => i.seq)).toEqual([11, 12]);
  });

  it('无文本步骤用 selector 或占位名，不留空', () => {
    const items = derivePendingHierarchy([S({ text: '', selector: '#x' }), S({})], 0, 'M');
    expect(items[0].label).toBe('#x');
    expect(items[1].label).toBe('步骤 2');
  });
});

describe('normUrlForHierarchy', () => {
  it('保留 hash、去掉 query 与末尾斜杠', () => {
    expect(normUrlForHierarchy('https://x/app/#/a/b/?k=1')).toBe('https://x/app/#/a/b');
    expect(normUrlForHierarchy('https://x/app/')).toBe('https://x/app');
  });
});

describe('orderForPromote —— 全部入树时「父必须先于子」', () => {
  it('浅层排在前（父先入树，子才能挂到父的真实 id 下）', () => {
    const items = [
      { seq: 3, depth: 2 },
      { seq: 1, depth: 0 },
      { seq: 2, depth: 1 },
    ];
    expect(orderForPromote(items).map((i) => i.seq)).toEqual([1, 2, 3]);
  });

  it('同 depth 保持原 seq 顺序（稳定，不打乱用户看到的列表顺序）', () => {
    const items = [
      { seq: 5, depth: 0 },
      { seq: 2, depth: 0 },
      { seq: 9, depth: 0 },
    ];
    expect(orderForPromote(items).map((i) => i.seq)).toEqual([2, 5, 9]);
  });

  it('缺失 depth 视为 0（旧数据兼容）', () => {
    const items = [{ seq: 2, depth: undefined }, { seq: 1, depth: 0 }, { seq: 3, depth: 1 }];
    expect(orderForPromote(items).map((i) => i.seq)).toEqual([1, 2, 3]);
  });

  it('不修改入参', () => {
    const items = [{ seq: 2, depth: 1 }, { seq: 1, depth: 0 }];
    const snapshot = JSON.stringify(items);
    orderForPromote(items);
    expect(JSON.stringify(items)).toBe(snapshot);
  });
});

describe('menuPath —— 层级以 DOM 祖先链为准（与点击顺序无关）', () => {
  it('用户真实场景：跳跃点击侧栏菜单，按钮/栅格同属「表单」，功能扩展属「实例演示」', () => {
    const steps = [
      S({ text: '首页', url: 'u/home', menuPath: [] }),
      S({ text: 'AI对话', url: 'u/ai', menuPath: [] }),
      S({ text: '按钮', url: 'u/btn', menuPath: ['实例演示', '表单'] }),
      S({ text: '栅格', url: 'u/grid', menuPath: ['实例演示', '表单'] }),
      S({ text: '功能扩展', url: 'u/ext', menuPath: ['实例演示'] }),
    ];
    const items = derivePendingHierarchy(steps, 0, '若依');
    const byLabel = (n: string) => items.filter((i) => i.label === n);
    // 缺失的祖先自动补全，且只建一次
    expect(byLabel('实例演示')).toHaveLength(1);
    expect(byLabel('表单')).toHaveLength(1);
    const shili = byLabel('实例演示')[0];
    const biaodan = byLabel('表单')[0];
    const anniu = byLabel('按钮')[0];
    const gezi = byLabel('栅格')[0];
    const gongneng = byLabel('功能扩展')[0];
    expect(shili.depth).toBe(0);
    expect(biaodan.parentSeq).toBe(shili.seq);
    expect(biaodan.depth).toBe(1);
    expect(anniu.parentSeq).toBe(biaodan.seq);
    expect(anniu.depth).toBe(2);
    expect(gezi.parentSeq).toBe(biaodan.seq);
    expect(gezi.depth).toBe(2);
    expect(gongneng.parentSeq).toBe(shili.seq);
    expect(gongneng.depth).toBe(1);
    // 无祖先的菜单仍为顶层
    expect(byLabel('首页')[0].depth).toBe(0);
    expect(byLabel('AI对话')[0].depth).toBe(0);
    // 用户真点过的叶子带 URL；合成的祖先没有独立落地 URL
    expect(anniu.url).toBe('u/btn');
    expect(shili.url).toBeUndefined();
  });

  it('重复点击同一菜单 → 复用同一条目，不产生重复', () => {
    const steps = [
      S({ text: '系统管理', url: 'u/s1', menuPath: [] }),
      S({ text: '用户管理', url: 'u/u1', menuPath: ['系统管理'] }),
      S({ text: '系统管理', url: 'u/s2', menuPath: [] }),
      S({ text: '用户管理', url: 'u/u2', menuPath: ['系统管理'] }),
    ];
    const items = derivePendingHierarchy(steps, 0, 'm');
    expect(items.filter((i) => i.label === '系统管理')).toHaveLength(1);
    expect(items.filter((i) => i.label === '用户管理')).toHaveLength(1);
  });

  it('action（页面按钮）仍归属最近点过的菜单叶子', () => {
    const steps = [
      S({ text: '用户管理', url: 'u/u1', menuPath: ['系统管理'] }),
      S({ text: '新增', kind: 'action', url: 'u/u1', parentMenu: '用户管理', actionKind: 'create' }),
    ];
    const items = derivePendingHierarchy(steps, 0, 'm');
    const add = items.find((i) => i.label === '新增');
    const u = items.find((i) => i.label === '用户管理');
    expect(add?.parentSeq).toBe(u?.seq);
    expect(add?.kind).toBe('action');
  });

  it('旧数据（无 menuPath 字段）→ 走原 domLevel/URL 启发式，不受影响', () => {
    const steps = [
      S({ text: 'A', url: 'x/#/a', domLevel: 1 }),
      S({ text: 'B', url: 'x/#/a/b', domLevel: 2 }), // URL 子路径 ⇒ A 的子
    ];
    const items = derivePendingHierarchy(steps, 0, 'm');
    const b = items.find((i) => i.label === 'B');
    const a = items.find((i) => i.label === 'A');
    expect(b?.parentSeq).toBe(a?.seq);
  });
});

/**
 * 「人工探索按钮级对齐」（docs/designs/人工探索-按钮级对齐-design.md §4）：
 *  ① 人工点菜单后 → 该页**全量按钮**自动收下（pageActions 快照）；
 *  ② **真落地才算菜单**（landed=false 的部件点击不产节点）；
 *  ③ 去重口径「同父 + 同名」（跨父同名各自保留，人工点的优先于自动快照）。
 */
describe('人工探索按钮级对齐', () => {
  it('点菜单 → 该页全量按钮被收为该菜单下的 action 条目', () => {
    const steps: ClickStepInput[] = [
      S({
        text: '用户管理',
        url: 'https://x/system/user',
        menuPath: ['系统管理'],
        landed: true,
        pageActions: [
          { text: '添加', selector: '#btn-add', url: 'https://x/system/user', actionKind: 'create', actionLabel: '添加' },
          { text: '导出', selector: '#btn-export', url: 'https://x/system/user', actionKind: 'export', actionLabel: '导出' },
        ],
      }),
    ];
    const items = derivePendingHierarchy(steps, 0, 'M');
    const user = items.find((i) => i.label === '用户管理')!;
    const add = items.find((i) => i.label === '添加')!;
    const exp = items.find((i) => i.label === '导出')!;
    // 按钮挂在该菜单下
    expect(add.parentSeq).toBe(user.seq);
    expect(add.depth).toBe(user.depth + 1);
    expect(add.kind).toBe('action');
    // 动作语义与选择器被带上来（与自动探索的 action 节点同构）
    expect(add.actionKind).toBe('create');
    expect(add.actionSelector).toBe('#btn-add');
    expect(add.actionText).toBe('添加');
    expect(add.url).toBe('https://x/system/user');
    expect(exp.actionKind).toBe('export');
  });

  it('未落地的菜单点击（点了「全屏」这类部件）→ 不产菜单节点、不产按钮', () => {
    const steps: ClickStepInput[] = [
      S({
        text: '全屏',
        url: 'https://x/home',
        menuPath: [],
        landed: false,
        pageActions: [{ text: '不该出现', selector: '#x', actionKind: 'other', actionLabel: '不该出现' }],
      }),
    ];
    const items = derivePendingHierarchy(steps, 0, 'M');
    expect(items).toHaveLength(0);
  });

  it('人工点过的按钮与自动快照同名 → 只保留一条（人工点的优先）', () => {
    const steps: ClickStepInput[] = [
      S({
        text: '用户管理',
        url: 'https://x/system/user',
        menuPath: [],
        landed: true,
        pageActions: [{ text: '新增', selector: '#auto', actionKind: 'create', actionLabel: '新增' }],
      }),
      { kind: 'action', text: '新增', selector: '#manual', url: 'https://x/system/user', parentMenu: '用户管理', actionKind: 'create' },
    ];
    const items = derivePendingHierarchy(steps, 0, 'M');
    const adds = items.filter((i) => i.label === '新增');
    expect(adds).toHaveLength(1);
    // 人工点的那条胜出（保留人工的 selector）
    expect(adds[0].actionSelector).toBe('#manual');
  });

  it('跨父同名按钮各自保留（A 页「新增」+ B 页「新增」）', () => {
    const steps: ClickStepInput[] = [
      S({
        text: '用户管理',
        url: 'https://x/system/user',
        menuPath: [],
        landed: true,
        pageActions: [{ text: '新增', selector: '#u-add', actionKind: 'create', actionLabel: '新增' }],
      }),
      S({
        text: '角色管理',
        url: 'https://x/system/role',
        menuPath: [],
        landed: true,
        pageActions: [{ text: '新增', selector: '#r-add', actionKind: 'create', actionLabel: '新增' }],
      }),
    ];
    const items = derivePendingHierarchy(steps, 0, 'M');
    const adds = items.filter((i) => i.label === '新增');
    expect(adds).toHaveLength(2);
    expect(new Set(adds.map((a) => a.parentSeq)).size).toBe(2);
  });

  it('按钮条目的 parentLabel = 所属菜单名（前端同父同名去重要用）', () => {
    const steps: ClickStepInput[] = [
      S({
        text: '用户管理',
        url: 'https://x/system/user',
        menuPath: [],
        landed: true,
        pageActions: [{ text: '新增', selector: '#u-add', actionKind: 'create', actionLabel: '新增' }],
      }),
    ];
    const items = derivePendingHierarchy(steps, 0, 'M');
    const add = items.find((i) => i.label === '新增')!;
    expect(add.parentLabel).toBe('用户管理');
  });
});

/**
 * 待入树列表按菜单分组（用户拍板 Q7）。
 * 一次录制可能产生几十条（点一个菜单 → 收下该页全量按钮）→ 必须分组才看得清。
 */
describe('待入树列表分组（按菜单）', () => {
  const item = (over: Partial<PendingTreeItem>): PendingTreeItem => ({
    seq: 1,
    path: 'x',
    module: 'M',
    confidence: '0.95',
    status: '待入树',
    ...over,
  } as PendingTreeItem);

  it('按 parentLabel 分组，组内保持原顺序', () => {
    const groups = groupPendingByMenu([
      item({ seq: 1, path: '用户管理', parentLabel: '用户管理' }),
      item({ seq: 2, path: '新增', kind: 'action', parentLabel: '用户管理' }),
      item({ seq: 3, path: '角色管理', parentLabel: '角色管理' }),
    ]);
    expect(groups.map((g) => g.title)).toEqual(['用户管理', '角色管理']);
    expect(groups[0].items.map((i) => i.seq)).toEqual([1, 2]);
    expect(groups[0].pendingCount).toBe(2);
  });

  it('无父的条目归入「顶层菜单」', () => {
    const groups = groupPendingByMenu([item({ seq: 1, path: '首页' })]);
    expect(groups[0].title).toBe('顶层菜单');
  });

  it('已去重条目不计入待入树数', () => {
    const groups = groupPendingByMenu([
      item({ seq: 1, path: 'A', parentLabel: 'M', status: '待入树' }),
      item({ seq: 2, path: 'B', parentLabel: 'M', status: '已去重' }),
    ]);
    expect(groups[0].pendingCount).toBe(1);
    expect(groups[0].items).toHaveLength(2);
  });
});
