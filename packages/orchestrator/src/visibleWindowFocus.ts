/**
 * 可见浏览器窗口置前（供用户在弹出的窗口完成登录）。
 *
 * ## 为什么需要独立模块
 * 2026-11-22 真机事故：case 段二次探索拉起侧车浏览器后发现未登录，
 * `focusVisibleBrowserWindow()` 只按标题含 `Chrome for Testing` 匹配，
 * 匹配不到就**静默放弃** ⇒ 窗口根本没跳到用户面前 ⇒ 用户配合登录的 5 分钟全白等，
 * 4 个功能点继续 evidence_missing（日志：`未登录，等待用户在浏览器窗口登录` 跑满）。
 *
 * ## 判据通用性（HARD RULE #0）
 * - 只按「进程名 chrome + 有主窗口 + 启动时间」这些**进程/窗口结构事实**排序；
 * - ⛔ 不写死任何系统名、域名、窗口标题文案、中文控件清单；
 * - 选**最近启动**的可见窗口：侧车浏览器是刚拉起的，平台前端窗口更早 ⇒ 稳定命中。
 *
 * ⚠ 本模块只产出 PowerShell 命令字符串与重试节奏（纯函数，可单测）；
 *   真正执行仍在 orchestrator 里用 `execFile('powershell.exe', …)` 完成，
 *   不改变登录判据、不改变二次探索流程。
 */

/** 登录等待期间重新置前的间隔（ms）：既要让用户看见，又不能频繁抢焦点打断输入。 */
export const VISIBLE_WINDOW_FOCUS_RETRY_MS = 30_000;

/**
 * 是否到了重新置前的时刻（纯函数，供登录等待循环与单测共用）。
 *
 * ⛔ 2026-11-22 回归：旧循环用 `Date.now() > deadline - 240_000` 作为二次置前条件，
 *   而默认 `loginWait` 只有 90s ⇒ 该条件**从成立到结束都不可能触发**；
 *   即便调用方放宽到 300s，也只在最后 60s 触发一次。
 *   正解：改用「距上次置前的真实经过时间」这一结构事实，与窗口长度完全解耦。
 */
export function shouldRefocusVisibleWindow(
  lastFocusAt: number,
  now: number,
  retryMs: number = VISIBLE_WINDOW_FOCUS_RETRY_MS,
): boolean {
  return now - lastFocusAt >= retryMs;
}

/**
 * 构造「列出并置前最近启动的可见 Chrome 窗口」的 PowerShell 命令。
 *
 * 输出格式（每行一条，便于写进后端日志做可观测诊断）：
 *   CANDIDATE=<pid>|<title>
 *   FOCUSED=<pid>|<title>
 *   NO_WINDOW
 */
export function buildVisibleChromeFocusCommand(): string {
  return [
    "$ErrorActionPreference = 'SilentlyContinue'",
    '$ws = New-Object -ComObject WScript.Shell',
    '$wins = Get-Process chrome | Where-Object { $_.MainWindowHandle -ne 0 } | Sort-Object StartTime -Descending',
    '$wins | ForEach-Object { Write-Output ("CANDIDATE=" + $_.Id + "|" + $_.MainWindowTitle) }',
    '$w = $wins | Select-Object -First 1',
    'if ($w) { $null = $ws.AppActivate($w.Id); Write-Output ("FOCUSED=" + $w.Id + "|" + $w.MainWindowTitle) } else { Write-Output "NO_WINDOW" }',
  ].join('; ');
}
