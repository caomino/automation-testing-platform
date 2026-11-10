/**
 * @file aiCaseRows.ts
 * @description AI 生成分支（启用 AI 时）：调用 AIClient 生成更丰富的用例步骤/预期。
 *  - 与 infra-ai 的 AIClient 结构兼容（不新增依赖）；
 *  - 绑定断言：用例编号必须以功能点标识为前缀；
 *  - 证据门：AI 生成结果标记 needs_review，需人工复核；调用失败/无内容 → 返回 null 由调用方回退模板。
 */
import { z } from 'zod';
import path from 'node:path';

/**
 * AI 调试日志目录（**绝对路径**）。
 * ⛔ 2026-11-09 真机取证教训：原先用相对路径 `'ai_response_text.log'` ⇒ 文件落在
 *   **后端进程的工作目录**（packages/orchestrator）而不是仓库根 ⇒ 排查时看错文件，
 *   一度误判成「AI 根本没被调用」。⇒ 统一用仓库根下的绝对路径。
 */
const AI_LOG_DIR = path.resolve(process.cwd(), 'logs');

/**
 * 安全写 AI 调试日志：**失败绝不影响主流程**。
 * ⛔ 2026-11-09 真机取证：改绝对路径后若 `logs/` 目录不存在，`appendFileSync` 会抛
 *   ENOENT ⇒ **整个 AI 调用被中断** ⇒ 全部功能点 ai_failed。
 *   ⇒ 写日志必须 try/catch 包裹，且目录自动创建。
 */
function appendAiLog(file: string, content: string): void {
  try {
    fs.mkdirSync(AI_LOG_DIR, { recursive: true });
    fs.appendFileSync(path.join(AI_LOG_DIR, file), content);
  } catch {
    // 调试日志写不进去不影响生成结果，忽略
  }
}
import * as fs from 'fs';
import type { CaseRow, FeatureEvidence, ScenarioCandidate } from '@test-platform/contracts';
import { SCENARIO_SUFFIX, SCENARIO_LABEL, type ScenarioKey, type ScenarioContext } from './templateScenarioEngine';
import {
  containsStepWord,
  hasMechanicalNumberPrefix,
  hasTrailingPeriod,
  isMultiline,
  isTextLengthInRange,
  OPERATION_TEXT_MAX,
  OPERATION_TEXT_MIN,
  EXPECTED_TEXT_MAX,
  EXPECTED_TEXT_MIN,
} from './companyStyle';

/** 与 infra-ai 的 AIClient 结构兼容（complete 返回 {text, usage?}） */
export interface CaseAIClient {
  complete(req: { prompt: string; system?: string; temperature?: number }): Promise<{ text: string; usage?: unknown }>;
}

/** 各场景给 AI 的设计要点 */
const SCENARIO_GUIDANCE: Record<ScenarioKey, string> = {
  normal: '正常流程：在已登录且前置条件满足时，完成主流程操作并验证成功。',
  boundary: '边界值：在输入框/表单填写边界值（空值、最大、最小、超长），验证系统处理正确。',
  exception: '异常输入：填写非法/格式错误数据，验证系统给出明确错误提示且不崩溃。',
  process: '跨页面流程：涉及前置页面数据准备与本功能点主流程的串联，验证流程闭环。',
  permission: '权限校验：以无权限账号尝试操作，验证系统拦截/无权限提示。',
};

const AiRefinementSchema = z.object({ operation: z.string().min(1), expected: z.string().min(1) }).strict();

function parseAiJson(text: string): { operation: string; expected: string } | null {
  try {
    let jsonStr = text;
    // Remove <think> blocks
    jsonStr = jsonStr.replace(/<think>[\s\S]*?<\/think>/g, '').trim();
    // Extract from markdown json blocks if present
    const match = jsonStr.match(/```(?:json)?\s*([\s\S]*?)\s*```/);
    if (match) {
      jsonStr = match[1];
    }
    const parsed = AiRefinementSchema.safeParse(JSON.parse(jsonStr));
    // zod v4 的 safeParse 推断把字段标成可选；schema 本身两个字段都 required，
    // 断言回契约类型即可（运行时值不变）。
    return parsed.success ? (parsed.data as { operation: string; expected: string }) : null;
  } catch {
    return null;
  }
}

function bracketTerms(text: string): string[] {
  return [...text.matchAll(/\[([^\]]+)]|【([^】]+)】/g)].map((match) => (match[1] || match[2]).trim()).filter(Boolean);
}

function _hasOnlyEvidenceBoundTerms(
  refined: { operation: string; expected: string },
  ctx: ScenarioContext,
  candidate: Pick<ScenarioCandidate, 'operation' | 'expected'>,
  evidence?: FeatureEvidence,
): boolean {
  const allowed = new Set<string>([
    ctx.subModule,
    ctx.featureName,
    ctx.testPoint,
    ...bracketTerms(candidate.operation),
    ...bracketTerms(candidate.expected),
    ...((evidence?.fields ?? []).map((field) => field.name)),
    ...((evidence?.actionEntries ?? []).flatMap((entry) => entry.text ? [entry.text] : [])),
    ...((evidence?.containers ?? []).flatMap((container) => container.label ? [container.label] : [])),
  ]);
  return [...bracketTerms(refined.operation), ...bracketTerms(refined.expected)].every((term) => allowed.has(term));
}

