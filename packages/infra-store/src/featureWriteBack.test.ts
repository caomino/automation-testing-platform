/**
 * @file featureWriteBack.test.ts
 * @description 功能点表写回策略的回归测试（B-4：探索失败把空壳功能点写回，污染功能点表）。
 *
 * 真实事故（OA 项目，批次 batch_2310cfaa，2026-11-13 真机取证）：
 *   一次未登录 / 会话失效的二次探索把**导航残渣**当成功能点写回 ⇒
 *   功能点表 138 行、其中 84 行是**空壳**（fields/tables/actionEntries/coverageKeys 全空），
 *   把本该生成用例的功能点一起拖成 needs_review（81/138）⇒ 覆盖率分母被稀释。
 *
 * 判据只用**结构事实**（证据有没有可观测内容 / 入口有没有定位成功），
 * 绝不看功能点名称 / 类名 / 中文文案 ⇒ 测试里用「中性造数」与「改名造数」两套数据，
 * 断言结论完全一致（改名不变性）。
 */
import { describe, expect, it } from 'vitest';
import type { FeatureArtifactV2, FeatureEvidence, FeatureRow } from '@test-platform/contracts';
import {
  hasLocatedEntry,
  hasObservableContent,
  isShellFeaturePoint,
  planFeatureWriteBack,
} from './featureWriteBack.js';

/** 造一行九列功能点（testPointId 在第 9 列，索引 8）。 */
function featureRow(testPointId: string, label = '占位'): FeatureRow {
  return ['1', '功能性测试', '1.0.0', '某系统', '主模块', '子模块', '功能点', label, testPointId];
}

/** 造一份「有可观测内容」的证据（观察到字段 ⇒ 真实功能点）。 */
function observedEvidence(featureId: string): FeatureEvidence {
  return {
    featureId,
    actionKind: 'query',
    states: ['base'],
    fields: [{ name: '字段甲', ref: 'f1', selector: '#f1' }],
    tables: [],
    actionEntries: [],
    containers: [],
    evidenceLevel: 'observed',
    coverageKeys: ['query.field.字段甲'],
    needsReview: false,
    uncovered: [],
  };
}

/** 造一份「空壳」证据（探索失败：有条目但无任何可观测内容，也未定位到页面）。 */
function shellEvidence(featureId: string): FeatureEvidence {
  return {
    featureId,
    actionKind: 'query',
    states: [],
    fields: [],
    tables: [],
    actionEntries: [],
    containers: [],
    evidenceLevel: 'needs_review',
    coverageKeys: [],
    needsReview: true,
    reviewReason: '探索失败：本轮未能采集到该功能点的可观测内容',
    uncovered: [{ kind: 'no_safe_sample', reason: '探索失败' }],
  };
}

/** 造一份 v2 artifact。 */
function artifactOf(rows: FeatureRow[], evidence: Record<string, FeatureEvidence> = {}): FeatureArtifactV2 {
  return {
    version: 2,
    table: [rows],
    featurePaths: {},
    featureProfiles: [],
    featureEvidence: evidence,
    provenance: [],
    designSources: [],
  };
}

/** 取 artifact 里的功能点 ID 列表。 */
function idsOf(artifact: FeatureArtifactV2): string[] {
  return artifact.table.flat().map((row) => row[8]);
}

describe('功能点写回策略 — 结构判据', () => {
  it('有可观测内容（字段/表格/动作入口/页面状态/结构化设计）⇒ 不是空壳', () => {
    expect(hasObservableContent(observedEvidence('A'))).toBe(true);
    expect(hasObservableContent(shellEvidence('A'))).toBe(false);
    expect(hasObservableContent(undefined)).toBe(false);
  });

  it('入口定位成功（证据里落到真实页面 pageUrl）⇒ 不是空壳', () => {
    const located = shellEvidence('A');
    expect(isShellFeaturePoint(located)).toBe(true);
    located.pageUrl = 'https://example.invalid/page';
    expect(hasLocatedEntry(located)).toBe(true);
    expect(isShellFeaturePoint(located)).toBe(false);
  });

  it('动作自身的伪地址（javascript:void(0) / logout 等）不算「入口已定位」⇒ 仍是空壳', () => {
    // 实测：真实库里 8 条空壳证据带着这类伪地址 —— 它们是导航残渣，不是页面。
    const pseudo = shellEvidence('A');
    pseudo.pageUrl = 'javascript:void(0)';
    expect(hasLocatedEntry(pseudo)).toBe(false);
    expect(isShellFeaturePoint(pseudo)).toBe(true);

    const bare = shellEvidence('A');
    bare.pageUrl = 'logout';
    expect(hasLocatedEntry(bare)).toBe(false);
    expect(isShellFeaturePoint(bare)).toBe(true);
  });

  it('单页应用的 hash 路由也是真实页面 ⇒ 算「入口已定位」', () => {
    const spa = shellEvidence('A');
    spa.pageUrl = '#/system/user';
    expect(hasLocatedEntry(spa)).toBe(true);
    expect(isShellFeaturePoint(spa)).toBe(false);
  });

  it('站内相对路径也是真实页面 ⇒ 算「入口已定位」', () => {
    const relative = shellEvidence('A');
    relative.pageUrl = '/system/user';
    expect(hasLocatedEntry(relative)).toBe(true);
    expect(isShellFeaturePoint(relative)).toBe(false);
  });

  it('没有任何证据条目 ⇒ 不是空壳（属于「尚未评估」，首次探索新增功能点必须能写回）', () => {
    expect(isShellFeaturePoint(undefined)).toBe(false);
  });
});

