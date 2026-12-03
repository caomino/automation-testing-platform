/**
 * @file coverageApplicability.test.ts
 * @description 批5 · T5-01：五类覆盖维度**适用性矩阵**的单元测试。
 *
 * ## 钉死的性质
 * ① 五维逐维判定：normal 恒适用；boundary 依赖字段级约束证据；exception 依赖必填字段 / 可写动作；
 *    process 与 permission **默认不适用**（金标准 0 覆盖，决策 Q-D）。
 * ② 判据只用**结构性质**，⛔ 不含任何控件中文文案清单。
 * ③ 覆盖键的维度 / 极性 / 性质分类与结构支持判定在**任意系统**上成立。
 */
import { describe, expect, it } from 'vitest';
import type { FeatureEvidence } from '@test-platform/contracts';
import {
  classifyCoverageDimension,
  extractStructuralEvidence,
  fieldNameOfCoverageKey,
  hasFormAbandonPath,
  judgeCoverageApplicability,
  natureOfCoverageKey,
  polarityOfCoverageKey,
  polarityRank,
  supportsDerivedOutcome,
} from './coverageApplicability';

function evidenceOf(overrides: Partial<FeatureEvidence> = {}): FeatureEvidence {
  return {
    featureId: 'APPLICABILITY',
    actionKind: 'create',
    states: ['base'],
    fields: [],
    tables: [],
    actionEntries: [],
    containers: [],
    evidenceLevel: 'observed',
    coverageKeys: [],
    needsReview: false,
    uncovered: [],
    ...overrides,
  } as unknown as FeatureEvidence;
}

function fieldOf(name: string, extra: Record<string, unknown> = {}): FeatureEvidence['fields'][number] {
  return { ref: name, selector: `#${name}`, name, ...extra } as unknown as FeatureEvidence['fields'][number];
}

describe('T5-01：五类覆盖维度的适用性矩阵', () => {
  it('normal 维度总是适用（与证据无关）', () => {
    const empty = judgeCoverageApplicability(evidenceOf());
    expect(empty.normal.applicable).toBe(true);
    expect(empty.normal.basis).toBe('always');

    const rich = judgeCoverageApplicability(
      evidenceOf({
        fields: [fieldOf('名称', { required: true, maxLength: 20 })],
        states: ['base', 'create'],
      }),
    );
    expect(rich.normal.applicable).toBe(true);
  });

  it('boundary 维度：有字段级约束证据才适用', () => {
    const none = judgeCoverageApplicability(evidenceOf({ fields: [fieldOf('名称')] }));
    expect(none.boundary.applicable).toBe(false);
    expect(none.boundary.basis).toBe('none');

    // 六种约束属性，任意一种存在即适用
    const constraints: Record<string, unknown>[] = [
      { minLength: 1 },
      { maxLength: 10 },
      { minimum: 0 },
      { maximum: 100 },
      { pattern: '^\\d+$' },
      { options: ['甲', '乙'] },
    ];
    for (const constraint of constraints) {
      const plan = judgeCoverageApplicability(
        evidenceOf({ fields: [fieldOf('名称', constraint)] }),
      );
      expect(plan.boundary.applicable).toBe(true);
      expect(plan.boundary.basis).toBe('field_constraint');
    }
  });

  it('exception 维度：有必填字段或可写动作时适用', () => {
    const empty = judgeCoverageApplicability(evidenceOf());
    expect(empty.exception.applicable).toBe(false);

    const byRequired = judgeCoverageApplicability(
      evidenceOf({ fields: [fieldOf('名称', { required: true })] }),
    );
    expect(byRequired.exception.applicable).toBe(true);
    expect(byRequired.exception.basis).toBe('required_field');

    const byWritableAction = judgeCoverageApplicability(
      evidenceOf({
        actionEntries: [
          { actionKind: 'create', ref: 'a', selector: '#a', text: 'x', triggerable: false, observed: true },
        ],
      }),
    );
    expect(byWritableAction.exception.applicable).toBe(true);
    expect(byWritableAction.exception.basis).toBe('writable_action');
  });

  it('process 维度无结构线索时不适用（金标准零覆盖，且未观测到选项组列轴）', () => {
    const plan = judgeCoverageApplicability(
      evidenceOf({
        structuredDesign: {
          source: 'workflow',
          workflow: {
            roles: ['doctor'],
            transitions: [
              { id: 't1', action: 'a', from: 'x', to: 'y', actorRoles: ['doctor'], preconditions: [], postconditions: [] },
            ],
          },
        },
      }),
    );
    expect(plan.process.applicable).toBe(false);
    expect(plan.process.basis).toBe('gold_standard_zero');
    expect(plan.process.reason).toContain('未观测到');
  });

  it('permission 维度默认不适用（金标准 0/887 完全不覆盖）', () => {
    const plan = judgeCoverageApplicability(evidenceOf());
    expect(plan.permission.applicable).toBe(false);
    expect(plan.permission.basis).toBe('gold_standard_zero');
  });

  it('适用性判据不读取任何控件中文文案（只读结构性质）', () => {
    const withText = judgeCoverageApplicability(
      evidenceOf({
        fields: [fieldOf('名称', { required: true, placeholder: '请输入名称' })],
        actionEntries: [
          { actionKind: 'create', ref: 'a', selector: '#a', text: '新增申请', triggerable: false, observed: true },
        ],
      }),
    );
    // 控件文案不参与判据：结果只取决于结构性质
    expect(withText.exception.applicable).toBe(true);
    expect(withText.boundary.applicable).toBe(false);
  });
});

