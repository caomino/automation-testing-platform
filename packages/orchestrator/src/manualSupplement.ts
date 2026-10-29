/**
 * @file manualSupplement.ts
 * @description 人工补录（人工探索）**共享实现** —— 3001 与 3000 两套后端**共用同一份**。
 *
 * ## 为什么必须共享（2026-10-26 用户实测踩坑的直接原因）
 * 项目里存在**两套后端入口**：
 *   · `packages/orchestrator/server.ts` → 端口 **3001**（`pnpm --filter ... run server`）
 *   · 根 `server.ts` / `dist/server.cjs` → 端口 **3000**（一体化，serve 根 dist）
 * 两者各自实现了一份 `/api/store/explore/*` 与 `/api/store/*` 路由。
 * 历史改动只落在其中一套 → **用户在 3000 上测的根本不是改过的代码**：
 *   · 3000 的录制器还是老版：`SEL` 含 `.ant-tabs-tab`/`.el-tabs__item`/`tr` 等框架类名
 *     （违反 HARD RULE #0），且**没有 kind 判定 / 落地判定 / 按钮快照**
 *     → 表现就是「只记点击、采集不到按钮、部件也混进来」；
 *   · 3000 **缺** `pending-tree` / `promote-manual` 两个接口
 *     → 「入树」按钮 404、待入树列表刷新即丢。
 *
 * 本模块把「人工补录」的全部逻辑收敛到一处，两套入口都调用它 ⇒ 行为天然一致。
 *
 * ## 依赖方向
 * `orchestrator` → `engine-mcp`（录制器脚本单一真源）→ `contracts`（类型），
 * `orchestrator` → `stage-explore`（冻结契约的 `mergeManualSupplement`）。
 * 无循环依赖。
 */
import { getManualRecorderScript } from '@test-platform/engine-mcp';
import { mergeManualSupplement } from '@test-platform/stage-explore';
import type { ManualSupplement } from '@test-platform/contracts';
import { getTakeoverEngine } from '@test-platform/stage-login';
import type { ProjectStore } from '@test-platform/infra-store';

/** 统一的结果形状（express 与 node:http 两套都能直接用） */
export type ApiResult =
  | { ok: true; data: any }
  | { ok: false; error: string; status: number };

/**
 * 录制到的一条点击（**浏览器内录制器产出**）。
 *
 * 字段与契约 `ClickStep` 对齐（v1.2 新增 actionKind / actionSelector / actionText / pageActions）。
 * `landed` / `pageActions` 是录制器在**点击后即时**补齐的：
 *   · `landed=false` ⇒ 该次点击没真的跳到新页面（点了「全屏」这类 UI 部件）→ **不产菜单节点**；
 *   · `pageActions` ⇒ 该菜单落地页里就地采集到的**全量真实按钮**（detect-only，绝不点击）。
 */
export interface RecordedClick {
  url: string;
  selector: string;
  text: string;
  timestamp: number;
  kind?: 'menu' | 'action';
  parentMenu?: string;
  actionKind?: string;
  actionSelector?: string;
  actionText?: string;
  domLevel?: number;
  menuPath?: string[];
  /** 是否真的落地到新页面（由录制器判定） */
  landed?: boolean;
  /**
   * **点击因果**（v1.3）：本次点击后**哪个导航容器的项被整体替换** + 新项清单。
   * 顶级导航栏 ↔ 二三级菜单的父子关系来源（DOM 上两者是平级容器，menuPath 拿不到）。
   */
  navChange?: { group: 'top' | 'side' | 'right' | 'other'; items: string[] };
  /** 本项自己所属的导航容器方位（与 navChange.group 配对） */
  navGroup?: 'top' | 'side' | 'right' | 'other';
  /**
   * **合成补采**标记：这不是用户点出来的，而是录制器识别到「当前激活的导航项」
   * 后补录的（默认激活的一级菜单用户不需要点 ⇒ 否则永远缺失）。
   */
  synthetic?: boolean;
  /** 该菜单落地页就地采集到的页面内按钮快照 */
  pageActions?: Array<{
    text: string;
    selector: string;
    url?: string;
    actionKind?: string;
    actionLabel?: string;
  }>;
}