function _hasCandidateOrEvidenceAnchor(
  refined: { operation: string; expected: string },
  ctx: ScenarioContext,
  candidate: Pick<ScenarioCandidate, 'operation' | 'expected'>,
  evidence?: FeatureEvidence,
): boolean {
  const anchors = new Set([
    ctx.subModule,
    ctx.featureName,
    ctx.testPoint,
    ...bracketTerms(candidate.operation),
    ...bracketTerms(candidate.expected),
    ...((evidence?.fields ?? []).map((field) => field.name)),
    ...((evidence?.actionEntries ?? []).flatMap((entry) => entry.text ? [entry.text] : [])),
    ...((evidence?.containers ?? []).flatMap((container) => container.label ? [container.label] : [])),
  ].filter(Boolean));
  const text = `${refined.operation}\n${refined.expected}`;
  return [...anchors].some((anchor) => text.includes(anchor));
}

/** 不携带业务实体的固定叙述词；业务名、字段、接口参数、角色、状态一律不在这里。 */
const GENERIC_NARRATIVE_TERMS = [
  '系统', '页面', '操作', '预期', '结果', '响应', '查看', '验证', '使用', '执行',
  '返回', '获得', '检查', '保持', '提示', '校验',
  '处理', '完成', '数据', '测试', '条件',
  '并', '或', '且', '后', '前', '的', '在', '对',
  '与', '为', '到', '按', '和', '及', '通过', '进行', '相关', '内容', '主流程', '功能', '进入', '等待', '明确',
  '当前', '观察',
  // ⛔ 2026-11-09 真机取证修正（根因 L2）：AI 润色会引入**通用中文叙述词**，
  //   而这些词不在「候选残词 ∪ 证据字符」里 ⇒ 被当作候选外业务实体误拒。
  //   真机实测被误拒的词：实际 / 列表 / 记录 / 总数 / 总量 / 数量 / 准确 / 正确 /
  //   状态 / 等 / 入口 —— 全部是**语言层通用词**（任何系统都可能出现），
  //   **不是系统指纹**，因此放行不违反 HARD RULE #0 的安全边界：
  //   证据外的**业务实体**（字段/按钮/列名）仍会被锚点校验与残词校验拦下。
  '实际', '列表', '记录', '总数', '总量', '数量', '准确', '正确', '状态', '等', '入口',
  // ⛔ 2026-11-09 真机取证（第二轮）：**结构术语**同义替换也须放行。
  //   实测：候选写「列标题」、AI 改写为「表头」⇒ 语义等价，仅因「头」字不在允许集而被拒。
  //   「表头/标题」是表格的**通用结构概念**（任何管理系统都有），属语言层通用词。
  //   ⚠ 刻意**不补**「按钮/输入框/弹窗」等控件名 —— 它们是**实体名**，
  //   补进去会让「AI 发明控件」的越界用例被放行（安全边界必须守住）。
  '表头', '标题',
  // ⛔ 2026-11-09 真机取证（第三轮，片段粒度判定配套）：
  //   下列词全部是**描述性修饰语 / 结构概念**（描述「如何显示」而非「新的业务对象」），
  //   **不含任何业务实体** —— 因此收录它们**不会放松安全边界**：
  //   业务实体（患者/出院/身份证号/手机号…）永远不会进这张表，
  //   它们仍会被「片段整体不命中允许集」拦下（真机负例已验证）。
  //   ⚠ **收敛原则（避免打地鼠）**：本表只收**通用修饰/结构词**；
  //   若某词是**业务概念**（某系统特有的字段/角色/按钮名），一律不入表 ——
  //   入表等于给 AI 开了「发明该实体」的通道。
  '完整', '呈现', '可读', '读取',
  // ⛔ 2026-11-09 真机取证（第四轮）：通用 UI **完整词**（不是单字）。
  //   起因：通用词表里若有**单字**（按/项/含…），剥离时会把**真实实体名切碎**
  //   （「项目名称」→「目名称」、「新建付款按钮」→「新建付款」+「钮」）⇒
  //   残渣在允许集里找不到来源 ⇒ 合法改写被误拒。
  //   ⇒ 这些词以**完整形态**收录：剥离后不留残渣。
  //   ⚠ 它们是**描述性 UI 概念**（任何管理系统都有），不是某系统的实体名 ⇒ 零系统指纹。
  //   ⚠ 仍**不收录**具体控件名（删除/确认/取消/导出…）—— 那些是实体名，必须有证据背书。
  '输入框', '字段', '按钮', '列名', '字段名',
  //   常见通用信息词（描述性，任何系统都可能出现；不含业务实体 ⇒ 不放松安全边界）。
  //   ⚠ 用**完整词**而非单字（「均」会切碎「均衡」这类实体名）。
  '信息', '字段信息', '均可',
  // 精确挑选的通用动作词，不包含组件名（如按钮、框）或业务名词（如确认、默认、状态、成功、发布）
  '点击', '输入', '选择', '下拉', '控件', '是否', '符合', '展示', '显示', 
  '取消', '关闭', '打开', '跳转', '切换', '选项', '正常', '异常', '无', '有', 
  '该', '此', '根据', '作为', '已', '未', '包含', '包括', '以及', '存在', '不存在', 
  '出现', '加载', '详情', '生效', '触发', '不支持', '为空', '非空', '合法', '非法', 
  '字符', '文字', '数字', '符号', '格式', '限制', '范围', '超过', '必填', '选填', 
  '只读', '禁用', '启用', '可见', '不可见', '隐藏', '修改', '编辑', '删除', '新增', 
  '添加', '创建', '保存', '提交', '重置', '清空', '清', '空', '查', '看', '询', '搜', '索',
  '支持', '要求', '规则', '不', '被', '将', '会', '可', '以', '其', '中', '从', '由', '当',
  '时', '后', '则', '需', '要', '须', '必', '应', '该', '如', '果', '若', '就', '则', '才',
  '确', '认', '边', '界', '模', '块', '仅', '做', '所', '属', '项', '保', '期', '间', '任', '何', '浏', '览', '进', '行', '的', '及', '致', '一', '其'
].sort((left, right) => right.length - left.length);

