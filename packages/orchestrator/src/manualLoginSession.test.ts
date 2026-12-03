/**
 * R55 回归锁：case 段人工登录成功后必须回写会话，且绝不把空会话覆盖进库。
 */
import { describe, expect, it, vi } from 'vitest';
import {
  persistManualLoginSession,
  type SessionEngineLike,
  type SessionStoreLike,
} from './manualLoginSession';

function store(): SessionStoreLike & { calls: Array<{ id: string; state: unknown }> } {
  const calls: Array<{ id: string; state: unknown }> = [];
  return {
    calls,
    saveStorageState: vi.fn(async (id: string, state) => {
      calls.push({ id, state });
    }),
  };
}

function engine(state: unknown, throws = false): SessionEngineLike {
  return {
    getStorageState: vi.fn(async () => {
      if (throws) throw new Error('browser disconnected');
      return state as never;
    }),
  };
}

const FULL_STATE = {
  cookies: [{ name: 'sid', value: 'v', httpOnly: true }],
  origins: [{ origin: 'http://example.test', localStorage: [{ name: 'token', value: 't' }] }],
};

describe('case 段人工登录会话回写', () => {
  it('已登录且会话非空 ⇒ 落库，后续轮次免登录', async () => {
    const s = store();
    const e = engine(FULL_STATE);
    expect(await persistManualLoginSession(e, s, 'sys-1', true)).toBe('saved');
    expect(s.calls).toHaveLength(1);
    expect(s.calls[0].id).toBe('sys-1');
    expect(s.calls[0].state).toEqual(FULL_STATE);
  });

  it('⛔ 未登录 ⇒ 绝不写库（不能把登录页会话当成有效会话）', async () => {
    const s = store();
    const e = engine(FULL_STATE);
    expect(await persistManualLoginSession(e, s, 'sys-1', false)).toBe('skipped');
    expect(s.calls).toHaveLength(0);
    expect(e.getStorageState).not.toHaveBeenCalled();
  });

  it('⛔ 已登录但浏览器给出空会话 ⇒ 不覆盖库里的旧快照', async () => {
    const s = store();
    expect(await persistManualLoginSession(engine({ cookies: [], origins: [] }), s, 'sys-1', true)).toBe('empty');
    expect(await persistManualLoginSession(engine(null), s, 'sys-1', true)).toBe('empty');
    expect(s.calls).toHaveLength(0);
  });

  it('只有 localStorage（无 cookie）也算有效会话', async () => {
    const s = store();
    const state = { cookies: [], origins: [{ origin: 'x', localStorage: [{ name: 'k', value: 'v' }] }] };
    expect(await persistManualLoginSession(engine(state), s, 'sys-1', true)).toBe('saved');
    expect(s.calls).toHaveLength(1);
  });

  it('缺 systemId 或引擎异常 ⇒ 静默跳过，不阻塞二次探索', async () => {
    const s = store();
    expect(await persistManualLoginSession(engine(FULL_STATE), s, undefined, true)).toBe('skipped');
    expect(await persistManualLoginSession(engine(FULL_STATE, true), s, 'sys-1', true)).toBe('failed');
    expect(s.calls).toHaveLength(0);
  });
});