describe('T5-01：覆盖键的维度 / 极性 / 性质分类', () => {
  it('维度归类覆盖五类（必填归异常，格式/长度归边界）', () => {
    expect(classifyCoverageDimension('list.display')).toBe('normal');
    expect(classifyCoverageDimension('create.required.名称')).toBe('exception');
    expect(classifyCoverageDimension('create.cancel')).toBe('exception');
    expect(classifyCoverageDimension('delete.confirm')).toBe('exception');
    expect(classifyCoverageDimension('create.pattern.手机号')).toBe('boundary');
    expect(classifyCoverageDimension('create.format')).toBe('boundary');
    expect(classifyCoverageDimension('create.length.名称')).toBe('boundary');
    expect(classifyCoverageDimension('query.empty')).toBe('boundary');
    expect(classifyCoverageDimension('workflow.transition.admit')).toBe('process');
    expect(classifyCoverageDimension('delete.permission')).toBe('permission');
  });

  it('族键与逐字段键落在**同一维度**（旧实现把二者分裂在两个维度）', () => {
    expect(classifyCoverageDimension('create.required')).toBe(
      classifyCoverageDimension('create.required.名称'),
    );
    expect(classifyCoverageDimension('create.pattern')).toBe(
      classifyCoverageDimension('create.pattern.手机号'),
    );
  });

  it('极性：反向分支标 reverse，其余 forward（反向永不打头）', () => {
    expect(polarityOfCoverageKey('create.required.名称')).toBe('reverse');
    expect(polarityOfCoverageKey('create.cancel')).toBe('reverse');
    expect(polarityOfCoverageKey('delete.confirm')).toBe('reverse');
    expect(polarityOfCoverageKey('create.length.名称')).toBe('reverse');
    expect(polarityOfCoverageKey('list.display')).toBe('forward');
    expect(polarityOfCoverageKey('create.ready')).toBe('forward');
    expect(polarityRank('forward')).toBeLessThan(polarityRank('reverse'));
  });

  it('性质：断言「未达成结果」的键为 outcome，其余为 fact', () => {
    expect(natureOfCoverageKey('create.required.名称')).toBe('outcome');
    expect(natureOfCoverageKey('create.cancel')).toBe('outcome');
    expect(natureOfCoverageKey('list.display')).toBe('fact');
    expect(natureOfCoverageKey('create.ready')).toBe('fact');
  });

  it('字段级键能取到字段名，族键取不到', () => {
    expect(fieldNameOfCoverageKey('create.required.名称')).toBe('名称');
    expect(fieldNameOfCoverageKey('create.required')).toBe('');
    expect(fieldNameOfCoverageKey('list.display')).toBe('');
  });
});