describe('功能点写回策略 — 源头治理：空壳功能点不写回', () => {
  it('证据为空壳的功能点行不写回功能点表，有内容的功能点行照常写回', () => {
    const incoming = artifactOf(
      [featureRow('OA_GOOD_01'), featureRow('OA_SHELL_01')],
      { OA_GOOD_01: observedEvidence('OA_GOOD_01'), OA_SHELL_01: shellEvidence('OA_SHELL_01') },
    );

    const plan = planFeatureWriteBack(undefined, incoming);

    expect(idsOf(plan.artifact)).toEqual(['OA_GOOD_01']);
    expect(plan.droppedShellIds).toEqual(['OA_SHELL_01']);
  });

  it('空壳证据即使带 reviewReason 也照样不写回（判据只看结构，不看文案）', () => {
    const shell = shellEvidence('OA_SHELL_01');
    shell.reviewReason = '未登录：入口落在登录页。请在弹出的 Chrome 窗口中完成登录';
    const incoming = artifactOf([featureRow('OA_SHELL_01')], { OA_SHELL_01: shell });

    const plan = planFeatureWriteBack(undefined, incoming);

    expect(idsOf(plan.artifact)).toEqual([]);
    expect(plan.droppedShellIds).toEqual(['OA_SHELL_01']);
  });

  it('空壳功能点的证据条目仍留在 artifact 里（下次写回据此继续剔除，空壳不复活）', () => {
    const incoming = artifactOf([featureRow('OA_SHELL_01')], { OA_SHELL_01: shellEvidence('OA_SHELL_01') });

    const plan = planFeatureWriteBack(undefined, incoming);

    expect(Object.keys(plan.artifact.featureEvidence ?? {})).toEqual(['OA_SHELL_01']);
  });

  it('真正的新功能点（尚无证据）仍可写回 —— 首次探索新增功能点不被破坏', () => {
    const incoming = artifactOf([featureRow('OA_NEW_01')]);

    const plan = planFeatureWriteBack(undefined, incoming);

    expect(idsOf(plan.artifact)).toEqual(['OA_NEW_01']);
    expect(plan.droppedShellIds).toEqual([]);
  });
});

describe('功能点写回策略 — 增量保留：已有好功能点不得清空', () => {
  it('本轮采集到空壳时，库里已有的好证据不被空壳覆盖（不得清空）', () => {
    const existing = artifactOf([featureRow('OA_GOOD_01')], { OA_GOOD_01: observedEvidence('OA_GOOD_01') });
    const incoming = artifactOf(
      [featureRow('OA_GOOD_01'), featureRow('OA_SHELL_01')],
      { OA_GOOD_01: shellEvidence('OA_GOOD_01'), OA_SHELL_01: shellEvidence('OA_SHELL_01') },
    );

    const plan = planFeatureWriteBack(existing, incoming);

    expect(idsOf(plan.artifact)).toEqual(['OA_GOOD_01']);
    expect(hasObservableContent(plan.artifact.featureEvidence?.OA_GOOD_01)).toBe(true);
  });

  it('本轮采到新内容时，库里的旧内容必须被本轮覆盖（不得生成陈旧用例）', () => {
    const existing = artifactOf([featureRow('OA_F_01')], { OA_F_01: observedEvidence('OA_F_01') });
    const fresh = observedEvidence('OA_F_01');
    fresh.fields = [{ name: '字段乙', ref: 'f2', selector: '#f2' }];
    const incoming = artifactOf([featureRow('OA_F_01')], { OA_F_01: fresh });

    const plan = planFeatureWriteBack(existing, incoming);

    expect(plan.artifact.featureEvidence?.OA_F_01?.fields?.[0]?.name).toBe('字段乙');
  });

  it('同一代里、本次没重新采到的好功能点仍留在表里（增量保留）', () => {
    const existing = artifactOf(
      [featureRow('OA_GOOD_01'), featureRow('OA_OLD_GOOD_02')],
      { OA_GOOD_01: observedEvidence('OA_GOOD_01'), OA_OLD_GOOD_02: observedEvidence('OA_OLD_GOOD_02') },
    );
    // 本次只重新采到了 OA_GOOD_01（且采到空壳）；OA_OLD_GOOD_02 本次完全没提到。
    const incoming = artifactOf(
      [featureRow('OA_GOOD_01')],
      { OA_GOOD_01: shellEvidence('OA_GOOD_01') },
    );

    const plan = planFeatureWriteBack(existing, incoming);

    expect(idsOf(plan.artifact)).toContain('OA_OLD_GOOD_02');
    expect(plan.retainedIds).toContain('OA_OLD_GOOD_02');
    expect(hasObservableContent(plan.artifact.featureEvidence?.OA_OLD_GOOD_02)).toBe(true);
  });

  it('本轮明确提到过的功能点以本轮为准（用户在屏②手工删掉的行不复活）', () => {
    const existing = artifactOf([featureRow('OA_GOOD_01')], { OA_GOOD_01: observedEvidence('OA_GOOD_01') });
    // 本轮提到了 OA_GOOD_01（证据里仍有它），但表里没有它 ⇒ 用户显式删除 ⇒ 不保留。
    const incoming = artifactOf([], { OA_GOOD_01: observedEvidence('OA_GOOD_01') });

    const plan = planFeatureWriteBack(existing, incoming);

    expect(idsOf(plan.artifact)).toEqual([]);
    expect(plan.retainedIds).toEqual([]);
  });

  it('换代（ID 集合完全不相交）⇒ 不保留旧代行，交给换代失效逻辑处理', () => {
    const existing = artifactOf([featureRow('OA_OLD_01')], { OA_OLD_01: observedEvidence('OA_OLD_01') });
    const incoming = artifactOf([featureRow('OA_NEW_01')], { OA_NEW_01: observedEvidence('OA_NEW_01') });

    const plan = planFeatureWriteBack(existing, incoming);

    expect(idsOf(plan.artifact)).toEqual(['OA_NEW_01']);
    expect(plan.retainedIds).toEqual([]);
  });
});