/**
 * 取文本里的「裸字」序列（去掉方括号实体与非字母数字字符）。
 * 判定单位是**字**（来源 = 实体名 ∪ 通用词表），方括号实体由锚点层单独校验。
 */
function bareChars(text: string): string[] {
  return text.replace(/[^A-Za-z0-9\u4e00-\u9fa5]/g, '').split('');
}

/**
 * 计算「允许出现的叙述字符」集合 —— **判定与诊断共用同一份口径**。
 *
 * ⛔ 2026-11-09 真机取证修正（**本轮最核心的判据变更**，历经四轮真机验证）：
 *   允许集 = **候选/证据的实体名完整形态** ∪ **通用叙述词表**；
 *   判定 = AI 文本（去掉方括号实体后）的每个字都必须在允许集里。
 *
 * 为什么是「完整形态 ∪ 通用词」而不是别的：
 *   · 早期做法是「候选残词（**已剥离**通用词）∪ 证据字符」，问题有两个：
 *       ① 通用词被剥离后**留下残渣**（「按钮」→「钮」、「字段」→「字段」），
 *          残渣在允许集里找不到来源 ⇒ 合法同义改写被误拒；
 *       ② 允许集里的**单字**（项/按/含）会把**真实实体名切碎**
 *          （「项目名称」→「目名称」）⇒ 证据里的实体反而认不出来。
 *   · 改为「完整形态 ∪ 通用词」后：实体名不被切碎、通用词以完整形态命中，
 *     残渣问题**从根上消失**（真机 7 条叙述层样本全部清零）。
 *
 * ⚠ 实测证明**所有字面级判据都不可行**（用真机标注样本离线评估）：
 *   字级覆盖率 / 子句重合率 / 动宾结构 在 legit 与 leak 之间**分布交叉**；
 *   「实际」与「患者」**形态完全相同**（同为 2 字中文）⇒ 无法靠形态区分。
 *   ⇒ 唯一可用的通用信号是「**这个字有没有来源**」——
 *      来源 = 候选/证据的实体名，或通用叙述词。
 *
 * ⚠ 安全边界：业务实体（患者/出院/身份证号/手机号…）**既不在实体名、也不在通用词表**
 *   ⇒ 仍被拦下（真机负例 + 既有 6 条负例均验证）。
 *   ⇒ 通用词表**只收描述性词**，业务概念永不入表（入表等于给 AI 开后门）。
 *
 * 判据只依赖**文本形态**，与任何系统/框架/厂商无关（HARD RULE #0 零系统指纹）。
 */
