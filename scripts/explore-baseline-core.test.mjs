/**
 * @file explore-baseline-core.test.mjs
 * @description 首次探索基线泛化的离线回归锁（无 CDP、无登录态、不写仓库文件）。
 *
 * 钉死 2026-11-05 用户裁定「适配所有系统，不是两个固定系统」：
 *   - 未知形态不再被拒绝；
 *   - 回归判定与「该形态自身」基线比较，不跨形态套绝对数值；
 *   - 中文清单不得施加给未配置该清单的形态；
 *   - 登录态判定不依赖任何 class / ID / 文案；
 *   - 基线快照 JSON 必须真正被读取（旧脚本定义了 BASELINE_FILE 却全文无 readFileSync）。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  deriveHost,
  assessLoginState,
  loadTargets,
  resolveTarget,
  evaluateAgainstBaseline,
} from './explore-baseline-core.mjs';

const REPO_SNAPSHOT = fileURLToPath(new URL('../docs/首次探索模块-基线快照.json', import.meta.url));

let dir;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'explore-baseline-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function writeJson(name, value) {
  const file = join(dir, name);
  writeFileSync(file, JSON.stringify(value, null, 2), 'utf8');
  return file;
}

const snapshot = () => ({
  _comment: '测试夹具，不指向任何真实系统',
  targets: {
    formA: {
      label: '形态A（顶栏 + 侧栏）',
      url: 'https://form-a.invalid/index',
      minNodes: 60,
      minActions: 25,
      maxParts: 0,
      mustKeepMenus: ['工作台'],
      partKeywords: ['全屏'],
      _actual: { nodes: 60, modules: 5, pages: 30, actions: 25, parts: 0 },
    },
  },
});

const actualOf = (over = {}) => ({
  nodes: 60,
  modules: 5,
  pages: 30,
  actions: 25,
  parts: 0,
  partLabels: [],
  labels: ['工作台', '下级页'],
  missingMenus: [],
  emptyMenus: [],
  realUrls: 30,
  urlTotal: 30,
  ...over,
});

const recorded = (over = {}) => ({
  key: 'formA',
  label: '形态A',
  url: 'https://form-a.invalid/index',
  host: 'form-a.invalid',
  baseline: { nodes: 60, actions: 25, parts: 0 },
  mustKeepMenus: [],
  partKeywords: [],
  ...over,
});

describe('deriveHost', () => {
  it('从任意入口 URL 派生 host，非法/空 URL 不抛异常', () => {
    expect(deriveHost('https://some-system.invalid:8443/app#/home')).toBe('some-system.invalid:8443');
    expect(deriveHost('not-a-url')).toBe('');
    expect(deriveHost('')).toBe('');
  });
});

describe('assessLoginState（通用 DOM 结构，零 class / 文案）', () => {
  it('无密码框且存在 ≥2 个可点击项 ⇒ 已登录', () => {
    expect(assessLoginState({ passwordInputs: 0, clickableCount: 7 }).loggedIn).toBe(true);
  });
  it('出现密码输入框 ⇒ 判为登录页', () => {
    const r = assessLoginState({ passwordInputs: 1, clickableCount: 30 });
    expect(r.loggedIn).toBe(false);
    expect(r.onLoginPage).toBe(true);
  });
  it('可点击项过少 ⇒ 未进入应用（避免空白页假绿）', () => {
    expect(assessLoginState({ passwordInputs: 0, clickableCount: 1 }).loggedIn).toBe(false);
  });
  it('探测失败（-1）⇒ 明确不可判定，不误报已登录', () => {
    const r = assessLoginState({ passwordInputs: -1, clickableCount: -1 });
    expect(r.detectable).toBe(false);
    expect(r.loggedIn).toBe(false);
  });
});

describe('loadTargets', () => {
  it('真正读取基线快照 JSON（旧脚本只定义了路径却从未 read）', () => {
    const { targets, sources, warnings } = loadTargets({ baselineFile: REPO_SNAPSHOT });
    expect(warnings).toEqual([]);
    expect(sources).toContain(REPO_SNAPSHOT);
    expect(Object.keys(targets).length).toBeGreaterThan(0);
    for (const t of Object.values(targets)) {
      expect(t.host).not.toBe('');
      expect(t.baseline.nodes).not.toBeNull();
    }
  });

  it('显式阈值优先，缺失时回落到 _actual，中文清单缺省为空数组', () => {
    const file = writeJson('snap.json', {
      targets: {
        minimal: { url: 'https://minimal.invalid/', _actual: { nodes: 10, actions: 2, parts: 0 } },
      },
    });
    const { targets } = loadTargets({ baselineFile: file });
    expect(targets.minimal.baseline).toEqual({ nodes: 10, actions: 2, parts: 0 });
    expect(targets.minimal.mustKeepMenus).toEqual([]);
    expect(targets.minimal.partKeywords).toEqual([]);
  });

  it('外部 --config 按 key 覆盖快照，并支持裸对象与 {targets} 两种形状', () => {
    const snap = writeJson('snap.json', snapshot());
    const plain = writeJson('plain.json', { formB: { url: 'https://form-b.invalid/' } });
    const wrapped = writeJson('wrapped.json', {
      targets: { formA: { url: 'https://form-a-override.invalid/', minNodes: 3 } },
    });

    const merged = loadTargets({ baselineFile: snap, configFile: plain });
    expect(Object.keys(merged.targets).sort()).toEqual(['formA', 'formB']);

    const overridden = loadTargets({ baselineFile: snap, configFile: wrapped });
    expect(overridden.targets.formA.url).toBe('https://form-a-override.invalid/');
    expect(overridden.targets.formA.baseline.nodes).toBe(3);
  });

  it('文件缺失/损坏时降级为 warning，不抛异常、不阻断验收', () => {
    const missing = loadTargets({ baselineFile: join(dir, 'nope.json') });
    expect(missing.warnings).toHaveLength(1);
    expect(missing.targets).toEqual({});

    const broken = join(dir, 'broken.json');
    writeFileSync(broken, '{ not json', 'utf8');
    expect(loadTargets({ baselineFile: broken }).warnings[0]).toContain('读取失败');
  });
});

describe('resolveTarget（未知形态不再 exit(2)）', () => {
  const targets = loadTargets({ baselineFile: REPO_SNAPSHOT }).targets;

  it('已记录形态 → recorded，基线来自该形态自身', () => {
    const r = resolveTarget(targets, Object.keys(targets)[0]);
    expect(r.mode).toBe('recorded');
    expect(r.target.baseline).not.toBeNull();
  });

  it('未知形态 + --url → 首次基线自举，无绝对阈值、无中文清单', () => {
    const r = resolveTarget(targets, 'unknown-form', { url: 'https://unknown.invalid/home' });
    expect(r.mode).toBe('bootstrap');
    expect(r.target.host).toBe('unknown.invalid');
    expect(r.target.baseline).toBeNull();
    expect(r.target.mustKeepMenus).toEqual([]);
    expect(r.target.partKeywords).toEqual([]);
  });

  it('未知形态缺 --url → 明确参数错误，且不再列出「可选 oa / ruoyi」', () => {
    const r = resolveTarget(targets, 'unknown-form');
    expect(r.error).toContain('--url');
    expect(r.error).not.toContain('可选');
  });
});

describe('evaluateAgainstBaseline（相对偏离，不跨形态套绝对值）', () => {
  it('与自身基线相等 ⇒ 通过（含 URL 真实率检查）', () => {
    const r = evaluateAgainstBaseline({ target: recorded(), actual: actualOf() });
    expect(r.pass).toBe(true);
    expect(r.problems).toEqual([]);
    expect(r.checks.map((c) => c.name)).toContain('realUrls');
  });

  it('节点/按钮下降、部件上升（该形态配置了清单）⇒ 判回归并写明是自身基线', () => {
    const r = evaluateAgainstBaseline({
      target: recorded({ partKeywords: ['全屏'] }),
      actual: actualOf({ nodes: 40, actions: 10, parts: 2, partLabels: ['全屏'] }),
    });
    expect(r.pass).toBe(false);
    expect(r.problems).toHaveLength(3);
    expect(r.problems.join(' ')).toContain('自身基线');
  });

  it('⭐ 菜单天然少的形态：自身基线 10 节点 / 2 按钮，产出 10/2 ⇒ 通过（不被 60/171 误杀）', () => {
    const small = recorded({ key: 'minimal', baseline: { nodes: 10, actions: 2, parts: 0 } });
    const r = evaluateAgainstBaseline({ target: small, actual: actualOf({ nodes: 10, actions: 2 }) });
    expect(r.pass).toBe(true);
    expect(r.problems).toEqual([]);
  });

  it('基线缺项 ⇒ 跳过该项判定，不把 null 当 0 误杀', () => {
    const partial = recorded({ baseline: { nodes: null, actions: null, parts: null } });
    const r = evaluateAgainstBaseline({ target: partial, actual: actualOf({ nodes: 1, actions: 0 }) });
    expect(r.checks.map((c) => c.name)).toEqual(['realUrls']);
    expect(r.pass).toBe(true);
  });

  it('中文清单只对显式配置过的形态生效', () => {
    const noList = recorded();
    const r = evaluateAgainstBaseline({
      target: noList,
      actual: actualOf({ labels: ['完全不同的文案'], missingMenus: ['工作台'], emptyMenus: ['工作台'] }),
    });
    expect(r.pass).toBe(true);
    expect(r.problems).toEqual([]);

    const withList = evaluateAgainstBaseline({
      target: recorded({ mustKeepMenus: ['工作台'] }),
      actual: actualOf({ labels: [], emptyMenus: ['工作台'] }),
    });
    expect(withList.pass).toBe(false);
    expect(withList.problems.join(' ')).toMatch(/一级目录缺失|层级塌缩/);
  });

  it('部件检查不施加给没有清单的形态（避免用别人文案误杀）', () => {
    const r = evaluateAgainstBaseline({ target: recorded(), actual: actualOf({ parts: 5 }) });
    expect(r.pass).toBe(true);
    expect(r.checks.map((c) => c.name)).not.toContain('parts');
  });

  it('整批页面无真实 URL ⇒ 通用数据质量门拦下（与语言/系统无关）', () => {
    const r = evaluateAgainstBaseline({ target: recorded(), actual: actualOf({ realUrls: 0, urlTotal: 30 }) });
    expect(r.pass).toBe(false);
    expect(r.problems.join(' ')).toContain('无真实 URL');
  });

  it('tolerance 允许小幅波动（默认 0 为严格）', () => {
    const strict = evaluateAgainstBaseline({ target: recorded(), actual: actualOf({ nodes: 55 }) });
    expect(strict.pass).toBe(false);
    const relaxed = evaluateAgainstBaseline({ target: recorded(), actual: actualOf({ nodes: 55 }), tolerance: 0.1 });
    expect(relaxed.pass).toBe(true);
  });

  it('首次基线自举 ⇒ 通过并输出候选基线，不自动写仓库文件', () => {
    const boot = resolveTarget({}, 'unknown-form', { url: 'https://unknown.invalid/home' });
    const r = evaluateAgainstBaseline({ target: boot.target, actual: actualOf({ nodes: 7, actions: 3 }), mode: boot.mode });
    expect(r.pass).toBe(true);
    expect(r.bootstrapCandidate._actual.nodes).toBe(7);
    expect(r.checks[0].name).toBe('bootstrap');
  });
});
