/**
 * @file verify-first-explore-baseline.mjs
 * @description 首次探索模块的**基线 A/B 守卫**（AGENTS.md HARD RULE #2 配套）。
 *
 * 作用：把「改动后产出不得低于基线」变成**可执行检查** ——
 *   节点数 / 按钮数 不得下降，顶栏部件数不得上升。
 *   任何一项越界 ⇒ **退出码非 0** ⇒ CI / 本地都能拦住「越改越离谱」。
 *
 * 用法：
 *   node scripts/verify-first-explore-baseline.mjs                # 用基线里的默认目标
 *   node scripts/verify-first-explore-baseline.mjs --cdp ws://...   # 指定已登录浏览器的 CDP
 *   node scripts/verify-first-explore-baseline.mjs --json          # 只输出 JSON（供程序化比对）
 *
 * ⚠ 前置条件：需要一个**已登录**目标系统的浏览器（CDP 可连）。
 *   浏览器连接方式见 docs/首次探索模块-开发规范.md §5.2。
 */
import { chromium } from 'playwright';
import { execSync } from 'child_process';
import { existsSync } from 'fs';
import { pathToFileURL } from 'url';
import path from 'path';

const ROOT = path.resolve(import.meta.dirname, '..');
const BASELINE_FILE = path.join(ROOT, 'docs', '首次探索模块-基线快照.json');

/** 基线（已真机验证，见 docs/首次探索模块-开发规范.md §1） */
const BASELINE = {
  oa: {
    label: 'OA bpms（AdminLTE 顶栏 + 侧栏 + tab-iframe）',
    url: 'http://116.204.98.203:8082/bpms/index',
    host: '116.204.98.203',
    minNodes: 60,
    minActions: 25,
    maxParts: 0,
    mustKeepMenus: ['我的办公', '项目管理', '行政管理', '财务管理', '客户管理'],
    partKeywords: ['导航切换', '锁屏', '全屏显示', '便签', '消息', '收起菜单'],
  },
  ruoyi: {
    label: 'ruoyi demo（Vue2 侧栏纯菜单 + 顶栏部件）',
    url: 'https://demo.ruoyi.vip/index',
    host: 'demo.ruoyi.vip',
    minNodes: 171,
    minActions: 126,
    maxParts: 0,
    mustKeepMenus: ['系统管理', '系统监控', '系统工具', '首页'],
    partKeywords: ['锁屏', '消息', '搜索', '收起菜单', '导航切换', '全屏'],
  },
};

const args = process.argv.slice(2);
const cdpArg = args.includes('--cdp') ? args[args.indexOf('--cdp') + 1] : null;
const targetArg = args.includes('--target') ? args[args.indexOf('--target') + 1] : 'oa';
const jsonOnly = args.includes('--json');

function log(...a) {
  if (!jsonOnly) console.log(...a);
}

function resolveCdp() {
  if (cdpArg) return cdpArg;
  // 依次尝试：本机自起的浏览器（9333）/ agent-browser 的 CDP
  // ⚠ 用 127.0.0.1 而不是 localhost：Windows 上 localhost 会解析到 ::1，
  //   而浏览器只监听 127.0.0.1 ⇒ 连接失败（2026-11-02 实测踩坑）
  const candidates = ['http://127.0.0.1:9333'];
  try {
    const ab = execSync(
      'C:/Users/caomi/.workbuddy/binaries/node/versions/22.22.2/agent-browser get cdp-url',
      { encoding: 'utf8' },
    ).trim();
    if (ab) candidates.push(ab);
  } catch {
    /* agent-browser 不可用 */
  }
  for (const c of candidates) {
    try {
      const out = execSync(`curl -s -m 4 ${c.replace(/^ws/, 'http')}/json/version`, { encoding: 'utf8' });
      if (out.includes('webSocketDebuggerUrl')) return out.match(/"webSocketDebuggerUrl"\s*:\s*"([^"]+)"/)?.[1] ?? c;
    } catch {
      /* 试下一个 */
    }
  }
  return null;
}

const target = BASELINE[targetArg];
if (!target) {
  console.error(`未知目标：${targetArg}（可选 ${Object.keys(BASELINE).join(' / ')}）`);
  process.exit(2);
}

const cdp = resolveCdp();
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

const browser = await chromium.connectOverCDP(cdp);
const ctx = browser.contexts()[0];
const page = ctx.pages().find((p) => p.url().includes(target.host));
if (!page) {
  console.error(`✗ 已连接的浏览器里没有 ${target.host} 的标签页（请在该浏览器里登录目标系统）`);
  await browser.close();
  process.exit(2);
}
const loggedIn = await page.evaluate(() => !!document.querySelector('#topMenu, .el-menu, .sidebar-menu, ul.treeview'));
log(`目标页: ${page.url()} | 疑似已登录: ${loggedIn}`);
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

await page.setViewportSize({ width: 1600, height: 950 }).catch(() => {});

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
const parts = flat.filter((n) => target.partKeywords.some((k) => n.label.includes(k)));
const missingMenus = target.mustKeepMenus.filter((m) => !labels.some((l) => l.includes(m)));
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
  missingMenus,
  realUrls,
  urlTotal,
};

const problems = [];
if (actual.nodes < target.minNodes) problems.push(`节点数 ${actual.nodes} < 基线 ${target.minNodes}`);
if (actual.actions < target.minActions) problems.push(`按钮数 ${actual.actions} < 基线 ${target.minActions}`);
if (actual.parts > target.maxParts) problems.push(`顶栏部件 ${actual.parts} > 基线 ${target.maxParts}（${actual.partLabels.join(',')}）`);
if (missingMenus.length > 0) problems.push(`一级目录缺失：${missingMenus.join(',')}`);

const report = { target: targetArg, label: target.label, baseline: target, actual, problems, pass: problems.length === 0 };
if (jsonOnly) {
  console.log(JSON.stringify(report, null, 2));
} else {
  console.log('\n=== 基线 A/B 对比 ===');
  console.log(`  节点    ${actual.nodes}   (基线 ≥ ${target.minNodes})`);
  console.log(`  模块    ${actual.modules}`);
  console.log(`  页面    ${actual.pages}   真实 URL ${actual.realUrls}/${actual.urlTotal}`);
  console.log(`  按钮    ${actual.actions}   带 selector ${actual.actionsWithSelector}   (基线 ≥ ${target.minActions})`);
  console.log(`  部件    ${actual.parts}   (基线 ≤ ${target.maxParts})`);
  console.log(`  一级目录缺失: ${missingMenus.length ? missingMenus.join(',') : '无'}`);
  console.log(problems.length === 0 ? '\n✅ 未低于基线' : `\n❌ 回归：\n   - ${problems.join('\n   - ')}`);
}
await browser.close();
process.exit(problems.length === 0 ? 0 : 1);
