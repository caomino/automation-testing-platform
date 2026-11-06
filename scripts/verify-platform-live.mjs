/**
 * @file verify-platform-live.mjs
 * @description 平台级真机逐项验收（AGENTS.md HARD RULE #1）：页面 / 按钮 / 数据 / 报错。
 *
 * 用法（需 3001 + 5173 已启动）：
 *   node scripts/verify-platform-live.mjs
 *
 * 结果：D:/test-platform-smoke/live-verify-result.json + live-verify.png
 * 退出码：0 = 全部通过；1 = 有失败项。
 *
 * ⚠ 只读验收：只点导航 / Modal / 导出 CSV，不改任何业务数据、不触发 case 生成。
 * ⚠ 所有屏常驻 DOM（仅 CSS 隐藏）⇒ 定位按钮必须用「可见 + 精确文本」，
 *   否则 getByRole().first() 会命中侧栏或隐藏屏的按钮。
 */
import { createRequire } from 'node:module';
import { writeFileSync } from 'node:fs';
const require = createRequire(import.meta.url);
const { chromium } = require('playwright');

const BASE = process.env.TEST_PLATFORM_URL ?? 'http://127.0.0.1:5173';
const OUT_DIR = process.env.TEST_PLATFORM_SMOKE_DIR ?? 'D:/test-platform-smoke';
const OUT = `${OUT_DIR}/live-verify-result.json`;
const SHOT = `${OUT_DIR}/live-verify.png`;
const CHROME = process.env.CHROME_PATH ?? 'C:/Program Files/Google/Chrome/Application/chrome.exe';

const checks = [];
const consoleErrors = [];
const pageErrors = [];
const failedRequests = [];
const apiResponses = [];

const check = (group, name, ok, detail = '') => {
  checks.push({ group, name, ok: Boolean(ok), detail: String(detail) });
  console.log(`${ok ? '✓' : '✗'} [${group}] ${name}${detail ? ' — ' + detail : ''}`);
};

const browser = await chromium.launch({ headless: process.env.HEADLESS === '1', executablePath: CHROME, args: ['--no-sandbox'] });
const context = await browser.newContext({ viewport: { width: 1600, height: 950 }, acceptDownloads: true });
const page = await context.newPage();
page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(m.text()); });
page.on('pageerror', (e) => pageErrors.push(e.message));
page.on('requestfailed', (r) => failedRequests.push({ url: r.url(), error: r.failure()?.errorText ?? '' }));
page.on('response', (r) => { if (r.url().includes('/api/')) apiResponses.push({ url: r.url(), status: r.status() }); });