export interface RecordingSession {
  systemId: string;
  systemUrl: string;
  startTime: number;
  clicks: RecordedClick[];
}

/** 录制会话（内存）。两套入口共用同一份（同一进程内）。 */
export const activeRecordings = new Map<string, RecordingSession>();

/** 判定 URL 是否为占位/示例地址（example.com 等），这类地址会导致探索/录制打开打不开的页面 */
export function isInvalidSystemUrl(url: string): boolean {
  if (!url) return true;
  try {
    const parsed = new URL(url);
    if (!/^https?:$/.test(parsed.protocol)) return true;
    return /example\.(com|org|net)$/i.test(parsed.hostname);
  } catch {
    return true;
  }
}

/**
 * 开始录制：在**登录接管浏览器**的每个 frame 内注入点击录制器。
 *
 * ## 逐 frame 注入（关键）
 * **跨 frame 的 DOM 事件不冒泡到父 document** —— 只注入主 frame 的话，iframe 型系统
 * （tab-iframe / AdminLTE 类）里人工点 iframe 内的按钮**根本录不到**。
 *
 * ## 注册为初始化脚本（关键）
 * tab-iframe 系统点菜单会让 iframe **整页重载** → 一次性注入的脚本随之丢失
 * → 重载后 iframe 内的人工点击又录不到。故用**字符串**形式注册（免疫 esbuild keepNames 的
 * `__name` 注入），让 Playwright 在**每个 frame 每次加载前**自动注入。
 */
