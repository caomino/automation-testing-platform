/**
 * @file aiEvidenceAnchorAlignment.test.ts
 * @description R67 TDD —— 真机（2026-11-23 10:45，OA 用户自行点击「全部生成用例」，AI 开启）
 *   落库批次 batch_5c868165-024d-4922-86bb-2396ff1b5b7c：74 点里 9 点 ai_failed，
 *   页面出现「9 个功能点未生成用例」。逐条比对 logs/ai_rejected_terms.log 与真库
 *   feature_tables.featureEvidence 后确认：**没有一条是 AI 发明证据外实体**。
 *
 *   ## 两类误杀（均为通用缺陷，零系统指纹）
 *   ① 锚点允许集与**真实证据形态**不对齐：
 *      · 页面 label 是脏 DOM 文本 —— `"*撤回原因：\n   \n   必填"`、
 *        `"*申请日期：\n ... $(function(){..."`、`"请选择日期,格式：yyyy-MM-dd"`；
 *        归一化只剥首尾装饰标点，整串进允许集 ⇒ AI 引用核心名「撤回原因」「申请日期」
 *        「请选择日期」被判越界。
 *      · `field.options`（下拉可选项：全部日期 / 项目日期 / 合同归档日期）**根本没收进**
 *        锚点允许集 ⇒ AI 引用真实选项被判越界。
 *      · AI 把多个真实列名用顿号连成一个【…】串 ⇒ 整体不在允许集 ⇒ 被判越界。
 *   ② 通用叙述词表缺「顺序 / 依次」等完整描述词 ⇒ 残词越界（顺、依、次）。
 *
 *   ## 修法边界（HARD RULE #0）
 *   只加**文本形态**判据（分隔符切分、证据来源补齐）与**通用描述词**；
 *   ⛔ 不写死系统 / 页面 / 字段名 / 中文控件清单；
 *   ⛔ 不放宽「AI 发明证据外实体」的守门负例（手机号 / 星际坐标仍必须 ai_failed）；
 *   ⛔ 不改 T6-01 形态分层、不改 PRD §600 的 ai_failed 定义。
 */
import { describe, it, expect, vi } from 'vitest';
import type { CaseInput, FeatureEvidence } from '@test-platform/contracts';
import { run } from './index';
import { AI_FAILURE_CATEGORY_LABEL, checkAiRefinementFormat, refineScenarioTextWithOutcome, type CaseAIClient } from './aiCaseRows';

const meta = {
  systemName: 'SYS', testPointId: '', testPoint: '', testers: '', clientStaff: '',
  developerStaff: '', firstTestDate: '', regressionDate: '', conclusionRule: '',
  precondition: '已登录',
};

/** 真机形态：脏字段 label + 脏表格列名 + 下拉 options + 普通列名 */
function realWorldEvidence(featureId: string): FeatureEvidence {
  return {
    featureId, actionKind: 'list', states: ['base'],
    fields: [
      { ref: '#task-form-complete', selector: '#task-form-complete', name: '*撤回原因：\n                \n                      必填' },
      { ref: '#date', selector: '#date', name: '请选择日期,格式：yyyy-MM-dd', inputType: 'text', required: true },
      { ref: '#clock', selector: '#clock', name: '请选择时间,格式：HH:mm:ss', inputType: 'text', required: true },
      { ref: '#dateQueryType', selector: '#dateQueryType', name: '全部日期\n  项目日期\n  合同归档日期', options: ['全部日期', '项目日期', '合同归档日期'] },
    ],
    tables: [
      { ref: 'div > form > div > div', selector: 'div > form > div > div', columns: ['*申请日期：\n   $(function(){\n })', '*单据号：'], rowCount: 0 },
      { ref: '#table', selector: '#table', columns: ['序号', '加班申请号', '项目名称', '员工姓名', '加班日期', '开始时间', '结束时间', '加班时长', '审批状态'], rowCount: 4 },
    ],
    actionEntries: [{ actionKind: 'list', ref: 'a.btn', selector: 'a.btn', text: '列表', triggerable: false, observed: true }],
    containers: [],
    coverageKeys: ['list.display', 'list.headers'],
    evidenceLevel: 'observed', needsReview: false, uncovered: [],
    coverageManifest: {
      actionKind: 'list', requiredKeys: ['list.display', 'list.headers'],
      observedKeys: ['list.display', 'list.headers'], needsReviewKeys: [], missingKeys: [],
    },
  } as unknown as FeatureEvidence;
}

function makeInput(featureIds: string[]): CaseInput {
  const rows = featureIds.map((id, i) => [
    String(i + 1), '功能性测试', '1.0.0', 'SYS', '模块', '子模块',
    '页面-列表', '列表', id,
  ]);
  return {
    featureTable: [rows],
    scope: 'all',
    metaConfig: meta,
    featureProfiles: featureIds.map((id) => ({ featureId: id, testPoint: '列表', actionKind: 'list' })),
    featureEvidence: Object.fromEntries(featureIds.map((id) => [id, realWorldEvidence(id)])),
    aiConfig: { enabled: true, configId: 'cfg-1' },
  } as unknown as CaseInput;
}

function pickCandidate(req: { prompt: string }): { operation: string; expected: string } {
  return {
    operation: req.prompt.match(/现有操作步骤：\n([\s\S]*?)\n现有预期结果：/)?.[1] ?? '',
    expected: req.prompt.match(/现有预期结果：\n([\s\S]*?)\n允许证据：/)?.[1] ?? '',
  };
}

