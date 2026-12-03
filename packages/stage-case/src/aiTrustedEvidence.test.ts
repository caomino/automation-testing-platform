/**
 * @file aiTrustedEvidence.test.ts
 * @description R84 TDD（2026-11-24 用户真机截图）：
 *   ①「不能出现业务数据」—— 真库存在「一条真实数据行被兜底当成表头列」的结构，
 *      AI prompt / 锚点允许集 / 残词允许集直接 flatMap 所有 table.columns ⇒ 数据行值被
 *      当成可信实体喂给 AI 并写进 expected；
 *   ②「用例存在乱码」—— 证据与上下文里存在 U+FFFD 替换字符，AI 抄进用例。
 *
 * ## 修法边界（HARD RULE #0）
 *   · 只加**文本形态**判据（Unicode 损坏字符类别 / 具值数字串结构 / 表头装饰符）；
 *   · ⛔ 零系统名 / 零页面名 / 零公司名 / 零人名 / 零中文 UI 文案清单写进产品判据；
 *   · ⛔ 不删证据、不改覆盖键与代际；只产出给 AI 与给安全门共用的干净证据视图；
 *   · ⛔ 内容完整性命中只归 `format`（回退该条确定性文案），不升 `ai_failed`，
 *     不静默降级成「AI 成功」，PRD 失败定义不变。
 */
import { describe, it, expect, vi } from 'vitest';
import type { CaseInput, FeatureEvidence } from '@test-platform/contracts';
import { run } from './index';
import {
  checkAiContentIntegrity,
  checkAiRefinementFormat,
  refineScenarioTextWithOutcome,
  type CaseAIClient,
} from './aiCaseRows';
import {
  hasCorruptedText,
  isTrustedHeaderTable,
  sanitizeAiEvidence,
  scrubCorruptedText,
} from './trustedAiEvidence';

const R = '\uFFFD';

/** 真机形态的「真实表头」+「数据行冒充表头」两张表，外加含替换字符的脏证据名。 */
function evidenceWithRecordRow(): FeatureEvidence {
  return {
    featureId: 'MOD_SUB_PAGE_01', actionKind: 'list', states: ['base'],
    fields: [
      { ref: '#name', selector: '#name', name: '名称', inputType: 'text' },
      { ref: '#dirty', selector: '#dirty', name: `关联${R}${R}单号`, inputType: 'text' },
    ],
    tables: [
      {
        ref: '#table', selector: '#table',
        columns: ['序号', '名称', '所属客户', '手机', '更新时间', '操作'],
        rowCount: 3,
      },
      {
        ref: '#table-row', selector: '#table-row',
        columns: ['1', '付俊涛', '汉阴县智融大数据集团有限公司', '13709158328', '-', '编辑 删除'],
        rowCount: 0,
      },
    ],
    actionEntries: [
      { actionKind: 'list', ref: 'a.btn', selector: 'a.btn', text: '列表', triggerable: false, observed: true },
      { actionKind: 'delete', ref: 'a.del', selector: 'a.del', text: `编${R}${R}${R}  删除`, triggerable: false, observed: true },
    ],
    containers: [],
    coverageKeys: ['list.display', 'list.headers'],
    evidenceLevel: 'observed', needsReview: false, uncovered: [],
    coverageManifest: {
      actionKind: 'list', requiredKeys: ['list.display', 'list.headers'],
      observedKeys: ['list.display', 'list.headers'], needsReviewKeys: [], missingKeys: [],
    },
  } as unknown as FeatureEvidence;
}

const ctx = { subModule: '子模块', featureName: '页面', testPoint: '列表', precondition: '已登录' } as any;
const candidate = {
  operation: '在【页面】页面，查看列表区域显示的【序号】列内容',
  expected: '列表区域显示序号、名称、所属客户、手机、更新时间、操作 6 列',
};

/* ────────────────────────────────────────────────────────────────────────────
 * ① 可信证据 helper：形态判据与防误杀
 * ──────────────────────────────────────────────────────────────────────────── */
