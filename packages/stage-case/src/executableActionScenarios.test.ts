/**
 * FR-09 / FR-10 内容级验收（先红后绿）。
 *
 * 背景：真机 OA 批次 batch_b56a8a96… 里，50 个非「列表」功能点中有 24 个
 * 生成的不是「用例」而是**只读观察记录**：
 *   「打开新增视图，查看表单字段与操作按钮，不提交数据」
 *   「查看删除入口、影响范围和风险提示，不执行删除」
 *   「通过【打印】入口查看当前页面的列表数据内容」
 * 根因是把 AC-12「采集机器人不得点击写操作」错误地延伸成
 * 「测试用例也不得描述写操作」。AC-12 约束的是采集行为，不是交付给人的用例。
 *
 * ⛔ HARD RULE #0：产品代码不得含中文控件清单 / 系统名判据。
 *    本文件中的中文串只作**测试断言**（验收输出文案），不是产品判据。
 *    产品侧控件名一律取自 evidence.actionEntries[].text / fields[].name。
 */
import { describe, expect, it } from 'vitest';
import { generateActionScenarios, type ActionScenarioContext } from './actionScenarioEngine';
import type { FeatureEvidence, FeatureProfile } from '@test-platform/contracts';

const CTX: ActionScenarioContext = {
  featureName: '',
  subModule: '',
  testPoint: '入口甲',
  pageName: '页面甲',
};

/** 「只读观察记录」占位措辞：出现即说明该行不是可执行的测试用例。 */
const OBSERVATION_ONLY = [
  '不提交数据',
  '不执行保存',
  '不执行删除',
  '本次不执行确认',
  '不上传文件',
  '不执行导出',
  '不执行转换',
  '不执行写入操作',
  '不修改关联数据',
  '不点击任意行内操作',
];

function profile(actionKind: string): FeatureProfile {
  return {
    featureId: 'FP_EXEC',
    testPoint: '入口甲',
    actionKind,
    pageUrl: 'https://example.test/page',
  } as unknown as FeatureProfile;
}

function evidence(patch: Partial<FeatureEvidence>): FeatureEvidence {
  return {
    featureId: 'FP_EXEC',
    actionKind: 'create',
    states: ['base', 'create'],
    fields: [{ name: '字段甲', required: true }],
    tables: [],
    actionEntries: [{ actionKind: 'create', text: '入口甲', observed: true, triggerable: true }],
    containers: [],
    evidenceLevel: 'observed',
    coverageKeys: [],
    needsReview: false,
    ...patch,
  } as unknown as FeatureEvidence;
}

function scenariosFor(keys: string[], actionKind: string = 'create', ev: Partial<FeatureEvidence> = {}) {
  return generateActionScenarios(profile(actionKind), evidence({ actionKind: actionKind as FeatureEvidence['actionKind'], coverageKeys: keys, ...ev }), CTX);
}

describe('FR-09 写动作用例必须是人可执行的动作，不是只读观察记录', () => {
  it.each([
    ['create.entry', 'create'],
    ['create.ready', 'create'],
    ['update.entry', 'update'],
    ['delete.entry', 'delete'],
    ['create.uniqueness', 'create'],
    ['import.entry', 'import'],
    ['export.entry', 'export'],
    ['workflow.entry', 'detail'],
  ])('%s 的 operation 不得含「不执行/不提交/不上传」占位', (key, kind) => {
    const rows = scenariosFor([key], kind);
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      for (const phrase of OBSERVATION_ONLY) {
        expect(row.operation).not.toContain(phrase);
      }
    }
  });

  it('create.entry 必须描述「录入 + 提交」并给出可观察结果', () => {
    const row = scenariosFor(['create.entry'], 'create').find((r) => r.coverageKey === 'create.entry');
    expect(row).toBeDefined();
    expect(row!.operation).toMatch(/录入|填写/);
    expect(row!.operation).toMatch(/提交|保存/);
    expect(row!.expected).toMatch(/新增|记录|列表/);
    expect(row!.expected).not.toMatch(/结构可读取|可读取。?$/);
  });

  it('delete.entry 必须描述触发删除这一动作本身', () => {
    const row = scenariosFor(['delete.entry'], 'delete').find((r) => r.coverageKey === 'delete.entry');
    expect(row).toBeDefined();
    expect(row!.operation).toMatch(/删除/);
    expect(row!.operation).not.toContain('不执行删除');
  });
});

