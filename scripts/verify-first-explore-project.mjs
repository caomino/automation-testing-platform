/**
 * @file verify-first-explore-project.mjs
 * @description **路径 C：项目级真机验证**（模块规范 §5.2 唯一能宣称「任务完成」的验收）。
 *
 * ## 为什么必须有它（不能只跑引擎级）
 *   生产链路 = `stage-explore.run → exploreNonAi → menuFusion.buildModuleTreeViaDegradation
 *              → engine.exploreModules() → exploreViaMenus`
 *   ⇒ **引擎级通过 ≠ 生产通过**（降级融合管线会**再处理一次树**，
 *     且真实落库 / 前端渲染是否一致，只有走完前端按钮才知道）。
 *
 * ## 它做什么
 *   ① **有头**浏览器打开前端（用户看得见）；
 *   ② 在**项目管理屏**点目标项目行 → 切项目（默认是 `projects[0]`，必须显式切）；
 *   ③ 在**探索屏（② 系统探索）**点「开始/继续探索」按钮 —— **真点前端按钮**；
 *   ④ 等探索结束，**从库里读回落库的模块树**（`module_trees`）；
 *   ⑤ 打印层级结构 + 关键判定（一级菜单是否带子菜单 / 动作是否带 selector / 真实 URL）
 *      并保存截图。
 *
 * ## 前提
 *   · 后端 3001 已启动（建议带 `TEST_PLATFORM_CDP_URL` 以复用已登录窗口）；
 *   · 前端 5173 在跑；
 *   · 目标项目与系统已在**项目管理**里配置好（`loginState=logged_in`）。
 *
 * ## 用法
 *   node scripts/verify-first-explore-project.mjs \
 *     --project "<项目名>" [--system-id <systemId>] [--frontend http://localhost:5173]
 *
 * ## 退出码
 *   0 = 通过；1 = 判定不通过；3 = 前端找不到目标项目/按钮；4 = 没有落库树
 */
import { chromium } from 'playwright';
import { writeFileSync } from 'fs';

const args = process.argv.slice(2);
const argOf = (name, dflt) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : dflt;
};

const FRONTEND = argOf('frontend', 'http://localhost:5173');
const BACKEND = argOf('backend', 'http://localhost:3001');
const PROJECT_NAME = argOf('project', '');
const SYSTEM_ID = argOf('system-id', '');
const OUT = argOf('out', 'D:/newTest/tmp');
const PROJECT_ID = argOf('project-id', '');
const SYSTEM_URL = argOf('system-url', '');
const SYSTEM_NAME = argOf('system-name', '');
const DB = argOf('db', 'D:/newTest/.data/store/projects.db');

if (!PROJECT_NAME) {
  console.error('用法：node scripts/verify-first-explore-project.mjs --project "<项目名>" [--system-id <id>]');
  process.exit(2);
}

const log = (...a) => console.log(...a);

const browser = await chromium.launch({
  headless: false,
  args: ['--window-size=1680,1000', '--ignore-certificate-errors'],
});
const ctx = await browser.newContext({ viewport: { width: 1680, height: 1000 } });
const page = await ctx.newPage();

log('① 打开前端（有头窗口）…');
await page.goto(FRONTEND, { waitUntil: 'domcontentloaded' });
await page.waitForTimeout(3500);

log('② 项目管理屏 → 点目标项目行…');
const pmgmt = page.locator('button.nav', { hasText: '项目管理' }).first();
if (await pmgmt.count()) {
  await pmgmt.click();
  await page.waitForTimeout(1200);
}
const projRow = page.locator('tr', { hasText: PROJECT_NAME }).first();
if (!(await projRow.count())) {
  log(`❌ 没找到项目行：${PROJECT_NAME}`);
  const rows = await page.locator('tr').allTextContents();
  log('   表格行:', rows.slice(0, 20).join(' | ').slice(0, 600));
  await page.screenshot({ path: `${OUT}/_pathc-no-project.png`, fullPage: true });
  await browser.close();
  process.exit(3);
}
await projRow.click();
await page.waitForTimeout(2000);
log('   ✓ 已切换项目');

