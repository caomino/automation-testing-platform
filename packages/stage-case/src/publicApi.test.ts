/**
 * @file publicApi.test.ts
 * @description 批3（T3-05）：**公共 API 导出面**回归测试。
 *
 * 目的：防止「覆盖键族归一」与「查询维度落位」两组公共能力在后续改动中
 * 被意外从 `packages/stage-case/src/index.ts` 的导出面上摘掉
 * （它们被 stage-case 内部多处消费，也是下游对齐口径的单一真源）。
 *
 * ⚠ 断言的是**导出面存在性 + 行为**，不是具体实现细节 ——
 *   实现可重构，但对外契约（名字 + 语义）必须稳定。
 */
import { describe, expect, it } from 'vitest';
import type { FeatureProfile } from '@test-platform/contracts';
import * as stageCase from './index';

describe('T3-05：公共 API 导出面', () => {
  it('导出覆盖键族归一能力', () => {
    expect(typeof stageCase.foldCoverageKeys).toBe('function');
    expect(typeof stageCase.normalizeCoverageKeyFamilies).toBe('function');
    expect(typeof stageCase.familyOfKey).toBe('function');
    expect(typeof stageCase.findCoverageKeyFamily).toBe('function');
  });

  it('导出查询维度落位能力', () => {
    expect(typeof stageCase.resolveQueryLanding).toBe('function');
    expect(typeof stageCase.stripListQueryKeys).toBe('function');
    expect(typeof stageCase.hasListQueryKeys).toBe('function');
    expect(typeof stageCase.isListQueryKey).toBe('function');
    expect(typeof stageCase.buildQueryLandingIndex).toBe('function');
    expect(stageCase.QUERY_MERGED_REASON).toBe('页面存在筛选表单但功能点表缺少独立查询测试点');
  });

  it('族归一导出的行为与模块内一致（逐列键折叠为族键）', () => {
    expect(stageCase.foldCoverageKeys(['list.column.字段甲', 'list.column.字段乙'])).toEqual(['list.display']);
    expect(stageCase.familyOfKey('list.column.字段甲')?.familyKey).toBe('list.display');
  });

  it('查询落位导出的行为与模块内一致（族键归一 + 剥离不修改入参）', () => {
    // 查询族键归一：逐字段键 → 族键
    expect(stageCase.foldCoverageKeys(['query.field.院区'])).toEqual(['query.fields']);
    expect(stageCase.foldCoverageKeys(['list.query.field.院区'])).toEqual(['list.query']);
    // 查询族键识别
    expect(stageCase.isListQueryKey('list.query')).toBe(true);
    expect(stageCase.isListQueryKey('list.query.field.院区')).toBe(true);
    expect(stageCase.isListQueryKey('list.display')).toBe(false);
  });

  it('落位判定：同 base 下有独立查询测试点 ⇒ own_group；否则 ⇒ merged_into_list', () => {
    const featureTable = [[
      ['1', '功能性测试', '1.0.0', 'SYS', '检查室', '检查室', '检查室-查询检查室', '查询检查室', 'ROOM_01'],
      ['2', '功能性测试', '1.0.0', 'SYS', '检查室', '检查室', '检查室-检查室列表', '检查室列表', 'ROOM_02'],
    ]];
    const featureProfiles: FeatureProfile[] = [
      { featureId: 'ROOM_01', testPoint: '查询检查室', actionKind: 'query' },
      { featureId: 'ROOM_02', testPoint: '检查室列表', actionKind: 'list' },
    ];

    expect(stageCase.resolveQueryLanding({
      featureTable, featureProfiles, featureId: 'ROOM_02',
    })).toBe('own_group');

    expect(stageCase.resolveQueryLanding({
      featureTable: [[featureTable[0][1]]], featureProfiles, featureId: 'ROOM_02',
    })).toBe('merged_into_list');
  });
});