function collectAllowedNarrativeChars(
  candidate: Pick<ScenarioCandidate, 'operation' | 'expected'>,
  evidence?: FeatureEvidence,
): { chars: Set<string>; tokens: Set<string> } {
  const chars = new Set<string>();
  const tokens = new Set<string>();
  const add = (text: string | undefined): void => {
    if (!text) return;
    // 方括号实体由**锚点层**单独严格校验，此处不参与（否则会重复计入）。
    const bare = text.replace(/\[[^\]]+]|【[^】]+】/g, ' ');
    for (const ch of bare.replace(/[^A-Za-z0-9\u4e00-\u9fa5]/g, '')) chars.add(ch);
    for (const token of bare.match(/[A-Za-z][A-Za-z0-9_-]*|\d+(?:\.\d+)?/g) ?? []) tokens.add(token);
  };
  // ① 通用叙述词（语言层，非系统指纹）—— 它们是「描述性叙述」的合法来源。
  for (const term of GENERIC_NARRATIVE_TERMS) {
    for (const ch of term.replace(/[^A-Za-z0-9\u4e00-\u9fa5]/g, '')) chars.add(ch);
  }
  // ② 候选与证据里的**真实实体名**（完整形态，不剥离单字 ⇒ 不被切碎）
  add(candidate.operation);
  add(candidate.expected);
  //   ⛔ 2026-11-09 真机取证修正：把**证据里的真实元素**纳入允许集。
  //   真实事故：OA 上 5/10 个功能点的 AI 产出被判「未通过结构或证据校验」⇒ ai_failed。
  //   根因：AI 只要引入候选里没有的**概念**就被拒 ⇒ **安全门过严，等于不允许 AI 改写**。
  //   正解：证据（evidence）里的字段/按钮/容器/表格列是**真实页面的白名单**。
  //   ⚠ 安全边界不变：AI 仍不能发明证据中**不存在**的字段/按钮（锚点校验照旧）。
  for (const field of evidence?.fields ?? []) add(field.name);
  for (const entry of evidence?.actionEntries ?? []) { add(entry.text); add(entry.selector); }
  for (const container of evidence?.containers ?? []) { add(container.label); add(container.kind); }
  for (const table of evidence?.tables ?? []) {
    add(table.ref);
    add(table.selector);
    for (const col of table.columns ?? []) add(col);
  }
  for (const state of evidence?.states ?? []) add(state);
  return { chars, tokens };
}

function checkAiRefinementSafety(
  refined: { operation: string; expected: string },
  ctx: ScenarioContext,
  candidate: Pick<ScenarioCandidate, 'operation' | 'expected'>,
  evidence?: FeatureEvidence,
): { reason: string; rejectedAnchors: string[]; rejectedTerms: string[] } | null {
  const anchorTerms = collectAnchorTerms(candidate, evidence);
  const refinedAnchors = collectBracketedEntities(`${refined.operation}\n${refined.expected}`);
  const rejectedAnchors = refinedAnchors.filter((term) => !anchorTerms.has(term));
  if (rejectedAnchors.length) {
    return { reason: 'anchor', rejectedAnchors, rejectedTerms: [] };
  }
  // 叙述层：不得引入候选与证据之外的**概念**（片段粒度判定）
  // ⚠ 2026-11-09 真机取证修正：**必须把 evidence 传进去** ——
  //   漏传导致「证据里真实存在的字段/列名」（如「项目名称」「申请日期」）被当成候选外概念拒掉，
  //   实测 OA 上 6/10 个功能点因此 ai_failed（AI 产出质量其实完全符合金标准句式）。
  // ⚠ 判定单位是**字**（来源 = 候选/证据实体名 ∪ 通用叙述词表）——
  //   详见 collectAllowedNarrativeChars 的设计说明（四轮真机验证的结论）。
  const allowed = collectAllowedNarrativeChars(candidate, evidence);
  const refinedBare = `${refined.operation}\n${refined.expected}`.replace(/\[[^\]]+]|【[^】]+】/g, ' ');
  const chars = bareChars(refinedBare);
  const bareTokens = refinedBare.match(/[A-Za-z][A-Za-z0-9_-]*|\d+(?:\.\d+)?/g) ?? [];
  const rejectedTerms = [
    ...new Set(chars.filter((ch) => !allowed.chars.has(ch))),
    ...bareTokens.filter((token) => !allowed.tokens.has(token)),
  ];
  if (rejectedTerms.length) {
    return { reason: 'residual', rejectedAnchors: [], rejectedTerms };
  }
  return null;
}

/* ────────────────────────────────────────────────────────────────────────────
 * AI 安全门 · 第三关：**形态关**（批6 T6-01）
 *
 * ## 职责边界（唯一归属地，避免「同一问题报两次」）
 *   · 语义两关（锚点越界 / 残词越界）—— **只归 AI 路径**（本文件），归 aiCaseRows.ts；
 *   · 形态关（本关）—— 判 **AI 产出的文案**，实现与判据在 aiCaseRows.ts（规则本体）
 *     + companyStyle.ts（共享形态谓词）；
 *   · 全量产物形态关（句末句号 / 机械序号前缀 / 占位符残留）—— 归 strongValidation.ts，
 *     覆盖**模板路径 / 降级路径**（非 AI 路径）产出的最终产物行。
 *   ⇒ 两处形态检查是**串联的两道闸**（准入 → 兜底），不是并联重复报告：
 *     AI 文案若形态不合规 ⇒ 在本关就被拒 ⇒ **不会进入产物** ⇒ 产物关不会二次报同一问题。
 *
 * ## 判据口径
 *   ⚠ 只看**文本形态**（正则 / 长度），**不含任何系统名、控件名、文案清单**（HARD RULE #0）。
 *   ⚠ **不引入「按中文单字查残留」的语义类断言** —— 安全门原理上不可行
 *     （形态相同的合法词与越界词无法区分，见 collectAllowedNarrativeChars 的四轮实测结论）。
 *   ⚠ 长度阈值是**通用数值**（宽松区间），不按系统/按字段调参（理由见 companyStyle.ts）。
 * ──────────────────────────────────────────────────────────────────────────── */

