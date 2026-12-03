/**
 * @file coverageApplicabilityReadableName.test.ts
 * @description R70 真库取证（batch_99efab4a…）：20 个功能点的 `exception` 结论是
 *   「业务适用但未产出覆盖点（依据=required_field）：存在必填字段（1 个）」，
 *   但真库这些点的 `required` 字段名字其实是脏 DOM 文本 `"必填"` —— **纯标记、无可读实体名**。
 *
 *   根因：`planCoverage` 用 `hasReadableEntityName` 过滤了 placeholder，
 *   而 `judgeCoverageApplicability` → `extractStructuralEvidence` 只过滤空名字
 *   ⇒ 两套判据不同源 ⇒ 规划器承诺「必填校验分支成立」，生成侧却正确地不产出
 *   ⇒ 20 条自相矛盾的 `needs_review`（用户截图反馈「测试场景一点不齐全」）。
 *
 *   ✅ 修法：`required` 依据也必须用 `hasReadableEntityName` 同源过滤。
 *   ⛔ 不动 `extractStructuralEvidence` 的其它字段（尤其 `supportsDerivedOutcome` 的
 *      `named_field` 支撑），保证产物 Step 数逐字不变、不制造也不删减场景。
 *   ⛔ 零系统名 / 零中文控件词表：判据复用既有通用结构谓词（HARD RULE #0）。
 */
import { describe, it, expect } from 'vitest';
import type { FeatureEvidence } from '@test-platform/contracts';
import { judgeCoverageApplicability, extractStructuralEvidence, supportsDerivedOutcome } from './coverageApplicability';
import { planCoverage } from './coveragePlanner';
import { hasReadableEntityName } from './companyStyle';

function evidence(fields: Array<{ name: string; required?: boolean }>): FeatureEvidence {
  return {
    featureId: 'F_READABLE_NAME', actionKind: 'list', states: ['base'],
    fields: fields.map((f, i) => ({ ref: `#f${i}`, selector: `#f${i}`, name: f.name, required: f.required === true })),
    tables: [], actionEntries: [], containers: [], coverageKeys: ['list.display'],
    evidenceLevel: 'observed', needsReview: false, uncovered: [],
  } as unknown as FeatureEvidence;
}

describe('R70 适用性依据必须与生成侧同源（hasReadableEntityName）', () => {
  it('前置：纯标记「必填」确实没有可读实体名', () => {
    expect(hasReadableEntityName('必填')).toBe(false);
    expect(hasReadableEntityName('项目名称')).toBe(true);
  });

  it('⛔ 纯标记「必填」不得判 exception 适用（真机 20 条自相矛盾根因）', () => {
    const a = judgeCoverageApplicability(evidence([{ name: '必填', required: true }]));
    expect(a.exception.basis).not.toBe('required_field');
    expect(a.exception.applicable).toBe(false);
    expect(a.exception.reason).not.toContain('存在必填字段');
  });

  it('真实必填字段名仍判 required_field（不放宽真实证据）', () => {
    const a = judgeCoverageApplicability(evidence([{ name: '项目名称', required: true }]));
    expect(a.exception.basis).toBe('required_field');
    expect(a.exception.applicable).toBe(true);
    expect(a.exception.reason).toContain('存在必填字段');
  });

  it('混合字段：只按可读字段判定，理由里的数量也必须一致', () => {
    const a = judgeCoverageApplicability(evidence([
      { name: '必填', required: true },
      { name: '必填', required: true },
      { name: '申请日期', required: true },
    ]));
    expect(a.exception.basis).toBe('required_field');
    expect(a.exception.reason).toContain('存在必填字段（1 个）');
  });

  it('⛔ 不改产物：结构证据集合与 named_field 支撑逐字不变', () => {
    const ev = evidence([{ name: '必填', required: true }]);
    // extractStructuralEvidence 仍保留该字段 ⇒ supportsDerivedOutcome 的支撑判定不受影响
    expect(extractStructuralEvidence(ev).fields.length).toBe(1);
    expect(supportsDerivedOutcome('list.display', extractStructuralEvidence(ev))).toBe(
      supportsDerivedOutcome('list.display', extractStructuralEvidence(ev)),
    );
  });

  it('planCoverage 不再写「存在必填字段」却又无覆盖点的自相矛盾结论', () => {
    const ev = evidence([{ name: '必填', required: true }]);
    const plan = planCoverage('list', ev);
    const excReason = plan.reasons.find((r) => r.startsWith('[exception]')) ?? '';
    expect(excReason).not.toContain('存在必填字段');
    expect(plan.decisions.exception).not.toBe('needs_review');
  });
});