/** 让 AI 原样返回候选，只在 expected 追加一段引用真实证据的文本 */
function clientThatAppends(text: string): CaseAIClient {
  return {
    complete: vi.fn(async (req: { prompt: string }) => {
      const c = pickCandidate(req);
      return { text: JSON.stringify({ operation: c.operation, expected: `${c.expected}${text}` }) };
    }),
  } as unknown as CaseAIClient;
}

async function statusOf(id: string, aiClient: CaseAIClient) {
  const out = await run(makeInput([id]), { aiClient });
  const r = out.featureResults?.find((x) => x.featureId === id);
  if (process.env.R67_DIAG) console.log('R67_DIAG', id, r?.status, JSON.stringify(r?.reasons));
  return r;
}

describe('R67 ① 脏字段名 / 证据选项 / 列名串 ⇒ 不得误判「锚点越界」', () => {
  it('AI 引用页面 label 核心名【*撤回原因：】⇒ generated', async () => {
    const r = await statusOf('F_DIRTY_LABEL', clientThatAppends('，页面展示【*撤回原因：】字段'));
    expect(r?.status).toBe('generated');
    expect(r?.reasons.join('；')).not.toContain(AI_FAILURE_CATEGORY_LABEL.anchor);
  });

  it('AI 引用脏表格列名的核心名【申请日期】⇒ generated', async () => {
    const r = await statusOf('F_DIRTY_COL', clientThatAppends('，列表展示【申请日期】列'));
    expect(r?.status).toBe('generated');
    expect(r?.reasons.join('；')).not.toContain(AI_FAILURE_CATEGORY_LABEL.anchor);
  });

  it('AI 引用 placeholder 字段名核心片段【请选择日期】【请选择时间】⇒ generated', async () => {
    const r = await statusOf('F_PLACEHOLDER', clientThatAppends('，显示【请选择日期】和【请选择时间】输入框'));
    expect(r?.status).toBe('generated');
    expect(r?.reasons.join('；')).not.toContain(AI_FAILURE_CATEGORY_LABEL.anchor);
  });

  it('AI 引用 field.options 里的真实选项【全部日期】【项目日期】【合同归档日期】⇒ generated', async () => {
    const r = await statusOf('F_OPTIONS', clientThatAppends('，可切换【全部日期】、【项目日期】、【合同归档日期】'));
    expect(r?.status).toBe('generated');
    expect(r?.reasons.join('；')).not.toContain(AI_FAILURE_CATEGORY_LABEL.anchor);
  });

  it('AI 把多个真实列名连成一个【…】串 ⇒ 逐项校验后 generated', async () => {
    const r = await statusOf('F_COLUMN_JOIN', clientThatAppends(
      '，列表展示【序号、加班申请号、项目名称、员工姓名、加班日期、开始时间、结束时间、加班时长、审批状态】等列',
    ));
    expect(r?.status).toBe('generated');
    expect(r?.reasons.join('；')).not.toContain(AI_FAILURE_CATEGORY_LABEL.anchor);
  });
});

describe('R67 ② 通用描述词「顺序 / 依次」不得误判「残词越界」', () => {
  it('AI 写「表头文字与列顺序一致，无缺失或错位」⇒ generated', async () => {
    // ⚠ 不凭空引入数字 token：真机候选原文已含「21 列」，数字在允许集内；
    //   本用例只锁定本轮真机越界字（顺）对应的描述词。
    const r = await statusOf('F_ORDER', clientThatAppends('，表头文字与列顺序一致，无缺失或错位'));
    expect(r?.status).toBe('generated');
    expect(r?.reasons.join('；')).not.toContain(AI_FAILURE_CATEGORY_LABEL.residual);
  });

  it('AI 写「表头依次展示…」⇒ generated', async () => {
    const r = await statusOf('F_SEQUENCE', clientThatAppends('，表头依次展示序号、项目名称'));
    expect(r?.status).toBe('generated');
    expect(r?.reasons.join('；')).not.toContain(AI_FAILURE_CATEGORY_LABEL.residual);
  });
});

describe('R67 第二轮 ① 判定侧拆分锚点后，允许集侧必须同源拆分（真机回归）', () => {
  const ctx = { featureName: '', subModule: '', testPoint: '', pageName: '' } as any;
  const ev = realWorldEvidence('F_SLASH');
  const candidate = {
    operation: '在【项目总览】页面，保持【省/市】为空并点击【新建项目】按钮提交',
    expected: '【省/市】展示必填校验提示，本次提交未生效',
  } as any;

  it('候选里已有【省/市】⇒ AI 原样引用不得判锚点越界', async () => {
    const client = {
      complete: vi.fn(async () => ({
        text: JSON.stringify({ operation: candidate.operation, expected: candidate.expected }),
      })),
    } as unknown as CaseAIClient;
    const out = await refineScenarioTextWithOutcome(ctx, candidate, ev, client);
    expect(out.status === 'ok' || (out as any).category === 'format').toBe(true);
  });

  it('AI 写「展示上述可录入字段」⇒ 不得判残词越界', async () => {
    const client = {
      complete: vi.fn(async () => ({
        text: JSON.stringify({
          operation: candidate.operation,
          expected: `${candidate.expected}，上述`,
        }),
      })),
    } as unknown as CaseAIClient;
    const out = await refineScenarioTextWithOutcome(ctx, candidate, ev, client);
    expect(out.status === 'ok' || (out as any).category === 'format').toBe(true);
  });
});

