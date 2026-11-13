/**
 * @file reverseCoverageIndependence.test.ts
 * @description 缺陷 A 验收：**反向 / 异常场景独立成条**（覆盖键族层面）+ **无证据时不虚构**。
 *
 * ## 为什么要有这个文件
 * 实测（真实批次 `batch_2310cfaa`，OA）：79 行产物里
 *   - 覆盖键族分布 = query 47 / list 31 / other 1 ⇒ **一个反向族都没有**；
 *   - 0 行覆盖键含 `exception.*` / `boundary.*`；
 *   - 但 41/79 行的文案里带反向语义（「系统中不存在的值」「清空…」「取消」）
 *     ⇒ 反向语义**寄生在正向族**里，从未被**独立规划 / 统计 / 断言**。
 *
 * ## 本文件钉死的性质
 * ① **独立成条**：反向 / 边界场景的覆盖键落在 `exception.*` / `boundary.*` 族，
 *    不再寄居在 `create.*` / `query.*` 等正向族里 ⇒ 反向占比可被**统计**。
 * ② **比例可比金标准**：公司金标准《区域影像测试用例.xls》实测
 *    反向·异常 Step 占 22%~26%（Sheet1 窄口径 25.6%，全簿 25.6%）；
 *    本包产出的反向 Step 占比落在**同一量级**（不强求完全对齐，按能诚实产出的算）。
 * ③ **无证据时不虚构**：没有结构事实 ⇒ 绝不产出反向场景；产出时**绝不含**证据外的控件名。
 * ④ **改名不变量**：换掉所有字段名 / 控件文案 ⇒ 结论（覆盖键集合 + 级别）完全不变。
 *
 * ⛔ 本文件**零系统指纹**：测试数据只用中性造数（字段甲 / 字段乙 / 控件丙），
 *    结论不得依赖任何中文文案 / 类名 / 系统名（HARD RULE #0）。
 */
import { describe, expect, it } from 'vitest';
import type { FeatureEvidence, FeatureProfile } from '@test-platform/contracts';
import { buildCoverageManifest, generateActionScenarios } from './actionScenarioEngine';
import { foldCoverageKeys } from './coverageKeyFamily';

const ctx = { featureName: '中性模块', subModule: '中性模块', testPoint: '中性测试点' };

/** 中性造数：字段名 / 控件文案都不带任何业务语义。 */
function field(name: string, extra: Partial<FeatureEvidence['fields'][number]> = {}): FeatureEvidence['fields'][number] {
  return { ref: `ref-${name}`, selector: `#${name}`, name, ...extra } as FeatureEvidence['fields'][number];
}

function evidenceOf(overrides: Partial<FeatureEvidence> = {}): FeatureEvidence {
  return {
    featureId: 'REV_01',
    actionKind: 'create',
    systemId: 'SYS',
    featureRevision: 'rev-1',
    pageEntry: 'https://example.invalid/page',
    states: ['base', 'create'],
    fields: [field('字段甲', { required: true }), field('字段乙', { pattern: '^A\\d+$' })],
    tables: [],
    actionEntries: [
      { actionKind: 'create', ref: 'a1', selector: '#a1', text: '控件丙', triggerable: false, observed: true },
    ],
    containers: [],
    evidenceLevel: 'observed',
    coverageKeys: ['create.ready', 'create.required.字段甲', 'create.pattern.字段乙'],
    needsReview: false,
    uncovered: [],
    ...overrides,
  } as unknown as FeatureEvidence;
}

const createProfile: FeatureProfile = {
  featureId: 'REV_01',
  testPoint: '中性测试点',
  actionKind: 'create',
} as unknown as FeatureProfile;

/** 反向 / 边界族键的判别：**键的前缀段**（结构形态，零系统指纹）。 */
function isReverseFamilyKey(key: string): boolean {
  return key.startsWith('exception.') || key.startsWith('boundary.');
}

