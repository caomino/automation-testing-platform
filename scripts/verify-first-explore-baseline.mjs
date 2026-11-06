/**
 * @file verify-first-explore-baseline.mjs
 * @description 首次探索模块的**基线 A/B 守卫**（AGENTS.md HARD RULE #2 配套）。
 *
 * 作用：把「改动后产出不得低于基线」变成**可执行检查** ——
 *   节点数 / 按钮数 不得下降，顶栏部件数不得上升。
 *   任何一项越界 ⇒ **退出码非 0** ⇒ CI / 本地都能拦住「越改越离谱」。
 *
 * 用法：
 *   node scripts/verify-first-explore-baseline.mjs                       # 已记录形态（快照 JSON）
 *   node scripts/verify-first-explore-baseline.mjs --cdp ws://...        # 指定已登录浏览器的 CDP
 *   node scripts/verify-first-explore-baseline.mjs --json               # 只输出 JSON（供程序化比对）
 *   node scripts/verify-first-explore-baseline.mjs --target <形态> --url <首页>   # 未知形态：首次基线自举
 *   node scripts/verify-first-explore-baseline.mjs --config <targets.json>       # 外部形态配置（同名 key 优先）
 *
 * ⚠ 全系统适配：--target 不再只认两套内嵌基线。未知形态需给 --url，本次产出作为该形态
 *   候选基线输出（不自动写入仓库）；回归判定始终与「该形态自身」的已记录基线比较。
 *
 * ⚠ 前置条件：需要一个**已登录**目标系统的浏览器（CDP 可连）。
 *   浏览器连接方式见 docs/首次探索模块-开发规范.md §5.2。
 */
import { chromium } from 'playwright';
import { execSync } from 'child_process';
import { existsSync, statSync } from 'fs';
import { pathToFileURL } from 'url';
import path from 'path';
import { loadTargets, resolveTarget, evaluateAgainstBaseline, deriveHost, assessLoginState } from './explore-baseline-core.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const BASELINE_FILE = path.join(ROOT, 'docs', '首次探索模块-基线快照.json');

/**
 * 找到「加载了 engine-mcp dist 的后端进程」的启动时间。
 *
 * ⚠ 为什么需要（2026-11-03 实测踩坑第 4 次）：
 *   `engine-mcp` 的 `exports` 指向 **`dist/`** ⇒ 后端进程**启动时**就把 dist 加载进内存
 *   ⇒ **源码改完不重启 = 改动从未生效**。
 *   ⇒ 症状极具误导性（日志「没变化」）⇒ 极易误判成「修复无效」⇒ 继续加判据 ⇒ 越改越离谱。
 *
 * @returns {{ pid: number; startMs: number } | null} 拿不到时返回 null（不误报）
 */
function findBackendProcess() {
  // 用后端自己的 /health 返回的 uptime 反推启动时间
  //   => 零跨进程调用（不依赖 netstat / PowerShell —— 跨 shell 在 CI 上不可靠）
  for (const port of [3001, 3000]) {
    try {
      const raw = execSync('curl -s -m 4 http://127.0.0.1:' + port + '/health', { encoding: 'utf8' });
      const j = JSON.parse(raw);
      const uptime = Number(j && j.uptime);
      if (!Number.isFinite(uptime) || uptime <= 0) continue;
      return { startMs: Date.now() - uptime * 1000, port };
    } catch {
      /* 试下一个端口 */
    }
  }
  return null;
}

/**
 * ⛔ 2026-11-05 全系统适配：不再内嵌两套固定 target。
 * 把两个特定系统当「通用性准绳」本身就是 HARD RULE #0 禁止的系统指纹，
 * 且未知形态此前会直接 exit(2) ⇒ 通用化改动根本无法被证明通过。
 * 现改为：基线快照 JSON（只读）+ 可选 --config 外部配置；未知形态进入「首次基线自举」。
 * 详见 scripts/explore-baseline-core.mjs 与 docs/二次探索与用例生成-全系统适配规范.md。
 */

const args = process.argv.slice(2);
const argOf = (flag) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : null);
const cdpArg = argOf('--cdp');
const targetArg = argOf('--target') ?? 'oa';
const configArg = argOf('--config');
const urlArg = argOf('--url');
const toleranceArg = argOf('--tolerance');
const jsonOnly = args.includes('--json');

function log(...a) {
  if (!jsonOnly) console.log(...a);
}