describe('R68 单空格分隔的表格「操作」列实体不得误判越界', () => {
  const ctx = { featureName: '', subModule: '', testPoint: '', pageName: '' } as any;
  it('证据列 "编辑 删除" ⇒ AI 引用【编辑】不得判锚点越界', async () => {
    const ev = realWorldEvidence('F_OP_COL');
    // ⭐ R84 夹具修正：真实业务数据行**不是表头列**（用户裁决「不能出现业务数据」，
    //   AI 证据清单已按整表判据把这类表排除）。本用例要验的是「单空格分隔的
    //   『编辑 删除』能被拆成锚点」，故只保留真表头列与该具名实体，去掉记录值。
    ev.tables.push({ ref: '#t', selector: '#t', columns: ['序号', '名称', '操作', '编辑 删除'] } as any);
    const client = {
      complete: vi.fn(async () => ({
        text: JSON.stringify({
          operation: '在【联系人】页面，选择一条记录并点击【编辑】进入修改视图',
          expected: '修改视图回显该记录原值',
        }),
      })),
    } as unknown as CaseAIClient;
    const candidate = { operation: '在【联系人】页面，选择一条已有记录打开修改视图', expected: '修改视图回显所选记录的原值' } as any;
    const out = await refineScenarioTextWithOutcome(ctx, candidate, ev, client);
    // 【联系人】不在证据里，仍是真越界；本用例只验证「编辑」不再出现在被拒锚点里
    const rejected = (out as any).rejectedAnchors ?? (out as any).detail ?? '';
    expect(String(rejected)).not.toContain('编辑');
  });

  it('⛔ 证据里完全没有的按钮名【取消】仍必须被拒', async () => {
    const ev = realWorldEvidence('F_NO_CANCEL');
    const client = {
      complete: vi.fn(async () => ({
        text: JSON.stringify({
          operation: '在【费用报销】页面，打开删除确认流程后点击【取消】放弃删除',
          expected: '删除确认流程关闭，记录保持不变',
        }),
      })),
    } as unknown as CaseAIClient;
    const candidate = { operation: '在【费用报销】页面，点击【删除】按钮后进入删除确认流程', expected: '删除确认流程正常进入' } as any;
    const out = await refineScenarioTextWithOutcome(ctx, candidate, ev, client);
    expect(out.status).toBe('rejected');
    expect(String((out as any).detail)).toContain('取消');
  });
});

describe('R67 第三轮 通用叙述字与 prompt 边界', () => {
  it('AI 写「详细展示上述字段属性，最终值一致 / 每列逐项填写」⇒ 不得判残词越界', async () => {
    const r1 = await statusOf('F_DETAIL', clientThatAppends('，详细展示上述字段属性，最终值一致'));
    expect(r1?.status).toBe('generated');
    expect(r1?.reasons.join('；')).not.toContain(AI_FAILURE_CATEGORY_LABEL.residual);
    const r2 = await statusOf('F_FILL', clientThatAppends('，每列逐项填写后核对'));
    expect(r2?.status).toBe('generated');
    expect(r2?.reasons.join('；')).not.toContain(AI_FAILURE_CATEGORY_LABEL.residual);
  });

  it('prompt 明确禁止新增字词 / 数字 / 按钮名 / 超长文案（不放宽安全门）', async () => {
    const complete = vi.fn(async (req: { prompt: string }) => ({
      text: JSON.stringify(pickCandidate(req)),
    }));
    await run(makeInput(['F_PROMPT']), { aiClient: { complete } as unknown as CaseAIClient });
    const prompt = complete.mock.calls[0]?.[0]?.prompt ?? '';
    expect(prompt).toContain('不得新增候选与允许证据之外的字词、数字、按钮名或列名');
    expect(prompt).toContain('预期结果不超过 200 字');
    expect(prompt).toContain('严格只返回 JSON');
  });
});

describe('R67 ⛔ 守门边界不变：发明证据外实体仍必须 ai_failed', () => {
  it('AI 写【手机号】⇒ 仍 ai_failed', async () => {
    const r = await statusOf('F_LEAK_ANCHOR', clientThatAppends('，并在【手机号】输入内容'));
    expect(r?.status).toBe('ai_failed');
  });

  it('AI 写「月球基地登陆并核验星际坐标」⇒ 仍 ai_failed', async () => {
    const r = await statusOf('F_LEAK_RESIDUAL', clientThatAppends('，随后在月球基地登陆并核验星际坐标参数'));
    expect(r?.status).toBe('ai_failed');
  });

  it('列名串里混入证据外实体 ⇒ 仍 ai_failed', async () => {
    const r = await statusOf('F_LEAK_IN_JOIN', clientThatAppends('，列表展示【序号、项目名称、手机号】等列'));
    expect(r?.status).toBe('ai_failed');
  });
});