export async function startRecording(params: {
  systemId: string;
  systemUrl?: string;
}): Promise<ApiResult> {
  const { systemId, systemUrl } = params;
  if (!systemId) return { ok: false, error: 'systemId required', status: 400 };

  const engine = getTakeoverEngine(systemId);
  if (!engine) {
    return {
      ok: false,
      error: '未找到登录浏览器，请先在「登录」阶段完成人工登录',
      status: 400,
    };
  }
  if (systemUrl) {
    if (isInvalidSystemUrl(systemUrl)) {
      return {
        ok: false,
        error: '系统 URL 无效，请配置真实系统地址（不要使用 example.com 占位地址）',
        status: 400,
      };
    }
    await engine.navigate(systemUrl);
  }

  try {
    const recorderScript = getManualRecorderScript(700);

    // ① 注册为初始化脚本：每次导航 / 每个 frame 加载前自动注入
    let registered = false;
    if (engine.addInitScriptString) {
      await engine.addInitScriptString(recorderScript);
      registered = true;
    }

    // ② 立即注入一次（让当前已加载的 frame 立刻开始录制）
    const frames = engine.evaluateInFrames
      ? await engine.evaluateInFrames(recorderScript)
      : [{ url: '', isMain: true, result: undefined as unknown as boolean }];
    let injected = 0;
    for (const f of frames) {
      if (f.result === true) injected++;
    }
    console.log(
      `[manual] 录制器已注入 ${injected}/${frames.length} 个 frame` +
        (registered ? '，并已注册为初始化脚本（每个 frame 每次加载自动注入）' : '') +
        (engine.evaluateInFrames ? '' : '（引擎不支持 evaluateInFrames → 仅主 frame，iframe 内点击无法采集）'),
    );
  } catch {
    // 录制器注入失败不阻断录制流程
  }

  const recordingId = `rec-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  activeRecordings.set(recordingId, {
    systemId,
    systemUrl: systemUrl ?? '',
    startTime: Date.now(),
    clicks: [],
  });
  console.log(`[manual] Started recording ${recordingId} for system ${systemId}`);
  return { ok: true, data: { recordingId, browserUrl: systemUrl ?? '' } };
}

/**
 * 停止录制：逐 frame 取回点击（与注入对称）→ 按时间戳合并恢复真实点击顺序。
 */
export async function stopRecording(params: { recordingId: string }): Promise<ApiResult> {
  const { recordingId } = params;
  if (!recordingId) return { ok: false, error: 'recordingId required', status: 400 };

  const recording = activeRecordings.get(recordingId);
  if (!recording) return { ok: false, error: 'Recording not found', status: 404 };

  const engine = getTakeoverEngine(recording.systemId);
  let clicks: RecordedClick[] = recording.clicks;
  let capturedUrl = recording.systemUrl;
  let capturedTitle = recording.systemId;

  if (engine) {
    try {
      const raw = engine.evaluateInFrames
        ? await engine.evaluateInFrames('window.__tpClicks || []')
        : [
            {
              url: '',
              isMain: true,
              result: (await engine.evaluate('window.__tpClicks || []')) as RecordedClick[],
            },
          ];
      const merged: RecordedClick[] = [];
      for (const f of raw) {
        if (Array.isArray(f.result)) merged.push(...f.result);
      }
      merged.sort((a, b) => (a.timestamp ?? 0) - (b.timestamp ?? 0));
      clicks = merged;
    } catch {
      // 取回失败 → 保留内存里的空数组（不编造数据）
    }
    try {
      capturedUrl = await engine.getCurrentUrl();
    } catch {
      /* ignore */
    }
    try {
      if (typeof (engine as any).getCurrentTitle === 'function') {
        capturedTitle = await (engine as any).getCurrentTitle();
      }
    } catch {
      /* ignore */
    }
  }

  activeRecordings.delete(recordingId);
  const landedCount = clicks.filter((c) => c.landed).length;
  const snapshotCount = clicks.reduce((n, c) => n + (c.pageActions?.length ?? 0), 0);
  console.log(
    `[manual] Stopped recording ${recordingId}, captured ${clicks.length} clicks ` +
      `(landed=${landedCount}, pageActions=${snapshotCount})`,
  );
  return {
    ok: true,
    data: {
      recordingId,
      capturedUrl,
      capturedTitle,
      clickPath: { steps: clicks },
      duration: Date.now() - recording.startTime,
    },
  };
}

/**
 * 「仅合并」人工补录（**不重新探索**）—— 前端「入树」调用。
 * 复用冻结契约 `mergeManualSupplement`（above/below/end + relativeToNodeId + 同父同名去重）。
 */
export async function promoteManual(params: {
  systemId: string;
  manualSupplement: ManualSupplement;
  store: ProjectStore;
}): Promise<ApiResult> {
  const { systemId, manualSupplement, store } = params;
  if (!systemId || !manualSupplement) {
    return { ok: false, error: 'systemId 与 manualSupplement 必填', status: 400 };
  }
  const current = ((await store.getModuleTree(systemId)) || []) as any[];
  // 合并前先记下已有 id，合并后 diff 出**本次新增**的节点 id（「全部入树」逐条合并时需要）。
  const idsOf = (ns: any[]): string[] => ns.flatMap((n) => [String(n.id), ...idsOf(n.children || [])]);
  const beforeIds = new Set(idsOf(current));
  const merged = mergeManualSupplement(current, manualSupplement, systemId);
  const addedNodeIds = idsOf(merged).filter((id) => !beforeIds.has(id));
  await store.saveModuleTree(systemId, merged);
  console.log(
    `[manual] promote-manual: system=${systemId} paths=${manualSupplement.clickPath.length} ` +
      `pos=${manualSupplement.insertPosition} -> nodes=${merged.length} added=${addedNodeIds.length}`,
  );
  return { ok: true, data: { moduleTree: merged, addedNodeIds } };
}

/** 待入树列表读取（两段式第 3 步的「永久卡片」必须刷新/重启后仍在） */
export async function getPendingTree(params: {
  systemId: string;
  store: ProjectStore;
}): Promise<ApiResult> {
  const { systemId, store } = params;
  if (!systemId) return { ok: false, error: 'systemId 必填', status: 400 };
  const items = (await store.getPendingTree(systemId)) || [];
  return { ok: true, data: items };
}

/** 待入树列表写入 */
export async function putPendingTree(params: {
  systemId: string;
  items: any[];
  store: ProjectStore;
}): Promise<ApiResult> {
  const { systemId, items, store } = params;
  if (!systemId || !Array.isArray(items)) {
    return { ok: false, error: 'systemId 与 items 必填', status: 400 };
  }
  await store.savePendingTree(systemId, items);
  return { ok: true, data: { count: items.length } };
}