/**
 * 通用登录态探针：只数「密码输入框」与「可点击项」两类通用 DOM 结构。
 * ⛔ 不含任何 class / ID / 中文文案 / 系统名（HARD RULE #0）。
 * 探测失败返回 -1 ⇒ assessLoginState 判为「无法判定」，由调用方按环境问题处理。
 */
async function probeLoginState(p) {
  return p.evaluate(() => ({
    passwordInputs: document.querySelectorAll('input[type="password"]').length,
    clickableCount: document.querySelectorAll('a, button, [role="menuitem"]').length,
  })).catch(() => ({ passwordInputs: -1, clickableCount: -1 }));
}

const { targets, sources, warnings } = loadTargets({ baselineFile: BASELINE_FILE, configFile: configArg });
for (const w of warnings) console.warn(`⚠ ${w}`);
const resolved = resolveTarget(targets, targetArg, { url: urlArg });
if (resolved.error) {
  console.error(`✗ ${resolved.error}`);
  process.exit(2);
}
const target = resolved.target;
const mode = resolved.mode;
log(`形态: ${target.key} | 模式: ${mode === 'bootstrap' ? '首次基线自举' : '已记录基线'} | 基线来源: ${sources.join(', ') || '无'}`);

async function resolveCdp() {
  if (cdpArg) return cdpArg;
  // 依次尝试：本机自起的浏览器（9333）/ agent-browser 的 CDP
  // ⚠ 用 127.0.0.1 而不是 localhost：Windows 上 localhost 会解析到 ::1，
  //   而浏览器只监听 127.0.0.1 ⇒ 连接失败（2026-11-02 实测踩坑）
  // ⚠ 端点候选顺序：**独立验证浏览器优先**（2026-11-02 改进）：
  //   在**用户自己的窗口**里跑探索会污染他的会话（点折叠开关 ⇒ 侧栏折起；
  //   会话被踢 ⇒ 他下次用就是登录页）⇒ 验证必须跑在一次性独立浏览器里。
  const candidates = [
    'http://127.0.0.1:9411', // 一次性独立验证浏览器（推荐）
    'http://127.0.0.1:9333',
    'http://127.0.0.1:50687',
  ];
  try {
    const ab = execSync(
      'C:/Users/caomi/.workbuddy/binaries/node/versions/22.22.2/agent-browser get cdp-url',
      { encoding: 'utf8' },
    ).trim();
    if (ab) candidates.push(ab);
  } catch {
    /* agent-browser 不可用 */
  }
  // ⚠ **必须挑「目标系统已登录」的那个端点**（2026-11-02 踩坑）：
  //   机器上可能同时开着多个浏览器实例（我的调试窗口 / agent-browser / 用户自己的窗口），
  //   它们的登录态**互不相同** ⇒ 随机取第一个会拿到**未登录**的那个 ⇒
  //   报「目标系统未登录（环境问题）」而误以为代码坏了。
  //   ⇒ 遍历所有候选，逐个检查「是否存在目标系统 URL 的页面且已登录」，取第一个满足的。
  const targetHost = deriveHost(target.url);
  const reachable = [];
  for (const c of candidates) {
    try {
      const out = execSync(`curl -s -m 4 ${c.replace(/^ws/, 'http')}/json/version`, { encoding: 'utf8' });
      if (out.includes('webSocketDebuggerUrl')) {
        reachable.push(out.match(/"webSocketDebuggerUrl"\s*:\s*"([^"]+)"/)?.[1] ?? c);
      }
    } catch {
      /* 试下一个 */
    }
  }
  if (reachable.length === 0) return null;
  if (targetHost) {
    for (const ws of reachable) {
      try {
        const { chromium } = await import('playwright');
        const b = await chromium.connectOverCDP(ws);
        const ctx = b.contexts()[0];
        let found = false;
        for (const p of ctx.pages()) {
          if (!p.url().includes(targetHost)) continue;
          const logged = assessLoginState(await probeLoginState(p)).loggedIn;
          if (logged) {
            found = true;
            break;
          }
        }
        await b.close();
        if (found) {
          console.log(`已选端点（目标系统已登录）: ${ws}`);
          return ws;
        }
      } catch {
        /* 试下一个 */
      }
    }
  }
  console.log(`⚠ 所有端点的目标系统均未登录，仍使用第一个: ${reachable[0]}`);
  return reachable[0];
}