describe('FR-10 反向分支也必须是可执行的动作，不是「本次不执行」', () => {
  it('exception.confirm 不得写「本次不执行确认」', () => {
    const rows = scenariosFor(['exception.confirm'], 'delete', {
      containers: [{ kind: 'dialog' }] as unknown as FeatureEvidence['containers'],
    });
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      expect(row.operation).not.toContain('本次不执行确认');
      expect(row.expected).not.toContain('本次不执行确认');
    }
  });

  it('exception.decline 描述「点击取消」而不是「不执行删除」', () => {
    const rows = scenariosFor(['exception.decline'], 'delete');
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      expect(row.operation).not.toContain('不执行删除');
      expect(row.operation).toMatch(/取消|放弃/);
    }
  });

  it('exception.required 保持可执行（不得退化成查看类观察）', () => {
    const rows = scenariosFor(['exception.required'], 'create');
    expect(rows.length).toBeGreaterThan(0);
    const row = rows.find((r) => r.coverageKey === 'exception.required');
    expect(row?.operation).toMatch(/为空|不填/);
    expect(row?.operation).toMatch(/提交|保存/);
  });
});

describe('FR-09 r2 具名入口功能点不得只套「列表四件套」', () => {
  const listEv = (entries: unknown[]) => ({
    actionKind: 'list',
    coverageKeys: ['list.display', 'list.headers', 'list.column.甲列'],
    actionEntries: entries,
    tables: [{ columns: ['甲列'], hasPagination: false, rowCount: 2 }],
  } as unknown as Partial<FeatureEvidence>);

  it('测试点名与证据入口文本匹配 ⇒ list.display 步骤必须描述点击该入口', () => {
    const out = scenariosFor(['list.display', 'list.headers', 'list.column.甲列'], 'list',
      listEv([{ actionKind: 'list', text: '入口甲', observed: true, triggerable: true }]));
    const row = out.find((r) => r.coverageKey === 'list.display');
    expect(row).toBeDefined();
    expect(row!.operation).toContain('【入口甲】');
    expect(row!.operation).not.toContain('查看当前页面的列表数据内容');
    // 真实列名不得因改写而丢失
    expect(row!.expected).toContain('甲列');
  });

  it('证据里没有与测试点匹配的入口 ⇒ 保持原列表文案，不虚构入口', () => {
    const out = scenariosFor(['list.display', 'list.headers', 'list.column.甲列'], 'list', listEv([]));
    const row = out.find((r) => r.coverageKey === 'list.display');
    expect(row).toBeDefined();
    expect(row!.operation).toContain('查看当前页面的列表数据内容');
    expect(row!.operation).not.toContain('【】');
  });

  it('入口文本与测试点不同 ⇒ 不改写（避免把别的功能点的入口带进本组）', () => {
    const out = scenariosFor(['list.display', 'list.headers', 'list.column.甲列'], 'list',
      listEv([{ actionKind: 'list', text: '另一个入口', observed: true, triggerable: true }]));
    const row = out.find((r) => r.coverageKey === 'list.display');
    expect(row!.operation).not.toContain('【另一个入口】');
  });
});

describe('零系统指纹：控件名只来自证据，证据缺失时不得写死按钮名', () => {
  it('actionEntries 无文本时不得出现「保存/确定/取消」等写死控件名', () => {
    const rows = scenariosFor(['create.entry'], 'create', {
      actionEntries: [],
      fields: [],
    });
    for (const row of rows) {
      expect(row.operation).not.toMatch(/点击【(保存|确定|取消|新增|删除)】/);
      expect(row.operation).not.toContain('【】');
    }
  });
});