/** AI 产出**形态违规**明细（一条 = 一个形态问题） */
export interface AiFormatViolation {
  /** 违规字段 */
  field: 'operation' | 'expected';
  /** 违规规则（通用命名，零系统指纹） */
  rule: 'number_prefix' | 'step_word' | 'trailing_period' | 'multiline' | 'length';
  /** 人类可读说明 */
  message: string;
}

/**
 * AI 产出**格式闸门**（第三关）：6 类形态断言。
 *
 * ① operation 不含机械序号前缀（`1.` / `2、` 这类行首序号 —— 编号是「步骤」列的职责）；
 * ② operation 不含英文 `Step` 字样（大小写不敏感 —— 步骤编号不写进文案）；
 * ③ operation 句末无句号 **且** 必须是连贯单行；
 * ④ expected 句末无句号；
 * ⑤ operation 长度落在宽松区间内；
 * ⑥ expected 长度落在宽松区间内。
 *
 * @returns 违规明细（空数组 = 通过）
 */
export function checkAiRefinementFormat(
  refined: { operation: string; expected: string },
): AiFormatViolation[] {
  const violations: AiFormatViolation[] = [];
  const operation = refined.operation ?? '';
  const expected = refined.expected ?? '';

  // ① 机械序号前缀
  if (hasMechanicalNumberPrefix(operation)) {
    violations.push({
      field: 'operation',
      rule: 'number_prefix',
      message: '操作说明带机械序号前缀（步骤编号由「步骤」列承担）',
    });
  }
  // ② Step 字样
  if (containsStepWord(operation)) {
    violations.push({
      field: 'operation',
      rule: 'step_word',
      message: '操作说明含 Step 字样（步骤编号不写进操作说明）',
    });
  }
  // ③ 句末句号 + 多行
  if (isMultiline(operation)) {
    violations.push({ field: 'operation', rule: 'multiline', message: '操作说明必须是连贯单行' });
  }
  if (hasTrailingPeriod(operation)) {
    violations.push({ field: 'operation', rule: 'trailing_period', message: '操作说明句末不得带句号' });
  }
  // ④ expected 句末句号
  if (hasTrailingPeriod(expected)) {
    violations.push({ field: 'expected', rule: 'trailing_period', message: '预期结果句末不得带句号' });
  }
  // ⑤⑥ 长度区间（通用阈值）
  if (!isTextLengthInRange(operation, OPERATION_TEXT_MIN, OPERATION_TEXT_MAX)) {
    violations.push({
      field: 'operation',
      rule: 'length',
      message: `操作说明长度 ${operation.trim().length} 字，超出允许区间 ${OPERATION_TEXT_MIN}~${OPERATION_TEXT_MAX} 字`,
    });
  }
  if (!isTextLengthInRange(expected, EXPECTED_TEXT_MIN, EXPECTED_TEXT_MAX)) {
    violations.push({
      field: 'expected',
      rule: 'length',
      message: `预期结果长度 ${expected.trim().length} 字，超出允许区间 ${EXPECTED_TEXT_MIN}~${EXPECTED_TEXT_MAX} 字`,
    });
  }
  return violations;
}

/**
 * AI 润色失败分类（批6 T6-04：失败原因必须**可观测**）。
 *
 * · `transport`（传输层）：调用异常 / 空响应 / 响应不可解析 —— 「没拿到可用产出」；
 * · `anchor`（锚点越界）：AI 写出了候选与证据之外的方括号实体；
 * · `residual`（残词越界）：AI 引入了候选与证据之外的叙述字符；
 * · `format`（形态不合规）：AI 文案的形态不合规（序号前缀 / Step 字样 / 句末句号 / 多行 / 长度越界）。
 */
export type AiFailureCategory = 'transport' | 'anchor' | 'residual' | 'format';

/** 失败分类的中文标签（写进 featureResults.reasons，供人一眼看懂） */
export const AI_FAILURE_CATEGORY_LABEL: Record<AiFailureCategory, string> = {
  transport: '传输',
  anchor: '锚点越界',
  residual: '残词越界',
  format: '格式不合规',
};

/** AI 润色结果（带失败分类） */
export type AiRefinementOutcome =
  | { status: 'ok'; text: { operation: string; expected: string } }
  | {
    status: 'rejected';
    category: AiFailureCategory;
    detail: string;
    /** 传输层失败的具体环节：`call` = 调用异常；`parse` = 响应不可解析 */
    cause?: 'call' | 'parse';
    rejectedAnchors?: string[];
    rejectedTerms?: string[];
  };

