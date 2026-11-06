/**
 * @file explore-baseline-core.mjs
 * @description 首次探索「基线 A/B」的纯函数核心（无 CDP、无网络、无副作用，可离线单测）。
 *
 * 全系统适配（2026-11-05 用户裁定）：验收准绳不是「两个固定系统各跑一遍」，
 * 而是**每个形态与它自己已记录的基线比较**。因此：
 *   - target 可来自基线快照 JSON，也可来自外部 --config，两者按 key 合并；
 *   - 未知形态不再拒绝，进入「首次基线自举」模式（需 --url），本次产出作为候选基线；
 *   - 回归判定用**相对偏离**（默认 0 = 不低于自身基线），不跨形态比绝对数值；
 *   - 中文清单（mustKeepMenus / partKeywords）只对**显式配置过的形态**生效，
 *     未知形态没有清单 ⇒ 不做这两项检查，避免用某系统的文案误杀别的系统；
 *   - 登录态判定只用通用 DOM 结构（密码输入框 / 可点击项数量），不依赖任何 class/文案清单。
 *
 * ⚠ 本模块只做「配置解析 + 数值判定」；部件的行为裁决仍依赖探索侧产出，见 S0 剩余项。
 */
import { readFileSync } from 'node:fs';

function readJson(file) {
  return JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
}

function firstNumber(...values) {
  for (const v of values) {
    if (v === undefined || v === null || v === '') continue;
    const n = Number(v);
    if (Number.isFinite(n)) return n;
  }
  return null;
}

/** 从入口 URL 派生 host（无 URL / 非法 URL 时返回空串，不抛） */
export function deriveHost(url) {
  try {
    return new URL(url).host;
  } catch {
    return '';
  }
}

/**
 * 通用登录态判定：只用任何系统都成立的 DOM 结构事实。
 * - 存在密码输入框 ⇒ 落在登录页（未登录）；
 * - 否则需存在 ≥2 个可点击项（a / button / role=menuitem）才认为进入了应用；
 * - 探测失败时 passwordInputs=-1 ⇒ 明确判为「无法判定」，由调用方按环境问题处理。
 * ⛔ 不含任何 class 名、ID、中文文案或系统名，符合 HARD RULE #0。
 */
export function assessLoginState({ passwordInputs = 0, clickableCount = 0 } = {}) {
  const detectable = passwordInputs >= 0 && clickableCount >= 0;
  const onLoginPage = passwordInputs > 0;
  return {
    detectable,
    onLoginPage,
    loggedIn: detectable && !onLoginPage && clickableCount >= 2,
  };
}

/**
 * 把任意来源的一条 target 配置规范化成统一形状。
 * 基线值优先取显式 minNodes/minActions/maxParts，其次取 _actual，再其次为 null（不判该项）。
 */
export function normalizeTarget(key, raw) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const observed = r._actual && typeof r._actual === 'object' ? r._actual : {};
  return {
    key,
    label: typeof r.label === 'string' && r.label ? r.label : key,
    url: typeof r.url === 'string' ? r.url : '',
    host: deriveHost(r.url),
    baseline: {
      nodes: firstNumber(r.minNodes, observed.nodes),
      actions: firstNumber(r.minActions, observed.actions),
      parts: firstNumber(r.maxParts, observed.parts, 0),
    },
    // 中文清单是「已记录形态」的可选数据，不是通用判据；缺省为空数组。
    mustKeepMenus: Array.isArray(r.mustKeepMenus) ? r.mustKeepMenus : [],
    partKeywords: Array.isArray(r.partKeywords) ? r.partKeywords : [],
  };
}

/**
 * 加载基线：快照 JSON（只读）+ 可选外部配置（后者同名 key 覆盖前者）。
 * 任一文件缺失/损坏都降级为 warning，不抛异常 —— 验收工具不能因配置问题崩掉。
 */
export function loadTargets({ baselineFile, configFile } = {}) {
  const warnings = [];
  const sources = [];
  let merged = {};

  for (const [file, kind] of [[baselineFile, '基线快照'], [configFile, '外部配置']]) {
    if (!file) continue;
    try {
      const json = readJson(file);
      const table = json && typeof json === 'object' && json.targets && typeof json.targets === 'object'
        ? json.targets
        : json;
      if (!table || typeof table !== 'object' || Array.isArray(table)) {
        warnings.push(`${kind} ${file} 无有效 targets，已忽略`);
        continue;
      }
      merged = { ...merged, ...table };
      sources.push(file);
    } catch (e) {
      warnings.push(`${kind}读取失败（已降级）: ${file}: ${e?.message ?? e}`);
    }
  }

  const targets = {};
  for (const [key, raw] of Object.entries(merged)) {
    if (key.startsWith('_')) continue;
    targets[key] = normalizeTarget(key, raw);
  }
  return { targets, sources, warnings };
}

/**
 * 解析本次要验证的形态。
 * - 已记录 ⇒ mode='recorded'，按该形态自身基线判回归；
 * - 未知 ⇒ mode='bootstrap'，**不再拒绝**；需提供入口 URL，本次产出作为候选基线。
 */