describe('T5-01：结构支持判定（能否由结构推导放行）', () => {
  const structure = extractStructuralEvidence(
    evidenceOf({
      fields: [
        fieldOf('名称', { required: true }),
        fieldOf('手机号', { pattern: '^1\\d{10}$', maxLength: 11 }),
      ],
      states: ['base', 'create'],
      containers: [{ kind: 'dialog', ref: 'd', selector: '#d' }],
    }),
  );

  it('必填字段 ⇒ 必填校验可推导；缺该字段 ⇒ 不可推导', () => {
    expect(supportsDerivedOutcome('create.required.名称', structure)).toBe(true);
    expect(supportsDerivedOutcome('create.required.不存在', structure)).toBe(false);
    expect(supportsDerivedOutcome('create.required', structure)).toBe(true);
  });

  it('约束属性 ⇒ 格式 / 长度可推导', () => {
    expect(supportsDerivedOutcome('create.pattern.手机号', structure)).toBe(true);
    expect(supportsDerivedOutcome('create.length.手机号', structure)).toBe(true);
    expect(supportsDerivedOutcome('create.length.名称', structure)).toBe(false);
    expect(supportsDerivedOutcome('create.range.手机号', structure)).toBe(false);
  });

  it('弹窗容器 ⇒ 确认弹窗可推导；无弹窗 ⇒ 不可推导', () => {
    expect(supportsDerivedOutcome('delete.confirm', structure)).toBe(true);
    expect(supportsDerivedOutcome('delete.cancel', structure)).toBe(true);
    const noDialog = extractStructuralEvidence(evidenceOf({ states: ['base', 'create'] }));
    expect(supportsDerivedOutcome('delete.confirm', noDialog)).toBe(false);
  });

  it('表单态 ⇒ 放弃分支可推导；无结构依据的键永不可推导', () => {
    expect(supportsDerivedOutcome('create.cancel', structure)).toBe(true);
    expect(supportsDerivedOutcome('delete.relation', structure)).toBe(false);
    expect(supportsDerivedOutcome('list.permission', structure)).toBe(false);
  });

  it('结构性质抽取只读字段元数据与容器形态', () => {
    expect(structure.fields.map((field) => field.name)).toEqual(['名称', '手机号']);
    expect(structure.hasDialogContainer).toBe(true);
    expect(structure.reachedFormState).toBe(true);
    expect(structure.hasWritableAction).toBe(false);
  });
});

/**
 * R80（2026-11-24 用户真机截图「无反向用例，测试场景不全」）：编辑 / 新增点反向场景为 0 的结构根因。
 *
 * 真库 batch_e995e223… `OA_WDBG_FKSQ_03`：
 *   states=['base']（二次探索在 iframe 承载形态下只读点击被「selector 精确匹配一个当前 DOM 节点」
 *   拒绝 ⇒ 表单态没采到），但 actionEntries 里**本功能点自己的编辑入口真实存在**
 *   （text='编辑'、selector 指向行内按钮）。
 *   ⇒ 旧 `hasFormAbandonPath` 只认 states ⇒ `update.cancel` 永不派生 ⇒ 反向场景 0 条。
 *
 * ✅ 通用正解（零系统名 / 零中文控件词表）：**动作入口是探索阶段真实观察到的结构事实**
 *    （功能点表「测试点(按钮名)」列即由此而来）；「不提交地离开表单」是任何 Web 表单动作
 *    共有的交互性质，场景断言的是**结果**、不点名任何控件 ⇒ 无需等表单态被采到即可派生。
 *    ⚠ 派生级别是 `derived`（结构推导），绝不伪装成 `observed`（实测）。
 *
 * ⛔ 不得由此派生任何**字段级**场景（必填 / 格式 / 长度 / 边界）：真库该点的 fields 是
 *    隐藏弹窗的脏 DOM 名（`"*撤回原因：\n 必填"` / `"必填"`），R50 已证明按字段派生会
 *    造成跨功能点字段泄漏 ⇒ 本修复只放开「不引用任何字段」的放弃分支。
 */