/**
 * R70（2026-11-23 真机 R68 批次 batch_792faf57… 残留 ai_failed 的根因）：
 * `OA_BXGL_CLBX_05__exception.decline` 候选由**平台确定性生成**为
 *   「…在删除确认弹窗中点击取消按钮」（「取消」是裸词、不在方括号里），
 * 证据（只读探索，不点删除 ⇒ 采不到确认弹窗）里也确实没有「取消」实体。
 * AI 润色只做了「裸词 → 方括号」的排版规范化 ⇒ `【取消】` 成了锚点，
 * 而允许集只收「候选里的方括号实体 + 证据实体」⇒ 判「锚点越界」⇒ 整点 ai_failed。
 *
 * ⛔ 这不是 AI 发明证据外实体：AI 复用的就是**平台自己写进候选的措辞**，
 *   且 AI OFF 路径里同一个候选正常产出、页面零报错 ⇒ 安全门让 AI ON 比 AI OFF 更差。
 * ✅ 修法（纯文本形态、零系统指纹）：锚点子项若不在证据/候选方括号实体允许集里，
 *   但它是**候选原文的连续子串**，则属于「复用候选措辞」，放行；
 *   守门负例（候选与证据都没有的词）仍必须拒绝。
 */
describe('R70 候选措辞复用：裸词加方括号 ≠ 发明证据外实体', () => {
  const ctx = { featureName: '', subModule: '', testPoint: '', pageName: '' } as any;
  /** 真机候选逐字复刻（R68 logs/ai_rejected_terms.log） */
  const candidate = {
    operation: '在【差旅报销】页面，点击【删除】按钮后在删除确认弹窗中点击取消按钮',
    expected: '确认弹窗关闭，该记录仍保留在列表中，数据未发生变化',
  } as any;
  /** 真机 refined 逐字复刻：唯一的差别是给「取消」加了方括号 */
  const refined = {
    operation: '在【差旅报销】页面，点击【删除】按钮，在删除确认弹窗中点击【取消】按钮',
    expected: '删除确认弹窗关闭，该记录仍保留在列表中，数据未发生变化',
  };

  function clientReturning(text: { operation: string; expected: string }): CaseAIClient {
    return {
      complete: vi.fn(async () => ({ text: JSON.stringify(text) })),
    } as unknown as CaseAIClient;
  }

  it('AI 把候选里的裸词「取消」加上方括号 ⇒ 不得判锚点越界（真机 ai_failed 根因）', async () => {
    const out = await refineScenarioTextWithOutcome(
      ctx, candidate, realWorldEvidence('F_DECLINE'), clientReturning(refined),
    );
    expect(out.status).toBe('ok');
    expect((out as any).rejectedAnchors ?? []).not.toContain('取消');
  });

  it('⛔ 候选与证据都没有的词【手机号】仍必须被拒（不放宽守门）', async () => {
    const out = await refineScenarioTextWithOutcome(
      ctx, candidate, realWorldEvidence('F_DECLINE'), clientReturning({
        operation: '在【差旅报销】页面，点击【删除】按钮并在【手机号】输入内容',
        expected: refined.expected,
      }),
    );
    expect(out.status).toBe('rejected');
    expect(String((out as any).detail)).toContain('手机号');
  });

  it('⛔ 候选原文不含「取消」时 AI 写【取消】仍必须被拒（守住 R68 既有负例）', async () => {
    const noCancelCandidate = {
      operation: '在【费用报销】页面，点击【删除】按钮后进入删除确认流程',
      expected: '删除确认流程正常进入',
    } as any;
    const out = await refineScenarioTextWithOutcome(
      ctx, noCancelCandidate, realWorldEvidence('F_NO_CANCEL'), clientReturning({
        operation: '打开删除确认流程后点击【取消】放弃删除',
        expected: '记录保持不变',
      }),
    );
    expect(out.status).toBe('rejected');
    expect(String((out as any).detail)).toContain('取消');
  });
});

/**
 * R70 第二轮（AI ON 真机 batch_b7214e3d-39f6-4b85-903c-52c013566d9c）：
 * 74 点里 73 generated + 1 ai_failed（OA_XJGL_XJJK_01__list.display），
 * 越界字 匹 / 配 出自「列表仅展示匹配的数据行」—— 纯描述性叙述，不是业务实体。
 * ✅ 两处修法都不放宽安全门：
 *   ① 词表补「匹配」等完整描述词（业务概念仍一个都不入表）；
 *   ② prompt **显式给出同一份允许通用叙述词清单** ⇒ AI 知道边界，不再按自然语言
 *      习惯自造词（此前只说「不得新增字词」，却没告诉它哪些词可用 ⇒ 逐字打地鼠）。
 * ⛔ 守门负例（月球基地 / 手机号）仍必须被拒，见下方断言与既有 describe。
 */
