/**
 * @file entryLandingGuard.test.ts
 * @description R48 TDD：锁住「入口页壳页证据不得写成本功能点证据 / 不得覆盖目标页证据」。
 *
 * 真库基线（OA 74 点，batch_03d4bf00）：
 *   · 70 个 generated：evidence.pageUrl === profile.pageUrl（功能页）
 *   ·  4 个 evidence_missing：evidence.pageUrl === 系统入口 /index，actionEntries 为菜单链接
 *   ·  2 个 generated 的档案目标 URL 为 javascript:/空 ⇒ 判据必须不误杀
 */
import { describe, expect, it } from 'vitest';
import { isEntryPageShell, shouldRejectOffTargetReplacement } from '../entryLandingGuard.js';

const ENTRY = 'http://host.example/portal/index';
const TARGET = 'http://host.example/portal/feature/load';

describe('isEntryPageShell — 只拦「当前页=入口页 且 目标页=跨路径功能页」', () => {
  it('当前页停在入口页、目标页是另一功能页 ⇒ 判为壳页（R48 四条缺口根因）', () => {
    expect(isEntryPageShell({ currentUrl: ENTRY, targetPageUrl: TARGET, entryUrl: ENTRY })).toBe(true);
  });

  it('当前页已在目标功能页 ⇒ 不判（70 个 generated 点不得误杀）', () => {
    expect(isEntryPageShell({ currentUrl: TARGET, targetPageUrl: TARGET, entryUrl: ENTRY })).toBe(false);
  });

  it('目标页与入口页仅差 hash（SPA 同文档）⇒ 不判', () => {
    expect(isEntryPageShell({
      currentUrl: ENTRY,
      targetPageUrl: ENTRY + '#/feature/load',
      entryUrl: ENTRY,
    })).toBe(false);
  });

  it('目标页缺失 / 非 http（javascript: 伪 URL）⇒ 不判', () => {
    expect(isEntryPageShell({ currentUrl: ENTRY, targetPageUrl: undefined, entryUrl: ENTRY })).toBe(false);
    expect(isEntryPageShell({ currentUrl: ENTRY, targetPageUrl: 'javascript:;', entryUrl: ENTRY })).toBe(false);
  });

  it('引擎读不到当前 URL ⇒ 不判（未知系统 / 单测 mock 零影响）', () => {
    expect(isEntryPageShell({ currentUrl: undefined, targetPageUrl: TARGET, entryUrl: ENTRY })).toBe(false);
  });

  it('当前页是同站第三个功能页（不是入口页）⇒ 不判，宁可留噪声', () => {
    expect(isEntryPageShell({
      currentUrl: 'http://host.example/portal/other',
      targetPageUrl: TARGET,
      entryUrl: ENTRY,
    })).toBe(false);
  });

  it('跨站外链当前页 ⇒ 不判（由外链跳过逻辑负责）', () => {
    expect(isEntryPageShell({
      currentUrl: 'http://external.example/page',
      targetPageUrl: TARGET,
      entryUrl: ENTRY,
    })).toBe(false);
  });

  it('入口页带 query 参数但 pathname 相同 ⇒ 仍判壳页', () => {
    expect(isEntryPageShell({
      currentUrl: ENTRY + '?tab=1',
      targetPageUrl: TARGET,
      entryUrl: ENTRY + '?from=login',
    })).toBe(true);
  });
});

describe('shouldRejectOffTargetReplacement — 入口页证据不得覆盖已采好的目标页证据', () => {
  it('current 在目标页、incoming 落在别的文档 ⇒ 拒绝覆盖', () => {
    expect(shouldRejectOffTargetReplacement(
      { pageUrl: TARGET }, { pageUrl: ENTRY }, TARGET,
    )).toBe(true);
  });

  it('两者都在目标页 ⇒ 允许覆盖（本轮新证据优先，防陈旧用例）', () => {
    expect(shouldRejectOffTargetReplacement(
      { pageUrl: TARGET }, { pageUrl: TARGET }, TARGET,
    )).toBe(false);
  });

  it('current 缺失 ⇒ 允许写入', () => {
    expect(shouldRejectOffTargetReplacement(undefined, { pageUrl: ENTRY }, TARGET)).toBe(false);
  });

  it('目标 URL 非 http（javascript:/空）⇒ 不判（两个特殊 generated 点零影响）', () => {
    expect(shouldRejectOffTargetReplacement(
      { pageUrl: ENTRY }, { pageUrl: TARGET }, 'javascript:;',
    )).toBe(false);
    expect(shouldRejectOffTargetReplacement(
      { pageUrl: ENTRY }, { pageUrl: TARGET }, undefined,
    )).toBe(false);
  });

  it('incoming 没有 pageUrl ⇒ 不判（由既有 hasConcreteFeatureEvidence 负责）', () => {
    expect(shouldRejectOffTargetReplacement({ pageUrl: TARGET }, {}, TARGET)).toBe(false);
  });
});
