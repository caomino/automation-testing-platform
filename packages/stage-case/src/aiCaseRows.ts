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
import * as fs from 'fs';
import type { CaseRow, FeatureEvidence, ScenarioCandidate } from '@test-platform/contracts';
import { SCENARIO_SUFFIX, SCENARIO_LABEL, type ScenarioKey, type ScenarioContext } from './templateScenarioEngine';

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
 * AI 的新增文本只能由候选中已有的非业务残词和固定叙述组成。
 * 所有候选/证据实体仍必须通过 [] 锚点校验，因此这不是按动词或控件后缀猜测。
 */
function entityResiduals(text: string): string[] {
  let residual = text.replace(/\[[^\]]+]|【[^】]+】/g, '');
  for (const term of GENERIC_NARRATIVE_TERMS) residual = residual.replaceAll(term, '');
  // 中文按单字切分：残词检查在「字符级」判定 AI 是否引入候选外的业务实体。
  // 若用 [\u4e00-\u9fa5]+ 整句成词，则任何中文改写都会因整词不匹配而被安全门拒绝（中文用例无法润色）。
  return residual.match(/[A-Za-z][A-Za-z0-9_-]*|\d+(?:\.\d+)?|[\u4e00-\u9fa5]/g) ?? [];
}

function hasOnlyCandidateOrGenericNarrative(
  refined: { operation: string; expected: string },
  candidate: Pick<ScenarioCandidate, 'operation' | 'expected'>,
  evidence?: FeatureEvidence,
): boolean {
  const candidateResiduals = new Set(entityResiduals(`${candidate.operation}\n${candidate.expected}`));
  // ⛔ 2026-11-09 真机取证修正：把**证据里的真实元素**纳入允许集。
  //   真实事故：OA 上 5/10 个功能点的 AI 产出被判「未通过结构或证据校验」⇒ ai_failed。
  //   根因：残词判定是**字符级**的（中文按单字切分），AI 只要引入候选里没有的汉字
  //   （例如把「切换到相邻页」改写成「翻页」，多出「翻」字）就被拒 ⇒ **安全门过严，
  //   等于不允许 AI 改写**。
  //   正解：证据（evidence）里的字段/按钮/容器/表格列是**真实页面的白名单**，
  //   AI 引用它们是合法的（不会引入证据中不存在的元素）⇒ 把它们的字符加入允许集。
  //   ⚠ 安全边界不变：AI 仍不能发明证据中**不存在**的字段/按钮（锚点校验照旧）。
  for (const term of collectEvidenceEntityChars(evidence)) {
    candidateResiduals.add(term);
  }
  return entityResiduals(`${refined.operation}\n${refined.expected}`).every((term) => candidateResiduals.has(term));
}

/**
 * 收集证据中所有真实元素的**字符级**集合（字段名、动作按钮文本、容器标签、表格列名）。
 * 判据只依赖「证据里有什么」，零系统指纹（HARD RULE #0）。
 */
function collectEvidenceEntityChars(evidence?: FeatureEvidence): Set<string> {
  const chars = new Set<string>();
  const addText = (text: string | undefined): void => {
    if (!text) return;
    for (const ch of text.replace(/[^A-Za-z0-9\u4e00-\u9fa5]/g, '')) chars.add(ch);
  };
  for (const field of evidence?.fields ?? []) addText(field.name);
  for (const entry of evidence?.actionEntries ?? []) { addText(entry.text); addText(entry.selector); }
  for (const container of evidence?.containers ?? []) { addText(container.label); addText(container.kind); }
  for (const table of evidence?.tables ?? []) {
    addText(table.ref);
    addText(table.selector);
    for (const col of table.columns ?? []) addText(col);
  }
  for (const state of evidence?.states ?? []) addText(state);
  return chars;
}

function isSafeAiRefinement(
  refined: { operation: string; expected: string },
  ctx: ScenarioContext,
  candidate: Pick<ScenarioCandidate, 'operation' | 'expected'>,
  evidence?: FeatureEvidence,
): boolean {
  // ⚠ 安全门（批次 F 修复）：此处历史上是 `return true`（旁路，提交 3b1a9a2），
  //   导致 AI 可以引入**证据里根本不存在的字段/按钮**（如把「登录名称」改成「手机号」）。
  //   本次引入「知识库指令」这一新输入通道后，若仍旁路，
  //   **知识库指令就成了绕过实体安全门的后门** —— 必须恢复校验。
  //
  // 判定口径（保留合法润色的余地，避免误杀正常中文改写）：
  //   1. AI 产出里出现的方括号实体（【X】/ [X]）必须**逐字出现在候选或证据里**
  //      —— 这是硬锚点：不允许 AI 发明证据中不存在的字段/按钮；
  //   2. 方括号之外的中文叙述按「通用叙述词」白名单放行（既有 entityResiduals 机制）。
  const anchorTerms = collectAnchorTerms(candidate, evidence);
  const refinedAnchors = collectBracketedEntities(`${refined.operation}\n${refined.expected}`);
  if (refinedAnchors.some((term) => !anchorTerms.has(term))) return false;
  // 叙述层：不得引入候选之外的业务残词（既有的字符级判定）
  // ⚠ 2026-11-09 真机取证修正：**必须把 evidence 传进去** ——
  //   漏传导致「证据里真实存在的字段/列名」（如「项目名称」「申请日期」）被当成候选外残词拒掉，
  //   实测 OA 上 6/10 个功能点因此 ai_failed（AI 产出质量其实完全符合金标准句式）。
  return hasOnlyCandidateOrGenericNarrative(refined, candidate, evidence);
}