describe('R70 第二轮 通用叙述词「匹配」与 prompt 边界', () => {
  const ctx = { featureName: '', subModule: '', testPoint: '', pageName: '' } as any;
  /** 真机候选逐字复刻 */
  const candidate = {
    operation: '在【现金借款】页面，点击【列表】进入该入口对应的视图并核对页面内容',
    expected: '进入【列表】对应的视图，列表展示序号、项目名称、借款人等 6 列（含借款金额、审核状态），可返回原页面',
  } as any;
  /** 单元测试只锁「匹配」这一个修复点；真机逐字原文（含日期选项）由
   *  D:/test-platform-smoke/r70-ai-offline.ts 用真库证据离线重放验证。 */
  const refined = {
    operation: '在【现金借款】页面，点击【列表】进入该入口对应的视图并核对页面内容',
    expected: '进入【列表】对应的视图，列表展示序号、项目名称、借款人等 6 列（含借款金额、审核状态），筛选后仅展示匹配的数据行，刷新后内容保持一致，可返回原页面',
  };

  it('AI 写「仅展示匹配的数据行」⇒ 不得判残词越界（真机唯一 ai_failed 根因）', async () => {
    const client = {
      complete: vi.fn(async () => ({ text: JSON.stringify(refined) })),
    } as unknown as CaseAIClient;
    const out = await refineScenarioTextWithOutcome(ctx, candidate, realWorldEvidence('F_MATCH'), client);
    expect(out.status).toBe('ok');
    expect(String((out as any).detail ?? '')).not.toContain('匹');
  });

  it('⛔ 同一候选下 AI 写「月球基地」仍必须被拒（补词不放宽守门）', async () => {
    const client = {
      complete: vi.fn(async () => ({
        text: JSON.stringify({ operation: refined.operation, expected: '随后在月球基地登陆并核验星际坐标' }),
      })),
    } as unknown as CaseAIClient;
    const out = await refineScenarioTextWithOutcome(ctx, candidate, realWorldEvidence('F_MATCH_GUARD'), client);
    expect(out.status).toBe('rejected');
  });

  it('prompt 显式给出允许通用叙述词清单与用字边界（从根上收敛造词）', async () => {
    const complete = vi.fn(async (req: { prompt: string }) => ({
      text: JSON.stringify(pickCandidate(req)),
    }));
    await run(makeInput(['F_PROMPT_TERMS']), { aiClient: { complete } as unknown as CaseAIClient });
    const prompt = complete.mock.calls[0]?.[0]?.prompt ?? '';
    expect(prompt).toContain('允许通用叙述词');
    expect(prompt).toContain('匹配');
    expect(prompt).toContain('不得出现允许通用叙述词清单之外的汉字');
  });
});

/**
 * R70 第三轮（AI ON 真机导出件 oa-export-r70.xls 审计）：
 *   PLACEHOLDER_LINES 6 / DIRTY_FIELD_NAME_ROWS 2 / PRD ISSUES 5，而 AI OFF 路径全为 0。
 *   根因：prompt 把**原始脏 DOM 文本**当「允许证据」给 AI（`*撤回原因：`、
 *   `请选择时间,格式：HH:mm:ss`、`请输入员工姓名`），AI 原样抄进方括号 ⇒ 脏名 + 串页。
 * ✅ 三处同源修法（全部复用 R65 的 normalizeDisplayEntityName，零系统指纹）：
 *   ① prompt 的允许证据只给清洗名；② 形态关拦「未清洗的方括号实体」（只回退该条）；
 *   ③ 允许集同步收清洗名，避免 AI 写干净名反被判越界。
 * ⛔ 不改 ai_failed 语义、不删证据、不放宽 evidence gate。
 */
describe('R70 第三轮 AI 路径不得把脏 DOM 文本写进用例', () => {
  it('⛔ 形态关拦【*撤回原因：】（带装饰标点的原始采集文本）', () => {
    const violations = checkAiRefinementFormat({
      operation: '在【我的流程】页面，核对【*撤回原因：】字段',
      expected: '该字段为必填，为空时撤回失败',
    });
    expect(violations.some((v) => v.rule === 'dirty_anchor')).toBe(true);
  });

  it('⛔ 形态关拦【请选择时间】/【请输入员工姓名】（UI 输入提示，不是实体名）', () => {
    const violations = checkAiRefinementFormat({
      operation: '查看【请选择时间】与【请输入员工姓名】条件',
      expected: '列表展示匹配的数据',
    });
    expect(violations.some((v) => v.rule === 'dirty_anchor')).toBe(true);
  });

  it('✅ 干净实体名【撤回原因】【省/市】不得被误伤', () => {
    const violations = checkAiRefinementFormat({
      operation: '在【项目总览】页面，核对【撤回原因】与【省/市】字段',
      expected: '字段值展示正确',
    });
    expect(violations.some((v) => v.rule === 'dirty_anchor')).toBe(false);
  });

  it('⛔ 脏名只判 format（回退该条确定性文案），不得升级成 ai_failed', async () => {
    const ctx = { featureName: '', subModule: '', testPoint: '', pageName: '' } as any;
    const candidate = {
      operation: '在【我的流程】页面，点击【撤回】并核对字段',
      expected: '撤回结果符合预期',
    } as any;
    const client = {
      complete: vi.fn(async () => ({
        text: JSON.stringify({
          operation: '在【我的流程】页面，点击【撤回】并核对【*撤回原因：】字段',
          expected: '撤回结果符合预期',
        }),
      })),
    } as unknown as CaseAIClient;
    const out = await refineScenarioTextWithOutcome(ctx, candidate, realWorldEvidence('F_DIRTY_ANCHOR'), client);
    expect(out.status).toBe('rejected');
    expect((out as any).category).toBe('format');
  });

  it('✅ prompt 的允许证据是清洗名，不再把原始脏文本喂给 AI', async () => {
    const complete = vi.fn(async (req: { prompt: string }) => ({
      text: JSON.stringify(pickCandidate(req)),
    }));
    await run(makeInput(['F_CLEAN_EVIDENCE']), { aiClient: { complete } as unknown as CaseAIClient });
    const prompt = complete.mock.calls[0]?.[0]?.prompt ?? '';
    expect(prompt).not.toContain('请选择时间,格式');
    expect(prompt).not.toContain('*撤回原因：');
    expect(prompt).toContain('撤回原因');
    expect(prompt).toContain('方括号内只能写干净的实体名');
  });

  it('✅ AI 引用清洗名【日期】【时间】不得判锚点越界（允许集同源）', async () => {
    const ctx = { featureName: '', subModule: '', testPoint: '', pageName: '' } as any;
    const candidate = {
      operation: '在【加班申请】页面，核对查询条件后执行查询',
      expected: '列表展示匹配的数据',
    } as any;
    const client = {
      complete: vi.fn(async () => ({
        text: JSON.stringify({
          operation: '在【加班申请】页面，核对【日期】与【时间】条件后执行查询',
          expected: '列表展示与查询条件匹配的数据行',
        }),
      })),
    } as unknown as CaseAIClient;
    const out = await refineScenarioTextWithOutcome(ctx, candidate, realWorldEvidence('F_CLEAN_ANCHOR'), client);
    expect(out.status).toBe('ok');
  });
});

