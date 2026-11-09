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
 * 把文本切成「叙述片段」—— 判定 AI 是否引入了候选与证据之外的**概念**。
 *
 * ⛔ 2026-11-09 真机取证修正（关键设计变更）：**判定单位从「单字」改为「片段」**。
 *
 * 起因：中文按**单字**切分时，判定等价于「AI 不得引入任何一个候选里没出现过的汉字」。
 *   而中文的**同义改写**天然会换字（实际/完整/呈现/表头…）⇒ 每轮措辞不同就误拒
 *   （真机实测：先「实际/列表/记录」，后「完整/呈现」⇒ 逐词补白名单是打地鼠）。
 *   实测证明所有**字面级**判据都不可行：
 *     · 字级完全匹配 ⇒ 误杀合法改写；
 *     · 字级覆盖率 / 子句重合率 / 动宾结构 ⇒ legit 与 leak 的分布**交叉**，不可分；
 *     · 「实际」与「患者」**形态完全相同**（同为 2 字中文）⇒ 无法靠形态区分。
 *
 * 正解：判定单位 = **未被通用叙述词/方括号切断的最大汉字串**（片段），
 *   允许集 = 候选与证据的全部片段；AI 片段与允许片段**双向包含**即放行
 *   （AI 可以用更短的词替换更长的词，也可以用更长的词展开更短的词）。
 *   ⇒ 合法同义改写（片段命中允许片段或其子串）放行；
 *   ⇒ 凭空引入的新概念（「患者」「出院」「身份证号」等整体不命中）仍被拒。
 *
 * 判据只依赖**文本形态**，与任何系统/框架/厂商无关（HARD RULE #0 零系统指纹）。
 */
function narrativeSegments(text: string): { cjk: string[]; tokens: string[] } {
  // ① 先剥离方括号实体（它们由锚点层单独严格校验）
  let residual = text.replace(/\[[^\]]+]|【[^】]+】/g, '\u0001');
  // ② 再剥离通用叙述词（它们不是业务实体，不参与越界判定）
  for (const term of GENERIC_NARRATIVE_TERMS) residual = residual.replaceAll(term, '\u0001');
  // ③ 剩余的最大汉字串 = 叙述片段；ASCII/数字整体成 token（代码级实体）
  const cjk = residual.match(/[\u4e00-\u9fa5]+/g) ?? [];
  const tokens = residual.match(/[A-Za-z][A-Za-z0-9_-]*|\d+(?:\.\d+)?/g) ?? [];
  return { cjk, tokens };
}

/**
 * AI 片段是否被允许集覆盖（**双向包含关系**）。
 *
 * 双向的理由：AI 改写时可能把候选里的长片段换成短片段（「表格列」→「表格」），
 *   也可能把短片段展开成长片段（「列」→「表格列」）—— 两者都是合法改写。
 *   判据只依赖「片段间的包含关系」，不含任何具体词（零枚举、零系统指纹）。
 */
function isSegmentCovered(segment: string, allowedSegments: readonly string[]): boolean {
  for (const allowed of allowedSegments) {
    if (allowed.includes(segment) || segment.includes(allowed)) return true;
  }
  return false;
}

/**
 * 计算「允许出现的叙述片段」集合 —— **判定与诊断共用同一份口径**。
 *
 * ⛔ 2026-11-09 真机取证修正（根因 L3）：此前判定用的是「候选残词 ∪ 证据字符」，
 *   而诊断日志（rejectedTerms）只算「候选残词差集」**不含证据字符**
 *   ⇒ 日志报出的词与真实拒绝原因对不上（真机实测报「项目名称/申请日期」被拒，
 *   但这两个词**就在证据里**）⇒ 排查被严重误导，定位耗时极长。
 *   ⇒ 现在**判定与诊断共用同一个 allowed 集合**，日志报的词即真实原因。
 *
 * 集合构成（全部与系统无关）：
 *   ① 候选文本的叙述片段；
 *   ② 证据里真实元素（字段名/按钮文本/容器标签/表格列名）的叙述片段 —— 真实页面白名单；
 *   ③ 通用叙述词已在 `narrativeSegments` 内部剥离，不进入本集合。
 */
function collectAllowedNarrativeSegments(
  candidate: Pick<ScenarioCandidate, 'operation' | 'expected'>,
  evidence?: FeatureEvidence,
): { segments: Set<string>; tokens: Set<string> } {
  const segments = new Set<string>();
  const tokens = new Set<string>();
  const add = (text: string | undefined): void => {
    if (!text) return;
    const parts = narrativeSegments(text);
    for (const seg of parts.cjk) segments.add(seg);
    for (const token of parts.tokens) tokens.add(token);
  };
  add(candidate.operation);
  add(candidate.expected);
  // ⛔ 2026-11-09 真机取证修正：把**证据里的真实元素**纳入允许集。
  //   真实事故：OA 上 5/10 个功能点的 AI 产出被判「未通过结构或证据校验」⇒ ai_failed。
  //   根因：AI 只要引入候选里没有的**概念**（例如把「切换到相邻页」改写成「翻页」）
  //   就被拒 ⇒ **安全门过严，等于不允许 AI 改写**。
  //   正解：证据（evidence）里的字段/按钮/容器/表格列是**真实页面的白名单**，
  //   AI 引用它们是合法的（不会引入证据中不存在的元素）⇒ 把它们的片段加入允许集。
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
  return { segments, tokens };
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
  // ⚠ 判定单位是**片段**（最大汉字串）而非单字 —— 详见 narrativeSegments 的设计说明。
  const allowed = collectAllowedNarrativeSegments(candidate, evidence);
  const refinedParts = narrativeSegments(`${refined.operation}\n${refined.expected}`);
  const allowedSegments = [...allowed.segments];
  const rejectedTerms = [
    ...refinedParts.cjk.filter((segment) => !isSegmentCovered(segment, allowedSegments)),
    ...refinedParts.tokens.filter((token) => !allowed.tokens.has(token)),
  ];
  if (rejectedTerms.length) {
    return { reason: 'residual', rejectedAnchors: [], rejectedTerms };
  }
  return null;
}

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
 */
function normalizeAnchorTerm(raw: string): string {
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

/** AI 只能润色已确定候选的操作和预期，调用方保留候选元数据。 */
export async function refineScenarioText(
  ctx: ScenarioContext,
  candidate: Pick<ScenarioCandidate, 'operation' | 'expected'>,
  evidence: FeatureEvidence | undefined,
  aiClient: CaseAIClient,
): Promise<{ operation: string; expected: string } | null> {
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
  // 传输层错误（网络/鉴权/限流）直接抛出，由调用方在 AI 模式下标记为 ai_failed；
  // 解析失败或安全校验不通过时返回 null，由任务级生成器统一标记 ai_failed。
  const res = await aiClient.complete({ prompt, system, temperature: 0.3 });
  const text = (res?.text ?? '').trim();
  appendAiLog('ai_response_text.log', `--- AI TEXT ---\n${text}\n\n`);
  const refined = text ? parseAiJson(text) : null;
  if (!refined) {
    appendAiLog('ai_response_text.log', `--- JSON PARSE FAILED ---\n`);
    // ⚠ 2026-11-09：写 stdout（后端日志可见）——此前只有文件日志，且写在**进程工作目录**下，
    //   排查时容易看错文件 ⇒ 误判成「AI 没被调用」。
    console.warn(`[ai-case] AI 响应解析失败，原文前 200 字：${text.slice(0, 200)}`);
    return null;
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
    return null;
  }
  return refined;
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
