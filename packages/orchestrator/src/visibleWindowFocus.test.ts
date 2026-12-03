/**
 * R52 回归锁：可见浏览器窗口置前判据。
 *
 * ⛔ HARD RULE #0：命令里不得出现任何系统名 / 域名 / 页面标题文案 / 中文控件清单。
 */
import { describe, expect, it } from 'vitest';
import {
  buildVisibleChromeFocusCommand,
  shouldRefocusVisibleWindow,
  VISIBLE_WINDOW_FOCUS_RETRY_MS,
} from './visibleWindowFocus';

describe('可见浏览器窗口置前命令', () => {
  it('按进程结构事实选窗口，而不是写死标题', () => {
    const cmd = buildVisibleChromeFocusCommand();
    expect(cmd).toContain('Get-Process chrome');
    expect(cmd).toContain('MainWindowHandle -ne 0');
    expect(cmd).toContain('Sort-Object StartTime -Descending');
    expect(cmd).toContain('AppActivate');
    expect(cmd).not.toContain('Chrome for Testing');
  });

  it('输出候选与命中窗口标题，便于真机诊断「用户看不到窗口」', () => {
    const cmd = buildVisibleChromeFocusCommand();
    expect(cmd).toContain('CANDIDATE=');
    expect(cmd).toContain('FOCUSED=');
    expect(cmd).toContain('NO_WINDOW');
  });

  it('⛔ 零系统指纹：不得含域名 / 系统名 / 中文控件词', () => {
    const cmd = buildVisibleChromeFocusCommand();
    expect(cmd).not.toMatch(/bpms|ruoyi|oa|116\.204|localhost|127\.0\.0\.1/i);
    expect(cmd).not.toMatch(/[\u4e00-\u9fa5]/);
  });

  it('重试节奏不抢焦点：≥30s 一次', () => {
    expect(VISIBLE_WINDOW_FOCUS_RETRY_MS).toBeGreaterThanOrEqual(30_000);
  });

  it('⛔ 回归锁：90s 默认等待也必须能重新置前（旧逻辑 240s 阈值恒不触发）', () => {
    expect(shouldRefocusVisibleWindow(0, 29_999)).toBe(false);
    expect(shouldRefocusVisibleWindow(0, 30_000)).toBe(true);
    expect(shouldRefocusVisibleWindow(0, 90_000)).toBe(true);
  });

  it('5 分钟登录等待期间至少置前 9 次，用户切走后仍能找回窗口', () => {
    let last = 0;
    let hits = 0;
    for (let now = 5_000; now <= 300_000; now += 5_000) {
      if (shouldRefocusVisibleWindow(last, now)) {
        hits += 1;
        last = now;
      }
    }
    expect(hits).toBeGreaterThanOrEqual(9);
  });
});