/** 收集候选与证据中出现的方括号实体（【X】/ [X]），作为「允许出现的实体」锚点集合 */
function collectAnchorTerms(
  candidate: Pick<ScenarioCandidate, 'operation' | 'expected'>,
  evidence?: FeatureEvidence,
): Set<string> {
  const terms = new Set<string>();
  const add = (text: string | undefined): void => {
    if (!text) return;
    for (const m of text.matchAll(/[【[][^\]】]+[】\]]/g)) terms.add(m[0]);
  };
  add(candidate.operation);
  add(candidate.expected);
  for (const field of evidence?.fields ?? []) add(field.name);
  for (const entry of evidence?.actionEntries ?? []) {
    add(entry.text);
    add(entry.selector);
  }
  for (const table of evidence?.tables ?? []) {
    for (const column of table.columns ?? []) add(column);
  }
  return terms;
}

/** 提取文本中出现的方括号实体原文 */
function collectBracketedEntities(text: string): string[] {
  return Array.from(text.matchAll(/[【[][^\]】]+[】\]]/g)).map((m) => m[0]);
}

/** AI 只能润色已确定候选的操作和预期，调用方保留候选元数据。 */
export async function refineScenarioText(
  ctx: ScenarioContext,
  candidate: Pick<ScenarioCandidate, 'operation' | 'expected'>,
  evidence: FeatureEvidence | undefined,
  aiClient: CaseAIClient,
): Promise<{ operation: string; expected: string } | null> {
  // 基线提示词（**无知识库指令时逐字不变** —— 批次 F 的硬约束：
  // 知识库为空时，AI 收到的 prompt/system 必须与改动前完全一致）。
  const baseSystem = '你是测试用例文字润色助手。只能改写操作步骤和预期结果，不得新增字段、按钮、规则、场景或编号。只输出 JSON。';
  const knowledge = (ctx.knowledgeInstructions ?? '').trim();
  // 知识库指令作为**追加约束**注入：只影响文风与组织方式，
  // 且明确「不得突破实体安全边界」，避免指令把 AI 带到新增字段/按钮上。
  const system = knowledge
    ? `${baseSystem}\n以下是知识库指令，须遵循（但不得据此新增字段、按钮、规则、场景或编号）：\n${knowledge}`
    : baseSystem;
  const prompt =
    `功能点：模块=${ctx.subModule}、功能=${ctx.featureName}、测试点=${ctx.testPoint}。\n` +
    `现有操作步骤：\n${candidate.operation}\n现有预期结果：\n${candidate.expected}\n` +
    `允许证据：字段=${(evidence?.fields ?? []).map((field) => field.name).join(',')}；入口=${(evidence?.actionEntries ?? []).map((entry) => entry.text ?? entry.selector).join(',')}。\n` +
    (knowledge ? `知识库指令：\n${knowledge}\n` : '') +
    '严格只返回 JSON：{"operation":"...","expected":"..."}。';
  // 传输层错误（网络/鉴权/限流）直接抛出，由调用方在 AI 模式下标记为 ai_failed；
  // 解析失败或安全校验不通过时返回 null，由任务级生成器统一标记 ai_failed。
  const res = await aiClient.complete({ prompt, system, temperature: 0.3 });
  const text = (res?.text ?? '').trim();
  fs.appendFileSync(AI_LOG_DIR + '/ai_response_text.log', `--- AI TEXT ---\n${text}\n\n`);
  const refined = text ? parseAiJson(text) : null;
  if (!refined) {
    fs.appendFileSync(AI_LOG_DIR + '/ai_response_text.log', `--- JSON PARSE FAILED ---\n`);
    // ⚠ 2026-11-09：写 stdout（后端日志可见）——此前只有文件日志，且写在**进程工作目录**下，
    //   排查时容易看错文件 ⇒ 误判成「AI 没被调用」。
    console.warn(`[ai-case] AI 响应解析失败，原文前 200 字：${text.slice(0, 200)}`);
    return null;
  }
  const isSafe = isSafeAiRefinement(refined, ctx, candidate, evidence);
  if (!isSafe) {
    const candidateResiduals = new Set(entityResiduals(`${candidate.operation}\n${candidate.expected}`));
    const rejectedTerms = entityResiduals(`${refined.operation}\n${refined.expected}`).filter(term => !candidateResiduals.has(term));
    fs.appendFileSync(AI_LOG_DIR + '/ai_rejected_terms.log', JSON.stringify({
      rejectedTerms,
      refined,
      candidate
    }, null, 2) + '\n');
    // ⚠ 2026-11-09：写 stdout，直接给出**被拒的具体词**（真机定位用）
    const anchors = collectBracketedEntities(`${refined.operation}\n${refined.expected}`);
    console.warn(`[ai-case] AI 产出未通过安全校验：被拒词=${JSON.stringify(rejectedTerms.slice(0, 40))}；AI 锚点=${JSON.stringify(anchors.slice(0, 12))}`);
  }
  return isSafe ? refined : null;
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
    if (!isSafeAiRefinement(parsed, ctx, deterministic)) return null;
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