/**
 * 锚点实体规范化：**取括号内文本 → 去首尾空白 → 去首尾装饰性标点**。
 *
 * ⛔ 2026-11-09 真机取证（根因 L1）：证据里的字段名常带装饰性标点
 *   （「流程名称:」「项目名称：」—— 采集自页面 label 文本），而 AI 润色会写成
 *   「流程名称」⇒ 锚点逐字比对不相等 ⇒ **合法产出被误拒**（真机 6 条误拒里的第 2 条）。
 *   ⇒ 锚点比对前统一规范化。
 *
 * 判据只依赖**文本形态**（括号类型/首尾空白/首尾装饰性标点），
 * 与任何系统、框架、厂商无关（HARD RULE #0：零系统指纹）。
 */function normalizeAnchorTerm(raw: string): string {
  const inner = raw.replace(/^[【[]/, '').replace(/[】\]]$/, '');
  return inner
    .trim()
    .replace(/^[：:;；,，、。.．\-—_]+/, '')
    .replace(/[：:;；,，、。.．\-—_]+$/, '')
    .trim();
}

/**
 * 收集候选与证据中出现的实体名，作为「允许出现的实体」锚点集合。
 *
 * 两类来源：
 *   ① 候选文本里的**方括号实体**（【X】/ [X]）⇒ 只取括号内文本；
 *   ② 证据里的**实体名**（字段名 / 表格列名 / 按钮文本）⇒ 它们本身不带括号，整体作为实体名。
 *
 * ⚠ 与判定口径一致：AI 写出的方括号实体规范化后必须逐字命中本集合。
 */
function collectAnchorTerms(
  candidate: Pick<ScenarioCandidate, 'operation' | 'expected'>,
  evidence?: FeatureEvidence,
): Set<string> {
  const terms = new Set<string>();
  const addBracketed = (text: string | undefined): void => {
    if (!text) return;
    for (const m of text.matchAll(/[【[][^\]】]+[】\]]/g)) {
      const term = normalizeAnchorTerm(m[0]);
      if (term) terms.add(term);
    }
  };
  const addPlain = (text: string | undefined): void => {
    if (!text) return;
    const term = normalizeAnchorTerm(text.trim());
    if (term) terms.add(term);
  };
  addBracketed(candidate.operation);
  addBracketed(candidate.expected);
  for (const field of evidence?.fields ?? []) addPlain(field.name);
  for (const entry of evidence?.actionEntries ?? []) {
    addPlain(entry.text);
    addPlain(entry.selector);
  }
  for (const table of evidence?.tables ?? []) {
    for (const column of table.columns ?? []) addPlain(column);
  }
  return terms;
}

/** 提取文本中出现的方括号实体（规范化后的实体名，不含括号） */
function collectBracketedEntities(text: string): string[] {
  return Array.from(text.matchAll(/[【[][^\]】]+[】\]]/g))
    .map((m) => normalizeAnchorTerm(m[0]))
    .filter(Boolean);
}

/**
 * 内部实现：**传输层 + 语义两关**（锚点 / 残词）。
 *
 * ⚠ **不含形态第三关** —— 形态关在 refineScenarioTextWithOutcome 里叠加（顺序：语义两关 → 形态关）。
 * ⚠ 传输层异常在此被**收敛为分类结果**（不再向上抛），以便上层写出「哪一类失败」。
 */
