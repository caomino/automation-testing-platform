/**
 * @file restart.mjs
 * @description 前端整体构建 + 服务重启协调器
 *   生产构建模式：先重建所有库包(dist) → 再编译前端静态文件 → 停止旧服务 → 启动新服务
 *   重建库包是为了让前端始终基于最新 src 打包，避免陈旧 dist 被带入前端产物。
 *
 *   使用方式:
 *     node scripts/restart.mjs build        # 重建库包 + 编译前端
 *     node scripts/restart.mjs restart      # 重建库包 + 编译前端 + 重启（完整流程）
 *     node scripts/restart.mjs stop         # 停止所有服务
 *     node scripts/restart.mjs status       # 查看服务状态
 *
 *   端口: 前端 5173 (静态文件) | 后端 3001 (API)
 */

import { spawn, execSync } from 'node:child_process';
import { readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync, createReadStream, appendFileSync, openSync, closeSync } from 'node:fs';
import { join, resolve, dirname, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createFrontendServer } from './frontend-server.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..');

const CONFIG = {
  frontendDist: join(ROOT, 'packages', 'app', 'dist'),
  backendPort: 3001,
  frontendPort: 5173,
  pidFile: join(ROOT, '.service-pids.json'),
  logFile: join(ROOT, '.service.log'),
  /**
   * 后端独立日志文件（append）。
   * ⚠ 不可改成管道/继承父进程 stdout —— 详见 `startBackendServer()` 里的事故说明。
   */
  backendLogFile: join(ROOT, 'logs', 'backend-3001.log'),
};

function log(msg, level = 'info') {
  const timestamp = new Date().toISOString().replace('T', ' ').slice(0, 19);
  const line = `[${timestamp}] [${level.toUpperCase()}] ${msg}`;
  console.log(line);
  try {
    mkdirSync(dirname(CONFIG.logFile), { recursive: true });
    appendFileSync(CONFIG.logFile, line + '\n');
  } catch {}
}

function getPidByPort(port) {
  try {
    const output = execSync(
      `netstat -ano | findstr "LISTENING" | findstr ":${port} "`,
      { encoding: 'utf-8', timeout: 5000 },
    );
    const match = output.trim().split(/\s+/).pop();
    const pid = parseInt(match, 10);
    return isNaN(pid) ? null : pid;
  } catch {
    return null;
  }
}

function killPid(pid) {
  try {
    execSync(`taskkill /F /PID ${pid}`, { encoding: 'utf-8', timeout: 5000 });
    log(`Killed PID ${pid}`, 'warn');
    return true;
  } catch {
    log(`Failed to kill PID ${pid}`, 'error');
    return false;
  }
}

function sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}

async function waitForPortFree(port, timeoutMs = 10000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const pid = getPidByPort(port);
    if (!pid) return true;
    await sleep(200);
  }
  log(`Timeout waiting for port ${port} to be free`, 'error');
  return false;
}

async function waitForPortListen(port, timeoutMs = 15000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const pid = getPidByPort(port);
    if (pid) return true;
    await sleep(200);
  }
  log(`Timeout waiting for port ${port} to listen`, 'error');
  return false;
}

function loadPids() {
  if (!existsSync(CONFIG.pidFile)) return {};
  try {
    return JSON.parse(readFileSync(CONFIG.pidFile, 'utf-8'));
  } catch {
    return {};
  }
}

function savePids(pids) {
  writeFileSync(CONFIG.pidFile, JSON.stringify(pids, null, 2));
}