const cdp = await resolveCdp();
if (!cdp) {
  console.error(
    '✗ 找不到可连接的已登录浏览器。\n' +
      '  请先启动一个已登录目标系统的浏览器并开放 CDP（例如 tmp/_headed-oa.mjs，端口 9333），\n' +
      '  或用 --cdp <webSocketDebuggerUrl> 指定。',
  );
  process.exit(2);
}
log(`CDP: ${cdp}`);

const distEntry = path.join(ROOT, 'packages', 'engine-mcp', 'dist', 'menu-explorer.js');
if (!existsSync(distEntry)) {
  console.error('✗ dist 未构建：请先 `cd packages/engine-mcp && npx tsc -p tsconfig.json` 与 `pnpm build`');
  process.exit(2);
}
// ⚠ Windows 上绝对路径必须转 file:// URL 才能被 ESM loader 加载
const { exploreViaMenus } = await import(pathToFileURL(distEntry).href);

// ⚠⚠⚠ **闸三：dist 构建时间 vs 后端进程启动时间**（2026-11-03 实测踩坑第 4 次）
//   事故：`engine-mcp` 的 `exports` 指向 **`dist/`** ⇒ 后端进程**启动时**就把 dist
//   加载进内存 ⇒ **源码改完不重启 = 改动从未生效**。
//   ⇒ 症状极具误导性：日志「没变化」⇒ 我误判成「修复无效」⇒ **继续加判据**
//     ⇒ 越改越离谱（已发生 4 次，2026-11-02/03）。
//   ⇒ 本闸把这件事变成**机器可判**：
//     · dist 的 mtime **晚于** 3001 进程的启动时间 ⇒ 进程必然加载的是**旧 dist**
//       ⇒ 提示「先重启后端」。
//   ⚠ **重要**：本脚本是**直调 dist 的 exploreViaMenus**（不经后端 3001）
//     ⇒ 后端进程的新旧**与本次验证无关** ⇒ 默认只**提示**不拦；
//     ⇒ 只有当验证**经由后端**（前端点按钮 / API 触发）时才需要拦
//       ⇒ 用 `--strict-backend` 开启（此时退出码 3 = 明确区别于 1=回归 / 2=环境问题）。
const distMtime = statSync(distEntry).mtimeMs;
const backendProc = findBackendProcess();
const strictBackend = args.includes('--strict-backend');
if (backendProc && backendProc.startMs < distMtime) {
  const msg =
    '⚠ **后端进程加载的是旧代码**（若本次验证经由后端，则结果无效，勿据此改判据）\n' +
    `  · dist 构建时间: ${new Date(distMtime).toLocaleString('zh-CN')}\n` +
    `  · 后端（端口 ${backendProc.port}）启动时间: ${new Date(backendProc.startMs).toLocaleString('zh-CN')}\n` +
    '  ⇒ dist 比进程新 ⇒ 该进程**不可能**加载到新代码。\n' +
    '  ⇒ 若验证经由后端，请**重启后端**（3001）后重跑。\n' +
    '  ⚠ 本脚本直调 dist ⇒ 本次结果本身**不受**影响。';
  if (strictBackend) {
    console.error(msg.replace('⚠', '✗✗') + '\n  ⇒ --strict-backend 模式 ⇒ 退出码 3（既不是回归 1，也不是未登录 2）');
    process.exit(3);
  }
  console.warn(msg);
} else if (backendProc) {
  log(
    `✓ 进程/构建一致性：dist(${new Date(distMtime).toLocaleString('zh-CN')}) ≤ ` +
      `进程(${new Date(backendProc.startMs).toLocaleString('zh-CN')}) ⇒ 后端加载的是新代码`,
  );
}

let browser;
try {
  browser = await chromium.connectOverCDP(cdp);
} catch (e) {
  console.error(
    `✗ 无法连接 CDP（${cdp}）：${e?.message ?? e}\n` +
      '  ⇒ 这是**环境问题**（退出码 2），不是代码回归。请确认浏览器仍在运行且 CDP 地址正确。',
  );
  process.exit(2);
}
const ctx = browser.contexts()[0];
const page = ctx.pages().find((p) => p.url().includes(target.host));
if (!page) {
  console.error(`✗ 已连接的浏览器里没有 ${target.host} 的标签页（请在该浏览器里登录目标系统）`);
  await browser.close();
  process.exit(2);
}
const loginState = assessLoginState(await probeLoginState(page));
const loggedIn = loginState.loggedIn;
log(`目标页: ${page.url()} | 疑似已登录: ${loggedIn}（密码框 ${loginState.onLoginPage ? '有' : '无'}）`);
// ⚠ **未登录 = 环境问题（退出码 2），不是回归（退出码 1）** —— 两者必须分开，
//   否则「会话过期」会被误读成「代码改坏了」（2026-11-02 踩过这个坑）。
if (!loggedIn) {
  console.error(
    `✗ 目标系统未登录（${page.url()}）⇒ 无法做基线 A/B。\n` +
      '  请在该浏览器里登录目标系统后重跑。\n' +
      '  ⚠ 这是**环境问题**，不是代码回归 —— 不要据此去改判据。',
  );
  await browser.close();
  process.exit(2);
}

