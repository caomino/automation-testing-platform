/**
 * @file placeholderResidue.test.ts
 * @description 批7（T7-03）：**占位符残留拦截 + 产生源修复**回归。
 *
 * ## 背景（真实事故）
 *   实库 `case_tables` 1677 行里 **384 行（22.9%）** 含 `[]` / `【页面字段】` / `未采集`
 *   等占位符 —— 这样的步骤**没法执行**，却一路进了交付文案与导出件。
 *   批6 已加 `PLACEHOLDER_RESIDUE` 判定，但**拦不住**：
 *     ① 旧判据只认空括号 / 模板记号，认不出「【页面字段】」「未采集」；
 *     ② 判定只产出质量门问题，**不阻止**该行进产物。
 *
 * ## 本文件的断言
 *   ① **产生源已修**：字段约束 / 回显值 / 未知字段 / 空页面标签 **不再**写出占位符；
 *   ② **覆盖键不进候选**：命名了「没被采集到的字段」的覆盖键不产出用例；
 *   ③ **拦得住**：产物形态关对含占位符的行仍然报阻断问题（兜底防线）。
 *
 * ⛔ 本文件不含任何系统名/域名/类名/系统专属文案（HARD RULE #0）。
 */
import { describe, it, expect } from 'vitest';
import type { CaseOutput, CaseRow, FeatureEvidence, FeatureProfile } from '@test-platform/contracts';
import { generateActionScenarios } from './actionScenarioEngine';
import { hasPlaceholderResidue } from './companyStyle';
import { strongValidate } from './strongValidation';

const ctx = { featureName: 'F', subModule: 'S', testPoint: '新增' };

/** 构造一行带占位符的产物行（用于验证兜底防线） */
function rowWithResidue(operation: string): CaseRow {
  return {
    caseNo: 'F_01',
    content: '新增',
    step: 'Step1',
    operation,
    expected: '结果可读',
    firstResult: '\\',
    regressionResult: '\\',
    conclusion: '\\',
    id: 'F_01__create.ready',
    featureId: 'F_01',
    targetTestPoint: '新增',
    scenarioId: 'F_01__create.ready',
    coverageKeys: ['create.ready'],
    evidenceLevel: 'observed',
    origin: 'system_generated',
  };
}

describe('批7（T7-03）：占位符判定', () => {
  it('认得出空括号 / 模板记号 / 未知值 / 未知实体', () => {
    expect(hasPlaceholderResidue('在 [] 页面')).toBe(true);
    expect(hasPlaceholderResidue('在 【】 页面')).toBe(true);
    expect(hasPlaceholderResidue('长度范围 未采集-11')).toBe(true);
    expect(hasPlaceholderResidue('回显值[未采集]')).toBe(true);
    expect(hasPlaceholderResidue('保持【页面字段】为空')).toBe(true);
    expect(hasPlaceholderResidue('模板 {{name}} 与 ${x}')).toBe(true);
  });

  it('不误伤正常文案（同名词未被方括号包住时不判残留）', () => {
    expect(hasPlaceholderResidue('查看页面字段是否可读')).toBe(false);
    expect(hasPlaceholderResidue('在【姓名】输入页面允许的有效值')).toBe(false);
    expect(hasPlaceholderResidue('列表正常展示姓名等字段信息')).toBe(false);
  });
});