function stopAllServices() {
  const pids = loadPids();

  for (const [name, pid] of Object.entries(pids)) {
    if (pid) {
      try {
        execSync(`taskkill /F /PID ${pid}`, { encoding: 'utf-8', timeout: 5000 });
        log(`Stopped ${name} (PID ${pid})`, 'warn');
      } catch {}
    }
  }

  const backendPid = getPidByPort(CONFIG.backendPort);
  if (backendPid) {
    try {
      execSync(`taskkill /F /PID ${backendPid}`, { encoding: 'utf-8', timeout: 5000 });
      log(`Stopped backend (PID ${backendPid})`, 'warn');
    } catch {}
  }

  const frontendPid = getPidByPort(CONFIG.frontendPort);
  if (frontendPid) {
    try {
      execSync(`taskkill /F /PID ${frontendPid}`, { encoding: 'utf-8', timeout: 5000 });
      log(`Stopped frontend (PID ${frontendPid})`, 'warn');
    } catch {}
  }

  savePids({});
  log('All services stopped', 'info');
}

let servicesRunning = false;
let cleanupHandler = null;

function setupCleanup(frontendServer) {
  if (cleanupHandler) {
    process.removeListener('SIGINT', cleanupHandler);
    process.removeListener('SIGTERM', cleanupHandler);
  }

  cleanupHandler = () => {
    if (servicesRunning) {
      servicesRunning = false;
      log('Shutting down...', 'info');
      stopAllServices();
      if (frontendServer) frontendServer.close();
      process.exit(0);
    }
  };

  process.on('SIGINT', cleanupHandler);
  process.on('SIGTERM', cleanupHandler);
  process.on('exit', () => {
    stopAllServices();
    if (frontendServer) frontendServer.close();
  });
}

function checkFrontendBuild() {
  if (!existsSync(CONFIG.frontendDist)) return false;
  try {
    const files = readdirSync(CONFIG.frontendDist);
    return files.length > 0;
  } catch {
    return false;
  }
}

/**
 * 构建库包（contracts / engine-mcp / infra-* / stage-*）。
 *
 * ⛔ 2026-11-06 真机取证修正：**必须逐包构建 dist**。
 *   根 `pnpm build` = `vite build && node scripts/build-server.mjs`
 *   —— 它只产出**根 dist/server.cjs**（workspace 包经 tsconfig paths 从 **src** 内联进 bundle）
 *   与前端产物，**完全不重建各库包自己的 dist/**。
 *   而 3001 后端跑的是 `packages/orchestrator/server.ts`（tsx 源码），
 *   它 import `@test-platform/stage-case` ⇒ 走 node_modules 符号链接 ⇒ `main: ./dist/index.js`
 *   ⇒ **加载的是库包的 dist，不是 src**。
 *   ⇒ 旧实现下，改 `stage-case/src/**` 后 restart 完**新代码不生效**（真机实测：
 *   operation 文案仍是旧的两段格式、截图占位行 0/19）。
 *   正解：先 `pnpm -r --filter '!@test-platform/app' build` 逐包构建 dist，再构建前端。
 */
function buildLibraries() {
  log('Building library packages (contracts/engine/infra/stages)...', 'info');
  try {
    execSync('npx pnpm -r --filter "!@test-platform/app" build', {
      cwd: ROOT,
      encoding: 'utf-8',
      stdio: 'inherit',
      timeout: 600000,
    });
    log('Library packages built successfully', 'info');
    return true;
  } catch (err) {
    log(`Library build failed: ${err.message}`, 'error');
    return false;
  }
}

function buildFrontend() {
  log('Building frontend app...', 'info');
  try {
    execSync('npx pnpm --filter @test-platform/app build', {
      cwd: ROOT,
      encoding: 'utf-8',
      stdio: 'inherit',
      timeout: 120000,
    });
    if (checkFrontendBuild()) {
      log('Frontend build completed successfully', 'info');
      return true;
    }
    log('Frontend build output not found', 'error');
    return false;
  } catch (err) {
    log(`Frontend build failed: ${err.message}`, 'error');
    return false;
  }
}

async function buildAll() {
  log('=== Build All (libraries + frontend) ===', 'info');
  if (!buildLibraries()) {
    log('Library build failed, aborting', 'error');
    return false;
  }
  if (!buildFrontend()) {
    log('Frontend build failed, aborting', 'error');
    return false;
  }
  log('Full build completed', 'info');
  return true;
}