describe('R84 ① 可信证据实体判据（零系统指纹）', () => {
  it('编码损坏字符判据：替换字符 / 控制字符 / 私用区命中，正常中文英文不误伤', () => {
    expect(hasCorruptedText(`待${R}${R}办任务`)).toBe(true);
    expect(hasCorruptedText('a\u0001b')).toBe(true);
    expect(hasCorruptedText('a\uE000b')).toBe(true);
    expect(hasCorruptedText('项目名称')).toBe(false);
    expect(hasCorruptedText('User Name')).toBe(false);
    // 排版空白不是乱码（由归一处理），不得误杀真实 label
    expect(hasCorruptedText('*撤回原因：\n   必填')).toBe(false);
    expect(scrubCorruptedText(`待${R}${R}办任务`)).toBe('待办任务');
  });

  it('数据行冒充表头 ⇒ 整表不可信；真表头 / 脏 label 表不得误杀', () => {
    expect(isTrustedHeaderTable(['1', '付俊涛', '汉阴县智融大数据集团有限公司', '13709158328', '-', '编辑 删除'])).toBe(false);
    expect(isTrustedHeaderTable(['序号', '名称', '所属客户', '手机', '更新时间', '操作'])).toBe(true);
    expect(isTrustedHeaderTable(['*申请日期：\n   $(function(){\n })', '*单据号：'])).toBe(true);
    expect(isTrustedHeaderTable(['2026-11-16 10:13:24', '4小时21分29秒362毫秒'])).toBe(false);
    expect(isTrustedHeaderTable([])).toBe(true);
  });

  it('sanitizeAiEvidence 剔除数据行表与损坏名字，保留真表头 / 覆盖键 / 状态', () => {
    const clean = sanitizeAiEvidence(evidenceWithRecordRow())!;
    expect(clean.tables).toHaveLength(1);
    expect(clean.tables[0].columns).toEqual(['序号', '名称', '所属客户', '手机', '更新时间', '操作']);
    expect(clean.fields.map((f) => f.name)).toEqual(['名称', '']);
    expect(clean.actionEntries.map((e) => e.text)).toEqual(['列表', '']);
    expect(clean.coverageKeys).toEqual(['list.display', 'list.headers']);
    expect(clean.states).toEqual(['base']);
    expect(JSON.stringify(clean)).not.toContain(R);
    expect(JSON.stringify(clean)).not.toContain('13709158328');
    expect(JSON.stringify(clean)).not.toContain('付俊涛');
  });
});

/* ────────────────────────────────────────────────────────────────────────────
 * ② prompt 与判定同源：AI 不得被喂业务数据 / 乱码
 * ──────────────────────────────────────────────────────────────────────────── */
describe('R84 ② AI 证据清单与判定侧同源', () => {
  it('prompt 的允许证据 / 方括号白名单不含数据行记录值与替换字符，但保留真表头列名', async () => {
    const complete = vi.fn(async (_req: { prompt: string }) => ({
      text: JSON.stringify({ operation: candidate.operation, expected: candidate.expected }),
    }));
    const out = await refineScenarioTextWithOutcome(
      ctx, candidate, evidenceWithRecordRow(),
      { complete } as unknown as CaseAIClient,
    );
    const prompt = String(complete.mock.calls[0]?.[0]?.prompt ?? '');
    expect(prompt).not.toContain('付俊涛');
    expect(prompt).not.toContain('13709158328');
    expect(prompt).not.toContain('汉阴县智融大数据集团有限公司');
    expect(prompt).not.toContain(R);
    expect(prompt).toContain('序号、名称、所属客户、手机、更新时间、操作');
    expect(prompt).toContain('证据边界');
    expect(prompt).toContain('不得写入表格数据行里的真实记录值');
    expect(out.status).toBe('ok');
  });

  it('功能点上下文里的替换字符也不得进入 prompt', async () => {
    const complete = vi.fn(async (_req: { prompt: string }) => ({
      text: JSON.stringify({ operation: candidate.operation, expected: candidate.expected }),
    }));
    await refineScenarioTextWithOutcome(
      { ...ctx, subModule: `待${R}${R}办任务` } as never,
      candidate, evidenceWithRecordRow(),
      { complete } as unknown as CaseAIClient,
    );
    expect(String(complete.mock.calls[0]?.[0]?.prompt ?? '')).not.toContain(R);
  });
});

/* ────────────────────────────────────────────────────────────────────────────
 * ③ 内容完整性闸：乱码 / 业务数据只归 format，不升 ai_failed
 * ──────────────────────────────────────────────────────────────────────────── */
