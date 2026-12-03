/**
 * @file entryLandingGuard.ts
 * @description 二次探索「目标页落地」结构判据。
 *
 * R48 真库实证（OA 74 点）：70 个 generated 点的证据 pageUrl 全部等于档案目标功能页；
 * 仅有的 4 个 evidence_missing 点证据 pageUrl 全停在 Portal 入口页，
 * actionEntries 是入口页菜单链接、featureRevision 为空 —— 它们不是路径探索产物，
 * 而是「名称兜底·当前页兜底采证」把入口页内容写成了功能点证据，并覆盖了已采好的功能页证据。
 *
 * 判据只用 URL 结构事实（同 origin + pathname + search），零系统名、零域名、
 * 零中文控件清单（HARD RULE #0）。
 *
 * ⛔ 保守边界（五次「修过头」教训）：信息缺失 / 非 http / 跨站 / SPA hash 同文档
 *   一律返回 false（不判，保持旧行为），宁可留噪声，绝不误杀真证据。
 */
export interface EntryLandingContext {
  /** 引擎读取到的当前文档 URL */
  currentUrl?: string;
  /** 功能点档案记录的目标功能页 URL */
  targetPageUrl?: string;
  /** 系统入口 URL */
  entryUrl?: string;
}

/**
 * 同路径判定：同 origin + 同 pathname（**忽略 search / hash**）。
 * 理由（真实系统形态）：tab-iframe 系统的入口页常带 `?tab=xxx`、SPA 用 hash 路由；
 * 把 search 也算进去会把「同一个入口页」判成不同文档 ⇒ 判据失效；
 * 忽略它则更保守（更容易「不判」，宁可留噪声，绝不误杀）。
 */
function samePath(a: string, b: string): boolean {
  try {
    const ua = new URL(a);
    const ub = new URL(b);
    return ua.origin === ub.origin && ua.pathname === ub.pathname;
  } catch {
    return false;
  }
}

function isHttpUrl(value: string | undefined): value is string {
  return !!value && /^https?:\/\//i.test(value);
}

/**
 * 当前页是否只是「系统入口壳页」而非本功能点目标页。
 * 返回 true ⇒ **禁止**把当前页内容写成本功能点证据。
 */
export function isEntryPageShell(ctx: EntryLandingContext): boolean {
  const { currentUrl, targetPageUrl, entryUrl } = ctx;
  // 任一 URL 读不到 / 不是 http(s)（javascript: 伪 URL、click: 路径）⇒ 完全不判
  if (!isHttpUrl(currentUrl) || !isHttpUrl(targetPageUrl) || !isHttpUrl(entryUrl)) return false;
  // 目标页与入口页本就是同一路径（SPA hash 路由 / 单页系统）⇒ 没有「跨路径功能页」概念，不判
  if (samePath(targetPageUrl, entryUrl)) return false;
  // 当前页已经是目标功能页 ⇒ 正常落地，不判
  if (samePath(currentUrl, targetPageUrl)) return false;
  // 只有「仍停在入口页」才判壳页；当前页是第三个功能页等其它情形一律不判（保守）
  return samePath(currentUrl, entryUrl);
}

/**
 * 本轮新采证据是否「落在目标页之外」，且当前已持有落在目标页的证据。
 * 返回 true ⇒ **拒绝覆盖**（保留已有的目标页证据）。
 */
export function shouldRejectOffTargetReplacement(
  current: { pageUrl?: string } | undefined,
  incoming: { pageUrl?: string },
  targetPageUrl?: string,
): boolean {
  if (!current || !isHttpUrl(targetPageUrl)) return false;
  if (!isHttpUrl(current.pageUrl) || !isHttpUrl(incoming.pageUrl)) return false;
  // 已有证据落在目标页、本轮证据落在别的文档 ⇒ 本轮很可能是「入口页壳页」误采，
  // 拒绝覆盖（真实事故：名称兜底把 Portal 首页内容覆盖了路径探索采好的功能页证据）。
  const currentOnTarget = samePath(current.pageUrl, targetPageUrl);
  const incomingOffTarget = !samePath(incoming.pageUrl, targetPageUrl);
  return currentOnTarget && incomingOffTarget;
}
