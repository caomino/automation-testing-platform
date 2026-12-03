/**
 * R47：有头浏览器视口下限护栏。
 *
 * 用户实证（R46 截图1 + CDP 实测）：人工接管窗口实际视口 929×917 时，
 * 双列表单被挤成单列、右侧大片空白 = 「二次探索直接打开地址页面显示不全」。
 * R46 只给 CDP 复用分支加了兜底，launch 分支仍靠 `--start-maximized`，
 * 而 Chrome for Testing 在该环境下没有真正最大化 ⇒ 根因未闭环。
 *
 * 约束（HARD RULE #0）：判据只用几何事实（视口宽度），零系统名 / 零页面名 / 零控件清单。
 */
import { describe, it, expect, vi } from 'vitest';
import type { Page } from 'playwright';
import {
  PlaywrightEngine,
  ensureVisibleViewport,
  VISIBLE_VIEWPORT_MIN,
} from '../playwright-engine.js';

function fakePage(viewport: { width: number; height: number } | null, throwOnSet = false) {
  const setViewportSize = vi.fn(async () => {
    if (throwOnSet) throw new Error('setViewportSize unavailable');
  });
  const page = {
    viewportSize: () => viewport,
    setViewportSize,
  } as unknown as Page;
  return { page, setViewportSize };
}

describe('ensureVisibleViewport（有头模式通用几何下限）', () => {
  it('视口未知（viewport=null）时显式给足下限，避免页面被挤成单列', async () => {
    const { page, setViewportSize } = fakePage(null);
    await ensureVisibleViewport(page);
    expect(setViewportSize).toHaveBeenCalledWith({
      width: VISIBLE_VIEWPORT_MIN.width,
      height: VISIBLE_VIEWPORT_MIN.height,
    });
    expect(VISIBLE_VIEWPORT_MIN.width).toBeGreaterThanOrEqual(1600);
  });

  it('实测窄窗口 929×917 时抬到下限', async () => {
    const { page, setViewportSize } = fakePage({ width: 929, height: 917 });
    await ensureVisibleViewport(page);
    expect(setViewportSize).toHaveBeenCalledTimes(1);
  });

  it('已经更宽的窗口不被缩小（不误伤高分辨率真机）', async () => {
    const { page, setViewportSize } = fakePage({ width: 1920, height: 1080 });
    await ensureVisibleViewport(page);
    expect(setViewportSize).not.toHaveBeenCalled();
  });

  it('页面不支持 setViewportSize 或调用失败时静默，不阻断探索', async () => {
    const { page, setViewportSize } = fakePage(null, true);
    await expect(ensureVisibleViewport(page)).resolves.toBeUndefined();
    expect(setViewportSize).toHaveBeenCalledTimes(1);
  });
});

describe('resolveViewport 既有基线不回归', () => {
  it('显式配置 viewport 原样使用', () => {
    const engine = new PlaywrightEngine({ viewport: { width: 1280, height: 720 } } as never);
    expect((engine as unknown as { resolveViewport: () => unknown }).resolveViewport())
      .toEqual({ width: 1280, height: 720 });
  });

  it('无头模式仍是 1366×768（不得被有头下限污染）', () => {
    const engine = new PlaywrightEngine({ headless: true } as never);
    expect((engine as unknown as { resolveViewport: () => unknown }).resolveViewport())
      .toEqual({ width: 1366, height: 768 });
  });
});
