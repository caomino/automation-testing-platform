/**
 * @file manualE2E.test.ts
 * @description 人工探索「按钮级对齐」——**前端完整链路**集成测试（真实前端推导 + 真实后端 HTTP）。
 *
 * 覆盖设计 §7 里「后端契约测试覆盖不到」的一段：
 *   录制数据（steps 含 pageActions 快照）
 *     → 前端 `derivePendingHierarchy` 推导层级 + 拆出按钮条目
 *     → 前端 `pendingToClickPath` 转成契约 `ClickPath`
 *     → **真实 HTTP** 调后端 `promote-manual`
 *     → 后端 `mergeManualSupplement` 合入模块树
 *     → 读回模块树断言节点结构
 *
 * ⚠ 需要后端在 3001 上跑着（`pnpm --filter @test-platform/orchestrator run server`）。
 *    后端不可用时 **skip**（不误报失败）——单测不该因环境缺依赖而红。
 *
 * ⛔ 2026-11-14 真机事故（库隔离红线）：
 *   旧实现从 bootstrap 接口里挑**第一个**系统（真实库里恰好是 ruoyi），
 *   把「E2E用户…」假节点写进**那个真实系统的模块树**且从不清理
 *   ⇒ ruoyi 模块树被 245 个假节点整体覆盖（真实节点 0 个），
 *     屏③/屏④ 因此完全失能（19/25 功能点「未定位到入口」）。
 *   现改为：**自建一次性项目 + 系统**（`createIsolatedSystem`），测试结束即删
 *   （`deleteIsolatedSystem` ⇒ `removeSystem` 连带清空该系统模块树）。
 *   护栏见 `e2eIsolation.test.ts`（源码级红线：不得再读 bootstrap / 不得用不知名假域名）。
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { derivePendingHierarchy, type ClickStepInput } from '../services/pendingHierarchy';
import type { PendingTreeItem } from '../context';
import { createIsolatedSystem, deleteIsolatedSystem } from './support/e2eIsolation';

const API = 'http://localhost:3001';

/** 前端 `pendingToClickPath` 的同构实现（与 Explore.tsx 保持一致） */
function pendingToClickPath(item: PendingTreeItem) {
  return {
    steps: [
      {
        selector: item.actionSelector || '',
        text: item.label || item.path,
        url: item.url || '',
        timestamp: Date.now(),
        kind: (item.kind === 'action' ? 'action' : 'menu') as 'menu' | 'action',
        parentMenu: item.parentMenu,
        actionKind: item.actionKind as never,
        actionSelector: item.actionSelector,
        actionText: item.actionText,
      },
    ],
    inferredModule: item.module,
    confidence: 1,
    menuUrl: item.url,
  };
}

/** 把前端推导出的条目转成待入树条目（与 Explore.tsx handleStopRecording 同构） */
function toPending(items: ReturnType<typeof derivePendingHierarchy>): PendingTreeItem[] {
  return items.map((d) => ({
    seq: d.seq,
    path: d.label,
    module: d.module,
    confidence: '0.95',
    status: '待入树' as const,
    label: d.label,
    nodeType: (d.kind === 'action' ? 'action' : 'page') as 'page' | 'action',
    url: d.url,
    pageTitle: d.pageTitle,
    actionKind: d.actionKind,
    actionSelector: d.actionSelector,
    actionText: d.actionText,
    parentSeq: d.parentSeq,
    depth: d.depth,
    kind: d.kind,
    parentMenu: d.parentMenu,
    parentLabel: d.parentLabel,
  }));
}

let backendAvailable = false;
let systemId = '';
let projectId = '';
let isolated: { projectId: string; systemId: string } | undefined;

beforeAll(async () => {
  try {
    // ⚠ 只探测后端是否在线；**绝不**从 bootstrap 里挑选已存在的系统。
    const res = await fetch(`${API}/api/store/projects`, { signal: AbortSignal.timeout(5000) });
    if (!res.ok) return;
    backendAvailable = true;
    // 一次性项目 + 系统 ⇒ 写入不落到任何真实系统的模块树
    isolated = await createIsolatedSystem(API, Date.now().toString(36));
    projectId = isolated.projectId;
    systemId = isolated.systemId;
  } catch {
    backendAvailable = false;
  }
});

