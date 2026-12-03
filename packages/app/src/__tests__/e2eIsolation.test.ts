/**
 * @file e2eIsolation.test.ts
 * @description E2E 库隔离助手的单元测试（2026-11-14 真机事故的回归防线）。
 *
 * 事故：端到端用例从 `/api/store/bootstrap` 里挑**第一个**真实系统，
 * 把「E2E用户…」假节点写进它的模块树且从不清理
 * ⇒ ruoyi 的真实模块树被 245 个假节点整体覆盖。
 *
 * 本文件钉死两条：
 * ① 创建隔离系统时**不得**读取 bootstrap / 不得复用任何已存在系统；
 * ② 删除必须同时删系统与项目（`removeSystem` 连带清空该系统模块树）。
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import {
  E2E_FIXTURE_ORIGIN,
  createIsolatedSystem,
  deleteIsolatedSystem,
} from './support/e2eIsolation';

interface Call {
  url: string;
  method: string;
  body?: string;
}

function fakeFetch(responses: Record<string, any>, calls: Call[]) {
  return async (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string }) => {
    const method = init?.method ?? 'GET';
    calls.push({ url, method, body: init?.body });
    const key = `${method} ${url}`;
    const hit = responses[key];
    if (!hit) return { ok: false, status: 404, json: async () => ({}) };
    return { ok: true, status: hit.status ?? 200, json: async () => hit.body };
  };
}

describe('E2E 库隔离（防污染真实库）', () => {
  it('创建隔离系统：自建项目 + 自建系统，**绝不**读取 bootstrap / 复用已存在系统', async () => {
    const calls: Call[] = [];
    const fetchImpl = fakeFetch(
      {
        'POST http://127.0.0.1:3001/api/store/projects': {
          body: { ok: true, data: { id: 'proj-e2e-1', name: 'E2E隔离项目-x' } },
        },
        'POST http://127.0.0.1:3001/api/store/projects/proj-e2e-1/systems': {
          body: { ok: true, data: { id: 'sys-e2e-1', name: 'E2E隔离系统-x' } },
        },
      },
      calls,
    );

    const ids = await createIsolatedSystem('http://127.0.0.1:3001', 'x', fetchImpl);

    expect(ids).toEqual({ projectId: 'proj-e2e-1', systemId: 'sys-e2e-1' });
    // ⛔ 绝不触碰 bootstrap（那是挑选真实系统的入口）
    expect(calls.some((c) => c.url.includes('/api/store/bootstrap'))).toBe(false);
    // 只创建，不读取既有列表
    expect(calls.every((c) => c.method === 'POST')).toBe(true);
    // 系统 URL 必须用保留域（永不可解析），不得出现不知名真实域名
    const sysCall = calls.find((c) => c.url.endsWith('/systems'));
    expect(sysCall?.body).toContain(E2E_FIXTURE_ORIGIN);
    expect(sysCall?.body).not.toContain('demo.test');
  });

  it('删除隔离系统：同时删系统与项目（removeSystem 连带清空该系统模块树）', async () => {
    const calls: Call[] = [];
    const fetchImpl = fakeFetch(
      {
        'DELETE http://127.0.0.1:3001/api/store/projects/proj-e2e-1/systems/sys-e2e-1': { body: { ok: true } },
        'DELETE http://127.0.0.1:3001/api/store/projects/proj-e2e-1': { body: { ok: true } },
      },
      calls,
    );

    const result = await deleteIsolatedSystem(
      'http://127.0.0.1:3001',
      { projectId: 'proj-e2e-1', systemId: 'sys-e2e-1' },
      fetchImpl,
    );

    expect(result.removed).toBe(true);
    expect(result.errors).toEqual([]);
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      'DELETE http://127.0.0.1:3001/api/store/projects/proj-e2e-1/systems/sys-e2e-1',
      'DELETE http://127.0.0.1:3001/api/store/projects/proj-e2e-1',
    ]);
  });

  it('删除失败不抛出（清理问题不应把测试变成红），但要如实报告', async () => {
    const calls: Call[] = [];
    const fetchImpl = async (url: string, init?: { method?: string }) => {
      calls.push({ url, method: init?.method ?? 'GET' });
      return { ok: false, status: 500, json: async () => ({}) };
    };
    const result = await deleteIsolatedSystem(
      'http://127.0.0.1:3001',
      { projectId: 'p', systemId: 's' },
      fetchImpl as never,
    );
    expect(result.removed).toBe(false);
    expect(result.errors).toHaveLength(2);
  });
});

describe('源码护栏：端到端用例不得碰真实系统 / 不知名域名', () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const source = readFileSync(join(here, 'manualE2E.test.ts'), 'utf8');

  it('不得再从 /api/store/bootstrap 挑选已存在的系统（那是污染入口）', () => {
    expect(source).not.toContain('/api/store/bootstrap');
  });

  it('不得再使用不知名假域名 demo.test（用户 2026-11-14 明确要求删除）', () => {
    expect(source).not.toContain('demo.test');
  });

  it('必须使用一次性隔离系统（并登记清理）', () => {
    expect(source).toContain('createIsolatedSystem');
    expect(source).toContain('deleteIsolatedSystem');
  });
});