try {
  await page.goto(BASE, { waitUntil: 'domcontentloaded', timeout: 30000 });
  await page.waitForTimeout(3000);

  // ── 1. 页面 ──────────────────────────────────────────────
  check('页面', '标题正确', (await page.title()) === '自动化测试平台', await page.title());
  const body0 = await page.locator('body').innerText();
  check('页面', '品牌与工作台渲染', body0.includes('TestMaster') && body0.includes('① 工作台'), `${body0.length} 字符`);
  for (const label of ['工作台', '系统探索', '功能点审核', '测试用例', '执行', '缺陷', '项目管理', '知识库']) {
    check('页面', `侧栏含「${label}」`, body0.includes(label));
  }
  check('页面', '无「后端未连接」提示', !body0.includes('后端未连接'));

  // ── 2. 按钮：导航切屏 ────────────────────────────────────
  for (const s of [
    { nav: '系统探索', keyword: '探索' },
    { nav: '功能点审核', keyword: '功能点' },
    { nav: '测试用例', keyword: '用例列表' },
    { nav: '执行', keyword: '执行' },
    { nav: '缺陷', keyword: '缺陷' },
  ]) {
    const before = await page.locator('body').innerText();
    await page.locator('aside.side button.nav').filter({ hasText: s.nav }).first().click();
    await page.waitForTimeout(400);
    const after = await page.locator('body').innerText();
    check('按钮', `导航「${s.nav}」可点击且画面变化`, before !== after && after.includes(s.keyword), `切换后 ${after.length} 字符`);
  }

  await page.locator('aside.side button.nav').filter({ hasText: '测试用例' }).first().click();
  await page.waitForTimeout(500);
  const caseBody = await page.locator('body').innerText();
  check('页面', '用例屏显示用例列表统计', /用例列表（\d+ 个用例分组/.test(caseBody));

  // ── 3. 按钮：配置 / 选择模块 Modal ───────────────────────
  const visibleBtn = (text) => page.locator('button:visible').filter({ hasText: text }).first();
  const modalCount = () => page.locator('.modal:visible').count();
  const closeModal = async () => {
    const btn = page.locator('.modal:visible button').filter({ hasText: /取消|关闭/ }).first();
    if (await btn.count()) await btn.click();
    else await page.keyboard.press('Escape');
    await page.waitForTimeout(300);
  };

  await visibleBtn('⚙ 配置').click();
  await page.waitForTimeout(400);
  const configModal = await modalCount();
  const modalText = configModal > 0 ? await page.locator('.modal:visible').first().innerText() : '';
  check('按钮', '「配置」Modal 可打开', configModal > 0, `modal=${configModal}`);
  check('按钮', '配置 Modal 含表单字段', /测试|人员|日期|结论|前提|Meta/.test(modalText), modalText.slice(0, 120));
  await closeModal();
  check('按钮', '配置 Modal 可关闭', (await modalCount()) === 0);

  await visibleBtn('选择模块').click();
  await page.waitForTimeout(400);
  const moduleModalCount = await modalCount();
  const moduleText = moduleModalCount > 0 ? await page.locator('.modal:visible').first().innerText() : '';
  check('按钮', '「选择模块」Modal 可打开', moduleModalCount > 0 && /选择生成用例的模块|全选|反选/.test(moduleText), moduleText.slice(0, 120));
  await closeModal();

  // ── 4. 按钮：导出 CSV（只读下载） ────────────────────────
  try {
    const dlPromise = page.waitForEvent('download', { timeout: 5000 });
    await visibleBtn('导出 CSV').click();
    const dl = await dlPromise;
    check('按钮', '「导出 CSV」触发下载', Boolean(dl), dl.suggestedFilename());
  } catch (e) {
    check('按钮', '「导出 CSV」触发下载', false, e?.message ?? 'no download event');
  }

  // ── 5. 数据：API 与页面一致性 ────────────────────────────
  // ── 5. 数据：API 与页面一致性（数据驱动，零系统/项目名硬编码）────
  const snapshot = await page.evaluate(async () => {
    const r = await fetch('/api/store/bootstrap');
    const j = await r.json();
    const projects = j.data?.projects ?? [];
    const systemData = j.data?.systemData ?? {};
    let productive = null;
    // ⭐ 2026-11-06：优先选**既有当前代产物、又有 needs_review 失败明细**的系统 ——
    //   这样「失败明细按原因聚合 / 折叠可展开」这两项也能被真机验到
    //   （只选产物最多的系统可能选中一个零失败的系统 ⇒ 该项无从验证）。
    for (const p of projects) {
      for (const s of p.systems ?? []) {
        const ct = systemData[s.id]?.caseTable;
        if (!Array.isArray(ct) || ct.length === 0) continue;
        // 与前端 toCaseView/isCurrentCaseRow 同口径：只统计当前代可显示行。
        // 历史 legacy 产物（空 caseNo 或 _N1.._N5/_Axx）本就被前端诚实过滤，不作为验收目标。
        const rows = ct.reduce((n, sh) => n + (sh.rows ?? []).filter((r) => {
          const no = String(r?.caseNo ?? '');
          return Boolean(no) && !/_(?:N[1-5]|A\d{2})$/.test(no);
        }).length, 0);
        if (rows === 0) continue;
        const sysData = systemData[s.id] ?? {};
        // 失败明细的可靠信号：featureEvidence 里 needsReview 的条目数
        // （bootstrap 的 systemData[systemId].featureArtifact.featureEvidence，见 context.tsx）
        const ev = sysData.featureArtifact?.featureEvidence ?? {};
        const failCount = Object.values(ev).filter((e) => e?.needsReview).length;
        const hasFailures = failCount > 0;
        // 取当前代产物最多的系统，确保验证的是数据最丰富的一屏；
        // 同等产物量时优先选**有失败明细**的（这样聚合/折叠那两项也能被真机验到）。
        const better = !productive
          || rows > productive.rows
          || (rows === productive.rows && hasFailures && !productive.hasFailures);
        if (better) {
          productive = { name: s.name, sheets: ct.length, rows, hasFailures, failCount };
        }
      }
    }
    const activeId = projects[0]?.activeSystemId;
    const activeCt = activeId ? systemData[activeId]?.caseTable : null;
    const activeSheets = Array.isArray(activeCt) ? activeCt : [];
    const activeValid = activeSheets.flatMap((sh) => (sh.rows ?? []).filter((row) => {
      const no = String(row?.caseNo ?? '');
      return Boolean(no) && !/_(?:N[1-5]|A\d{2})$/.test(no);
    }));
    return {
      status: r.status,
      ok: j.ok,
      projectCount: projects.length,
      firstProjectName: projects[0]?.name ?? null,
      systemKeys: Object.keys(systemData).length,
      activeCaseSheets: Array.isArray(activeCt) ? activeCt.length : -1,
      activeValidRows: activeValid.length,
      activeValidGroups: new Set(activeValid.map((row) => row.caseNo)).size,
      productive,
    };
  });
  check('数据', 'bootstrap API HTTP 200', snapshot.status === 200 && snapshot.ok === true, JSON.stringify({
    projectCount: snapshot.projectCount, systemKeys: snapshot.systemKeys,
  }));
  check('数据', '页面呈现 API 返回的项目名', Boolean(snapshot.firstProjectName) && body0.includes(snapshot.firstProjectName), String(snapshot.firstProjectName));
  const caseStat = caseBody.match(/用例列表（(\d+) 个用例分组\s*·\s*(\d+) 个步骤）/);
  const groups = Number(caseStat?.[1] ?? -1);
  const steps = Number(caseStat?.[2] ?? -1);
  check('数据', '当前系统用例分组/步骤数与库（当前代）一致',
    groups === snapshot.activeValidGroups && steps === snapshot.activeValidRows,
    `库 组=${snapshot.activeValidGroups} 步=${snapshot.activeValidRows} / 页面 组=${groups} 步=${steps}`);

  // ⭐ 必须切换到「真正有产物」的系统验证数据，不能只在空项目上验 UI
  //   （2026-11-06 用户指正：截图里连数据都没有不算验收）。
  check('数据', '存在已生成用例的系统', Boolean(snapshot.productive), JSON.stringify(snapshot.productive));
  if (snapshot.productive) {
    // 「切换系统」入口只在工作台屏渲染，先切回去。
    await page.locator('aside.side button.nav').filter({ hasText: '工作台' }).first().click();
    await page.waitForTimeout(400);
    await page.getByRole('button', { name: /切换系统/ }).first().click();
    await page.waitForTimeout(350);
    const escaped = String(snapshot.productive.name).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const entry = page.getByText(new RegExp('^🖥️\\s*' + escaped + '$')).first();
    check('按钮', '切换系统下拉含该目标系统', (await entry.count()) > 0, String(snapshot.productive.name));
    if (await entry.count()) {
      await entry.click();
      await page.waitForTimeout(1300);
      await page.locator('aside.side button.nav').filter({ hasText: '测试用例' }).first().click();
      await page.waitForTimeout(1000);
      const b = await page.locator('body').innerText();
      const st = b.match(/用例列表（(\d+) 个用例分组\s*·\s*(\d+) 个步骤）/);
      check('数据', '有产物系统：屏④ 步骤数与库一致', Number(st?.[2] ?? -1) === snapshot.productive.rows,
        `库 ${snapshot.productive.rows} / 页面 ${st?.[2]}`);
      check('页面', '有产物系统：渲染出用例表格行', (await page.locator('table tr').count()) > 50,
        `${await page.locator('table tr').count()} 行`);
      // 刷新恢复（用户上次选中的系统不得丢失）
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.waitForTimeout(2600);
      const crumbs = (await page.locator('.crumbs').first().innerText()).replace(/\n/g, ' | ');
      check('数据', '刷新后仍停留在选中的系统', crumbs.includes(String(snapshot.productive.name)), crumbs);
      await page.locator('aside.side button.nav').filter({ hasText: '测试用例' }).first().click();
      await page.waitForTimeout(900);
      const st2 = (await page.locator('body').innerText()).match(/用例列表（(\d+) 个用例分组\s*·\s*(\d+) 个步骤）/);
      check('数据', '刷新后用例数据不丢', Number(st2?.[2] ?? -1) === snapshot.productive.rows, st2?.[0] ?? '未找到统计');

      // ── 2026-11-06 金标准对齐：失败明细折叠聚合 + 软件截图占位行 + 连贯句式 ──
      const caseText = await page.locator('body').innerText();
      // ① 失败明细：默认折叠（首屏只出现聚合摘要，不逐条平铺）
      const aggSummary = caseText.match(/(\d+) 个功能点未生成用例，归为 (\d+) 类原因/);
      check('页面', '失败明细按原因聚合（首屏只显示摘要）',
        // 该系统若确实没有失败明细，则不要求出现摘要（避免对零失败系统误判）
        snapshot.productive.hasFailures ? Boolean(aggSummary) : true,
        aggSummary ? `${aggSummary[1]} 条 / ${aggSummary[2]} 类` : (snapshot.productive.hasFailures ? '未找到聚合摘要' : '该系统无失败明细（跳过）'));
      // ② 折叠面板可展开
      if (aggSummary) {
        const toggle = page.locator('button:visible').filter({ hasText: '个功能点未生成用例' }).first();
        const before = (await page.locator('body').innerText()).length;
        await toggle.click();
        await page.waitForTimeout(500);
        const after = (await page.locator('body').innerText()).length;
        check('按钮', '失败明细折叠面板可展开', after > before, `${before} → ${after} 字符`);
        await toggle.click();
        await page.waitForTimeout(300);
      }
      // ③ 「软件截图 / [请在此处粘贴截图]」占位行存在（金标准每块末尾都有）
      check('页面', '用例表末尾有「软件截图」占位行',
        caseText.includes('软件截图') && caseText.includes('[请在此处粘贴截图]'),
        caseText.includes('软件截图') ? '已渲染' : '缺失');
      // ④ operation 为连贯动作句（无机械 1./2. 前缀）
      const firstOperation = await page.locator('table tbody tr td:nth-child(4)').first().innerText().catch(() => '');
      check('页面', '操作说明为连贯动作句（无机械 1./2. 编号）',
        Boolean(firstOperation) && !/^1\.\s/.test(firstOperation.trim()),
        firstOperation.slice(0, 60) || '未取到');
    }
  }

  await page.screenshot({ path: SHOT, fullPage: false });
  check('页面', '截图已生成', true, SHOT);

  // ── 6. 报错 ──────────────────────────────────────────────
  check('报错', '浏览器 console 无 error', consoleErrors.length === 0, consoleErrors.slice(0, 3).join(' | '));
  check('报错', '无未捕获 pageerror', pageErrors.length === 0, pageErrors.slice(0, 3).join(' | '));
  check('报错', '无失败请求', failedRequests.length === 0, failedRequests.slice(0, 3).map((f) => `${f.url} ${f.error}`).join(' | '));
  const badApi = apiResponses.filter((r) => r.status >= 400);
  check('报错', 'API 无 4xx/5xx', badApi.length === 0, `${apiResponses.length} 个 API 响应 / 异常 ${badApi.length}`);
} catch (e) {
  check('页面', '验收脚本执行完成', false, e?.stack ?? e?.message ?? String(e));
} finally {
  const failed = checks.filter((c) => !c.ok);
  const result = {
    at: new Date().toISOString(),
    base: BASE,
    total: checks.length,
    passed: checks.length - failed.length,
    failed: failed.length,
    checks,
    consoleErrors,
    pageErrors,
    failedRequests,
    apiResponseCount: apiResponses.length,
  };
  writeFileSync(OUT, JSON.stringify(result, null, 2), 'utf8');
  console.log(`\n=== ${result.passed}/${result.total} 通过，失败 ${result.failed} ===`);
  console.log('结果文件:', OUT);
  await browser.close();
  process.exit(failed.length === 0 ? 0 : 1);
}