function startBackendServer() {
  log('Starting backend API server...', 'info');

  // ⚠⚠⚠ **后端 stdout/stderr 必须写独立日志文件，绝不能 `stdio: 'inherit'`**（2026-11-04 实测事故）
  //   事故现象：后端「假死」—— 端口 3001 仍在 LISTEN，但 `/health` 也**无响应**（HTTP 000 超时），
  //   ⇒ 前端拿不到任何数据 ⇒ 表现为「项目管理的数据全丢了」（实际库里有 14 个项目，一条没少）。
  //   根因链（本机取证闭环）：
  //     ① 本脚本以 `stdio: 'inherit'` 启动后端 ⇒ 后端 stdout 继承**本进程的 stdout**；
  //     ② 本进程若由「`… | tee file`」方式启动 ⇒ 它的 stdout 是 **Windows 匿名管道**；
  //     ③ 管道读端（tee）一旦退出/被杀，管道缓冲（默认 64KB）写满后，
  //        Node 在 Windows 上**同步写管道** ⇒ **主线程被阻塞、事件循环停摆**
  //        （连 2 分钟一次的 `setInterval` 日志都停了 ⇒ 不是某个请求挂住，是整个循环死了）；
  //     ④ 实测后端写入管道 45027 字节后日志停在 18:54:59不再增长，与上述机制吻合。
  //   修法：后端 stdout/stderr → **独立日志文件**（append 模式，文件写不会因无读者而阻塞）。
  //   ⚠ 同时保留 `stdio: 'inherit'` 之外的 stdin 忽略，避免后端读取父进程 stdin 而挂住。
  mkdirSync(dirname(CONFIG.backendLogFile), { recursive: true });
  const out = openSync(CONFIG.backendLogFile, 'a');

  const child = spawn('npx', ['pnpm', '--filter', '@test-platform/orchestrator', 'run', 'server'], {
    cwd: ROOT,
    stdio: ['ignore', out, out],
    shell: true,
    detached: false,
  });
  closeSync(out);

  log(`Backend started with PID ${child.pid} (logs: ${CONFIG.backendLogFile})`, 'info');
  return child;
}

async function cmdBuild() {
  const ok = await buildAll();
  if (ok) {
    log('Build completed', 'info');
  } else {
    log('Build failed', 'error');
    process.exit(1);
  }
}

async function cmdRestart() {
  log('=== Restart All Services ===', 'info');

  stopAllServices();

  await waitForPortFree(CONFIG.backendPort);
  await waitForPortFree(CONFIG.frontendPort);

  if (!await buildAll()) {
    log('Build failed, aborting restart', 'error');
    process.exit(1);
  }

  const backendChild = startBackendServer();

  await waitForPortListen(CONFIG.backendPort);

  let frontendServer = null;
  if (!existsSync(CONFIG.frontendDist)) {
    log('Frontend dist not found. Run build first.', 'error');
  } else {
    frontendServer = createFrontendServer({
      distDir: CONFIG.frontendDist,
      backendHost: '127.0.0.1',
      backendPort: CONFIG.backendPort,
    });
    frontendServer.listen(CONFIG.frontendPort, () => {
      log(`Frontend static server running on http://localhost:${CONFIG.frontendPort}`, 'info');
    });
  }

  savePids({
    backend: backendChild.pid,
    frontend: frontendServer ? process.pid : null,
  });

  servicesRunning = true;
  setupCleanup(frontendServer);

  log('', 'info');
  log('========================================', 'info');
  log('  Services restarted!', 'info');
  log(`  Frontend:  http://localhost:${CONFIG.frontendPort}/`, 'info');
  log(`  Backend:   http://localhost:${CONFIG.backendPort}/`, 'info');
  log(`  API Docs:  http://localhost:${CONFIG.backendPort}/health`, 'info');
  log('========================================', 'info');
  log('', 'info');
  log('Press Ctrl+C to stop all services', 'info');

  await new Promise(() => {});
}

async function cmdStop() {
  log('=== Stop All Services ===', 'info');
  stopAllServices();
}