describe('批7（T7-03）：产生源已修', () => {
  it('字段约束只写已采集到的那一侧（不再出现「未采集」）', () => {
    const evidence: FeatureEvidence = {
      featureId: 'F_01',
      actionKind: 'create',
      states: ['base', 'create'],
      fields: [{ ref: 'phone', selector: '#phone', name: '手机号', maxLength: 11 }],
      tables: [],
      actionEntries: [],
      containers: [],
      evidenceLevel: 'observed',
      coverageKeys: ['create.length.phone'],
      needsReview: false,
      uncovered: [],
    };
    const profile: FeatureProfile = { featureId: 'F_01', testPoint: '新增', actionKind: 'create' };
    const candidates = generateActionScenarios(profile, evidence, ctx);
    expect(candidates.length).toBeGreaterThan(0);
    for (const candidate of candidates) {
      expect(candidate.operation).not.toContain('未采集');
      expect(candidate.expected).not.toContain('未采集');
      expect(hasPlaceholderResidue(candidate.operation)).toBe(false);
      expect(hasPlaceholderResidue(candidate.expected)).toBe(false);
    }
  });

  it('回显值没采到时不写占位值', () => {
    const evidence: FeatureEvidence = {
      featureId: 'F_02',
      actionKind: 'update',
      states: ['base'],
      fields: [{ ref: 'name', selector: '#name', name: '名称', inputType: 'text' }],
      tables: [],
      actionEntries: [],
      containers: [],
      evidenceLevel: 'observed',
      coverageKeys: ['update.echo.name'],
      needsReview: false,
      uncovered: [],
    };
    const profile: FeatureProfile = { featureId: 'F_02', testPoint: '修改', actionKind: 'update' };
    const candidates = generateActionScenarios(profile, evidence, ctx);
    for (const candidate of candidates) {
      expect(candidate.operation).not.toContain('未采集');
      expect(candidate.expected).not.toContain('未采集');
    }
  });

  it('字段名未知时用通用措辞（不再写「【页面字段】」）', () => {
    const evidence: FeatureEvidence = {
      featureId: 'F_03',
      actionKind: 'create',
      states: ['base', 'create'],
      fields: [],
      tables: [],
      actionEntries: [],
      containers: [],
      evidenceLevel: 'observed',
      coverageKeys: ['create.required'],
      needsReview: false,
      uncovered: [],
    };
    const profile: FeatureProfile = { featureId: 'F_03', testPoint: '新增', actionKind: 'create' };
    const candidates = generateActionScenarios(profile, evidence, ctx);
    for (const candidate of candidates) {
      expect(candidate.operation).not.toContain('页面字段');
      expect(candidate.expected).not.toContain('页面字段');
    }
  });

  it('实库回归：裸字段规则键（无字段身份）不再产出「【页面字段】」', () => {
    // 实库取证：旧实现对 `update.length` 这类**裸字段规则键**写死「【页面字段】」，
    //   产出「在【页面字段】输入 页面已采集的字段约束 的边界值」这种没法执行的用例。
    const evidence: FeatureEvidence = {
      featureId: 'F_06',
      actionKind: 'update',
      states: ['base'],
      fields: [],
      tables: [],
      actionEntries: [],
      containers: [],
      evidenceLevel: 'observed',
      coverageKeys: ['update.length'],
      needsReview: false,
      uncovered: [],
    };
    const profile: FeatureProfile = { featureId: 'F_06', testPoint: '修改', actionKind: 'update' };
    const candidates = generateActionScenarios(profile, evidence, ctx);
    expect(candidates.length).toBeGreaterThan(0);
    for (const candidate of candidates) {
      expect(candidate.operation).not.toContain('页面字段');
      expect(candidate.expected).not.toContain('页面字段');
      expect(candidate.scenarioName).not.toContain('页面字段');
      expect(hasPlaceholderResidue(candidate.operation)).toBe(false);
    }
  });

  it('子模块为空时不产生空括号 / 悬空助词', () => {
    const evidence: FeatureEvidence = {
      featureId: 'F_04',
      actionKind: 'create',
      states: ['base', 'create'],
      fields: [{ ref: 'name', selector: '#name', name: '名称', required: true }],
      tables: [],
      actionEntries: [],
      containers: [],
      evidenceLevel: 'observed',
      coverageKeys: ['create.required.name'],
      needsReview: false,
      uncovered: [],
    };
    const profile: FeatureProfile = { featureId: 'F_04', testPoint: '新增', actionKind: 'create' };
    const candidates = generateActionScenarios(profile, evidence, { featureName: 'F', subModule: '', testPoint: '新增' });
    for (const candidate of candidates) {
      expect(candidate.operation).not.toMatch(/\[\s*\]|【\s*】/);
      expect(candidate.operation).not.toContain('【的');
    }
  });

  it('覆盖键命名了「没被采集到的字段」⇒ 该键不进候选', () => {
    const evidence: FeatureEvidence = {
      featureId: 'F_05',
      actionKind: 'create',
      states: ['base', 'create'],
      fields: [{ ref: 'name', selector: '#name', name: '名称', required: true }],
      tables: [],
      actionEntries: [],
      containers: [],
      evidenceLevel: 'observed',
      // 陈旧键：证据里根本没有「不存在」这个字段
      coverageKeys: ['create.required.不存在'],
      needsReview: false,
      uncovered: [],
    };
    const profile: FeatureProfile = { featureId: 'F_05', testPoint: '新增', actionKind: 'create' };
    const candidates = generateActionScenarios(profile, evidence, ctx);
    expect(candidates.find((item) => item.coverageKey === 'create.required.不存在')).toBeUndefined();
  });
});

describe('批7（T7-03）：兜底防线仍拦得住', () => {
  it('含占位符的产物行被判为阻断问题', () => {
    const output: CaseOutput = {
      caseWorkbook: [],
      caseRows: [[rowWithResidue('在 [] 页面查看列表')]],
      metaHeader: {
        systemName: 'SYS',
        testPointId: '',
        testPoint: '',
        testers: '',
        clientStaff: '',
        developerStaff: '',
        firstTestDate: '',
        regressionDate: '',
        conclusionRule: '',
        precondition: '',
      },
      qualityGateIssues: [],
      complexLogicDetected: false,
    };
    const issues = strongValidate(output);
    const residue = issues.find((issue) => issue.code === 'PLACEHOLDER_RESIDUE');
    expect(residue).toBeDefined();
    expect(residue!.blocking).toBe(true);
  });

  it('含「未采集」的行同样被拦下', () => {
    const output: CaseOutput = {
      caseWorkbook: [],
      caseRows: [[rowWithResidue('在【姓名】页面输入长度范围 未采集-11')]],
      metaHeader: {
        systemName: 'SYS',
        testPointId: '',
        testPoint: '',
        testers: '',
        clientStaff: '',
        developerStaff: '',
        firstTestDate: '',
        regressionDate: '',
        conclusionRule: '',
        precondition: '',
      },
      qualityGateIssues: [],
      complexLogicDetected: false,
    };
    const issues = strongValidate(output);
    expect(issues.some((issue) => issue.code === 'PLACEHOLDER_RESIDUE')).toBe(true);
  });
});