describe('R84 ③ 内容完整性闸（前置于语义两关）', () => {
  it('AI 输出含替换字符 ⇒ 判 corrupted_text', () => {
    const found = checkAiContentIntegrity({
      operation: `在【待${R}${R}办任务】页面，核对列表字段`,
      expected: candidate.expected,
    });
    expect(found.some((v) => v.rule === 'corrupted_text')).toBe(true);
    expect(checkAiRefinementFormat({
      operation: `在【待${R}${R}办任务】页面，核对列表字段`,
      expected: candidate.expected,
    }).some((v) => v.rule === 'corrupted_text')).toBe(true);
  });

  it('AI 输出搬运数据行记录值 ⇒ 判 record_value；候选自带的同值不误杀', () => {
    const dirty = `${candidate.expected}，数据行展示 1、付俊涛、汉阴县智融大数据集团有限公司、13709158328 及编辑、删除`;
    expect(checkAiContentIntegrity({ operation: candidate.operation, expected: dirty }, '').some((v) => v.rule === 'record_value')).toBe(true);
    // 候选原文里本来就有的数字不算「AI 搬运」
    expect(checkAiContentIntegrity({ operation: candidate.operation, expected: dirty }, dirty).some((v) => v.rule === 'record_value')).toBe(false);
  });

  it('干净产出不误伤（守门负例不能被放松）', () => {
    expect(checkAiContentIntegrity(candidate, candidate.operation + candidate.expected)).toEqual([]);
    expect(checkAiRefinementFormat(candidate, candidate.operation + candidate.expected)).toEqual([]);
  });

  it('AI 写出业务数据时归 format 回退，不得变成 anchor / residual ⇒ 不产生失败提示', async () => {
    const clientReturning = (expected: string): CaseAIClient => ({
      complete: vi.fn(async () => ({ text: JSON.stringify({ operation: candidate.operation, expected }) })),
    } as unknown as CaseAIClient);
    const dirty = `${candidate.expected}，数据行展示 1、付俊涛、汉阴县智融大数据集团有限公司、13709158328 及编辑、删除`;
    const out = await refineScenarioTextWithOutcome(ctx, candidate, evidenceWithRecordRow(), clientReturning(dirty));
    expect(out.status).toBe('rejected');
    if (out.status === 'rejected') {
      expect(out.category).toBe('format');
      expect(out.detail).toContain('数据行记录值');
    }
    const garbled = await refineScenarioTextWithOutcome(
      ctx, candidate, evidenceWithRecordRow(),
      clientReturning(`${candidate.expected}，在【待${R}${R}办任务】页面核对`),
    );
    expect(garbled.status).toBe('rejected');
    if (garbled.status === 'rejected') expect(garbled.category).toBe('format');
  });
});

/* ────────────────────────────────────────────────────────────────────────────
 * ④ 完整生成链路：AI 输出脏，最终产物零业务数据 / 零乱码，功能点仍 generated
 * ──────────────────────────────────────────────────────────────────────────── */
describe('R84 ④ 端到端：脏 AI 输出不进入交付用例', () => {
  const meta = {
    systemName: 'SYS', testPointId: '', testPoint: '', testers: '', clientStaff: '',
    developerStaff: '', firstTestDate: '', regressionDate: '', conclusionRule: '',
    precondition: '已登录',
  };
  function makeInput(): CaseInput {
    return {
      // ⚠ featureTable 是「每个页面一个子表」的数组：[[ [九列行] ]]
      featureTable: [[[
        '1', '功能性测试', '1.0.0', 'SYS', '模块', '子模块',
        '页面-列表', '列表', 'MOD_SUB_PAGE_01',
      ]]],
      scope: 'all',
      metaConfig: meta,
      featureProfiles: [{ featureId: 'MOD_SUB_PAGE_01', testPoint: '列表', actionKind: 'list' }],
      featureEvidence: { MOD_SUB_PAGE_01: evidenceWithRecordRow() },
      aiConfig: { enabled: true, configId: 'cfg-1' },
    } as unknown as CaseInput;
  }

  const clientThatAppends = (append: string): CaseAIClient => ({
    complete: vi.fn(async (req: { prompt: string }) => {
      const operation = req.prompt.match(/现有操作步骤：\n([\s\S]*?)\n现有预期结果：/)?.[1] ?? '';
      const expected = req.prompt.match(/现有预期结果：\n([\s\S]*?)\n允许证据：/)?.[1] ?? '';
      return { text: JSON.stringify({ operation, expected: `${expected}${append}` }) };
    }),
  } as unknown as CaseAIClient);

  for (const [name, append, needle] of [
    ['业务数据', '，数据行展示 1、付俊涛、汉阴县智融大数据集团有限公司、13709158328 及编辑、删除', '13709158328'],
    ['乱码', `，在【待${R}${R}办任务】页面核对`, R],
  ] as const) {
    it(`AI 输出含${name} ⇒ 产物不含该内容，status=generated，无 blocking 问题`, async () => {
      const out = await run(makeInput(), { aiClient: clientThatAppends(append) });
      const result = out.featureResults?.find((r) => r.featureId === 'MOD_SUB_PAGE_01');
      expect(result?.status).toBe('generated');
      expect(out.qualityGateIssues.filter((issue) => issue.blocking)).toEqual([]);
      expect(JSON.stringify(out)).not.toContain(needle);
      expect(JSON.stringify(out)).not.toContain('付俊涛');
      expect(JSON.stringify(out)).not.toContain(R);
    });
  }
});