afterAll(async () => {
  // 清理一次性项目 + 系统（连带清空其模块树与派生数据）
  const result = await deleteIsolatedSystem(API, isolated);
  if (!result.removed && result.errors.length) {
    console.warn(`[warn] E2E 隔离系统清理未完全成功：${result.errors.join('；')}`);
  }
});

describe('人工探索按钮级对齐 —— 前端完整链路（真实后端）', () => {
  it('录制数据 → 前端推导 → 真实后端入树：菜单 + 其下按钮 + 跨父同名各自保留', async () => {
    if (!backendAvailable) {
      console.warn('[skip] 后端未在 3001 上运行 → 跳过真实链路集成测试');
      return;
    }

    // ⚠ 用**唯一 label**（带时间戳后缀）：
    //   store 里已有自动探索产出的「用户管理」（在「系统管理」下）与历史人工补录的同名根节点
    //   → 按 label 定位父节点会歧义、且幂等会跳过 → 测试结果不可信。
    const TS = Date.now().toString(36);
    const USER = `E2E用户${TS}`;
    const ROLE = `E2E角色${TS}`;
    const ADD = `E2E新增${TS}`;

    // ===== 录制数据（模拟浏览器内录制器的产出）=====
    const steps: ClickStepInput[] = [
      {
        text: USER,
        selector: '#m-user',
        url: 'https://e2e.invalid/system/user',
        timestamp: Date.now(),
        kind: 'menu',
        landed: true,
        actionKind: 'other',
        actionSelector: '#m-user',
        actionText: '用户管理',
        pageActions: [
          { text: ADD, selector: '#u-add', url: 'https://e2e.invalid/system/user', actionKind: 'create', actionLabel: ADD },
          { text: `E2E导出${TS}`, selector: '#u-export', url: 'https://e2e.invalid/system/user', actionKind: 'export', actionLabel: `E2E导出${TS}` },
        ],
      },
      {
        text: ROLE,
        selector: '#m-role',
        url: 'https://e2e.invalid/system/role',
        timestamp: Date.now() + 1,
        kind: 'menu',
        landed: true,
        pageActions: [
          // **跨父同名**的按钮：必须与用户管理下的那条各自保留
          { text: ADD, selector: '#r-add', url: 'https://e2e.invalid/system/role', actionKind: 'create', actionLabel: ADD },
        ],
      },
    ];

    // ===== 前端推导 =====
    const derived = derivePendingHierarchy(steps, 0, 'M');
    const pending = toPending(derived);

    // 菜单 2 个 + 按钮 3 个
    expect(pending.filter((p) => p.nodeType === 'page')).toHaveLength(2);
    expect(pending.filter((p) => p.nodeType === 'action')).toHaveLength(3);

    // ===== 逐条入树（父先于子，用 depth 升序）=====
    // ⚠ 父 id 的解析必须与前端 `resolveInsertTarget` 同口径：
    //   ① 本批刚入树的父 → 用 addedNodeIds
    //   ② **父已存在于树里**（如自动探索已产出同名菜单）→ 按 label 在树里找它的 id
    //      （否则幂等跳过 → 拿不到 id → 按钮变成孤儿挂在根下）
    const findIdByLabel = (nodes: any[], label: string): string | undefined => {
      for (const n of nodes) {
        if (n.label === label) return n.id;
        const hit = findIdByLabel(n.children || [], label);
        if (hit) return hit;
      }
      return undefined;
    };

    const ordered = [...pending].sort((a, b) => (a.depth ?? 0) - (b.depth ?? 0));
    let tree: any[] = [];
    const idByLabel = new Map<string, string>();
    for (const item of ordered) {
      const parentId =
        (item.parentLabel ? idByLabel.get(item.parentLabel) : undefined) ??
        (item.parentLabel ? findIdByLabel(tree, item.parentLabel) : undefined) ??
        null;
      const body = {
        systemId,
        manualSupplement: {
          clickPath: [pendingToClickPath(item)],
          // 有父 → 插为父的子节点；顶层 → 追加到根
          insertPosition: 'end',
          relativeToNodeId: parentId,
        },
      };
      const res = await fetch(`${API}/api/store/promote-manual`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      const json: any = await res.json();
      expect(res.ok).toBe(true);
      expect(json.ok).toBe(true);
      tree = json.data.moduleTree;
      const added = json.data.addedNodeIds || [];
      if (added.length) idByLabel.set(item.label!, added[0]);
    }

    // ===== 断言最终树结构 =====
    const rootUser = tree.find((n: any) => n.label === USER && n.manuallyAdded === true);
    const rootRole = tree.find((n: any) => n.label === ROLE && n.manuallyAdded === true);
    expect(rootUser).toBeDefined();
    expect(rootRole).toBeDefined();

    const addUnderUser = (rootUser.children || []).filter((c: any) => c.label === ADD);
    const addUnderRole = (rootRole.children || []).filter((c: any) => c.label === ADD);
    const exportUnderUser = (rootUser.children || []).filter((c: any) => c.label === `E2E导出${TS}`);

    // 自动采到的按钮挂到了所属菜单下
    expect(addUnderUser).toHaveLength(1);
    expect(exportUnderUser).toHaveLength(1);
    // **跨父同名各自保留**（用户拍板 Q2）
    expect(addUnderRole).toHaveLength(1);
    expect(addUnderUser[0].id).not.toBe(addUnderRole[0].id);

    // 按钮节点与自动探索的 action 节点**字段同构**
    expect(addUnderUser[0].type).toBe('action');
    expect(addUnderUser[0].actionKind).toBe('create');
    expect(addUnderUser[0].actionSelector).toBe('#u-add');
    expect(addUnderUser[0].actionText).toBe(ADD);
    expect(addUnderUser[0].url).toBe('https://e2e.invalid/system/user');
    expect(addUnderUser[0].status).toBe('covered');
    expect(addUnderUser[0].manuallyAdded).toBe(true);

    // 菜单节点带真实 URL
    expect(rootUser.url).toBe('https://e2e.invalid/system/user');
    expect(rootUser.type).toBe('page');
  });

  it('未落地的菜单点击（点了 UI 部件）→ 不产节点、不产按钮', async () => {
    if (!backendAvailable) return;
    const steps: ClickStepInput[] = [
      {
        text: '全屏',
        selector: '#btn-fullscreen',
        url: 'https://e2e.invalid/home',
        timestamp: Date.now(),
        kind: 'menu',
        landed: false,
        pageActions: [{ text: '不该出现', selector: '#x', actionKind: 'other', actionLabel: '不该出现' }],
      },
    ];
    const pending = toPending(derivePendingHierarchy(steps, 0, 'M'));
    // 层级推导阶段就应被过滤掉（不产任何条目）
    expect(pending).toHaveLength(0);
  });

  it('人工点过的按钮与自动快照同名 → 只保留一条（人工点的优先）', () => {
    const steps: ClickStepInput[] = [
      {
        text: '用户管理',
        selector: '#m-user',
        url: 'https://e2e.invalid/system/user',
        timestamp: Date.now(),
        kind: 'menu',
        landed: true,
        pageActions: [{ text: '新增', selector: '#auto', actionKind: 'create', actionLabel: '新增' }],
      },
      {
        text: '新增',
        selector: '#manual',
        url: 'https://e2e.invalid/system/user',
        timestamp: Date.now() + 1,
        kind: 'action',
        parentMenu: '用户管理',
        actionKind: 'create',
      },
    ];
    const pending = toPending(derivePendingHierarchy(steps, 0, 'M'));
    const adds = pending.filter((p) => p.label === '新增');
    expect(adds).toHaveLength(1);
    expect(adds[0].actionSelector).toBe('#manual');
  });

  it('跨父同名按钮各自保留（A 页「新增」+ B 页「新增」）', () => {
    const steps: ClickStepInput[] = [
      {
        text: '用户管理',
        selector: '#m-user',
        url: 'https://e2e.invalid/system/user',
        timestamp: Date.now(),
        kind: 'menu',
        landed: true,
        pageActions: [{ text: '新增', selector: '#u-add', actionKind: 'create', actionLabel: '新增' }],
      },
      {
        text: '角色管理',
        selector: '#m-role',
        url: 'https://e2e.invalid/system/role',
        timestamp: Date.now() + 1,
        kind: 'menu',
        landed: true,
        pageActions: [{ text: '新增', selector: '#r-add', actionKind: 'create', actionLabel: '新增' }],
      },
    ];
    const pending = toPending(derivePendingHierarchy(steps, 0, 'M'));
    const adds = pending.filter((p) => p.label === '新增');
    expect(adds).toHaveLength(2);
    expect(new Set(adds.map((a) => a.parentSeq)).size).toBe(2);
  });
});