describe('缺陷 A：反向 / 异常场景独立成条', () => {
  it('反向 / 边界场景的覆盖键落在 exception.* / boundary.* 族（不寄居正向族）', () => {
    const candidates = generateActionScenarios(createProfile, evidenceOf(), ctx);
    const keys = candidates.map((candidate) => candidate.coverageKey);

    // 必填校验 ⇒ exception.required（不再是 create.required.<字段>）
    expect(keys).toContain('exception.required');
    // 格式越界 ⇒ boundary.format
    expect(keys).toContain('boundary.format');
    // 表单放弃 ⇒ exception.abandon（结构推导）
    expect(keys).toContain('exception.abandon');

    // ⛔ 反向场景**不得**再寄居在正向族里
    expect(keys.some((key) => key.startsWith('create.required'))).toBe(false);
    expect(keys.some((key) => key.startsWith('create.pattern'))).toBe(false);
    expect(keys.some((key) => key.startsWith('create.cancel'))).toBe(false);
  });

  it('反向场景的覆盖键**族**同样落在反向命名空间（族归一单一真源口径一致）', () => {
    const candidates = generateActionScenarios(createProfile, evidenceOf(), ctx);
    const folded = foldCoverageKeys(candidates.map((candidate) => candidate.coverageKey));
    // 折叠后仍然是反向族键 ⇒ 族归一不会把反向场景折回正向族
    expect(folded.filter(isReverseFamilyKey).sort()).toEqual([
      'boundary.format',
      'exception.abandon',
      'exception.required',
    ]);
  });

  it('反向场景**各自独立成条**（不是被合并进正向步骤里的一条）', () => {
    const candidates = generateActionScenarios(createProfile, evidenceOf(), ctx);
    const reverse = candidates.filter((candidate) => isReverseFamilyKey(candidate.coverageKey));
    // 三个反向关注点（必填 / 格式 / 放弃）⇒ 三条独立记录
    expect(reverse.map((candidate) => candidate.coverageKey).sort()).toEqual([
      'boundary.format',
      'exception.abandon',
      'exception.required',
    ]);
    // 每条都有**自己的** step 编号（不共享）
    expect(new Set(reverse.map((candidate) => candidate.step)).size).toBe(reverse.length);
  });

  it('反向场景仍**排在正向步骤之后**（金标准铁律：反向·异常永不打头）', () => {
    const candidates = generateActionScenarios(createProfile, evidenceOf(), ctx);
    const firstReverse = candidates.findIndex((candidate) => isReverseFamilyKey(candidate.coverageKey));
    const lastForward = candidates.map((candidate) => !isReverseFamilyKey(candidate.coverageKey))
      .lastIndexOf(true);
    expect(firstReverse).toBeGreaterThan(lastForward);
  });
});

describe('缺陷 A：反向覆盖占比可被统计（对齐金标准 22%~26% 量级）', () => {
  /** 构造一组**类型分布贴近金标准**的功能点证据（列表多、表单少）。 */
  function portfolio(): { candidates: ReturnType<typeof generateActionScenarios> } {
    const listEvidence = {
      ...evidenceOf({
        featureId: 'P_LIST',
        actionKind: 'list',
        states: ['base'],
        fields: [],
        coverageKeys: ['list.display', 'list.headers', 'list.column.字段甲', 'list.pagination'],
      }),
      tables: [{
        ref: 't1', selector: '#t1', columns: ['字段甲', '字段乙'], rowCount: 2,
        hasPagination: true, hasSorting: false, hasFilter: false, hasEmptyState: false,
      }],
    } as unknown as FeatureEvidence;
    const listProfile = { featureId: 'P_LIST', testPoint: '中性测试点', actionKind: 'list' } as unknown as FeatureProfile;

    const queryEvidence = {
      ...evidenceOf({
        featureId: 'P_QUERY',
        actionKind: 'query',
        states: ['base'],
        fields: [field('字段甲'), field('字段乙')],
        coverageKeys: ['query.field.字段甲', 'query.field.字段乙'],
      }),
      tables: [{
        ref: 't2', selector: '#t2', columns: ['字段甲'], rowCount: 3,
        hasPagination: false, hasSorting: false, hasFilter: false, hasEmptyState: false,
      }],
    } as unknown as FeatureEvidence;
    const queryProfile = { featureId: 'P_QUERY', testPoint: '中性测试点', actionKind: 'query' } as unknown as FeatureProfile;

    return {
      candidates: [
        ...generateActionScenarios(listProfile, listEvidence, ctx),
        ...generateActionScenarios(queryProfile, queryEvidence, ctx),
        ...generateActionScenarios(createProfile, evidenceOf({ featureId: 'P_CREATE' }), ctx),
      ],
    };
  }

  it('反向 Step 占比落在金标准量级（≥ 15% 且 ≤ 60%）', () => {
    const { candidates } = portfolio();
    const reverse = candidates.filter((candidate) => isReverseFamilyKey(candidate.coverageKey)).length;
    const ratio = reverse / candidates.length;
    // ⚠ 金标准实测：反向·异常 Step 占 22%~26%（Sheet1 窄口径 25.6%）。
    //   本包按「每个反向关注点一条独立 Step」产出 ⇒ 占比与金标准同量级即可，
    //   **不强求完全对齐**（用例类型分布不同 ⇒ 占比必然不同）。
    expect(ratio).toBeGreaterThanOrEqual(0.15);
    expect(ratio).toBeLessThanOrEqual(0.6);
  });

  it('清单里反向键**可被单独筛出**（覆盖清单能统计反向覆盖）', () => {
    const manifest = buildCoverageManifest(createProfile, evidenceOf(), ctx);
    const reverseKeys = manifest.requiredKeys.filter(isReverseFamilyKey);
    expect(reverseKeys.length).toBeGreaterThan(0);
    // 反向键不在正向键里混着
    expect(manifest.requiredKeys.filter((key) => !isReverseFamilyKey(key))).not.toContain('exception.required');
  });
});

