/**
 * 人工登录成功后的会话回写（纯依赖注入，可离线单测）。
 *
 * ## 为什么需要它
 * 2026-11-22 R54 真机事故：case 段二次探索拉起侧车浏览器 → 落在登录页 →
 * 用户在可见窗口完成登录 → 会话**只存在于该浏览器内存里**。
 * 而 `injectStoredSession` 下轮读的是 `storage_states` 里那份**旧快照**
 * （含 httpOnly 的 session cookie，服务端 session 早已失效），
 * ⇒ 注入后仍 `onLogin=true` ⇒ 每点一次「全部生成」都要用户重新登录一次，
 *   用户没及时登录就整批 4 个功能点采不到证据（evidence_missing）。
 *
 * 平台原本只在「登录阶段 / explore 独立浏览器」回写会话
 * （`persistStorageStateFromEngine` 只认 takeover engine），
 * **case 段人工登录这一条路径完全没有回写**。
 *
 * ## 判据（HARD RULE #0：零系统名、零域名、零语言假设）
 * - 只在调用方已经**确认登录成功**（无可见 password 输入框且不在登录 URL）时调用；
 * - 只写「当前浏览器真实给出的 storageState」（cookies + origins 至少一类非空）；
 * - ⛔ 空会话绝不落库 —— 否则会把有效的旧快照覆盖成登录页的空壳。
 *
 * ## 边界
 * 任何异常都吞掉并返回 `failed`，绝不阻塞二次探索主流程。
 */

/** storageState 的最小结构（不绑定具体引擎类型） */
export interface SessionStateLike {
  cookies?: unknown[];
  origins?: unknown[];
}

export interface SessionEngineLike {
  getStorageState(): Promise<SessionStateLike | null | undefined>;
}

export interface SessionStoreLike {
  saveStorageState(systemId: string, state: SessionStateLike): Promise<unknown>;
}

export type PersistSessionResult = 'skipped' | 'empty' | 'saved' | 'failed';

/**
 * @param loggedIn 调用方确认的登录态（true = 已登录）；false 时**一律不写库**
 */
export async function persistManualLoginSession(
  engine: SessionEngineLike,
  store: SessionStoreLike,
  systemId: string | undefined,
  loggedIn: boolean,
): Promise<PersistSessionResult> {
  if (!loggedIn || !systemId) return 'skipped';
  try {
    const state = await engine.getStorageState();
    const hasCookies = Array.isArray(state?.cookies) && state.cookies.length > 0;
    const hasOrigins = Array.isArray(state?.origins) && state.origins.length > 0;
    if (!hasCookies && !hasOrigins) return 'empty';
    await store.saveStorageState(systemId, state as SessionStateLike);
    return 'saved';
  } catch {
    return 'failed';
  }
}
