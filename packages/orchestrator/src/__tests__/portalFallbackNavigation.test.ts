/**
 * @file portalFallbackNavigation.test.ts
 * @description R46 红测试：二次探索菜单路径点击**失败**时，必须回到系统 Portal 入口
 *   重新经菜单/入口点击进入，**绝不直接导航到功能页落地 URL**。
 *
 * ## 真机事故（用户截图1）
 * 「新增项目信息」弹窗只渲染左侧一列表单、右侧大片空白 —— 菜单点击没落地后，
 * `featureEvidenceExplorer.ts` 的降级链 `engine.navigate(fallbackUrl)` 直达功能页深链，
 * 丢掉 Portal 外壳（菜单/布局容器/CSS），页面按默认宽度渲染 ⇒ 双列表单挤成单列。
 *
 * ## 用户裁定
 * 「只点不跳 / 禁止按地址跳转功能页」是硬裁定；本轮进一步裁定
 * 「降级回 Portal 再点菜单」。允许 `navigate(baseUrl)`（系统入口、登录会话内、外壳完整），
 * ⛔ 禁止 `navigate(featureUrl)`（功能页深链）。
 *
 * ⛔ 零系统名 / 零页面名 / 零控件清单：本文件只用占位 URL 和通用菜单段文本。
 */
import { describe, expect, it, vi } from 'vitest';
import { exploreFeatureEvidence } from '../featureEvidenceExplorer';

const baseUrl = 'https://example.test/portal/index';
const featureUrl = 'https://example.test/portal/project/list';

function mkEngine() {
  const navigate: string[] = [];
  const engine = {
    navigate: vi.fn(async (u: string) => { navigate.push(u); }),
    // 菜单段在真实 DOM 中找不到 ⇒ clickMenuByPath 返回 blocked ⇒ 触发降级链
    runReadOnlyClick: vi.fn(async () => ({ status: 'blocked' as const, reason: '菜单段未找到' })),
    waitForTimeout: vi.fn(async () => {}),
    extractPageElements: vi.fn(async () => []),
    getCurrentUrl: vi.fn(async () => baseUrl),
    evaluate: vi.fn(async () => undefined),
  };
  return { engine: engine as any, navigate };
}

describe('R46 菜单点击失败降级：回 Portal 再点，绝不直达功能页地址', () => {
  it('navigate 只能到系统入口，不得出现功能页落地 URL', async () => {
    const { engine, navigate } = mkEngine();
    await exploreFeatureEvidence(engine, {
      featureId: 'F1',
      actionKind: 'list',
      url: featureUrl,
      entryUrl: baseUrl,
      clickSelector: 'menu:一级>二级',
      actionText: '项目总览',
      timeoutMs: 60_000,
    } as any);
    expect(navigate.some((u) => u === featureUrl)).toBe(false);
    expect(navigate.filter((u) => u === baseUrl).length).toBeGreaterThan(0);
  });

  it('回 Portal 后仍点不进去时诚实标 needs_review，不用深链兜底', async () => {
    const { engine, navigate } = mkEngine();
    const result = await exploreFeatureEvidence(engine, {
      featureId: 'F1',
      actionKind: 'list',
      url: featureUrl,
      entryUrl: baseUrl,
      clickSelector: 'menu:一级>二级',
      actionText: '项目总览',
      timeoutMs: 60_000,
    } as any);
    expect(navigate.some((u) => u === featureUrl)).toBe(false);
    expect(result.evidence.needsReview).toBe(true);
  });
});