/**
 * 只重启**前端静态服务**：不重新构建、不碰后端。
 *
 * 用途：改了 `packages/app/src/**` 或 `scripts/frontend-server.mjs` 后刷新前端。
 * 相比 `restart`：省掉根构建 + 库构建（数分钟），且**不会打断后端会话**（3001 保持运行）。
 * 前提：`packages/app/dist` 已是最新（先跑 `npx pnpm --filter @test-platform/app build`）。
 *
 * ⚠ 与 `restart` 一样，本进程**常驻托管**前端服务（`await new Promise(() => {})` 不退出），
 *   请以后台常驻方式启动（终端长期运行 / 工具的后台任务）。
 */
async function cmdFrontend() {
  log('=== Restart Frontend Only ===', 'info');

  const frontendPid = getPidByPort(CONFIG.frontendPort);
  if (frontendPid) {
    try {
      execSync(`taskkill /F /PID ${frontendPid}`, { encoding: 'utf-8', timeout: 5000 });
      log(`Stopped previous frontend (PID ${frontendPid})`, 'warn');
    } catch {}
  }
  await waitForPortFree(CONFIG.frontendPort);

  if (!existsSync(CONFIG.frontendDist)) {
    log(`Frontend dist not found at ${CONFIG.frontendDist}.`, 'error');
    log("Run 'npx pnpm --filter @test-platform/app build' first.", 'info');
    process.exit(1);
  }

  const frontendServer = createFrontendServer({
    distDir: CONFIG.frontendDist,
    backendHost: '127.0.0.1',
    backendPort: CONFIG.backendPort,
  });
  frontendServer.on('error', (err) => {
    log(`Frontend listen failed: ${err.message}`, 'error');
    process.exit(1);
  });
  frontendServer.listen(CONFIG.frontendPort, () => {
    log(`Frontend running on http://localhost:${CONFIG.frontendPort}  (proxy /api -> 127.0.0.1:${CONFIG.backendPort})`, 'info');
    log('Backend was NOT touched. Press Ctrl+C to stop.', 'info');
  });

  servicesRunning = true;
  // ⚠ **不能复用 `setupCleanup`**：它的信号处理会调用 `stopAllServices()`，
  //   那会把**后端一并杀掉**（实测踩过：本子命令退出时误杀了 3001 backend）。
  //   这里只关自己的前端 server，绝不触碰后端。
  const shutdown = () => {
    try {
      frontendServer.close();
    } catch {}
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  await new Promise(() => {});
}

async function cmdStatus() {
  log('=== Service Status ===', 'info');
  const backendPid = getPidByPort(CONFIG.backendPort);
  const frontendPid = getPidByPort(CONFIG.frontendPort);
  const pids = loadPids();

  log(`Backend (port ${CONFIG.backendPort}): ${backendPid ? `RUNNING (PID ${backendPid})` : 'STOPPED'}`, 'info');
  log(`Frontend (port ${CONFIG.frontendPort}): ${frontendPid ? `RUNNING (PID ${frontendPid})` : 'STOPPED'}`, 'info');
  log(`Saved PIDs: ${JSON.stringify(pids)}`, 'info');

  if (checkFrontendBuild()) {
    log(`Frontend build: EXISTS at ${CONFIG.frontendDist}`, 'info');
  } else {
    log(`Frontend build: NOT FOUND (run 'node scripts/restart.mjs build')`, 'warn');
  }
}

async function main() {
  const action = process.argv[2] || 'restart';

  switch (action) {
    case 'build':
      await cmdBuild();
      break;
    case 'restart':
      await cmdRestart();
      break;
    case 'stop':
      await cmdStop();
      break;
    case 'frontend':
      await cmdFrontend();
      break;
    case 'status':
      await cmdStatus();
      break;
    default:
      log(`Unknown action: ${action}`, 'error');
      log('Usage: node scripts/restart.mjs [build|restart|frontend|stop|status]', 'info');
      process.exit(1);
  }
}

main().catch(err => {
  log(`Fatal error: ${err.message}`, 'error');
  process.exit(1);
});