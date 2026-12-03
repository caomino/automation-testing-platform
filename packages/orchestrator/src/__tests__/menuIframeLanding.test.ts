/**
 * @file menuIframeLanding.test.ts
 * @description 真实浏览器回归（2026-11-15 G-1 = 37.6% 根因专项）：
 *   后台 iframe 形态下，侧栏 `<li><a>角色管理</a></li>` 的 li 与 a **文本完全等长**。
 *   旧 `clickAcrossDocuments` 的「最深候选」判据 `st.length >= tc.length` 会把等长后代
 *   排除 ⇒ 文档序在前的 li 容器被当成叶子点击 ⇒ 菜单 handler 不触发，却伪装成点击成功
 *   ⇒ 之后采到的全是首页 iframe 内容（真机日志 baseElements=90 / #version）。
 *
 *   本夹具用真实 PlaywrightEngine + 真实 iframe 复刻该形态，断言：
 *     ① 菜单点击后采到**功能页 iframe 内**的真实字段（证明落地成功）；
 *     ② 全程 navigate 只到系统入口，绝不按地址跳功能页（守住用户「只点不跳」裁定）。
 *
 *   ⛔ 零系统指纹：夹具只用 li/a/iframe 标准 DOM 与中文占位文本，不含任何系统名 / 框架类名判据。
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Server } from 'node:http';
import http from 'node:http';
import { createEngine } from '@test-platform/engine-mcp';
import type { McpEngine } from '@test-platform/contracts';
import { DEFAULT_FEATURE_COLUMNS } from '@test-platform/contracts';
import { exploreFeatureEvidenceMap } from '../featureEvidenceExplorer.js';

const PORT = 8801;
const BASE_URL = `http://127.0.0.1:${PORT}/index`;
const FEATURE_URL = `http://127.0.0.1:${PORT}/system/role`;

const INDEX_HTML = `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8"><title>夹具</title>
<style>body{margin:0}#sidebar{width:220px;position:fixed;inset:0 auto 0 0;background:#263445;color:#fff}
#sidebar a{display:block;padding:10px;color:#fff;cursor:pointer}#sub{display:none}#sub.open{display:block}
#content{margin-left:230px}iframe{width:100%;height:90vh;border:0}</style></head><body>
<div id="sidebar">
  <a id="m-sys" onclick="toggleSys();return false">系统管理</a>
  <ul id="sub">
    <li><a id="a-role" href="javascript:;" onclick="openRole();return false">角色管理</a></li>
  </ul>
</div>
<div id="content"><iframe id="content-frame" src="/home"></iframe></div>
<script>
  function toggleSys(){ var s=document.getElementById('sub'); s.className = s.className ? '' : 'open'; }
  function openRole(){ document.getElementById('content-frame').src='/system/role'; }
</script></body></html>`;

// 首页 iframe：只有首页文本，没有任何表单字段（若菜单点击失效，采到的就是它）
const HOME_HTML = `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8"></head>
<body><div id="version">v1.0</div><p>首页公告消息</p></body></html>`;

// 功能页 iframe：真实可见字段与按钮（落地成功才会采到）
const ROLE_HTML = `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8"></head><body>
<div class="form-row"><label for="role-name">角色名称</label><input id="role-name" type="text" placeholder="请输入角色名称"></div>
<button id="btn-query">查询</button><button id="btn-add">新增</button><button id="btn-export">导出</button>
<table id="role-table"><thead><tr><th>编号</th><th>名称</th></tr></thead><tbody><tr><td>1</td><td>管理员</td></tr></tbody></table>
</body></html>`;

let server: Server | undefined;
let engine: McpEngine | undefined;

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const pathname = new URL(req.url ?? '/', 'http://localhost').pathname;
    const body = pathname === '/system/role' ? ROLE_HTML : pathname === '/home' ? HOME_HTML : INDEX_HTML;
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(body);
  });
  await new Promise<void>((resolve) => server!.listen(PORT, '127.0.0.1', resolve));
  engine = createEngine({ headless: true, readOnlyClickPolicy: 'allow_all', timeoutMs: 15000 } as any);
  await engine.launch();
}, 60_000);

afterAll(async () => {
  try { await engine?.close(); } catch { /* ignore */ }
  await new Promise<void>((resolve) => server?.close(() => resolve()));
});

describe('真实浏览器：iframe 形态下等长重复菜单项必须落到功能页', () => {
  it('li 与 a 文本等长时点击最内层叶子，采到 iframe 内字段，且全程不按地址跳功能页', async () => {
    if (!engine) throw new Error('engine 未启动');
    const row = [
      '1', '功能性测试', 'R1', '夹具系统', '系统管理', '角色管理', '角色管理', '角色列表', 'f_role',
    ];
    void DEFAULT_FEATURE_COLUMNS;
    const { evidence, elements } = await exploreFeatureEvidenceMap(engine, {
      featurePaths: { f_role: FEATURE_URL } as Record<string, string>,
      featureTable: [[row]] as any,
      featureProfiles: [{
        featureId: 'f_role', actionKind: 'list', sourceLabel: '角色管理',
        sourceSelector: 'menu:系统管理>角色管理',
      }] as any,
      selectedModuleIds: [],
      scope: 'all',
      baseUrl: BASE_URL,
      featureIds: new Set(['f_role']),
      systemId: 'fixture-iframe',
      featureRevision: 'rev-iframe',
      crossPathNavigation: 'entry_only',
    });

    const ev = evidence.f_role;
    expect(ev).toBeDefined();

    // ① 落地证据：字段来自功能页 iframe，而不是首页 iframe
    const names = ev.fields.map((f) => f.name).filter(Boolean) as string[];
    expect(names.some((n) => n.includes('角色名称'))).toBe(true);
    // 原始元素也应来自功能页 iframe（首页 iframe 里只有「首页公告消息」）
    expect(elements.some((e) => (e.text ?? '').includes('新增'))).toBe(true);
    expect(elements.some((e) => (e.text ?? '').includes('首页公告消息'))).toBe(false);

    // ② 只点不跳：任何 navigate 都不得指向功能页地址
    const navCalls = (await (engine as any).getNavigationPath()) as string[];
    expect(navCalls.some((u) => u.includes('/system/role'))).toBe(false);
  }, 180_000);
});