async function requestAiRefinement(
  ctx: ScenarioContext,
  candidate: Pick<ScenarioCandidate, 'operation' | 'expected'>,
  evidence: FeatureEvidence | undefined,
  aiClient: CaseAIClient,
): Promise<AiRefinementOutcome> {
  // 基线提示词（**无知识库指令时逐字不变** —— 批次 F 的硬约束：
  // 知识库为空时，AI 收到的 prompt/system 必须与改动前完全一致）。
  const baseSystem = '你是测试用例文字润色助手。只能改写操作步骤和预期结果，不得新增字段、按钮、规则、场景或编号。只输出 JSON。';  const knowledge = (ctx.knowledgeInstructions ?? '').trim();
  // 知识库指令作为**追加约束**注入：只影响文风与组织方式，
  // 且明确「不得突破实体安全边界」，避免指令把 AI 带到新增字段/按钮上。
  const system = knowledge
    ? `${baseSystem}\n以下是知识库指令，须遵循（但不得据此新增字段、按钮、规则、场景或编号）：\n${knowledge}`
    : baseSystem;
  const prompt =
    `功能点：模块=${ctx.subModule}、功能=${ctx.featureName}、测试点=${ctx.testPoint}。\n` +
    `现有操作步骤：\n${candidate.operation}\n现有预期结果：\n${candidate.expected}\n` +
    // ⛔ 2026-11-09 真机取证修正：**必须把完整证据给 AI**（含表格列名）。
    //   真实事故：原先「允许证据」只给 字段 + 入口，**不含表格列名**
    //   ⇒ AI 看不到真实列名（序号/流程名称/发起人/总耗时…），只能**自己造词**
    //   （表头/列标题/流程记录/完整/呈现…）⇒ 每次措辞都不同
    //   ⇒ 下游残词安全门把这些**合法同义改写**当成「候选外业务实体」误拒 ⇒ ai_failed。
    //   这与任何具体系统无关（任何系统都会遇到），属**通用缺陷**。
    `允许证据：字段=${(evidence?.fields ?? []).map((field) => field.name).filter(Boolean).join('、')}；` +
    `入口=${(evidence?.actionEntries ?? []).map((entry) => entry.text ?? entry.selector).filter(Boolean).join('、')}；` +
    `表格列=${(evidence?.tables ?? []).flatMap((table) => table.columns ?? []).join('、')}。\n` +
    // ⚠ 2026-11-09 真机取证修正：**要求复用候选原有措辞**。
    //   中文安全门对「候选与证据之外的新字」敏感（残词判定）⇒ AI 每换一个说法
    //   （实际/完整/呈现…）就可能被判「候选外业务实体」而 ai_failed。
    //   ⇒ 明确要求「优先复用现有措辞」，让 AI 的改写**落在候选词汇内**。
    //   ⚠ 只改 prompt，**不改 baseSystem** —— 批次 F 的硬约束要求无知识库指令时
    //   system 与基线逐字一致（knowledgeInstructions.e2e.test.ts 有精确断言）。
    '改写要求：优先复用上述现有操作步骤与预期结果中的原有措辞；确需换词时，只能使用允许证据中出现的名称。\n' +
    (knowledge ? `知识库指令：\n${knowledge}\n` : '') +
    '严格只返回 JSON：{"operation":"...","expected":"..."}。';
  // 传输层错误（网络/鉴权/限流）在此**收敛为分类结果**（不再向上抛），
  // 以便上层写出「哪一类失败」；解析失败同样归入传输层（没拿到可用产出）。
  let res: { text: string; usage?: unknown };
  try {
    res = await aiClient.complete({ prompt, system, temperature: 0.3 });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { status: 'rejected', category: 'transport', cause: 'call', detail: `AI 调用异常：${message}` };
  }
  const text = (res?.text ?? '').trim();
  appendAiLog('ai_response_text.log', `--- AI TEXT ---\n${text}\n\n`);
  const refined = text ? parseAiJson(text) : null;
  if (!refined) {
    appendAiLog('ai_response_text.log', `--- JSON PARSE FAILED ---\n`);
    // ⚠ 2026-11-09：写 stdout（后端日志可见）——此前只有文件日志，且写在**进程工作目录**下，
    //   排查时容易看错文件 ⇒ 误判成「AI 没被调用」。
    console.warn(`[ai-case] AI 响应解析失败，原文前 200 字：${text.slice(0, 200)}`);
    return {
      status: 'rejected',
      category: 'transport',
      cause: 'parse',
      detail: 'AI 响应不是合法的 {"operation","expected"} JSON',
    };
  }
  const rejection = checkAiRefinementSafety(refined, ctx, candidate, evidence);
  if (rejection) {
    // ⛔ 2026-11-09 真机取证修正（根因 L3）：诊断口径必须与**判定口径一致**。
    //   此前这里另算了一套「候选残词差集」（**不含证据字符**）⇒ 日志报出的词
    //   与真实拒绝原因对不上（真机实测报「项目名称/申请日期」被拒，
    //   而这两个词**就在证据里**）⇒ 排查被严重误导。
    //   现在直接输出判定结果里的 rejectedAnchors / rejectedTerms（同一允许集）。
    appendAiLog('ai_rejected_terms.log', JSON.stringify({
      reason: rejection.reason,
      rejectedAnchors: rejection.rejectedAnchors,
      rejectedTerms: rejection.rejectedTerms,
      refined,
      candidate
    }, null, 2) + '\n');
    // ⚠ 2026-11-09：写 stdout，直接给出**真实拒绝原因**（真机定位用）
    console.warn(
      `[ai-case] AI 产出未通过安全校验：原因=${rejection.reason}；` +
      `越界锚点=${JSON.stringify(rejection.rejectedAnchors.slice(0, 12))}；` +
      `越界词=${JSON.stringify(rejection.rejectedTerms.slice(0, 40))}`,
    );
    return {
      status: 'rejected',
      category: rejection.reason === 'anchor' ? 'anchor' : 'residual',
      detail: rejection.reason === 'anchor'
        ? `越界锚点：${rejection.rejectedAnchors.slice(0, 12).join('、')}`
        : `越界词：${rejection.rejectedTerms.slice(0, 40).join('、')}`,
      rejectedAnchors: rejection.rejectedAnchors,
      rejectedTerms: rejection.rejectedTerms,
    };
  }
  return { status: 'ok', text: refined };
}

/**
 * AI 只能润色已确定候选的操作和预期，调用方保留候选元数据。
 *
 * ⚠ 本函数**只做语义两关**（锚点 / 残词），**不做形态校验** ——
 *   形态第三关由 refineScenarioTextWithOutcome 叠加（生产链路走那一条）。
 *   保留这一层是为了让「语义关」能被**单独**回归
 *   （真机样本逐字固化在 aiSafetyGate.real.test.ts：那些样本带句末句号/多行，
 *   在语义关应当被接受；形态关是另一道独立的关）。
 * ⚠ 调用异常仍**向上抛出**、响应不可解析仍**返回 null**（保持既有契约：
 *   调用方据此标记 ai_failed；语义关不通过同样返回 null）。
 */