export function resolveTarget(targets, key, { url } = {}) {
  const recorded = targets?.[key];
  if (recorded) return { target: recorded, mode: 'recorded' };
  if (!url) {
    return {
      error: `未知形态「${key}」：首次基线自举需要 --url <系统首页 URL>，或用 --config 提供该形态配置`,
    };
  }
  return {
    mode: 'bootstrap',
    target: {
      key,
      label: key,
      url,
      host: deriveHost(url),
      baseline: null,
      mustKeepMenus: [],
      partKeywords: [],
    },
  };
}

/**
 * 相对偏离判定。tolerance=0 ⇒ 严格「不得低于该形态自身基线」。
 * 没有基线值（null）的项目自动跳过 —— 未知/新形态不会被别人的绝对数字误杀。
 */
export function evaluateAgainstBaseline({ target, actual, mode = 'recorded', tolerance = 0 }) {
  const tol = Number.isFinite(tolerance) && tolerance >= 0 ? tolerance : 0;
  const checks = [];

  if (mode === 'bootstrap' || !target?.baseline) {
    return {
      pass: true,
      problems: [],
      checks: [{ name: 'bootstrap', ok: true, detail: '首次基线自举：本次产出作为该形态候选基线，不判回归' }],
      bootstrapCandidate: {
        key: target?.key,
        url: target?.url,
        _actual: {
          nodes: actual?.nodes,
          modules: actual?.modules,
          pages: actual?.pages,
          actions: actual?.actions,
          parts: actual?.parts,
        },
      },
    };
  }

  const problems = [];
  const b = target.baseline;
  const floorOf = (v) => (v === null ? null : Math.floor(v * (1 - tol)));

  if (b.nodes !== null) {
    const floor = floorOf(b.nodes);
    const ok = actual.nodes >= floor;
    checks.push({ name: 'nodes', ok, detail: `${actual.nodes} vs 自身基线 ${b.nodes}（下限 ${floor}）` });
    if (!ok) problems.push(`节点数 ${actual.nodes} < 该形态自身基线 ${b.nodes}（下限 ${floor}）`);
  }
  if (b.actions !== null) {
    const floor = floorOf(b.actions);
    const ok = actual.actions >= floor;
    checks.push({ name: 'actions', ok, detail: `${actual.actions} vs 自身基线 ${b.actions}（下限 ${floor}）` });
    if (!ok) problems.push(`按钮数 ${actual.actions} < 该形态自身基线 ${b.actions}（下限 ${floor}）`);
  }
  // 部件检查仅在形态显式提供判定清单时启用；未知形态没有清单 ⇒ 不用别人的文案误杀。
  // TODO(S0 剩余): 换成探索侧「点击后既不落地也不带出新导航项」的行为裁决产物。
  if (b.parts !== null && target.partKeywords.length > 0) {
    const ok = actual.parts <= b.parts;
    checks.push({ name: 'parts', ok, detail: `${actual.parts} vs 自身基线 ${b.parts}` });
    if (!ok) problems.push(`顶栏部件 ${actual.parts} > 该形态自身基线 ${b.parts}${actual.partLabels?.length ? `（${actual.partLabels.join(',')}）` : ''}`);
  }

  // 中文清单只在形态显式配置过时检查（已记录形态的既有断言，不施加给未知形态）。
  if (target.mustKeepMenus.length > 0) {
    const missing = target.mustKeepMenus.filter((m) => !(actual.labels ?? []).some((l) => String(l).includes(m)));
    const ok = missing.length === 0;
    checks.push({ name: 'mustKeepMenus', ok, detail: ok ? '一级目录齐全' : `缺失 ${missing.join(',')}` });
    if (!ok) problems.push(`一级目录缺失：${missing.join(',')}`);
  }
  if (target.mustKeepMenus.length > 0 && Array.isArray(actual.emptyMenus)) {
    const ok = actual.emptyMenus.length === 0;
    checks.push({ name: 'hierarchy', ok, detail: ok ? '层级未塌缩' : `无子菜单 ${actual.emptyMenus.join(',')}` });
    if (!ok) problems.push(`一级菜单下无子菜单（层级塌缩）：${actual.emptyMenus.join(',')}`);
  }

  // 通用数据质量门：整批页面无任何真实 URL = 明显回归（与语言、系统、文案无关）。
  if (Number.isFinite(actual.urlTotal) && actual.urlTotal > 0 && actual.realUrls === 0) {
    checks.push({ name: 'realUrls', ok: false, detail: `真实 URL ${actual.realUrls}/${actual.urlTotal}` });
    problems.push(`整批 ${actual.urlTotal} 个页面无真实 URL（伪协议 / 空地址）`);
  }
  if (Number.isFinite(actual.urlTotal) && actual.urlTotal > 0 && actual.realUrls > 0) {
    checks.push({ name: 'realUrls', ok: true, detail: `真实 URL ${actual.realUrls}/${actual.urlTotal}` });
  }

  return { pass: problems.length === 0, problems, checks };
}
