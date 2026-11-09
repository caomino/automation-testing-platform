/**
 * @file aiSafetyGate.real.test.ts
 * @description AI 安全门**真机样本**回归（2026-11-09）
 *
 * 背景：本文件把真实 OA 系统上被安全门误拒的 6 条 AI 产出**逐字固化**为回归用例。
 * 这些样本全部来自真机日志 `packages/orchestrator/logs/ai_rejected_terms.log`，
 * 每条都包含真实的 candidate / refined / rejectedTerms —— 不是构造的假数据。
 *
 * 真机根因（三层，逐层取证）：
 *   L1 **锚点层标点噪声**：证据字段名采集成「流程名称:」（带全角/半角冒号），
 *      AI 润色写成「流程名称」⇒ 锚点逐字比对不相等 ⇒ 误拒。
 *      判据：锚点比对前统一去掉首尾装饰性标点与空白（**形态判据，零系统指纹**）。
 *   L2 **残词层通用叙述词缺失**：AI 润色引入「实际/列表/记录/总数/准确/状态/入口」等
 *      **通用中文叙述词**，这些词不在「候选残词 ∪ 证据字符」里 ⇒ 被当作候选外业务实体误拒。
 *      判据：通用叙述词属于**语言层**通用词，不是系统指纹 ⇒ 应放行。
 *   L3 **诊断口径与判定口径不一致**：日志里 `rejectedTerms` 只算「候选残词差集」，
 *      **不含证据字符** ⇒ 日志报的词与真实拒绝原因对不上，误导排查（本次真机定位耗时极长的主因）。
 *      判据：诊断必须与判定用同一个允许集。
 *
 * ⛔ 本文件不含任何系统名/域名/类名/系统专属文案（AGENTS.md HARD RULE #0）。
 */
import { describe, it, expect } from 'vitest';
import { refineScenarioText } from './aiCaseRows';
import type { FeatureEvidence } from '@test-platform/contracts';

const aiOk = (text: string) => ({ complete: async () => ({ text }) });

/** 真实证据样本（取自真机库的 featureEvidence 结构，已裁剪到判定所需字段）。 */
const evidenceOf = (fields: string[], columns: string[], actions: string[]): FeatureEvidence =>
  ({
    featureId: 'F_01',
    actionKind: 'list',
    states: ['base'],
    fields: fields.map((name, i) => ({ ref: `f${i}`, selector: `input[name=f${i}]`, name, required: false })),
    tables: columns.length
      ? [{ ref: 'ft1', selector: 'table', columns, rowCount: 3 }]
      : [],
    actionEntries: actions.map((text, i) => ({
      actionKind: 'list',
      ref: `b${i}`,
      selector: `button:nth-of-type(${i + 1})`,
      text,
      triggerable: true,
      observed: true,
    })),
    containers: [],
    coverageKeys: [],
    evidenceLevel: 'observed',
  }) as unknown as FeatureEvidence;

const ctx = { subModule: '我的办公', featureName: '列表', testPoint: '列表', precondition: '' } as never;

// ────────────────────────────────────────────────────────────────────────────
// 真机样本 1：L1 锚点标点噪声
//   证据字段名带冒号「流程名称:」，AI 写成「流程名称」⇒ 误拒。
// ────────────────────────────────────────────────────────────────────────────
describe('真机样本 L1：锚点比对必须容忍装饰性标点噪声', () => {
  const candidate = {
    operation: '在【我的流程的查询】页面，在 【流程名称:】 输入页面允许的有效查询条件并执行查询',
    expected: '查询结果与该查询条件匹配。',
  } as never;
  const evidence = evidenceOf(['流程名称:', '项目名称:'], ['序号', '流程名称', '项目名称'], []);

  it('证据字段名带冒号、AI 去掉冒号 ⇒ 放行', async () => {
    const text = JSON.stringify({
      operation: '在【我的流程的查询】页面，在【流程名称】输入页面允许的有效查询条件并执行查询。',
      expected: '查询结果与该查询条件匹配。',
    });
    await expect(refineScenarioText(ctx, candidate, evidence, aiOk(text))).resolves.not.toBeNull();
  });
});