describe('R74 公司风格空泛表达：AI 形态关与最终强校验同源', () => {
  it('prompt 显式给出禁止空泛表达清单', async () => {
    const complete = vi.fn(async (req: { prompt: string }) => ({
      text: JSON.stringify(pickCandidate(req)),
    }));
    await run(makeInput(['F_VAGUE_PROMPT']), { aiClient: { complete } as unknown as CaseAIClient });
    const prompt = complete.mock.calls[0]?.[0]?.prompt ?? '';
    expect(prompt).toContain('禁止空泛表达');
    expect(prompt).toContain('结果正确');
  });

  it('AI 写「查询结果正确」⇒ 不得进入产物，不得产生阻断级质量门问题', async () => {
    const out = await run(makeInput(['F_VAGUE_GATE']), { aiClient: clientThatAppends('，查询结果正确') });
    const rows = out.caseRows.flat();
    expect(out.featureResults?.find((item) => item.featureId === 'F_VAGUE_GATE')?.status).toBe('generated');
    expect(rows.some((row) => String(row.expected).includes('结果正确'))).toBe(false);
    expect(out.qualityGateIssues.filter((issue) => issue.blocking)).toEqual([]);
  });
});

/**
 * R76（2026-11-23 真机 AI ON batch_720073c5…）：74 点里唯一 1 点 ai_failed。
 * `OA_BXGL_CLBX_05__exception.confirm` 候选原文只有「点击确认按钮」，AI 却自行扩写成
 * 「点击【取消】按钮后再次点击【删除】按钮并点击【确认】按钮」，并新增 `【取消】` 实体。
 * 这是 **PRD 行 990 意义的真越界**（证据外控件 + 新增场景分支），安全门判 anchor 完全正确，
 * ⛔ 不得放宽允许集、不得把「取消」当通用词放行、不得静默降级成 AI 成功。
 *
 * ✅ 正解 = 从「让 AI 不产出越界」根治：
 *   ① prompt 显式给出**允许写入方括号的实体清单**（候选方括号实体 ∪ 清洗后证据名，
 *      与判定侧同源），并声明通用叙述词只能用于裸叙述、不得扩写动作/场景；
 *   ② 语义关判 anchor 时做**一次纠错重问**：把被拒锚点明列为禁用，要求 AI 复用候选原文
 *      措辞与动作序列。第二次仍越界才按 PRD 标 ai_failed（不放宽、不静默、不伪造）。
 *   ⇒ 零系统名、零页面名、零中文控件词表，符合 HARD RULE #0。
 */
describe('R76 场景扩写越界：prompt 实体白名单 + 越界纠错重问（守门不放宽）', () => {
  const ctx = { featureName: '', subModule: '', testPoint: '', pageName: '' } as any;
  /** 真机 R75 logs/ai_rejected_terms.log 逐字复刻 */
  const confirmCandidate = {
    operation: '在【差旅报销】页面，点击【删除】按钮后核对删除确认弹窗中的影响范围说明并点击确认按钮',
    expected: '确认后该记录从列表中移除，列表刷新后不再展示该记录；确认前数据保持不变',
  } as any;
  const expanded = {
    operation: '在【差旅报销】页面，查看【删除】入口，点击【删除】按钮，核对确认弹窗中的影响范围说明，点击【取消】按钮后再次点击【删除】按钮并点击【确认】按钮',
    expected: '点击【取消】后删除操作取消，该记录保持不变并仍在列表中展示；再次点击【删除】并点击【确认】后，该记录从列表中移除，列表刷新后不再展示该记录',
  };

  it('prompt 显式给出方括号实体白名单与「不得扩写场景/动作」边界', async () => {
    const complete = vi.fn(async (req: { prompt: string }) => ({
      text: JSON.stringify(pickCandidate(req)),
    }));
    await run(makeInput(['F_R76_PROMPT']), { aiClient: { complete } as unknown as CaseAIClient });
    const prompt = complete.mock.calls[0]?.[0]?.prompt ?? '';
    expect(prompt).toContain('允许写入方括号的实体清单');
    expect(prompt).toContain('通用叙述词');
    expect(prompt).toContain('不得扩写');
  });

  it('AI 首次扩写【取消】分支 ⇒ 纠错重问后 generated，产物不得含越界实体', async () => {
    let calls = 0;
    const complete = vi.fn(async (req: { prompt: string }) => {
      calls += 1;
      return { text: JSON.stringify(calls === 1 ? expanded : pickCandidate(req)) };
    });
    const out = await run(makeInput(['F_R76_RETRY']), { aiClient: { complete } as unknown as CaseAIClient });
    expect(calls).toBeGreaterThan(1);
    expect(out.featureResults?.find((item) => item.featureId === 'F_R76_RETRY')?.status).toBe('generated');
    expect(out.caseRows.flat().some((row) => String(row.operation).includes('【取消】'))).toBe(false);
    expect(out.qualityGateIssues.filter((issue) => issue.blocking)).toEqual([]);
  });

  it('纠错 prompt 必须明列被拒锚点并要求复用候选原文动作序列', async () => {
    let calls = 0;
    const complete = vi.fn(async (req: { prompt: string }) => {
      calls += 1;
      return { text: JSON.stringify(calls === 1 ? expanded : pickCandidate(req)) };
    });
    await run(makeInput(['F_R76_REPAIR']), { aiClient: { complete } as unknown as CaseAIClient });
    const repairPrompt = complete.mock.calls[1]?.[0]?.prompt ?? '';
    expect(repairPrompt).toContain('越界方括号实体');
    expect(repairPrompt).toContain('严格复用');
  });

  it('⛔ 守门边界不变：AI 两次都写证据外实体【手机号】⇒ 仍 ai_failed', async () => {
    const complete = vi.fn(async (req: { prompt: string }) => {
      const c = pickCandidate(req);
      return { text: JSON.stringify({ operation: `${c.operation}，并在【手机号】输入内容`, expected: c.expected }) };
    });
    const out = await run(makeInput(['F_R76_LEAK']), { aiClient: { complete } as unknown as CaseAIClient });
    expect(out.featureResults?.find((item) => item.featureId === 'F_R76_LEAK')?.status).toBe('ai_failed');
  });

  it('⛔ 直接调润色链路：两次都扩写【取消】⇒ 仍判 anchor 越界，不得放行', async () => {
    const client = {
      complete: vi.fn(async () => ({ text: JSON.stringify(expanded) })),
    } as unknown as CaseAIClient;
    const out = await refineScenarioTextWithOutcome(
      ctx, confirmCandidate, realWorldEvidence('F_R76_GUARD'), client,
    );
    expect(out.status).toBe('rejected');
    expect((out as any).category).toBe('anchor');
  });
});