// ⚠⚠ **跑前必须复位**（2026-11-02 实测发现的关键不稳定性）：
//   探索产出**高度依赖跑之前的页面状态** —— 上一次探索若把侧栏折叠了
//   （AdminLTE 的 `a.sidebar-toggle` ⇒ 侧栏宽 205 → 50，项还在但点不到），
//   下一轮就会大面积采不到菜单 ⇒ **同一份代码两次跑出 60 vs 119 的巨大差异**。
//   ⇒ 复位方式用**通用**手段（刷新回系统首页），不写死任何系统选择器。
try {
  await page.goto(target.url, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(3000);
} catch (e) {
  console.error('✗ 复位失败（导航到 ' + target.url + '）：' + (e?.message ?? e));
}
await page.setViewportSize({ width: 1600, height: 950 }).catch(() => {});
await page.waitForTimeout(800);

// ⚠⚠⚠ **复位后必须重新检查登录态**（2026-11-03 实测踩坑第 5 次的根因）：
//   浏览器里 cookie 还在，但**服务端 session 可能已过期**（OA 约 30 分钟）
//   ⇒ 「跑前复位」的 `page.goto(首页)` 会被 **302 到登录页**
//   ⇒ 探索在**登录页**上跑 ⇒ 产出 0 节点 ⇒ **被误判成「代码改坏了」**
//     （今天已因此误判 2 次：一次误回滚了正确改动、一次误加了无用判据）。
//   ⇒ **复位后立刻重查**：未登录 ⇒ **退出码 2（环境问题）**，不是回归（1）。
const loggedInAfterReset = assessLoginState(await probeLoginState(page)).loggedIn;
if (!loggedInAfterReset) {
  console.error(
    `✗ 复位后目标系统**未登录**（${page.url()}）⇒ 服务端会话已过期。\n` +
      '  请在该浏览器里重新登录目标系统后重跑。\n' +
      '  ⚠ 这是**环境问题**（退出码 2），不是代码回归 —— 不要据此去改判据。\n' +
      '  ⚠ 现象：浏览器里 cookie 还在，但服务端 session 已过期 ⇒ 复位导航被 302 到登录页。',
  );
  await browser.close();
  process.exit(2);
}
log(`复位后仍已登录: ${page.url()}`);

// ⚠ **侧栏被折叠 = 环境问题**（退出码 2，不是回归）：
//   后台系统的侧栏折叠状态常是**持久化**的 ⇒ 上一次探索点过折叠开关后，
//   侧栏会一直是窄条（实测 205 → 50px，项还在但**点不到**）⇒ 菜单大面积采不到。
//   ⇒ 这不是代码问题 ⇒ 明确区分，避免误判成回归而去改判据。
const sidebarWidth = await page
  .evaluate(() => {
    const cands = Array.from(document.querySelectorAll('ul'));
    for (const el of cands) {
      const r = el.getBoundingClientRect();
      if (r.height >= window.innerHeight * 0.25 && r.width > 0 && r.width <= window.innerWidth * 0.15 && r.left <= window.innerWidth * 0.15) {
        return Math.round(r.width);
      }
    }
    return -1;
  })
  .catch(() => -1);
if (sidebarWidth > 0 && sidebarWidth < 120) {
  console.error(
    `✗ 侧栏处于**折叠态**（宽 ${sidebarWidth}px）⇒ 菜单项点不到，产出必然偏低。\n` +
      '  ⇒ 这是**环境问题**（退出码 2），不是代码回归 —— 请把侧栏展开后重跑。\n' +
      '  ⚠ 后台系统的侧栏折叠状态常被持久化 ⇒ 探索过程中点过折叠开关后需手动展开。',
  );
  await browser.close();
  process.exit(2);
}

const tree = await exploreViaMenus(page, { subsystemId: targetArg, systemId: targetArg });
const flat = [];
(function w(ns, d) {
  for (const n of ns) {
    flat.push({ ...n, _d: d });
    w(n.children || [], d + 1);
  }
})(tree, 0);

const labels = flat.map((n) => n.label);
const actions = flat.filter((n) => n.type === 'action');
const parts = flat.filter((n) => target.partKeywords.some((k) => String(n.label ?? '').includes(k)));
const missingMenus = target.mustKeepMenus.filter((m) => !labels.some((l) => String(l ?? '').includes(m)));
// ⭐⭐⭐ **「一级菜单必须带子菜单」断言**（2026-11-03 真实 OA 生产事故修复）：
//   事故：真实 OA 生产探索的树里「我的办公」**没有子菜单**（节点存在但无展开箭头），
//         而当时的守卫**只检查「一级菜单名是否保留」** ⇒ **假绿放行**（本次元教训）。
//   ⇒ 必须额外断言：**每个一级菜单下至少有 1 个子节点**（层级不塌缩）。
//   ⚠ 用「祖先链」而非「父指针」判定（一级菜单可能在树里有多层嵌套）。
const childCountOf = (label) => {
  let n = 0;
  const walk = (nodes, under) => {
    for (const x of nodes) {
      const kids = x.children ?? [];
      const isUnder = under || x.label === label;
      if (isUnder) n += kids.length;
      walk(kids, isUnder);
    }
  };
  walk(tree, false);
  return n;
};
const emptyMenus = target.mustKeepMenus
  .filter((m) => labels.some((l) => String(l ?? '').includes(m)))
  .filter((m) => childCountOf(m) === 0);
const realUrls = flat.filter((n) => n.url && /^https?:\/\//i.test(n.url)).length;
const urlTotal = flat.filter((n) => n.type === 'page').length;

const actual = {
  nodes: flat.length,
  modules: flat.filter((n) => n.type === 'module').length,
  pages: flat.filter((n) => n.type === 'page').length,
  actions: actions.length,
  actionsWithSelector: actions.filter((a) => a.actionSelector).length,
  parts: parts.length,
  partLabels: parts.map((p) => p.label),
  labels,
  missingMenus,
  emptyMenus,
  realUrls,
  urlTotal,
};

// 与该形态**自身**已记录基线做相对偏离比较；未知形态为首次基线自举，不判回归。
const evaluation = evaluateAgainstBaseline({
  target,
  actual,
  mode,
  tolerance: toleranceArg === null ? 0 : Number(toleranceArg),
});
const { problems } = evaluation;

const report = {
  target: targetArg,
  label: target.label,
  mode,
  baseline: target.baseline,
  baselineSources: sources,
  actual,
  checks: evaluation.checks,
  problems,
  pass: evaluation.pass,
  ...(evaluation.bootstrapCandidate ? { bootstrapCandidate: evaluation.bootstrapCandidate } : {}),
};
if (jsonOnly) {
  console.log(JSON.stringify(report, null, 2));
} else {
  console.log('\n=== 基线 A/B 对比（与该形态自身基线比较）===');
  console.log(`  节点    ${actual.nodes}   (自身基线 ≥ ${target.baseline?.nodes ?? '未记录'})`);
  console.log(`  模块    ${actual.modules}`);
  console.log(`  页面    ${actual.pages}   真实 URL ${actual.realUrls}/${actual.urlTotal}`);
  console.log(`  按钮    ${actual.actions}   带 selector ${actual.actionsWithSelector}   (自身基线 ≥ ${target.baseline?.actions ?? '未记录'})`);
  console.log(`  部件    ${actual.parts}   (自身基线 ≤ ${target.baseline?.parts ?? '未记录'})`);
  console.log(`  一级目录缺失: ${missingMenus.length ? missingMenus.join(',') : '无'}`);
  console.log(`  无子菜单的一级菜单: ${emptyMenus.length ? emptyMenus.join(',') : '无'}`);
  if (evaluation.bootstrapCandidate) {
    console.log('\n📌 首次基线自举：本次产出可作为该形态候选基线（不自动写入仓库）：');
    console.log(JSON.stringify({ targets: { [target.key]: evaluation.bootstrapCandidate } }, null, 2));
  }
  console.log(problems.length === 0 ? '\n✅ 未低于该形态自身基线' : `\n❌ 回归：\n   - ${problems.join('\n   - ')}`);
}
await browser.close();
process.exit(problems.length === 0 ? 0 : 1);