describe('功能点写回策略 — 改名不变性（零系统指纹）', () => {
  it('功能点名称 / 系统名 / 模块名全改 ⇒ 结论完全一致', () => {
    const build = (label: string) => {
      const existing = artifactOf(
        [
          ['1', '功能性测试', '1.0.0', label, '主模块', '子模块', '功能点', '测试点', 'OA_GOOD_01'],
          ['2', '功能性测试', '1.0.0', label, '主模块', '子模块', '功能点', '测试点', 'OA_SHELL_01'],
        ] as FeatureRow[],
        { OA_GOOD_01: observedEvidence('OA_GOOD_01'), OA_SHELL_01: shellEvidence('OA_SHELL_01') },
      );
      const incoming = artifactOf(
        [
          ['1', '功能性测试', '1.0.0', label, '主模块', '子模块', '功能点', '测试点', 'OA_GOOD_01'],
          ['2', '功能性测试', '1.0.0', label, '主模块', '子模块', '功能点', '测试点', 'OA_SHELL_01'],
        ] as FeatureRow[],
        { OA_GOOD_01: shellEvidence('OA_GOOD_01'), OA_SHELL_01: shellEvidence('OA_SHELL_01') },
      );
      const plan = planFeatureWriteBack(existing, incoming);
      return {
        kept: idsOf(plan.artifact),
        dropped: plan.droppedShellIds,
        retained: plan.retainedIds,
      };
    };

    const neutral = build('中性系统');
    const renamed = build('另一个完全不同的系统名');

    expect(renamed).toEqual(neutral);
    expect(neutral.dropped).toEqual(['OA_SHELL_01']);
  });
});

describe('功能点写回策略 — 溯源行号重映射', () => {
  it('剔除空壳行后，溯源的 featureRowIndex 重新对齐到新行序', () => {
    const incoming: FeatureArtifactV2 = {
      version: 2,
      table: [[featureRow('OA_GOOD_01'), featureRow('OA_SHELL_01'), featureRow('OA_GOOD_02')]],
      featurePaths: {},
      featureProfiles: [],
      featureEvidence: {
        OA_GOOD_01: observedEvidence('OA_GOOD_01'),
        OA_SHELL_01: shellEvidence('OA_SHELL_01'),
        OA_GOOD_02: observedEvidence('OA_GOOD_02'),
      },
      provenance: [
        { provenanceId: 'FP-1', featureRowIndex: 0, source: 'exploration', confirmed: false },
        { provenanceId: 'FP-2', featureRowIndex: 1, source: 'exploration', confirmed: false },
        { provenanceId: 'FP-3', featureRowIndex: 2, source: 'exploration', confirmed: false },
      ],
      designSources: [],
    };

    const plan = planFeatureWriteBack(undefined, incoming);

    expect(idsOf(plan.artifact)).toEqual(['OA_GOOD_01', 'OA_GOOD_02']);
    expect(plan.artifact.provenance?.map((p) => [p.provenanceId, p.featureRowIndex])).toEqual([
      ['FP-1', 0],
      ['FP-3', 1],
    ]);
  });
});