/**
 * R77（2026-11-23 真机 AI ON batch_001561c2…）：R76 修好后仍剩 1 点 ai_failed。
 * `OA_JXGL_JXCX_01__list.display.header_check` 的 AI 预期写成
 * 「…各列**名称**与表头文字一致」，越界字只有「称」——词表里已有「表头文字 /
 * 各列 / 一致 / 列名」，却没有任何词含「称」字 ⇒ 通用描述词误杀（与 R59/R67/R70 同类）。
 * ⛔ 这是措辞层噪声，**不是**发明业务实体；但安全门「每个字都要有来源」的判据不能放宽。
 * ✅ 两层根治：① 按既有收敛原则补**完整描述词**（名称 / 列名称）；
 *   ② 对「越界词全部为单字且 ≤2 个」的 residual 做**一次纠错重问**（与 R76 anchor 同机制），
 *      让 AI 自己复用候选原文；多字真越界（月球基地 / 手机号）不重问，
 *      ⇒ 既不放宽守门，也不破坏「连续 3 次失败熔断」的冻结契约。
 */
describe('R77 单字残词越界：完整描述词 + 纠错重问（守门与熔断不放宽）', () => {
  const ctx = { featureName: '', subModule: '', testPoint: '', pageName: '' } as any;
  /** 真机 R76 logs/ai_rejected_terms.log 逐字复刻 */
  const headerCandidate = {
    operation: '在【绩效查询】页面，观察并核对列表的表头字段信息（序号、被考核人、考核月份…）',
    expected: '列表正确展示序号、被考核人、考核月份等 8 列',
  } as any;
  const headerRefined = {
    operation: '在【绩效查询】页面，观察并核对列表的表头字段信息',
    expected: '列表正确展示序号、被考核人、考核月份等8列，各列名称与表头文字一致',
  };
  /** 真机该点的证据里没有任何含「称」字的列名（序号 / 被考核人 / 考核月份…） */
  const headerEvidence = {
    ...realWorldEvidence('F_R77_NAME'),
    fields: [],
    tables: [{ ref: 't', selector: 't', columns: ['序号', '被考核人', '考核月份'], rowCount: 0 }],
    actionEntries: [],
    containers: [],
    states: ['base'],
  } as unknown as FeatureEvidence;

  it('prompt 的允许通用叙述词清单必须含完整词「名称」', async () => {
    const complete = vi.fn(async (req: { prompt: string }) => ({
      text: JSON.stringify(pickCandidate(req)),
    }));
    await run(makeInput(['F_R77_PROMPT']), { aiClient: { complete } as unknown as CaseAIClient });
    const prompt = complete.mock.calls[0]?.[0]?.prompt ?? '';
    const line = prompt.split('\n').find((s) => s.startsWith('允许通用叙述词')) ?? '';
    expect(line).toContain('名称');
  });

  it('真机 R76 样本：AI 写「各列名称与表头文字一致」⇒ 不判越界', async () => {
    const client = {
      complete: vi.fn(async () => ({ text: JSON.stringify(headerRefined) })),
    } as unknown as CaseAIClient;
    const out = await refineScenarioTextWithOutcome(
      ctx, headerCandidate, headerEvidence, client,
    );
    expect(out.status).toBe('ok');
  });

  it('单字残词越界 ⇒ 一次纠错重问，第二次复用候选原文后 generated', async () => {
    let calls = 0;
    const complete = vi.fn(async (req: { prompt: string }) => {
      calls += 1;
      const c = pickCandidate(req);
      return {
        text: JSON.stringify(calls === 1
          ? { operation: c.operation, expected: `${c.expected}，各列称谓与表头文字一致` }
          : c),
      };
    });
    const out = await run(makeInput(['F_R77_REPAIR']), {
      aiClient: { complete } as unknown as CaseAIClient,
    });
    expect(out.featureResults?.find((item) => item.featureId === 'F_R77_REPAIR')?.status).toBe('generated');
    const repairPrompts = complete.mock.calls
      .map((call) => String(call[0]?.prompt ?? ''))
      .filter((prompt) => prompt.includes('越界叙述字'));
    expect(repairPrompts.length).toBeGreaterThan(0);
    expect(repairPrompts[0]).toContain('严格复用');
  });

  it('⛔ 多字真越界不得触发重问，仍被拒且只调用一次 LLM（保护熔断契约）', async () => {
    const complete = vi.fn(async () => ({
      text: JSON.stringify({
        operation: '在页面执行月球基地登陆并核验星际坐标参数',
        expected: '界面展示星际坐标校验结论',
      }),
    }));
    const out = await refineScenarioTextWithOutcome(
      ctx, headerCandidate, realWorldEvidence('F_R77_GUARD'), { complete } as unknown as CaseAIClient,
    );
    expect(out.status).toBe('rejected');
    expect(complete.mock.calls.length).toBe(1);
  });
});