describe('R80 动作入口已观察 ⇒ 表单放弃分支可派生（无反向用例根治）', () => {
  const ownEntryEvidence = (overrides: Partial<FeatureEvidence> = {}): FeatureEvidence => evidenceOf({
    actionKind: 'update',
    states: ['base'],
    actionEntries: [
      {
        actionKind: 'update',
        ref: 'table>tbody>tr:nth-of-type(1)>td>a',
        selector: 'table>tbody>tr:nth-of-type(1)>td>a',
        text: '编辑',
        triggerable: false,
        observed: false,
      },
    ],
    // 真库同款：探索器已明确落账「动作状态没采到」
    uncovered: [
      { kind: 'no_safe_sample', reason: '修改入口未找到可安全前置的样例行' },
      { kind: 'write_required_state', reason: '只读点击要求 selector 精确匹配一个当前 DOM 节点' },
    ],
    ...overrides,
  } as Partial<FeatureEvidence>);

  it('states 只有 base 但本功能点动作入口真实存在 ⇒ 放弃路径成立', () => {
    expect(hasFormAbandonPath('update', 'web', ownEntryEvidence())).toBe(true);
    expect(hasFormAbandonPath('create', 'web', ownEntryEvidence({ actionKind: 'create' }))).toBe(false);
  });

  it('派生侧与支撑侧同口径：update.cancel 可判 derived', () => {
    expect(supportsDerivedOutcome('update.cancel', extractStructuralEvidence(ownEntryEvidence()))).toBe(true);
    expect(supportsDerivedOutcome('exception.abandon', extractStructuralEvidence(ownEntryEvidence()))).toBe(true);
  });

  it('误杀防线①：无动作入口 / 无采集缺口 ⇒ 放弃路径不成立（T6-02 冻结契约不破）', () => {
    const empty = evidenceOf({ actionKind: 'update', states: ['base'] });
    expect(hasFormAbandonPath('update', 'web', empty)).toBe(false);
    expect(supportsDerivedOutcome('update.cancel', extractStructuralEvidence(empty))).toBe(false);
    // 有入口但探索器没记录任何缺口 ⇒ 采集正常完成，仍不额外派生（诚实降级）
    const noGap = ownEntryEvidence({ uncovered: [] });
    expect(hasFormAbandonPath('update', 'web', noGap)).toBe(false);
    expect(supportsDerivedOutcome('update.cancel', extractStructuralEvidence(noGap))).toBe(false);
  });

  it('误杀防线②：结构化设计来源无 Web 表单 ⇒ 仍不成立', () => {
    expect(hasFormAbandonPath('update', 'openapi', ownEntryEvidence())).toBe(false);
    expect(hasFormAbandonPath('update', 'workflow', ownEntryEvidence())).toBe(false);
    expect(hasFormAbandonPath('delete', 'web', ownEntryEvidence({ actionKind: 'delete' }))).toBe(false);
  });

  it('误杀防线③：判定与诊断同源，exception 依据显式写明「动作入口」', () => {
    const decision = judgeCoverageApplicability(ownEntryEvidence()).exception;
    expect(decision.applicable).toBe(true);
    expect(decision.reason).toContain('动作入口');
  });

  it('字段级场景不受影响：动作入口存在但无字段证据 ⇒ 必填 / 格式 / 长度仍不可推导（R50 防线）', () => {
    const structure = extractStructuralEvidence(ownEntryEvidence());
    expect(supportsDerivedOutcome('exception.required', structure)).toBe(false);
    expect(supportsDerivedOutcome('boundary.format', structure)).toBe(false);
    expect(supportsDerivedOutcome('boundary.length', structure)).toBe(false);
  });
});
