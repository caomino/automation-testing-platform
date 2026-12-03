/**
 * @file e2eIsolation.ts
 * @description 端到端测试的**库隔离**助手：一次性项目 + 一次性系统，用完即删。
 *
 * ## 为什么需要它（2026-11-14 真机事故）
 * `manualE2E.test.ts` 原先从 `/api/store/bootstrap` 里挑**第一个**系统
 * （真实库里恰好是 ruoyi），然后用 `/api/store/promote-manual` 把
 * 「E2E用户…」之类的假节点写进**那个真实系统的模块树**，且从不清理。
 * 后果（实测）：
 * - ruoyi 的 `module_trees` 被 245 个 E2E 假节点**整体覆盖**（真实节点 0 个）；
 * - 屏③ 生成功能点只能产出 4 条档案、屏④ 19/25 功能点「未定位到入口 / 落在登录页」
 *   ⇒ ruoyi 当前代用例**无法生成**，数据级 AC 全部 UNVERIFIABLE；
 * - 假节点 URL 指向 `https://demo.test/...`（用户明确要求删除的不知名地址）。
 *
 * ## 规则（HARD RULE：不写死系统）
 * E2E **不得**复用任何已存在的系统；必须自建一次性项目 + 系统，
 * 测试结束即删除（`removeSystem` 会连带清空该系统的模块树）。
 */

/** 一次性隔离系统的标识。 */
export interface IsolatedSystem {
  projectId: string;
  systemId: string;
}

/** 保留域（RFC 2606）⇒ 永不可解析，只作内存夹具 URL，绝不真实导航。 */
export const E2E_FIXTURE_ORIGIN = 'https://e2e.invalid';

type FetchLike = (input: string, init?: { method?: string; headers?: Record<string, string>; body?: string }) => Promise<{
  ok: boolean;
  status: number;
  json: () => Promise<any>;
}>;

/**
 * 创建一个**一次性**项目 + 系统，供 E2E 写入模块树。
 *
 * @param api 后端根地址（如 `http://127.0.0.1:3001`）
 * @param suffix 唯一后缀（时间戳等），避免并发运行互相覆盖
 */
export async function createIsolatedSystem(api: string, suffix: string, fetchImpl?: FetchLike): Promise<IsolatedSystem> {
  const doFetch = (fetchImpl ?? (globalThis.fetch as unknown as FetchLike));
  const projectRes = await doFetch(`${api}/api/store/projects`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      name: `E2E隔离项目-${suffix}`,
      description: '端到端测试一次性项目（用完即删）',
      type: 'standalone',
    }),
  });
  if (!projectRes.ok) throw new Error(`创建 E2E 隔离项目失败：HTTP ${projectRes.status}`);
  const project = (await projectRes.json())?.data;
  if (!project?.id) throw new Error('创建 E2E 隔离项目失败：响应无 project.id');

  const systemRes = await doFetch(`${api}/api/store/projects/${project.id}/systems`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      name: `E2E隔离系统-${suffix}`,
      url: `${E2E_FIXTURE_ORIGIN}/system/user`,
      type: 'standalone',
    }),
  });
  if (!systemRes.ok) throw new Error(`创建 E2E 隔离系统失败：HTTP ${systemRes.status}`);
  const system = (await systemRes.json())?.data;
  if (!system?.id) throw new Error('创建 E2E 隔离系统失败：响应无 system.id');

  return { projectId: project.id, systemId: system.id };
}

/**
 * 删除一次性项目 + 系统（连带清空该系统的模块树与派生数据）。
 * 任一步失败都**不抛出**：清理失败不应让测试变成"红"，但调用方应能察觉。
 */
export async function deleteIsolatedSystem(
  api: string,
  ids: IsolatedSystem | undefined,
  fetchImpl?: FetchLike,
): Promise<{ removed: boolean; errors: string[] }> {
  if (!ids) return { removed: false, errors: [] };
  const doFetch = (fetchImpl ?? (globalThis.fetch as unknown as FetchLike));
  const errors: string[] = [];
  try {
    const res = await doFetch(`${api}/api/store/projects/${ids.projectId}/systems/${ids.systemId}`, { method: 'DELETE' });
    if (!res.ok) errors.push(`删除系统失败：HTTP ${res.status}`);
  } catch (e) {
    errors.push(`删除系统异常：${e instanceof Error ? e.message : String(e)}`);
  }
  try {
    const res = await doFetch(`${api}/api/store/projects/${ids.projectId}`, { method: 'DELETE' });
    if (!res.ok) errors.push(`删除项目失败：HTTP ${res.status}`);
  } catch (e) {
    errors.push(`删除项目异常：${e instanceof Error ? e.message : String(e)}`);
  }
  return { removed: errors.length === 0, errors };
}