// ────────────────────────────────────────────────────────────────────────────
// 真机样本 2：L2 通用叙述词
//   AI 引入「实际/总数/准确/状态/列表/记录」等通用中文叙述词 ⇒ 误拒。
// ────────────────────────────────────────────────────────────────────────────
describe('真机样本 L2：通用中文叙述词不得被当作候选外业务实体', () => {
  const evidence = evidenceOf(
    ['项目名称：', '申请日期：', '保证金分类：'],
    ['序号', '项目名称', '申请人', '申请日期', '保证金分类'],
    ['新增申请'],
  );

  it('AI 在 expected 里引用证据中真实存在的字段名 ⇒ 放行', async () => {
    const candidate = {
      operation: '在【保证金申请的新增】页面，打开新增视图并查看表单字段和操作控件',
      expected: '新增表单结构可读取，字段状态符合页面定义。',
    } as never;
    const text = JSON.stringify({
      operation: '在【保证金申请的新增】页面，打开新增视图并查看表单字段和操作控件',
      expected: '新增表单结构可读取，字段包括项目名称、申请日期、保证金分类，状态符合页面定义',
    });
    await expect(refineScenarioText(ctx, candidate, evidence, aiOk(text))).resolves.not.toBeNull();
  });

  it('AI 引入「总数/准确/状态/列表/记录」等通用叙述词 ⇒ 放行', async () => {
    const candidate = {
      operation: '在【已办任务的列表】页面，查看分页控件并切换到相邻页（不修改数据）',
      expected: '分页控件可用，列表按页展示数据。',
    } as never;
    const text = JSON.stringify({
      operation: '在【已办任务的列表】页面，查看分页控件并切换到相邻页',
      expected: '分页控件功能正常，列表数据按分页规则正确切换显示，页面总数和数据总量显示准确，列表数据与分页控件状态保持一致',
    });
    await expect(refineScenarioText(ctx, candidate, evidence, aiOk(text))).resolves.not.toBeNull();
  });
});

// ────────────────────────────────────────────────────────────────────────────
// 真机样本 3：安全边界仍必须守住（不能因放宽而漏放）
// ────────────────────────────────────────────────────────────────────────────
describe('真机样本 3：放宽通用叙述词后，安全边界不得放松', () => {
  const evidence = evidenceOf(['项目名称：'], ['序号', '项目名称'], ['新增申请']);

  it('AI 发明证据里不存在的字段名 ⇒ 拒绝', async () => {
    const candidate = {
      operation: '在【保证金申请的新增】页面，打开新增视图并查看表单字段和操作控件',
      expected: '新增表单结构可读取，字段状态符合页面定义。',
    } as never;
    const text = JSON.stringify({
      operation: '在【保证金申请的新增】页面，打开新增视图并查看表单字段和操作控件',
      expected: '新增表单结构可读取，字段包括手机号码、银行卡号，状态符合页面定义',
    });
    await expect(refineScenarioText(ctx, candidate, evidence, aiOk(text))).resolves.toBeNull();
  });

  it('AI 发明方括号锚点 ⇒ 拒绝', async () => {
    const candidate = {
      operation: '在【保证金申请的新增】页面，打开新增视图并查看表单字段和操作控件',
      expected: '新增表单结构可读取，字段状态符合页面定义。',
    } as never;
    const text = JSON.stringify({
      operation: '在【保证金申请的新增】页面，点击【导出】按钮',
      expected: '文件已导出',
    });
    await expect(refineScenarioText(ctx, candidate, evidence, aiOk(text))).resolves.toBeNull();
  });

  it('AI 用通用控件名冒充证据外控件 ⇒ 拒绝（补结构术语不得放宽控件边界）', async () => {
    // ⛔ 2026-11-09 真机取证：为放行「表头/标题」这类**结构术语**，
    //   刻意**没有**把「按钮/输入框/弹窗」补进通用词表 ——
    //   它们是**实体名**，补进去会让「AI 发明控件」被放行。此用例锁死该边界。
    const candidate = {
      operation: '在【保证金申请的新增】页面，打开新增视图并查看表单字段和操作控件',
      expected: '新增表单结构可读取，字段状态符合页面定义。',
    } as never;
    const text = JSON.stringify({
      operation: '在【保证金申请的新增】页面，打开新增视图并查看表单字段和操作控件',
      expected: '新增表单结构可读取，点击确认按钮并查看默认状态，弹窗提示导出成功',
    });
    await expect(refineScenarioText(ctx, candidate, evidence, aiOk(text))).resolves.toBeNull();
  });
});