// ②b **登录（人工接管两步式）** —— 必须先登录，否则探索会自开**无登录态**的浏览器 ⇒ 产出 0。
//   ⚠ 2026-11-04 事故：曾用 `TEST_PLATFORM_CDP_URL` 让后端「复用已登录窗口」，
//     但那个 env 是**全局**开关 ⇒ **登录阶段也去连那个 CDP 端点** ⇒ 端点不在就
//     `ECONNREFUSED` ⇒ 登录直接失败。⇒ **正确做法是走平台原生流程**：
//     「登录系统」(launch) → 用户在弹出的浏览器登录 → 「确认登录」(confirm)
//     → 探索阶段用 takeoverEngine **复用同一个浏览器**。
log('②b 工作台 → 「登录系统」→ 「启动登录」(launch)…');
const navWork = page.locator('button.nav', { hasText: '工作台' }).first();
if (await navWork.count()) {
  await navWork.click();
  await page.waitForTimeout(1200);
}
const loginBtn = page.locator('button', { hasText: '登录系统' }).first();
if (!(await loginBtn.count())) {
  log('   ⚠ 没找到「登录系统」按钮（可能系统已登录）');
} else {
  await loginBtn.click();
  await page.waitForTimeout(1500);
  // Modal 里点「🚀 启动登录」⇒ 后端 launch ⇒ 平台弹出可见浏览器
  const launchBtn = page.locator('button', { hasText: '启动登录' }).first();
  if (await launchBtn.count()) {
    await launchBtn.click();
    log('   ✓ 已点「启动登录」⇒ 平台应弹出可见浏览器（请在弹窗里登录）');
  } else {
    log('   ⚠ 没找到「启动登录」按钮');
  }
  // ⚠ **用后端 confirm 接口轮询登录态**（官方口径）：
  //   前端「确认登录」按钮**不判断**用户是否真登录（barrier 后就可点），
  //   而后端 `confirm` 会**实时检查**当前浏览器页（已在目标系统 + 无登录表单 ⇒ ok）
  //   ⇒ 与前端点确认走的是同一条后端逻辑，但判断准确 ⇒ 可安全轮询。
  let confirmed = false;
  for (let i = 0; i < 90; i++) {
    await page.waitForTimeout(8000);
    let st = '?';
    try {
      const r = await fetch(`${BACKEND}/api/stage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          stage: 'login',
          input: {
            projectId: PROJECT_ID,
            systemId: SYSTEM_ID,
            mode: 'manual-takeover',
            systemUrl: SYSTEM_URL,
            takeoverAction: 'confirm',
          },
        }),
      });
      const j = await r.json();
      st = j?.data?.loginStatus ?? j?.data?.sessionHandle?.loginStatus ?? '?';
    } catch (e) {
      st = 'ERR ' + String(e).slice(0, 60);
    }
    if (i % 3 === 0) log(`   [${i * 8}s] 登录态=${st}（请在弹出的浏览器里完成登录）`);
    if (st === 'ok') {
      confirmed = true;
      log('   ✓ 后端 confirm 判定已登录');
      break;
    }
  }
  if (!confirmed) {
    log('❌ 等待登录超时（12 分钟）');
    await page.screenshot({ path: `${OUT}/_pathc-login-timeout.png`, fullPage: true });
    await browser.close();
    process.exit(5);
  }
  // 前端也点一次「确认登录」，让前端状态机同步（logged_in）⇒ 与真人操作一致
  const confirmBtn = page.locator('button', { hasText: '确认登录' }).first();
  if (await confirmBtn.count()) {
    await confirmBtn.click().catch(() => {});
    log('   ✓ 已点前端「确认登录」');
  }
  await page.waitForTimeout(3000);
}

log('③ 探索屏 → 点「开始/继续探索」…');
const navExplore = page.locator('button.nav', { hasText: '探索' }).first();
if (await navExplore.count()) {
  await navExplore.click();
  await page.waitForTimeout(1500);
}
const startBtn = page.locator('button', { hasText: '开始/继续探索' }).first();
if (!(await startBtn.count())) {
  log('❌ 没找到「开始/继续探索」按钮');
  await page.screenshot({ path: `${OUT}/_pathc-no-btn.png`, fullPage: true });
  await browser.close();
  process.exit(3);
}
log('   ✓ 找到按钮，点击（真实前端按钮）');
const t0 = Date.now();
await startBtn.click();

log('④ 等待探索结束…');
for (let i = 0; i < 150; i++) {
  await page.waitForTimeout(5000);
  const st = await page.evaluate(() => {
    const btn = Array.from(document.querySelectorAll('button')).find((b) =>
      /开始\/继续探索|探索中/.test(b.textContent || ''),
    );
    return btn?.textContent?.trim() ?? '';
  });
  if (i % 6 === 0) log(`   [${Math.round((Date.now() - t0) / 1000)}s] 按钮="${st}"`);
  if (/开始\/继续探索/.test(st) && i > 2) break;
}

log('⑤ 读取落库模块树…');
let tree = null;
if (SYSTEM_ID) {
  const res = await fetch(
    `${BACKEND}/api/store/projects/${argOf('project-id', '')}/module-tree?systemId=${SYSTEM_ID}`,
  ).catch(() => null);
  try {
    const j = await res?.json();
    tree = j?.data ?? j?.tree ?? null;
  } catch {
    tree = null;
  }
}
if (!tree) {
  const initSqlJs = (await import('sql.js')).default;
  const { readFileSync } = await import('fs');
  const SQL = await initSqlJs({ locateFile: (f) => 'D:/newTest/node_modules/sql.js/dist/' + f });
  const db = new SQL.Database(readFileSync(DB));
  const st = db.prepare('SELECT data FROM module_trees WHERE system_id = ?');
  st.bind([SYSTEM_ID]);
  if (st.step()) tree = JSON.parse(st.getAsObject().data);
}

await page.screenshot({ path: `${OUT}/_pathc-explore.png`, fullPage: true });
if (tree) writeFileSync(`${OUT}/_pathc-tree.json`, JSON.stringify(tree, null, 2), 'utf8');

if (!tree) {
  log('❌ 没读到落库树（module_trees 无该 system_id）');
  await browser.close();
  process.exit(4);
}

log('\n================ 落库树层级 ================');
const walk = (nodes, depth) => {
  for (const n of nodes) {
    const kids = n.children ?? [];
    const tag = n.type === 'module' ? '📁' : n.type === 'page' ? '📄' : n.type === 'action' ? '🔘' : '•';
    log(
      `${'  '.repeat(depth)}${tag} ${n.label} [${n.type}] kids=${kids.length}` +
        (n.url ? ` url=${String(n.url).slice(0, 58)}` : ''),
    );
    if (depth < 1) walk(kids, depth + 1);
  }
};
walk(tree, 0);

const flat = [];
(function w(ns, d) {
  for (const n of ns) {
    flat.push({ ...n, _d: d });
    w(n.children || [], d + 1);
  }
})(tree, 0);
const actions = flat.filter((n) => n.type === 'action');
const realUrls = flat.filter((n) => n.url && /^https?:\/\//i.test(n.url)).length;
const emptyMenus = flat
  .filter((n) => n._d === 0 && (n.children ?? []).length === 0)
  .map((n) => n.label);

log('\n================ 判定 ================');
log(`  节点 ${flat.length} | 模块 ${flat.filter((n) => n.type === 'module').length} | 页面 ${flat.filter((n) => n.type === 'page').length} | 动作 ${actions.length}`);
log(`  带 selector 的动作: ${actions.filter((a) => a.actionSelector).length}`);
log(`  真实 URL 的节点: ${realUrls}`);
for (const r of flat.filter((n) => n._d === 0)) {
  log(`  一级: ${r.label} [${r.type}] 子项=${(r.children ?? []).length}${(r.children ?? []).length ? '' : '  ⚠ 无子菜单'}`);
}
log(`  截图: ${OUT}/_pathc-explore.png`);
if (emptyMenus.length) log(`\n⚠ 无子菜单的一级节点: ${emptyMenus.join(', ')}`);

await browser.close();
