/**
 * @file pageRealName.test.ts
 * @description 批8（D-05）回归：页面标签优先用**页面真名**，取不到才回落旧拼接。
 *
 * ## 真实缺陷
 *   页面标签此前恒为「子模块 + 的 + 测试点」的**拼接**（如「我的流程的列表」）——
 *   金标准写的是「在【检查室】页面」（页面真名）。
 *
 * ## 判据（零系统指纹）
 *   ① 证据侧**导航路径末段**（平台自己的 `menu:` 定位符）= 最深一级页面；
 *   ② 证据里的**可读页面入口**（`pageEntry` 本身是页面名时）；
 *   ③ 都拿不到 ⇒ **诚实降级**回旧拼接（不臆造、不做「去掉『的』」这种字符串手术）。
 */
import { describe, expect, it } from 'vitest';
import { run } from './index';
import { generateActionScenarios } from './actionScenarioEngine';
import { resolvePageRealName } from './pageIdentity';
import type { FeatureEvidence, FeatureProfile, FeatureRow, MetaHeader } from '@test-platform/contracts';

const META: MetaHeader = {
  systemName: 'OA',
  testPointId: 'OA_WDBG_WDLC',
  testPoint: '我的流程',
  testers: '测试员',
  clientStaff: '',
  developerStaff: '',
  firstTestDate: '2026-11-11',
  regressionDate: '',
  conclusionRule: '默认',
  precondition: '已登录',
};

const FEATURE_ID = 'OA_WDBG_WDLC_02';

function featureRow(): FeatureRow {
  return ['2', '功能性测试', '1.0.0', 'OA', '我的办公', '我的流程', '我的流程', '查询', FEATURE_ID];
}

function profile(overrides: Partial<FeatureProfile> = {}): FeatureProfile {
  return {
    featureId: FEATURE_ID,
    testPoint: '查询',
    actionKind: 'query',
    pageUrl: 'http://116.204.98.203:8082/bpms/bpm/process/myProcess',
    parentModule: '我的办公',
    sourceLabel: '查询',
    source: 'web',
    ...overrides,
  };
}

function evidence(overrides: Partial<FeatureEvidence> = {}): FeatureEvidence {
  return {
    featureId: FEATURE_ID,
    actionKind: 'query',
    states: ['base'],
    fields: [{ ref: 'fi1', selector: 'iframe select:1', name: '流程名称:' }],
    tables: [],
    actionEntries: [],
    containers: [],
    evidenceLevel: 'observed',
    coverageKeys: ['query.fields'],
    needsReview: false,
    uncovered: [],
    ...overrides,
  } as unknown as FeatureEvidence;
}

describe('D-05 页面真名：证据侧页面身份解析', () => {
  it('导航路径末段 = 页面名（平台自己的 menu: 定位符）', () => {
    expect(resolvePageRealName({
      profile: profile({ sourceSelector: 'menu:我的办公>我的流程' }),
    })).toBe('我的流程');
    expect(resolvePageRealName({
      profile: profile({ sourceSelector: 'menu:项目管理>工时管理>工时填报' }),
    })).toBe('工时填报');
  });

  it('地址 / 选择器 / 定位符都不是页面名（取不到就是取不到，不臆造）', () => {
    expect(resolvePageRealName({
      evidence: evidence({ pageEntry: 'http://116.204.98.203:8082/bpms/bpm/process/myProcess' }),
    })).toBe('');
    expect(resolvePageRealName({ evidence: evidence({ pageEntry: '#add' }) })).toBe('');
    expect(resolvePageRealName({ evidence: evidence({ pageEntry: 'click:btn-save' }) })).toBe('');
    expect(resolvePageRealName({})).toBe('');
  });

  it('证据里的可读页面名直接用', () => {
    expect(resolvePageRealName({ evidence: evidence({ pageEntry: '用户管理' }) })).toBe('用户管理');
  });

  it('页面名同样去掉尾随装饰标点', () => {
    expect(resolvePageRealName({
      profile: profile({ sourceSelector: 'menu:我的办公>我的流程:' }),
    })).toBe('我的流程');
  });
});

describe('D-05 页面标签：有真名用真名，没真名回落拼接', () => {
  it('有页面真名时用真名（不再拼接「子模块的测试点」）', () => {
    const candidates = generateActionScenarios(profile(), evidence(), {
      subModule: '我的流程',
      featureName: '我的流程',
      testPoint: '查询',
      pageName: '我的流程',
    });
    expect(candidates.length).toBeGreaterThan(0);
    for (const candidate of candidates) {
      expect(candidate.operation.startsWith('在【我的流程】页面')).toBe(true);
      expect(candidate.operation).not.toContain('我的流程的查询');
    }
  });

  it('没有页面真名时回落到旧拼接（诚实降级，与改动前逐字一致）', () => {
    const candidates = generateActionScenarios(profile(), evidence(), {
      subModule: '我的流程',
      featureName: '我的流程',
      testPoint: '查询',
    });
    expect(candidates.length).toBeGreaterThan(0);
    for (const candidate of candidates) {
      expect(candidate.operation.startsWith('在【我的流程的查询】页面')).toBe(true);
    }
  });
});

describe('D-05 端到端：档案带导航路径 ⇒ 页面标签用页面真名', () => {
  it('档案带 menu: 路径 ⇒ 页面标签是页面真名', async () => {
    const output = await run({
      featureTable: [[featureRow()]],
      scope: 'all',
      metaConfig: META,
      featureProfiles: [profile({ sourceSelector: 'menu:我的办公>我的流程' })],
      featureEvidence: { [FEATURE_ID]: evidence() },
    });
    const rows = output.caseRows.flat().filter((row) => row.featureId === FEATURE_ID);
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      expect(row.operation.startsWith('在【我的流程】页面')).toBe(true);
    }
  });

  it('档案没有页面身份 ⇒ 回落到拼接（不臆造页面名）', async () => {
    const output = await run({
      featureTable: [[featureRow()]],
      scope: 'all',
      metaConfig: META,
      featureProfiles: [profile()],
      featureEvidence: { [FEATURE_ID]: evidence() },
    });
    const rows = output.caseRows.flat().filter((row) => row.featureId === FEATURE_ID);
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      expect(row.operation.startsWith('在【我的流程的查询】页面')).toBe(true);
    }
  });
});