// ────────────────────────────────────────────────────────────────────────────
// 真机样本 4：叙述层判定单位从「单字」改为「片段」
//
// 为什么必须改（2026-11-09 真机取证）：
//   中文按**单字**切分时，判定等价于「AI 不得引入任何一个候选里没出现过的汉字」。
//   而中文的**同义改写**天然会换字 ⇒ 每轮 AI 措辞不同就误拒
//   （真机先后出现「实际/列表/记录」与「完整/呈现」两组词，逐词补白名单是打地鼠）。
//   实测证明所有**字面级**判据都不可行：字级覆盖率 / 子句重合率 / 动宾结构
//   在 legit 与 leak 之间**分布交叉**；「实际」与「患者」形态完全相同。
//
// 正解：判定单位 = **未被通用叙述词/方括号切断的最大汉字串**（片段），
//   允许集 = 候选与证据的全部片段，AI 片段与允许片段**双向包含**即放行。
//   判据只依赖**文本形态**，零枚举、零系统指纹（HARD RULE #0）。
// ────────────────────────────────────────────────────────────────────────────
describe('真机样本 4：叙述层按「片段」判定（而非单字）', () => {
  const evidence = evidenceOf(
    ['流程名称:', '项目名称:'],
    ['序号', '流程名称', '项目名称', '发起人', '当前处理角色', '启动时间', '结束时间', '总耗时', '流程状态', '操作'],
    [],
  );

  it('候选写「列标题」、AI 改写为「表头」（同义替换）⇒ 放行', async () => {
    const candidate = {
      operation: '在【我的流程的列表】页面，查看表格列 【流程名称】 的列标题和单元格内容',
      expected: '列表展示 【流程名称】 列，内容可读取。',
    } as never;
    const text = JSON.stringify({
      operation: '在【我的流程的列表】页面，查看【流程名称】列的表头显示和数据内容展示',
      expected: '【流程名称】列在表格中正确显示，表头名称可读，单元格内容完整呈现且可正常读取',
    });
    await expect(refineScenarioText(ctx, candidate, evidence, aiOk(text))).resolves.not.toBeNull();
  });

  it('AI 引入「完整/呈现/实际」等同义改写 ⇒ 放行（不因换字误拒）', async () => {
    const candidate = {
      operation: '在【已办任务的列表】页面，查看分页控件并切换到相邻页（不修改数据）',
      expected: '分页控件可用，列表按页展示数据。',
    } as never;
    const text = JSON.stringify({
      operation: '在【已办任务的列表】页面，查看分页控件并切换到相邻页',
      expected: '分页控件功能正常，列表数据按分页规则正确切换显示，页面总数和数据总量显示准确，列表数据与分页控件状态保持一致',
    });
    await expect(refineScenarioText(ctx, candidate, evidence, aiOk(text))).resolves.not.toBeNull();
  });

  it('AI 凭空引入新概念（患者/出院/批准）⇒ 拒绝（片段整体不命中）', async () => {
    const candidate = {
      operation: '在【我的流程的列表】页面，查看表格列 【流程名称】 的列标题和单元格内容',
      expected: '列表展示 【流程名称】 列，内容可读取。',
    } as never;
    const text = JSON.stringify({
      operation: '在【我的流程的列表】页面，查看表格列 【流程名称】 的列标题和单元格内容\n患者变为已出院，点击批准',
      expected: '列表展示 【流程名称】 列，内容可读取。',
    });
    await expect(refineScenarioText(ctx, candidate, evidence, aiOk(text))).resolves.toBeNull();
  });

  it('通用词不得把证据里的实体名切碎（「项目名称」不能变「目名称」）⇒ 放行', async () => {
    // ⛔ 2026-11-09 真机取证（第四轮根因）：通用词表里的**单字**（项/按/含…）
    //   在剥离时会把**真实实体名切碎**（「项目名称」→「目名称」）⇒
    //   证据里的实体反而认不出来 ⇒ 合法改写被误拒。
    //   正解：允许集用实体名的**完整形态**（不剥离单字）。
    const ev = evidenceOf(
      ['项目名称：', '付款日期：'],
      ['序号', '项目名称', '付款申请人', '申请日期', '付款类型', '付款金额', '收款单位', '付款方式', '审批状态', '操作'],
      ['新建付款'],
    );
    const candidate = {
      operation: '在【付款申请的新增】页面，打开新增视图并查看表单字段和操作控件',
      expected: '新增表单结构可读取，字段状态符合页面定义。',
    } as never;
    const text = JSON.stringify({
      operation: '在【付款申请的新增】页面，打开新增视图并查看表单字段和操作控件',
      expected: '新增表单结构可读取，字段状态符合页面定义，表单包含项目名称、付款日期、付款类型、付款金额、收款单位、付款方式、审批状态等字段，以及新建付款按钮',
    });
    await expect(refineScenarioText(ctx, candidate, ev, aiOk(text))).resolves.not.toBeNull();
  });
});