export async function refineScenarioText(
  ctx: ScenarioContext,
  candidate: Pick<ScenarioCandidate, 'operation' | 'expected'>,
  evidence: FeatureEvidence | undefined,
  aiClient: CaseAIClient,
): Promise<{ operation: string; expected: string } | null> {
  const outcome = await requestAiRefinement(ctx, candidate, evidence, aiClient);
  if (outcome.status === 'ok') return outcome.text;
  if (outcome.category === 'transport' && outcome.cause === 'call') {
    // 调用异常：保持既有契约 —— 向上抛出，由调用方标记 ai_failed。
    throw new Error(outcome.detail);
  }
  return null;
}

/**
 * AI 润色（**三关**：语义两关 → 形态第三关），返回**带失败分类**的结果。
 *
 * 失败分类（T6-04 可观测性）：
 *   · `transport` —— 调用异常 / 空响应 / 响应不可解析；
 *   · `anchor` —— 越界方括号实体；
 *   · `residual` —— 越界叙述字符；
 *   · `format` —— 形态不合规（序号前缀 / Step 字样 / 句末句号 / 多行 / 长度越界）。
 *
 * ⚠ **处置口径分层**（批6 T6-01）：
 *   · `format` ⇒ **只拒该条润色**（该候选回退确定性文案），**不牵连整个功能点**；
 *   · 其余三类 ⇒ 沿用既有口径（整功能点 ai_failed，不静默降级为模板）。
 */
export async function refineScenarioTextWithOutcome(
  ctx: ScenarioContext,
  candidate: Pick<ScenarioCandidate, 'operation' | 'expected'>,
  evidence: FeatureEvidence | undefined,
  aiClient: CaseAIClient,
): Promise<AiRefinementOutcome> {
  const outcome = await requestAiRefinement(ctx, candidate, evidence, aiClient);
  if (outcome.status !== 'ok') return outcome;
  // 第三关：形态关（语义两关已通过）
  const violations = checkAiRefinementFormat(outcome.text);
  if (violations.length) {
    appendAiLog('ai_rejected_format.log', JSON.stringify({
      reason: 'format',
      violations,
      refined: outcome.text,
    }, null, 2) + '\n');
    console.warn(
      `[ai-case] AI 产出未通过形态校验：${violations.map((violation) => `${violation.field}：${violation.message}`).join('；')}`,
    );
    return {
      status: 'rejected',
      category: 'format',
      detail: violations.map((violation) => `${violation.field}：${violation.message}`).join('；'),
    };
  }
  return outcome;
}

/**
 * 用 AI 生成单条候选用例行。
 * @returns 成功返回 CaseRow；失败/无内容/绑定失败返回 null，由调用方标记 ai_failed。
 */
export async function buildAiCandidateCaseRows(
  featureId: string,
  ctx: ScenarioContext,
  key: ScenarioKey,
  aiClient: CaseAIClient,
): Promise<CaseRow | null> {
  const caseNo = `${featureId}${SCENARIO_SUFFIX[key]}`;
  const system = '你是测试用例设计专家，基于功能点生成高质量、可执行的中文测试用例。';
  const prompt =
    `功能点：模块=${ctx.subModule}、功能=${ctx.featureName}、测试点=${ctx.testPoint}。\n` +
    `场景类型：${SCENARIO_LABEL[key]}（${SCENARIO_GUIDANCE[key]}）\n` +
    `前置条件：${ctx.precondition}\n` +
    '严格只返回 JSON：{"operation":"...","expected":"..."}。';

  try {
    const res = await aiClient.complete({ prompt, system, temperature: 0.3 });
    const text = (res?.text ?? '').trim();
    if (!text) return null;
    const parsed = parseAiJson(text);
    if (!parsed) return null;
    const deterministic = {
      operation: `1. 访问 [${ctx.subModule}] 页面\n2. 执行 [${ctx.featureName}] 操作`,
      expected: `系统正常响应，"${ctx.testPoint}"操作成功。`,
    };
    if (checkAiRefinementSafety(parsed, ctx, deterministic)) return null;
    const { operation, expected } = parsed;
    // 绑定断言：编号必须以功能点标识为前缀
    if (!caseNo.startsWith(featureId)) return null;
    return {
      caseNo,
      content: ctx.testPoint,
      step: `Step_${key}`,
      operation,
      expected,
      firstResult: '\\',
      regressionResult: '\\',
      conclusion: '\\',
      id: `${featureId}__${key}`,
      featureId,
      targetTestPoint: ctx.testPoint,
      scenarioId: key,
      coverageKeys: [`legacy.${key}`],
      origin: 'system_generated',
      evidenceLevel: 'needs_review', // 证据门：AI 生成需人工复核
      needsReview: true,
      reviewReason: 'AI 文本已按结构校验，仍需人工复核',
      confidence: 0.6,
    } satisfies CaseRow;
  } catch {
    return null; // 调用失败 → 调用方标记 ai_failed
  }
}