/**
 * R80/S1（2026-11-24 真机 AI ON batch_8b18aaa9…）：2 个功能点 ai_failed
 * `OA_LXR_X_02` / `OA_LXR_X_04`，响应 reason = 「残词越界：Y、N、Y、N」。
 *
 * 真库证据：两个 radio 字段 name='是' / '否'，`options: ["Y","N"]`（后台枚举值）。
 * 确定性 `form.enum` 文案把真实选项写进方括号「依次选择【Y】【N】」；
 * AI 润色只把方括号去掉写成裸 Y / N ⇒ **residual 关拒绝**。
 *
 * 根因：`collectAllowedNarrativeChars` 只收 `field.name`，而 `collectAnchorTerms`
 * 早已收 `field.options` ⇒ **两个允许集不同源**。且 `add()` 会剥离方括号实体，
 * 候选里的【Y】【N】不计入叙述层字符 ⇒ 证据内真实选项反而没有来源。
 *
 * ✅ 正解：叙述层允许集与锚点层同源，纳入 `field.options`（只认证据里真实存在的值）。
 * ⛔ 守门不放宽：证据里没有的拉丁字母仍必须被拒（防「AI 发明实体」后门）。
 */
describe('R80/S1 证据枚举值不得被 residual 关误杀（两允许集同源）', () => {
  const ctx = { featureName: '', subModule: '', testPoint: '', pageName: '' } as any;

  const enumEvidence = (): FeatureEvidence => ({
    featureId: 'F_ENUM_LATIN',
    actionKind: 'create',
    states: ['base', 'create'],
    fields: [
      { ref: 'input[name="type"]', selector: 'input[name="type"]', name: '是', inputType: 'radio', options: ['Y', 'N'] },
      { ref: 'input[name="type"]', selector: 'input[name="type"]', name: '否', inputType: 'radio', options: ['Y', 'N'] },
    ],
    tables: [],
    actionEntries: [{ actionKind: 'create', ref: '#add', selector: '#add', text: '新增', triggerable: false, observed: true }],
    containers: [],
    coverageKeys: ['form.enum'],
    evidenceLevel: 'observed', needsReview: false, uncovered: [],
  } as unknown as FeatureEvidence);

  // 平台确定性文案（actionScenarioEngine form.enum 渲染）：真实选项写在【】里
  const candidate = {
    operation: '在【是】【否】下拉框依次选择【Y】【N】并核对选中值，随后执行提交',
    expected: '所选可选项均被表单接受，提交后记录中保存的值与选择一致',
  };

  const clientReturning = (operation: string): CaseAIClient => ({
    complete: vi.fn(async () => ({ text: JSON.stringify({ operation, expected: candidate.expected }) })),
  } as unknown as CaseAIClient);

  it('AI 把证据内真实枚举值写成裸 Y / N ⇒ 不得判残词越界', async () => {
    const out = await refineScenarioTextWithOutcome(
      ctx,
      candidate,
      enumEvidence(),
      clientReturning('在【是】【否】下拉框依次选择 Y、N 并核对选中值，随后执行提交'),
    );
    expect(out.status).toBe('ok');
    if (out.status === 'ok') expect(out.text.operation).toContain('Y、N');
  });

  it('⛔ 守门边界：证据里不存在的拉丁字母仍必须被拒（不开放「发明实体」后门）', async () => {
    const out = await refineScenarioTextWithOutcome(
      ctx,
      candidate,
      enumEvidence(),
      clientReturning('在【是】【否】下拉框依次选择 X、Z 并核对选中值，随后执行提交'),
    );
    expect(out.status).toBe('rejected');
  });

  it('⛔ 无 options 的证据里写 Y / N 仍必须被拒（只认真实存在的枚举值）', async () => {
    const noOptions = { ...enumEvidence(), fields: enumEvidence().fields.map((f) => ({ ...f, options: undefined })) } as unknown as FeatureEvidence;
    const out = await refineScenarioTextWithOutcome(
      ctx,
      candidate,
      noOptions,
      clientReturning('在【是】【否】下拉框依次选择 Y、N 并核对选中值，随后执行提交'),
    );
    expect(out.status).toBe('rejected');
  });
});