describe('缺陷 A：无证据时不虚构（诚实降级）', () => {
  it('没有必填字段 ⇒ 不产出 exception.required', () => {
    const evidence = evidenceOf({
      fields: [field('字段甲'), field('字段乙', { pattern: '^A\\d+$' })],
      coverageKeys: ['create.ready', 'create.pattern.字段乙'],
    });
    const keys = generateActionScenarios(createProfile, evidence, ctx).map((c) => c.coverageKey);
    expect(keys).not.toContain('exception.required');
  });

  it('没有格式约束 ⇒ 不产出 boundary.format', () => {
    const evidence = evidenceOf({
      fields: [field('字段甲', { required: true })],
      coverageKeys: ['create.ready', 'create.required.字段甲'],
    });
    const keys = generateActionScenarios(createProfile, evidence, ctx).map((c) => c.coverageKey);
    expect(keys).not.toContain('boundary.format');
  });

  it('表单态未到达 ⇒ 不产出 exception.abandon（结构推导的前提不成立）', () => {
    const evidence = evidenceOf({ states: ['base'] });
    const keys = generateActionScenarios(createProfile, evidence, ctx).map((c) => c.coverageKey);
    expect(keys).not.toContain('exception.abandon');
  });

  it('反向场景文案里的【…】控件名**必须能在证据里找到出处**（⛔ 不虚构控件名）', () => {
    const evidence = evidenceOf();
    const known = new Set([
      // 页面称谓来自**功能点上下文**（子模块 + 测试点），不是页面上的控件名 ⇒ 单独列出。
      `${ctx.subModule}的${ctx.testPoint}`,
      ...evidence.fields.map((item) => item.name),
      ...evidence.actionEntries.map((item) => item.text ?? ''),
    ].filter(Boolean));
    const candidates = generateActionScenarios(createProfile, evidence, ctx);
    const reverse = candidates.filter((candidate) => isReverseFamilyKey(candidate.coverageKey));
    expect(reverse.length).toBeGreaterThan(0);
    for (const candidate of reverse) {
      for (const name of [...candidate.operation.matchAll(/【([^】]+)】/g)].map((m) => m[1])) {
        expect(known.has(name)).toBe(true);
      }
      for (const name of [...candidate.expected.matchAll(/【([^】]+)】/g)].map((m) => m[1])) {
        expect(known.has(name)).toBe(true);
      }
    }
  });

  it('反向场景的级别**绝不为 observed**（结构推导 ≠ 实测）', () => {
    const candidates = generateActionScenarios(createProfile, evidenceOf(), ctx);
    const reverse = candidates.filter((candidate) => isReverseFamilyKey(candidate.coverageKey));
    expect(reverse.length).toBeGreaterThan(0);
    for (const candidate of reverse) {
      expect(candidate.evidenceLevel).not.toBe('observed');
    }
  });
});

describe('缺陷 A：改名不变量（结论与字段名 / 控件文案无关）', () => {
  it('换掉全部字段名 ⇒ 覆盖键集合与级别完全不变', () => {
    const renamed = evidenceOf({
      featureId: 'REV_02',
      fields: [field('甲', { required: true }), field('乙', { pattern: '^A\\d+$' })],
      actionEntries: [
        { actionKind: 'create', ref: 'a1', selector: '#a1', text: '丙', triggerable: false, observed: true },
      ],
      coverageKeys: ['create.ready', 'create.required.甲', 'create.pattern.乙'],
    });
    const profile = { ...createProfile, featureId: 'REV_02' } as unknown as FeatureProfile;

    const summarize = (evidence: FeatureEvidence, prof: FeatureProfile) => generateActionScenarios(prof, evidence, ctx)
      .map((c) => `${c.coverageKey}::${c.evidenceLevel}`)
      .sort()
      .join('|');

    expect(summarize(renamed, profile)).toBe(summarize(evidenceOf(), createProfile));
  });

  it('换掉全部控件文案 ⇒ 覆盖键集合与级别完全不变', () => {
    const renamed = evidenceOf({
      actionEntries: [
        { actionKind: 'create', ref: 'a1', selector: '#a1', text: '完全不同的控件文案', triggerable: false, observed: true },
      ],
    });
    const summarize = (evidence: FeatureEvidence) => generateActionScenarios(createProfile, evidence, ctx)
      .map((c) => `${c.coverageKey}::${c.evidenceLevel}`)
      .sort()
      .join('|');
    expect(summarize(renamed)).toBe(summarize(evidenceOf()));
  });
});
