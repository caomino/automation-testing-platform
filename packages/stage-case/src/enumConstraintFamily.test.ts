/**
 * @file enumConstraintFamily.test.ts
 * @description R46 红测试：R39 采集侧采到的「枚举字段约束」覆盖键，必须被
 *   生成侧折叠成**一个**正向场景，并翻译成**人可执行**的操作。
 *
 * ## 真机事故（用户截图2）
 * OA 项目总览的「我创建 / 新建项目」两组用例各 8 步，Step2~Step8 几乎逐字重复：
 *   「查看枚举字段的已采集可选项」「查看【全部日期 项目日期 合同归档日期】的可选项…」
 *   「查看 页面带约束的字段 的 页面已采集的字段约束」
 * ⇒ 这些是**采集元数据**，不是测试操作，违反 PRD FR-09 r3（真实页面/字段/控件/动作四要素）。
 *
 * ## 两条根因
 * ① `coverageKeyFamily.ts` 的 FAMILY_SPECS 没有 `create.enum.*` / `update.enum.*` 族
 *    ⇒ R39 采到的 26 个约束键里枚举键逐字段单独成步。
 * ② `actionScenarioEngine.ts` 把枚举键渲染成「查看…已采集…」元描述。
 *
 * ⛔ 零系统名 / 零页面名 / 零中文控件清单：本文件中文串只作测试断言，
 *    不进入任何产品判据（HARD RULE #0）。
 */
import { describe, expect, it } from 'vitest';
import { familyOfKey, foldCoverageKeys } from './coverageKeyFamily';
import { generateActionScenarios, type ActionScenarioContext } from './actionScenarioEngine';
import type { FeatureEvidence, FeatureProfile } from '@test-platform/contracts';

const CTX: ActionScenarioContext = {
  featureName: '',
  subModule: '',
  testPoint: '新建项目',
  pageName: '页面甲',
};

const PROFILE = {
  featureId: 'FP_ENUM',
  testPoint: '新建项目',
  actionKind: 'create',
  pageUrl: 'https://example.test/page',
} as unknown as FeatureProfile;

function enumEvidence(): FeatureEvidence {
  return {
    featureId: 'FP_ENUM',
    actionKind: 'create',
    states: ['base', 'create'],
    fields: [
      { name: '项目类型', options: ['甲类', '乙类', '丙类'] },
      { name: '省/市', options: ['甲省', '乙省'] },
    ],
    tables: [],
    actionEntries: [{ actionKind: 'create', text: '新建项目', observed: true, triggerable: true }],
    containers: [],
    evidenceLevel: 'observed',
    coverageKeys: [
      'create.ready',
      'create.enum',
      'update.enum',
      'create.enum.项目类型',
      'create.enum.省/市',
      'update.enum.项目类型',
    ],
    needsReview: false,
    uncovered: [],
  } as unknown as FeatureEvidence;
}

describe('R46 枚举约束键：归族 + 可执行文案', () => {
  it('create / update 的枚举键折叠成单一族键，不逐字段成步', () => {
    const keys = [
      'create.enum',
      'update.enum',
      'create.enum.项目类型',
      'create.enum.省/市',
      'update.enum.项目类型',
    ];
    expect(foldCoverageKeys(keys)).toEqual(['form.enum']);
    expect(familyOfKey('create.enum.项目类型')?.familyKey).toBe('form.enum');
    expect(familyOfKey('update.enum.项目类型')?.familyKey).toBe('form.enum');
  });

  it('枚举只产出一条用例，且真实字段名与可选项进入 operation', () => {
    const rows = generateActionScenarios(PROFILE, enumEvidence(), CTX);
    const enumRows = rows.filter((row) =>
      row.coverageKey === 'form.enum'
      || row.coverageKey === 'create.enum'
      || row.coverageKey === 'update.enum'
      || row.coverageKey.startsWith('create.enum.')
      || row.coverageKey.startsWith('update.enum.'));
    expect(enumRows).toHaveLength(1);
    expect(enumRows[0].coverageKey).toBe('form.enum');
    expect(enumRows[0].operation).toContain('项目类型');
    expect(enumRows[0].operation).toContain('甲类');
    expect(enumRows[0].needsReview).toBe(false);
  });

  it('FR-09 r3：不得出现「已采集 / 查看…可选项 / 页面已采集的字段约束」元描述', () => {
    const rows = generateActionScenarios(PROFILE, enumEvidence(), CTX);
    for (const row of rows) {
      const text = `${row.operation} ${row.expected}`;
      expect(text).not.toContain('已采集');
      expect(text).not.toMatch(/查看[^，。]{0,16}(可选项|字段约束)/);
      expect(text).not.toContain('页面已采集');
    }
  });

  it('FR-10 r6：枚举是正向事实，不得伪装成 exception.* / boundary.* 反向键', () => {
    const rows = generateActionScenarios(PROFILE, enumEvidence(), CTX);
    const row = rows.find((item) => item.coverageKey === 'form.enum');
    expect(row).toBeDefined();
    expect(row!.coverageKey.startsWith('exception.')).toBe(false);
    expect(row!.coverageKey.startsWith('boundary.')).toBe(false);
  });

  it('字段名含换行时归一展示，用例正文不得出现断行', () => {
    const broken = enumEvidence();
    broken.fields = [{ name: '今日\n昨日\n明日', options: ['今日', '昨日', '明日'] }] as any;
    broken.coverageKeys = ['create.ready', 'create.enum', 'create.enum.今日\n昨日\n明日'] as any;
    const rows = generateActionScenarios(PROFILE, broken, CTX);
    for (const row of rows) {
      expect(row.operation).not.toContain('\n');
      expect(row.expected).not.toContain('\n');
    }
  });
});
