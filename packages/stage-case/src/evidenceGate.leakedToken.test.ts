/**
 * @file evidenceGate.leakedToken.test.ts
 * @description 锁住「证据字段名含 DOM 机器标识符 ⇒ 该证据不可信」的判据。
 *
 * ⚠ 2026-11-13 真机事故：OA 采集器 label 链最后兜底是 DOM `name` 属性
 *   ⇒ 产出 cost-form / worked-form / empInfo-form 等字段名，
 *   实测 **43/79 行**用例含此类英文 token（用户原话「测试用例中出现不明英文」）。
 *
 * 本判据与 orchestrator 侧 `isLeakedToken` **同源**（stage-case 不依赖 orchestrator，就近内联一份）：
 *   orchestrator/src/featureEvidenceExplorer.ts:41 `isLeakedToken`
 *   stage-case/src/evidenceGate.ts:41 `isLeakedTokenName`
 *
 * ⚠ 两侧的**后果不同**，这是本测试要锁住的关键差别：
 *   · orchestrator（采集侧）：判为泄漏 ⇒ **丢弃该字段**（诚实降级，不伪装覆盖）
 *     ⇒ 必须用「页面上可见才算可读标签」判据，以免误杀英文 UI 的真实标签。
 *   · stage-case（证据门）：判为泄漏 ⇒ **该证据不可信 ⇒ 触发重新采集**
 *     ⇒ 无条件拦 kebab-case 是安全的（重新采集后这类字段不再入库）。
 */
import { describe, it, expect } from 'vitest';
import { gateFeatureEvidence } from './evidenceGate';
import type { FeatureEvidence } from '@test-platform/contracts';

function evidenceWithFields(names: string[]): FeatureEvidence {
  return {
    featureId: 'tp_01',
    actionKind: 'query',
    states: ['base'],
    fields: names.map((name, i) => ({
      ref: `f${i + 1}`,
      selector: `#f${i + 1}`,
      name,
      inputType: 'text',
    })) as FeatureEvidence['fields'],
    tables: [],
    actionEntries: [],
    evidenceLevel: 'observed',
  } as unknown as FeatureEvidence;
}

describe('evidenceGate：字段名 DOM 标识符 ⇒ 证据不可信', () => {
  it('kebab-case 字段名被判为泄漏（真机事故形态）', () => {
    const res = gateFeatureEvidence('tp_01', undefined, evidenceWithFields(['cost-form']));
    expect(res.consistent).toBe(false);
    expect(res.reasons.join(' ')).toContain('DOM token 泄漏');
  });

  it('snake_case 字段名同样被判为泄漏', () => {
    const res = gateFeatureEvidence('tp_01', undefined, evidenceWithFields(['cost_form']));
    expect(res.consistent).toBe(false);
  });

  it('纯英文标识符（theSelect / userName）判定不回归', () => {
    expect(gateFeatureEvidence('tp_01', undefined, evidenceWithFields(['theSelect'])).consistent).toBe(false);
    expect(gateFeatureEvidence('tp_01', undefined, evidenceWithFields(['userName'])).consistent).toBe(false);
  });

  it('中文可读字段名不得被判为泄漏', () => {
    const res = gateFeatureEvidence('tp_01', undefined, evidenceWithFields(['流程名称', '合同编号']));
    expect(res.reasons.join(' ')).not.toContain('DOM token 泄漏');
  });
});
