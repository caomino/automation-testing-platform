import { describe, expect, it } from 'vitest';
import {
  baseOfTestPointId,
  readFeatureScopeChain,
  resolveFeatureScope,
  resolveFeatureScopeOfRow,
} from './featureScope';

describe('featureScope · 页面身份取值链（用户 2026-10-26 口径）', () => {
  it('功能点非空时取功能点', () => {
    expect(resolveFeatureScope({
      feature: '用户管理', subModule: '用户管理', mainModule: '系统管理', systemName: 'OA',
    })).toBe('用户管理');
  });

  it('功能点为空时回退到子模块', () => {
    expect(resolveFeatureScope({
      feature: '', subModule: '用户管理', mainModule: '系统管理', systemName: 'OA',
    })).toBe('用户管理');
  });

  it('功能点与子模块都为空时回退到主模块', () => {
    expect(resolveFeatureScope({
      feature: '', subModule: '', mainModule: '系统管理', systemName: 'OA',
    })).toBe('系统管理');
  });

  it('逐级回退到系统名称（全空前置列时）', () => {
    expect(resolveFeatureScope({
      feature: '', subModule: '', mainModule: '', systemName: 'OA',
    })).toBe('OA');
  });

  it('全部为空时返回空串（不伪造）', () => {
    expect(resolveFeatureScope({ feature: '', subModule: '', mainModule: '', systemName: '' })).toBe('');
  });

  it('纯空白按空处理（不被当成有效值）', () => {
    expect(resolveFeatureScope({
      feature: '   ', subModule: '用户管理', mainModule: '', systemName: '',
    })).toBe('用户管理');
  });

  it('从九列功能点行解析取值链', () => {
    const row = ['1', '功能性测试', '1.0.0', 'OA', '系统管理', '用户管理', '', '新增', 'OA_XGL_YHGL_01'];
    expect(readFeatureScopeChain(row)).toEqual({
      feature: '', subModule: '用户管理', mainModule: '系统管理', systemName: 'OA',
    });
    expect(resolveFeatureScopeOfRow(row)).toBe('用户管理');
  });

  it('功能点列有值时优先取功能点', () => {
    const row = ['1', '功能性测试', '1.0.0', 'OA', '系统管理', '用户管理', '角色管理', '新增', 'OA_XGL_YHGL_01'];
    expect(resolveFeatureScopeOfRow(row)).toBe('角色管理');
  });
});

describe('featureScope · base 反解（meta 头测试点标识）', () => {
  it('去掉末尾 _NN 得到 3 段 base', () => {
    expect(baseOfTestPointId('QYYX_PZ_JCX_01')).toBe('QYYX_PZ_JCX');
    expect(baseOfTestPointId('QYYX_PZ_JCX_09')).toBe('QYYX_PZ_JCX');
  });

  it('去掉末尾 _NN_C01 碰撞后缀', () => {
    expect(baseOfTestPointId('QYYX_PZ_JCX_01_C01')).toBe('QYYX_PZ_JCX');
  });

  it('已经是 base 时原样返回', () => {
    expect(baseOfTestPointId('QYYX_PZ_JCX')).toBe('QYYX_PZ_JCX');
  });

  it('空串安全返回', () => {
    expect(baseOfTestPointId('')).toBe('');
  });
});
