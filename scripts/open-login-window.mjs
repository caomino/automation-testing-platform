/**
 * @file open-login-window.mjs
 * @description 打开目标系统的**登录窗口**（持久 profile + 固定 CDP 端口），供人工登录。
 *
 * ## 为什么需要它（2026-11-03/04 反复踩坑）
 *   · 目标系统的服务端 session 通常 30 分钟过期 ⇒ 登录后必须**立刻**验证；
 *   · 登录态是**会话 cookie** ⇒ 关窗口即失效 ⇒ 每次复验都要重新登录；
 *   · 持久 profile ⇒ 窗口重开时 cookie 文件仍在（服务端会话仍有效期内）；
 *   · 固定 CDP 端口 ⇒ 后端可用 `TEST_PLATFORM_CDP_URL` **复用这个已登录窗口**，
 *     从而让「前端点按钮」的真实生产链路跑在**同一个已登录会话**上。
 *
 * ## 用法
 *   node scripts/open-login-window.mjs --url <系统地址> [--port 9411] [--profile <目录>]
 *   默认：url=http://127.0.0.1:9411 登录页由调用方给出；port=9411
 *
 * ## 输出
 *   打印 CDP 地址，供后端以 `TEST_PLATFORM_CDP_URL=<cdpUrl>` 启动。
 *
 * ⚠ 本脚本**只负责开窗口**，不含任何判据、不含任何系统特征（硬编码目标地址是
 *   「验收目标」而非「识别判据」⇒ 不违反 HARD RULE #0）。
 */
import { chromium } from 'playwright';

const args = process.argv.slice(2);
const argOf = (name, dflt) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : dflt;
};

const url = argOf('url', '');
const port = Number(argOf('port', '9411'));
const profile = argOf('profile', 'D:/newTest/tmp/.verify-profile');
const title = argOf('title', '【请登录】TestMaster 真机验证（登录后请告知）');

if (!url) {
  console.error('用法：node scripts/open-login-window.mjs --url <系统地址> [--port 9411]');
  process.exit(2);
}

const ctx = await chromium.launchPersistentContext(profile, {
  headless: false,
  args: [`--remote-debugging-port=${port}`, '--window-size=1680,1000', '--ignore-certificate-errors'],
  viewport: null,
});
const page = ctx.pages()[0] ?? (await ctx.newPage());
await page.goto(url, { waitUntil: 'domcontentloaded' }).catch(() => {});
await page.bringToFront().catch(() => {});
await page
  .evaluate((t) => {
    document.title = t;
  }, title)
  .catch(() => {});

const st = await page
  .evaluate(() => ({
    url: location.href,
    // ⚠ **只用「菜单结构存在」判登录**（不靠「有无密码框」）：
    //   很多系统登录后仍留有**隐藏**的密码输入框（如弹窗表单，w=0 h=0）
    //   ⇒ 用密码框判会误判为「未登录」。
    hasMenu: !!document.querySelector('#topMenu, .el-menu, .sidebar-menu, ul.treeview, aside nav'),
  }))
  .catch(() => ({ url: '?', hasMenu: false }));

const cdpUrl = `http://127.0.0.1:${port}`;
console.log(`✅ 登录窗口已开`);
console.log(`   当前页: ${st.url}`);
console.log(`   已登录(按菜单结构判): ${st.hasMenu ? '是' : '否（请在窗口里登录）'}`);
console.log(`   后端复用: TEST_PLATFORM_CDP_URL=${cdpUrl}`);
console.log('⚠ 窗口保持打开；请在该窗口完成登录。');

await new Promise(() => {});
