/**
 * @file featureWriteBack.confirmed.test.ts
 * @description 2026-11-14 真机事故回归：用户的「整体确认」写回被空壳治理误删。
 *
 * 事故：屏③ 功能点审核显示 25 行，点「✓ 整体确认」后
 *   `PUT /feature-artifact` → `planFeatureWriteBack` 把 21 行「有证据但无可观测内容」
 *   的空壳行剔除 ⇒ 功能点表 25→4 行，随后屏④「全部生成」只生成 4 组 7 步；
 *   OA 更严重：85 行全被剔光（0 行），代际判定因分母为空而跳过（假通过）。
 *
 * 契约：`orchestrator/src/index.ts` —— "The submitted confirmed table is the only
 * authoritative case input." 用户明确确认过的行不得被自动治理删除。
 */
import { describe, expect, it } from 'vitest';
import type { FeatureArtifactV2, FeatureEvidence, FeatureProvenance, FeatureRow } from '@test-platform/contracts';
import { planFeatureWriteBack } from './featureWriteBack.js';

function row(id: string): FeatureRow {
  return ['1', '功能性测试', '1.0.0', '某系统', '主模块', '子模块', '功能点', '占位', id];
}
function observed(id: string): FeatureEvidence {
  return {
    featureId: id, actionKind: 'query', states: ['base'],
    fields: [{ name: '字段甲', ref: 'f1', selector: '#f1' }],
    tables: [], actionEntries: [], containers: [],
    evidenceLevel: 'observed', coverageKeys: ['query.field.字段甲'],
    needsReview: false, uncovered: [],
  };
}
function shell(id: string): FeatureEvidence {
  return {
    featureId: id, actionKind: 'query', states: [], fields: [], tables: [],
    actionEntries: [], containers: [], evidenceLevel: 'needs_review',
    coverageKeys: [], needsReview: true, reviewReason: '探索失败', uncovered: [],
  };
}
function provenance(rows: FeatureRow[], confirmed: boolean): FeatureProvenance[] {
  return rows.map((r, i) => ({
    provenanceId: `FP-${i + 1}`,
    featureRowIndex: i,
    source: 'manual' as const,
    confirmed,
  }));
}
function artifact(rows: FeatureRow[], evidence: Record<string, FeatureEvidence>, pv: FeatureProvenance[]): FeatureArtifactV2 {
  return {
    version: 2, table: [rows], featurePaths: {}, featureProfiles: [],
    featureEvidence: evidence, provenance: pv, designSources: [],
  };
}

describe('planFeatureWriteBack — 用户整体确认的行是权威输入', () => {
  it('⭐ 25 行里 21 行是空壳证据，但全部 confirmed=true ⇒ 25 行全部写回，零剔除', () => {
    const rows = Array.from({ length: 25 }, (_, i) => row(`SYS_MOD_${String(i + 1).padStart(2, '0')}`));
    const evidence: Record<string, FeatureEvidence> = {};
    rows.forEach((r, i) => { evidence[r[8]] = i < 4 ? observed(r[8]) : shell(r[8]); });
    const plan = planFeatureWriteBack(null, artifact(rows, evidence, provenance(rows, true)));
    const persisted = plan.artifact.table.flat();
    expect(persisted).toHaveLength(25);
    expect(plan.droppedShellIds).toEqual([]);
    expect(persisted.map((r) => r[8])).toEqual(rows.map((r) => r[8]));
  });

  it('⛔ 未确认（confirmed=false，二次探索写回）⇒ 空壳仍被剔除，治理策略不回归', () => {
    const rows = Array.from({ length: 5 }, (_, i) => row(`SYS_MOD_${String(i + 1).padStart(2, '0')}`));
    const evidence: Record<string, FeatureEvidence> = {};
    rows.forEach((r, i) => { evidence[r[8]] = i < 2 ? observed(r[8]) : shell(r[8]); });
    const plan = planFeatureWriteBack(null, artifact(rows, evidence, provenance(rows, false)));
    expect(plan.artifact.table.flat()).toHaveLength(2);
    expect(plan.droppedShellIds).toHaveLength(3);
  });

  it('只确认了部分行 ⇒ 被确认的空壳行保留，未确认的空壳行仍剔除', () => {
    const rows = Array.from({ length: 4 }, (_, i) => row(`SYS_MOD_${String(i + 1).padStart(2, '0')}`));
    const evidence: Record<string, FeatureEvidence> = {};
    rows.forEach((r) => { evidence[r[8]] = shell(r[8]); });
    const pv = rows.map((r, i) => ({
      provenanceId: `FP-${i + 1}`, featureRowIndex: i,
      source: 'manual' as const, confirmed: i < 2,
    }));
    const plan = planFeatureWriteBack(null, artifact(rows, evidence, pv));
    expect(plan.artifact.table.flat().map((r) => r[8])).toEqual(['SYS_MOD_01', 'SYS_MOD_02']);
    expect(plan.droppedShellIds).toEqual(['SYS_MOD_03', 'SYS_MOD_04']);
  });

  it('provenance 缺失时保持原治理行为（不因新增判据而误放行）', () => {
    const rows = [row('SYS_MOD_01'), row('SYS_MOD_02')];
    const evidence = { SYS_MOD_01: observed('SYS_MOD_01'), SYS_MOD_02: shell('SYS_MOD_02') };
    const plan = planFeatureWriteBack(null, artifact(rows, evidence, []));
    expect(plan.artifact.table.flat()).toHaveLength(1);
    expect(plan.droppedShellIds).toEqual(['SYS_MOD_02']);
  });
});
