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
import type { FeatureEvidence, ScenarioCandidate } from '@test-platform/contracts';
import type { ScenarioContext } from './scenarioContext';
import {
  assertCompanyStyle,
  containsStepWord,
  hasMechanicalNumberPrefix,
  hasTrailingPeriod,
  isMultiline,
  isTextLengthInRange,
  normalizeDisplayEntityName,
  hasReadableEntityName,
  OPERATION_TEXT_MAX,
  OPERATION_TEXT_MIN,
  EXPECTED_TEXT_MAX,
  EXPECTED_TEXT_MIN,
  VAGUE_PHRASES,
} from './companyStyle';
// ⭐ R84（2026-11-24 用户真机截图：业务数据写进用例 + 用例乱码）：
//   AI 链路的「可信证据实体」单一真源。判定侧与 prompt 侧必须消费**同一份**干净证据。
import { hasCorruptedText, sanitizeAiEvidence, scrubCorruptedText } from './trustedAiEvidence';

/** 与 infra-ai 的 AIClient 结构兼容（complete 返回 {text, usage?}） */
export interface CaseAIClient {
  complete(req: { prompt: string; system?: string; temperature?: number }): Promise<{ text: string; usage?: unknown }>;
}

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

/**
 * ⭐ R84：响应是否**可解析成 JSON 对象**（但不符合 `AiRefinementSchema`）。
 * 用于区分「AI 输出结构漂移」与「服务返回纯文本 / 账户异常」：
 * 前者值得让 AI 自己纠错一次，后者不该白跑一次 LLM。
 * ⚠ 只认结构，零系统名 / 零键名清单（HARD RULE #0）。
 */
function isJsonObjectShape(text: string): boolean {
  try {
    let jsonStr = text.replace(/<think>[\s\S]*?<\/think>/g, '').trim();
    const match = jsonStr.match(/```(?:json)?\s*([\s\S]*?)\s*```/);
    if (match) jsonStr = match[1];
    const value = JSON.parse(jsonStr);
    return !!value && typeof value === 'object' && !Array.isArray(value);
  } catch {
    return false;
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
  '确', '认', '边', '界', '模', '块', '仅', '做', '所', '属', '项', '保', '期', '间', '任', '何', '浏', '览', '进', '行', '的', '及', '致', '一', '其',
  // ⛔ R59（2026-11-22 真机，OA 正常点击「全部生成」）：AI 润色写的是**通用描述词**，
  //   却因这些字不在允许集被判「残词越界」⇒ 整点 ai_failed。真机被拒词逐字取证：
  //   各 / 共 / 缺 / 失 / 错 / 位 / 余 / 人 / 识 / 复 / 况 / 筛 / 工。
  //   ⇒ 全部来自「各列、共 7 列、无列缺失或错位、其余待人工复核、筛选项、必填标识」
  //   这类**描述性叙述**，不是业务实体。按「通用词表只收描述性词、以完整词收录」的
  //   既定收敛原则补齐；⚠ 业务概念（患者/出院/身份证号/手机号…）永不入表，
  //   ⚠ 具体控件名也不在此新增 —— 守门负例仍必须被拦。
  '各列', '共', '缺失', '错位', '核对', '筛选', '标识', '其余', '人工',
  '人工复核', '复核', '情况', '正常展示', '数据行', '对应', '列', '均',
  // ⛔ R59 第二轮（同一批真机，AI 开启路径补完误杀后残留 5 个 ai_failed）：
  //   越界词 至 / 他 / 误 / 变 / 更 / 败 / 仍 / 化 / 留，全部出自
  //   「甚至 / 其他 / 错误 / 变更 / 失败 / 仍然 / 变化 / 保留」这类**通用叙述**。
  //   ⚠ 仍严守：业务实体用字（患/者/手/机/号/月/球/基/地/登/陆…）一个都不入表，
  //   守门负例必须继续被拦；具体控件名也不在此新增。
  '甚至', '截至', '直至', '其他', '错误', '变更', '改变', '失败', '仍然',
  '仍', '变化', '保留', '留存', '失效', '避免',
  // ⛔ R67（2026-11-23 真机，OA 用户自行点击「全部生成用例」，AI 开启）：
  //   74 点里 9 点 ai_failed，其中 2 点残词越界逐字取证 = 顺 / 依 / 次，
  //   全部出自「表头文字与列顺序一致」「表头依次展示」这类**纯描述性叙述**。
  //   ⇒ 按既定收敛原则只补**完整描述词**；⚠ 业务概念仍一个都不入表，
  //   ⚠ 守门负例（月球基地 / 星际坐标 / 手机号）必须继续被拦。
  '顺序', '列顺序', '表头文字', '依次', '一致', '再次', '提供', '本次', '具体',
  '方案', '退出', '区域', '尚未', '组合', '组合条件', '分别', '原值',
  // ⛔ R67 第二轮（同一批 AI ON 真机）：AI 写「展示**上述**可录入字段」⇒ 越界词「上」。
  //   连同历史真机反复取证的一批**完整描述词**一并收录，避免逐字打地鼠。
  //   ⚠ 全部是完整词（单字会切碎实体名，见本文件既有铁律）；
  //   ⚠ 业务概念（患者/出院/手机号/星际坐标…）仍一个都不入表。
  '上述', '弹窗', '刷新', '排序', '每日', '调整', '清晰', '两个', '相同',
  '交互', '场景', '反馈', '长度', '停止', '备注', '说明', '描述', '首先',
  '另外', '恢复', '阻止', '接收', '阅读', '意见', '类型', '每个', '一个',
  // ⛔ R67 第三轮（并发修复后同一批 AI ON 真机）：逐字取证 写 / 细 / 性 / 每 / 最 / 终，
  //   全部出自「填写表单」「详细展示」「属性 / 一致性」「每列」「最终值」这类通用叙述。
  //   ⚠ 仍只收描述性词；业务实体用字（月/球/基/地/登/陆/星/坐/参/论/患/者…）绝不入表。
  '填写', '写入', '编写', '详细', '属性', '一致性', '完整性', '最终', '最终值',
  '逐项', '每列', '末', '表头', '列表区域', '内容区域', '原样', '回显',
  // ⛔ R70（2026-11-23 AI ON 真机 batch_b7214e3d…）：74 点里仅剩 1 点 ai_failed，
  //   越界字 匹 / 配 出自「列表显示匹配的数据」这类**纯描述性叙述**。
  //   连同同一批真机截图里反复出现的通用描述词一并收录，避免逐字打地鼠。
  //   ⚠ 仍只收描述性词；业务实体用字（月/球/基/地/登/陆/星/坐/参/论/患/者…）绝不入表，
  //   ⚠ 守门负例（月球基地 / 星际坐标 / 手机号）必须继续被拦。
  '匹配', '相符', '吻合', '筛选条件', '查询条件', '条件', '结果', '记录',
  '当前', '原有', '已有', '所选', '该条', '该记录', '条目', '明细',
  // ⛔ R77（2026-11-23 真机 AI ON batch_001561c2…）：唯一残留 ai_failed 是
  //   `OA_JXGL_JXCX_01__list.display.header_check` 的 AI 预期写成
  //   「…各列**名称**与表头文字一致」，越界字只有「称」。该点证据里没有任何含「称」的
  //   实体名 ⇒ 判定侧按「每个字都要有来源」拒绝。这是**通用描述词**误杀（与 R59/R67/R70
  //   同类），不是发明业务实体。⇒ 按既定收敛原则只补**完整描述词**（不收单字，单字会
  //   切碎实体名）；业务概念（患者/出院/手机号…）仍一个都不入表，守门负例必须继续被拦。
  '名称', '列名称', '表头名称',
].sort((left, right) => right.length - left.length);

/**
 * ⭐ R77：**单字残词**才允许「一次纠错重问」的上限。
 * · 真机反复出现的误杀都是 AI 换用一两个通用描述字（匹 / 配 / 顺 / 称 / 谓）；
 * · 真正「发明业务实体」会一次引入多个新字（手机号 / 月球基地 / 星际坐标）⇒ 不重问，
 *   既不放松守门，也不破坏 `AI_CIRCUIT_THRESHOLD` 连续 3 次失败熔断的冻结契约
 *   （aiCircuit.test.ts / aiPolishFalseRejection.test.ts 锁死 LLM 调用次数 ≤3）。
 * ⚠ 纯文本形态 + 数量阈值，零系统名 / 零中文控件词表（HARD RULE #0）。
 */
const AI_RESIDUAL_REPAIR_MAX_SINGLE_TERMS = 2;
const isSingleCharTerm = (term: string): boolean => /^[A-Za-z0-9\u4e00-\u9fa5]$/u.test(term);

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
  //   ⭐ R80/S1（真机 batch_8b18aaa9… 两个 ai_failed）：**叙述层允许集必须与锚点层同源**。
  //     `collectAnchorTerms` 早已收 `field.options`，而本函数此前只收 `field.name`；
  //     且 `add()` 会剥离方括号实体 ⇒ 平台确定性文案「依次选择【Y】【N】」里的真实枚举值
  //     在叙述层**没有任何来源** ⇒ AI 只把方括号去掉写成裸 Y / N 就被判「残词越界」。
  //     真库 `OA_LXR_X_02` / `_04` 的 radio 字段 options=["Y","N"] 是证据内真实值，
  //     按 PRD 行 990 不属于「AI 发明证据外实体」⇒ 这是误杀，必须补同源来源。
  //   ⛔ 只认**证据里真实存在的枚举值**：没有 options 的证据里写 Y / N 仍被拒；
  //     证据里不存在的字母（X / Z）仍被拒 ⇒ 不给「发明实体」开后门。
  for (const field of evidence?.fields ?? []) {
    add(field.name);
    for (const option of (field as { options?: unknown[] }).options ?? []) add(String(option));
  }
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
  // ⭐ R70（真机 R68 残留 ai_failed 根因）：候选是**平台确定性生成**的，
  //   里面的控件名可能是「裸词」而非方括号实体（例：「…点击取消按钮」）。
  //   AI 润色只做了「裸词 → 方括号」的排版规范化（「点击【取消】按钮」），
  //   `collectAnchorTerms` 只收候选里的**方括号实体** + 证据实体 ⇒ 判「锚点越界」
  //   ⇒ 整功能点 ai_failed，而 AI OFF 路径同一候选正常产出（安全门让 AI ON 更差）。
  //   ⇒ 允许集补一条来源：**候选原文的连续子串**。判据是纯文本包含关系，
  //     零系统名 / 零中文控件词表（HARD RULE #0）；候选与证据都没有的词仍被拒。
  //   ⚠ 限长 ≥2 是为避免单字锚点被无意义放行；单字实体本就由 anchorVariants 覆盖。
  const candidatePlain = `${candidate.operation}\n${candidate.expected}`.replace(/[【】[\]]/g, '');
  const refinedAnchors = collectBracketedEntities(`${refined.operation}\n${refined.expected}`);
  // ⭐ R67：页面真实元素常以「列表串」形式被引用（AI 把多个真实列名用顿号连进一个【…】）。
  //   整串逐字比对必然不等于任何单个实体名 ⇒ 合法引用被判越界。
  //   ⇒ 按**文本分隔符**拆成子项逐一校验：全部子项都命中真实证据才放行；
  //     任一子项是证据外实体（如列名串里夹一个「手机号」）仍判越界。
  //   判据只依赖文本形态，零系统指纹（HARD RULE #0）。
  const rejectedAnchors = refinedAnchors.filter((term) => {
    const parts = splitAnchorTerm(term);
    return parts.some((part) =>
      !anchorTerms.has(part) && !(part.length >= 2 && candidatePlain.includes(part)));
  });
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
  rule: 'number_prefix' | 'step_word' | 'trailing_period' | 'multiline' | 'length'
    | 'dirty_anchor' | 'company_style' | 'corrupted_text' | 'record_value';
  /** 人类可读说明 */
  message: string;
}

/**
 * AI 产出**格式闸门**（第三关）：8 类形态断言。
 *
 * ① operation 不含机械序号前缀（`1.` / `2、` 这类行首序号 —— 编号是「步骤」列的职责）；
 * ② operation 不含英文 `Step` 字样（大小写不敏感 —— 步骤编号不写进文案）；
 * ③ operation 句末无句号 **且** 必须是连贯单行；
 * ④ expected 句末无句号；
 * ⑤ operation 长度落在宽松区间内；
 * ⑥ expected 长度落在宽松区间内；
 * ⑦ 方括号实体必须是清洗后的干净实体名；
 * ⑧ 公司风格校验（空泛表达 / 方括号引用 / 可观察预期）与最终强校验同源。
 *
 * @returns 违规明细（空数组 = 通过）
 */
/**
 * ⭐ R84 **内容完整性闸**：编码损坏文本 / 数据行记录值。
 *
 * ## 为什么必须独立于形态关、且前置于语义两关
 * · 用户真机两类硬伤（用例乱码、真实业务数据被搬运进用例）都属**内容语义**问题；
 * · 若等语义两关先跑，AI 写出的业务数据会命中 `residual`（越界汉字）⇒ 整功能点
 *   `ai_failed` ⇒ 页面出现失败提示，违反「生成测试用例无丝毫报错」；
 * · 正解：在语义关**之前**先判内容完整性，命中即归 `format`
 *   ⇒ 只回退该条 AI 润色到干净的确定性文案，功能点仍 `generated`，
 *     不升 ai_failed、不静默降级成「AI 成功」（PRD §16 第 7 条的边界不变）。
 *
 * ⚠ 判据只认**文本形态**（Unicode 类别 / 数字串结构），零系统名 / 零中文业务词表。
 */
export function checkAiContentIntegrity(
  refined: { operation: string; expected: string },
  /** 确定性候选原文：用于区分「候选本来就有的数字」与「AI 搬运的数据行记录值」。 */
  candidateText = '',
): AiFormatViolation[] {
  const violations: AiFormatViolation[] = [];
  // 「数据行记录值」形态：长数字串（≥7 位）、日期时间戳、千分位金额等具值文本。
  const RECORD_VALUE_RE = /\d{7,}|\d{4}[-/]\d{1,2}[-/]\d{1,2}\s+\d{1,2}:\d{2}|\d{1,3}(?:,\d{3}){2,}(?:\.\d+)?/u;
  for (const field of ['operation', 'expected'] as const) {
    const text = refined[field] ?? '';
    if (hasCorruptedText(text)) {
      violations.push({
        field,
        rule: 'corrupted_text',
        message: '文本含编码损坏字符（替换字符 / 控制字符 / 私用区字符），不得写入用例',
      });
    }
    const leaked = [...text.matchAll(new RegExp(RECORD_VALUE_RE.source, 'gu'))]
      .map((m) => m[0])
      .filter((value) => !candidateText.includes(value));
    if (leaked.length > 0) {
      // ⚠ R84 真机 TDD 取证：这条 message 会经 `featureResults.reasons` 回到页面与产物，
      //   **绝不能把被拦下的具体记录值回显**（否则「不能出现业务数据」在诊断层又被破坏）。
      //   ⇒ 只报形态，不回显任何真实数据。
      violations.push({
        field,
        rule: 'record_value',
        message: '文本含数据行记录值形态（长数字串 / 日期时间戳 / 金额），用例只能写实体名不得搬运真实数据',
      });
    }
  }
  return violations;
}

export function checkAiRefinementFormat(
  refined: { operation: string; expected: string },
  /** 确定性候选原文：用于区分「候选本来就有的数字」与「AI 搬运的数据行记录值」。 */
  candidateText = '',
): AiFormatViolation[] {
  // ⓪ ⭐ R84：内容完整性（与 requestAiRefinement 的前置闸同源，直接调用本函数时同样生效）
  const violations: AiFormatViolation[] = checkAiContentIntegrity(refined, candidateText);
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
  // ⑦ ⭐ R70 第三轮（真机导出件审计）：**方括号实体必须是干净的实体名**。
  //   真机 AI ON 导出件出现 `【*撤回原因：】`、`【请选择时间】`、`【请输入员工姓名】`
  //   等脏 DOM 文本（AI OFF 路径为 0）⇒ 内容与实际功能不符、字段串页。
  //   判据与确定性文案**同源**：normalizeDisplayEntityName 清洗后若与原文不同、
  //   或清洗后不可读 ⇒ 该实体是「未清洗的原始采集文本」，不是给人看的字段名。
  //   ⚠ 纯文本形态判据，零系统名 / 零中文控件词表（HARD RULE #0）。
  //   ⚠ 归 `format` ⇒ **只拒该条润色、回退干净的确定性文案**，不牵连整个功能点，
  //     不改变 PRD 的 ai_failed 定义与任何语义守门。
  for (const field of ['operation', 'expected'] as const) {
    const text = refined[field] ?? '';
    for (const match of text.matchAll(/[【[]([^\]】]+)[】\]]/g)) {
      const inner = match[1].trim();
      const cleaned = normalizeDisplayEntityName(inner);
      // ⭐ R78（真机 AI ON batch_c3dc1fc7… 导出审计）：AI 把三个真实选项合并进
      //   **同一个方括号**（`【全部日期 项目日期 合同归档日期】`），语义关按分隔符拆开后
      //   逐项都命中真实证据 ⇒ 正确放行；但用例读起来像不存在的控件 ⇒ 内容失真。
      //   ⇒ 用**与语义关同源**的 splitAnchorTerm 判「未拆分实体串」：
      //     方括号内可拆出 ≥3 个可读片段 ⇒ 不是单个实体名。
      //   ⚠ ≥3 而非 ≥2：避免把两词组合实体名（任意语言，如 `User Name`）误判成串。
      //   ⚠ 纯文本分隔符形态判据，零系统名 / 零中文控件清单（HARD RULE #0）。
      //   ⚠ 仍归 `format` ⇒ 只回退该条 AI 润色，功能点 generated，不删证据、不改 PRD 失败定义。
      const parts = splitAnchorTerm(inner);
      const unsplitChain = parts.length >= 3 && parts.every((part) => hasReadableEntityName(part));
      if (!cleaned || !hasReadableEntityName(inner) || cleaned !== inner || unsplitChain) {
        violations.push({
          field,
          rule: 'dirty_anchor',
          message: unsplitChain
            ? `方括号内塞了多个未拆分的实体名：${inner.slice(0, 40)}`
            : `方括号实体不是干净的实体名：${inner.slice(0, 40)}`,
        });
        break;
      }
    }
  }
  // ⑦b ⭐ R79（2026-11-24 用户真机截图，AI ON batch_e995e223…）：
  //   AI 把证据里的表格列名逐个包进方括号塞进「预期结果」
  //   （`列表区域展示【合同编号】、【合同名称】…【备注】共16列`），用户裁决「字段不应该用【】包含」。
  //   客观依据：金标准 887 步里 operation 有 829 步含方括号（PRD FR-09 第 3 条四要素，必须保留），
  //   而 expected 仅 67 步含、单步最多 4 个、平均 23.72 字 ⇒ 平台出现 6~17 个属公司风格失真。
  //   ⇒ 判据（纯文本形态，零系统名 / 零中文列名清单，HARD RULE #0）：
  //     ① expected 出现「方括号实体 + 顿号/逗号 + 方括号实体」的列名清单形态；
  //     ② 或 expected 方括号实体数 ≥5（金标准实测单步上限 4）。
  //   ⚠ 只判 expected：operation 的页面/字段/按钮方括号是 PRD 明文要求，不得波及。
  //   ⚠ 归 `format` ⇒ 只回退该条 AI 润色，用确定性文案的裸列名；功能点仍 generated。
  const expectedAnchors = expected.match(/[【[][^\]】]+[】\]]/g) ?? [];
  const expectedColumnChain = /[【[][^\]】]+[】\]]\s*[、,，]\s*[【[][^\]】]+[】\]]/u.test(expected);
  if (expectedColumnChain || expectedAnchors.length >= 5) {
    violations.push({
      field: 'expected',
      rule: 'dirty_anchor',
      message: `预期结果把列名/字段逐个包进方括号（${expectedAnchors.length} 个），应改为裸列名（顿号分隔）`,
    });
  }
  // ⑧ ⭐ R74（真机 AI ON batch_3b095871…）：**AI 形态关与最终强校验同源**。
  //   真机 74/74 generated，但一条 AI 预期写成「查询结果正确」⇒ 进入产物后
  //   strongValidate → assertCompanyStyle 判「预期结果含空泛表达」⇒ 页面出现
  //   「0 个功能点未生成用例 / 阻塞问题 1」。根因不是生成失败，而是 AI 门槛没复用
  //   companyStyle 的同一套公司风格断言。⇒ 复用 assertCompanyStyle（零系统指纹），
  //   违反时仍归 format ⇒ 只回退该条确定性文案，不升级 ai_failed、不改 PRD 失败定义。
  for (const issue of assertCompanyStyle(operation, expected)) {
    violations.push({
      field: issue.field,
      rule: 'company_style',
      message: issue.message,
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
 */

/**
 * ⭐ R67（2026-11-23 真机）：证据名 / AI 锚点里的「多实体分隔符」。
 * 只认**文本形态**（换行、逗号、顿号、分号、斜杠、竖线、连续空白），
 * 不含任何系统名、页面名、字段名或中文控件清单（HARD RULE #0）。
 */
/** ⚠ R68：单个空白也要切 —— 真机表格「操作」列常是 `"编辑 删除"` 这类
 *  一个单元格塞多个按钮名的文本，AI 引用其中单个按钮名属于复用证据。 */
const ANCHOR_PART_SEPARATOR = /[\r\n,，、;；/|｜]+|\s+/u;

/** 把一个锚点拆成子实体名，逐项归一化；整串无分隔符时返回 [整串]。 */
function splitAnchorTerm(term: string): string[] {
  const parts = term.split(ANCHOR_PART_SEPARATOR)
    .map((part) => normalizeAnchorTerm(part))
    .filter(Boolean);
  return parts.length > 0 ? parts : [normalizeAnchorTerm(term)].filter(Boolean);
}

/**
 * 证据原始名 → 一组**合法锚点形态**。
 *
 * ⛔ 真机取证：页面 label 常把多个语义单元塞进一个字符串
 *   （`"*撤回原因：\n   \n   必填"`、`"请选择日期,格式：yyyy-MM-dd"`、
 *    `"*申请日期：\n $(function(){..."`）。此前归一化只剥首尾装饰标点，
 *   整串进允许集 ⇒ AI 引用核心名「撤回原因 / 申请日期 / 请选择日期」被判「锚点越界」
 *   ⇒ 整功能点 ai_failed。AI 引用的其实**就是证据**，不是发明实体。
 * ⇒ 把证据名按文本分隔符切成片段一并纳入允许集，核心名即可命中。
 */
function anchorVariants(raw: string | undefined): string[] {
  if (!raw) return [];
  const out = new Set<string>();
  const whole = normalizeAnchorTerm(raw.trim());
  if (whole) out.add(whole);
  for (const part of splitAnchorTerm(raw.trim())) out.add(part);
  return [...out];
}

function normalizeAnchorTerm(raw: string): string {
  const inner = raw.replace(/^[【[]/, '').replace(/[】\]]$/, '');
  return inner
    .trim()
    // ⭐ R59（2026-11-22 真机）：真实页面 label 常带**必填装饰符**（`*撤回原因：`、
    //   `＊申请人：`…），AI 原样引用却被判「越界锚点」—— 因为证据侧字段名不带装饰符，
    //   逐字比对必然不等。装饰符属于**文本形态**，与任何系统/厂商/语言无关
    //   （HARD RULE #0 零系统指纹）⇒ 与标点同口径一并剥离。
    .replace(/^[：:;；,，、。.．\-—_*＊※★☆•·]+/, '')
    .replace(/[：:;；,，、。.．\-—_*＊※★☆•·]+$/, '')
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
  const addVariants = (text: string | undefined): void => {
    for (const term of anchorVariants(text)) {
      terms.add(term);
      // ⭐ R70 第三轮：清洗名也要按**拆分后的片段**求。
      //   真机字段名是 `请选择日期,格式：yyyy-MM-dd`：整条归一按 R63 规则丢弃
      //   （格式串不是实体名），但拆出的 `请选择日期` 归一后是干净的 `日期`，
      //   AI 写【日期】属于复用真实证据，不得判越界。
      //   ⚠ 与 prompt 侧同源使用 normalizeDisplayEntityName，零词表、零系统指纹。
      const cleaned = normalizeDisplayEntityName(term);
      if (cleaned) terms.add(cleaned);
    }
  };
  const addBracketed = (text: string | undefined): void => {
    if (!text) return;
    for (const m of text.matchAll(/[【[][^\]】]+[】\]]/g)) {
      // ⭐ R67 第二轮：判定侧会把锚点按分隔符拆成子项（如「省/市」→ 省、市），
      //   允许集侧**必须同样拆**，否则候选里已有的真实实体反被判越界（真机回归）。
      addVariants(m[0]);
    }
  };
  addBracketed(candidate.operation);
  addBracketed(candidate.expected);
  for (const field of evidence?.fields ?? []) {
    addVariants(field.name);
    // ⭐ R70 第三轮：prompt 给 AI 的是清洗后的名字 ⇒ 允许集也必须收清洗名，
    //   否则 AI 写【日期】/【员工姓名】这类干净名反被判越界（判定侧与允许侧同源）。
    addVariants(normalizeDisplayEntityName(field.name));
    // ⭐ R67：下拉可选项是页面真实可见实体（真机「全部日期 / 项目日期 / 合同归档日期」），
    //   旧允许集完全没收 field.options ⇒ AI 引用真实选项被判越界 ⇒ ai_failed。
    const options = (field as { options?: unknown[] }).options ?? [];
    for (const option of options) addVariants(String(option));
  }
  for (const entry of evidence?.actionEntries ?? []) {
    addVariants(entry.text);
    addVariants(entry.selector);
  }
  for (const table of evidence?.tables ?? []) {
    // 与叙述层 collectAllowedNarrativeChars 同源：容器 / 表格标识 / 状态也是真实证据。
    addVariants(table.ref);
    addVariants(table.selector);
    for (const column of table.columns ?? []) {
      addVariants(column);
      addVariants(normalizeDisplayEntityName(column));
    }
  }
  for (const container of evidence?.containers ?? []) {
    addVariants(container.label);
    addVariants(container.kind);
  }
  for (const state of evidence?.states ?? []) addVariants(state);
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
  // ⭐ R84：**AI 链路唯一证据真源**。判定侧（锚点 / 残词允许集）与 prompt 侧（允许证据 /
  //   方括号实体白名单）必须消费同一份清洗后的证据，否则「数据行冒充表头」和编码损坏字符
  //   会被当成可信实体喂给 AI，AI 引用后安全门反而放行（用户真机的两类内容硬伤）。
  //   ⚠ 只净化给 AI 看 / 给安全门判定用的视图：不写库、不删证据、不改覆盖键与代际。
  const trustedEvidence = sanitizeAiEvidence(evidence);
  // 知识库指令作为**追加约束**注入：只影响文风与组织方式，
  // 且明确「不得突破实体安全边界」，避免指令把 AI 带到新增字段/按钮上。
  const system = knowledge
    ? `${baseSystem}\n以下是知识库指令，须遵循（但不得据此新增字段、按钮、规则、场景或编号）：\n${knowledge}`
    : baseSystem;
    // ⭐ R70 第三轮（真机导出审计）：**给 AI 的证据名必须先清洗**。
    //   真机 featureEvidence 里的字段/列名是脏 DOM 文本（`*撤回原因：\n 必填`、
    //   `请选择时间,格式：HH:mm:ss`、`请输入员工姓名`），AI 原样抄进方括号 ⇒
    //   导出件出现 `【*撤回原因：】` 等脏名与跨功能点字段串页（AI OFF 路径为 0）。
    //   ⇒ 复用确定性文案的同一谓词 normalizeDisplayEntityName（R65 已验证），
    //     AI 看到的就是「撤回原因 / 时间 / 员工姓名」这类干净实体名。
    //   ⚠ 只清洗**给 AI 看的名字**，不删证据、不改覆盖键、不改安全门允许集。
    const cleanName = (raw: string | undefined): string => normalizeDisplayEntityName(raw ?? '');
    // ⭐ R76（真机 AI ON batch_720073c5… 唯一 ai_failed 根因）：AI 在「删除确认」候选里
    //   自行扩写了 `【取消】` 分支 —— 候选原文只有「点击确认按钮」，证据里也没有「取消」控件。
    //   这是 PRD 行 990 的**真越界**（证据外控件 + 新增场景分支），安全门判 anchor 是对的，
    //   ⛔ 不能把「取消」当通用词补进允许集、不能放宽 anchor、不能静默降级成 AI 成功。
    //   ⇒ 根治方向是「让 AI 不产出越界」：把**允许写入方括号的实体清单**显式给 AI，
    //     并声明通用叙述词只能用于裸叙述、不得扩写动作/场景、不得改变动作序列。
    //   清单与 prompt「允许证据」及判定侧 collectAnchorTerms 同源；纯文本形态，
    //   零系统名 / 零页面名 / 零中文控件词表（HARD RULE #0）。
    const candidateAnchors = collectBracketedEntities(`${candidate.operation}\n${candidate.expected}`);
    const evidenceAnchorNames = [
      ...(trustedEvidence?.fields ?? []).map((field) => cleanName(field.name)),
      ...(trustedEvidence?.actionEntries ?? []).map((entry) => cleanName(entry.text ?? entry.selector)),
      ...(trustedEvidence?.tables ?? []).flatMap((table) => table.columns ?? []).map((column) => cleanName(column)),
      ...(trustedEvidence?.containers ?? []).map((container) => cleanName(container.label)),
    ].filter(Boolean);
    const allowedAnchorList = [...new Set([...candidateAnchors, ...evidenceAnchorNames])];
    const buildPrompt = (repair: { anchors: string[]; terms: string[] } | null): string =>
    // ⭐ R84：上下文文本同样净化，避免功能点名里的替换字符被 AI 抄进用例。
    `功能点：模块=${scrubCorruptedText(ctx.subModule)}、功能=${scrubCorruptedText(ctx.featureName)}、测试点=${scrubCorruptedText(ctx.testPoint)}。\n` +
    `现有操作步骤：\n${candidate.operation}\n现有预期结果：\n${candidate.expected}\n` +
    // ⛔ 2026-11-09 真机取证修正：**必须把完整证据给 AI**（含表格列名）。
    //   真实事故：原先「允许证据」只给 字段 + 入口，**不含表格列名**
    //   ⇒ AI 看不到真实列名（序号/流程名称/发起人/总耗时…），只能**自己造词**
    //   （表头/列标题/流程记录/完整/呈现…）⇒ 每次措辞都不同
    //   ⇒ 下游残词安全门把这些**合法同义改写**当成「候选外业务实体」误拒 ⇒ ai_failed。
    //   这与任何具体系统无关（任何系统都会遇到），属**通用缺陷**。
    // ⭐ R84：证据清单必须来自**清洗后的可信证据**（与判定侧同源），
    //   否则「数据行冒充表头」的真实记录值会被当成可信列名喂给 AI 并写进用例。
    `允许证据：字段=${(trustedEvidence?.fields ?? []).map((field) => cleanName(field.name)).filter(Boolean).join('、')}；` +
    `入口=${(trustedEvidence?.actionEntries ?? []).map((entry) => cleanName(entry.text ?? entry.selector)).filter(Boolean).join('、')}；` +
    `表格列=${(trustedEvidence?.tables ?? []).flatMap((table) => table.columns ?? []).map((column) => cleanName(column)).filter(Boolean).join('、')}。\n` +
    // ⭐ R84：把「只能写实体名 / 不得搬运记录值 / 不得写乱码」显式写进边界。
    //   ⚠ 纯形态描述，零公司名 / 人名 / 中文 UI 文案清单（HARD RULE #0）。
    `证据边界：上列只允许写表头列名、字段名、按钮名、页面名等实体名；不得写入表格数据行里的真实记录值（含长数字串、日期时间戳、金额等具值文本），不得写入任何编码损坏字符或替换字符。\n` +
    // ⭐ R76：方括号实体的**唯一白名单**。AI 此前把通用叙述词写进方括号并扩写场景，
    //   根因是不知道「哪些实体可以进方括号」⇒ 明确列出，且要求逐字复制、不得新增。
    `允许写入方括号的实体清单（必须逐字复制，不得新增）：${allowedAnchorList.join('、')}。\n` +
    // ⭐ R70：**从根上收敛「残词越界」**。真机反复出现 AI 自造通用叙述词
    //   （顺/依/次 → 上/写/细/性/每/最/终 → 匹/配），人工补词是打地鼠。
    //   根因是 prompt 只说「不得新增字词」，却**没告诉 AI 哪些词可用** ⇒ LLM 按自然语言
    //   习惯自行换词。⇒ 把判定侧的**同一份**允许词表显式给 AI，边界与守门完全同源；
    //   ⚠ 不放宽安全门：清单外汉字仍被 residual 关拒绝，anchor 关逐字不变。
    //   ⚠ 只改 prompt，不改 baseSystem（批次 F 硬约束：无知识库指令时 system 逐字不变）。
    `允许通用叙述词（改写时只能从「现有操作步骤」「现有预期结果」「允许证据」及本清单中取字，不得使用清单外的任何汉字）：${GENERIC_NARRATIVE_TERMS.join('、')}。\n` +
    // ⭐ R74：公司风格规则里的空泛表达清单显式给 AI，且与 assertCompanyStyle 同源。
    //   注意这是「禁止短语」而非「系统 UI 文案清单」；零系统指纹，符合 HARD RULE #0。
    `禁止空泛表达（以下结论性短语不得出现在改写文本中）：${VAGUE_PHRASES.join('、')}。\n` +
    // ⚠ 2026-11-09 真机取证修正：**要求复用候选原有措辞**。
    //   中文安全门对「候选与证据之外的新字」敏感（残词判定）⇒ AI 每换一个说法
    //   （实际/完整/呈现…）就可能被判「候选外业务实体」而 ai_failed。
    //   ⇒ 明确要求「优先复用现有措辞」，让 AI 的改写**落在候选词汇内**。
    //   ⚠ 只改 prompt，**不改 baseSystem** —— 批次 F 的硬约束要求无知识库指令时
    //   system 与基线逐字一致（knowledgeInstructions.e2e.test.ts 有精确断言）。
    // ⭐ R67：真机 13 次「未通过形态校验」全部是 AI 写句末句号 / 机械前缀。
    //   形态关是 T6-01 冻结契约，**不能**静默改写 AI 产出（R49 已撤回该做法）；
    //   正解是在 prompt 里把形态要求讲清楚，让 AI 自己遵守 ⇒ 润色真正生效、不再回退。
    //   ⚠ 只改 prompt，**不改 baseSystem**（批次 F 硬约束）。
    // ⭐ R67 第三轮：真机仍有「AI 引用证据外按钮名 / 改写列数数字 / 写超长预期」被拒。
    //   这些按 PRD §511 属真越界、必须拦；正解不是放宽安全门，而是把边界讲清楚。
    '改写要求：优先复用上述现有操作步骤与预期结果中的原有措辞；确需换词时，只能使用允许证据中出现的名称；' +
    '不得新增候选与允许证据之外的字词、数字、按钮名或列名，不得出现允许通用叙述词清单之外的汉字，不得使用禁止空泛表达清单中的短语，不得改变列数；' +
    // ⭐ R84：与「证据边界」呼应的可执行约束。
    '不得写入表格数据行里的真实记录值，不得写入编码损坏字符或替换字符；' +
    '方括号内只能写干净的实体名（不得带星号、冒号、格式串或输入提示），不得添加候选原文中没有的修饰性词语；' +
    // ⭐ R79：用户真机裁决「字段不应该用【】包含」+ 金标准 expected 实解析（单步最多 4 个方括号实体）。
    //   预期结果里的表格列名/字段名用顿号裸列（与确定性文案一致），方括号只留给页面名/弹窗名/按钮名；
    //   operation 的四要素方括号按 PRD FR-09 第 3 条保持不变。
    '预期结果里的表格列名与字段名必须用顿号裸列，不得逐个写进方括号，方括号只用于页面名、弹窗名与按钮名；' +
    // ⭐ R76：三条边界（通用词只作裸叙述 / 方括号实体只来自白名单 / 不扩写动作与场景）。
    '允许通用叙述词只能用于裸叙述，不得写入方括号；方括号内实体必须逐字来自现有操作步骤、现有预期结果或允许证据；' +
    '不得扩写现有操作步骤与预期结果中没有的场景分支、动作或控件，不得改变动作的数量与顺序；' +
    '句末不要写句号，保持单行，不要写序号前缀或 Step 字样，预期结果不超过 200 字。\n' +
    // ⭐ R76：**一次越界纠错重问**。第一次被 anchor 关拒绝时，把越界锚点明列为禁用，
    //   要求 AI 严格复用候选原文措辞与动作序列。这是让 AI 自己纠错（不是静默降级、
    //   不是放宽允许集、不是绕过安全门）：第二次输出仍要过完整三关，仍越界则按 PRD ai_failed。
    (repair
      ? `⚠ 上一次输出被安全门拒绝。越界方括号实体：${repair.anchors.join('、')}` +
        (repair.terms.length ? `；越界叙述字：${repair.terms.join('、')}` : '') + '。' +
        '请严格复用现有操作步骤与预期结果的原有措辞和动作序列，删除所有不在允许写入方括号的实体清单中的方括号引用，' +
        '不要新增任何场景分支、动作或控件，也不要使用越界叙述字。\n'
      : '') +
    (knowledge ? `知识库指令：\n${knowledge}\n` : '') +
    '严格只返回 JSON：{"operation":"...","expected":"..."}。';
  const prompt = buildPrompt(null);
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
  // ⛔ R49 撤回：曾在解析后做「确定性格式归一化」。回归证明它会**静默改写 T6-01
  //   冻结契约**（句末句号 / 多行的 AI 产出本应判 format 拒绝并回退确定性文案），
  //   且对「一直生成中」的根因毫无贡献（format 拒绝并不让功能点失败，真正拖长整批的是
  //   每个功能点都串行白跑一次 LLM）⇒ 按「宁可留噪声、先撤掉修过头判据」撤回。
  //   根部修复保留在 aiGenerator.ts 的任务级失败预算 / 熔断。
  const parsed = text ? parseAiJson(text) : null;
  let refined = parsed;
  let didShapeRepair = false;
  if (!refined) {
    appendAiLog('ai_response_text.log', `--- JSON PARSE FAILED ---\n`);
    // ⚠ 2026-11-09：写 stdout（后端日志可见）——此前只有文件日志，且写在**进程工作目录**下，
    //   排查时容易看错文件 ⇒ 误判成「AI 没被调用」。
    console.warn(`[ai-case] AI 响应解析失败，原文前 200 字：${text.slice(0, 200)}`);
    // ⭐ R84（真机 batch_9710381a… 唯一 ai_failed 根因）：AI 偶发把操作步骤字段名写成
    //   `step`（`{"step":...,"expected":...}`）⇒ strict schema 解析失败 ⇒ 整功能点 ai_failed，
    //   页面出现「1 个功能点未生成用例 / 阻塞问题 / 原因摘要」。
    //   ⇒ 一次**格式纠错重问**：真实第二次 AI 调用，第二次输出仍要过完整三关
    //     （内容完整性 → 锚点 → 残词 → 形态），成功就是真实 AI 成功，不是伪装；
    //     第二次仍失败 ⇒ 沿用原口径 `transport/parse` 可见失败，
    //     ⛔ 不静默降级成无 AI 模板、不把失败伪装成 AI 成功（PRD §16 第 7 条）。
    //   ⚠ 只对「能解析成 JSON 对象」的形状漂移重问：纯文本 / 服务异常不重问，
    //     避免给账户 / 限流类故障白跑一次 LLM，也不改变冻结的 LLM 调用次数契约。
    if (text && isJsonObjectShape(text)) {
      didShapeRepair = true;
      const repairPrompt = buildPrompt(null)
        + '⚠ 上一次输出的 JSON 结构不合法：必须严格只返回两个字段 {"operation":"...","expected":"..."}；'
        + '操作步骤字段的键名只能是 operation，不得写成任何其它名称，不要输出多余字段。\n';
      appendAiLog('ai_rejected_terms.log', JSON.stringify({
        reason: 'shape_repair', firstText: text.slice(0, 300),
      }) + '\n');
      try {
        const repairRes = await aiClient.complete({ prompt: repairPrompt, system, temperature: 0.3 });
        const repairText = (repairRes?.text ?? '').trim();
        appendAiLog('ai_response_text.log', `--- AI SHAPE REPAIR TEXT ---\n${repairText}\n\n`);
        const repaired = repairText ? parseAiJson(repairText) : null;
        if (repaired) {
          refined = repaired;
          console.warn('[ai-case] AI 输出结构纠错重问通过（第二次输出仍须过完整三关）');
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.warn(`[ai-case] AI 输出结构纠错重问调用失败：${message}`);
      }
    }
    if (!refined) {
      return {
        status: 'rejected',
        category: 'transport',
        cause: 'parse',
        detail: 'AI 响应不是合法的 {"operation","expected"} JSON',
      };
    }
  }
  // ⭐ R84：**内容完整性闸前置于语义两关**。命中只归 `format`（回退该条确定性文案），
  //   绝不因 AI 输出里的越界汉字让整功能点变成 `ai_failed`。
  const integrityGate = (value: { operation: string; expected: string }): AiRefinementOutcome | null => {
    const issues = checkAiContentIntegrity(value, `${candidate.operation}\n${candidate.expected}`);
    if (issues.length === 0) return null;
    // ⚠ 只记规则与字段，不把被拦下的真实记录值 / 乱码写进日志或页面诊断。
    appendAiLog('ai_rejected_format.log', JSON.stringify({
      reason: 'content_integrity',
      rules: issues.map((i) => ({ field: i.field, rule: i.rule })),
    }) + '\n');
    console.warn(`[ai-case] AI 产出含编码损坏文本或数据行记录值，回退确定性文案：${issues.map((i) => i.rule).join('、')}`);
    return {
      status: 'rejected',
      category: 'format',
      detail: issues.map((i) => `${i.field}：${i.message}`).join('；'),
    };
  };
  const firstIntegrity = integrityGate(refined);
  if (firstIntegrity) return firstIntegrity;
  let rejection = checkAiRefinementSafety(refined, ctx, candidate, trustedEvidence);
  // ⭐ R76 / R77：**一次越界纠错重问**（不放宽安全门、不静默降级、不改 PRD 失败定义）。
  //   · R76：anchor 越界（AI 自行扩写【取消】分支）；
  //   · R77：residual 越界且越界项**全为单字、数量 ≤2**（AI 换用通用描述字，如「称」）。
  //     多字真越界（手机号 / 月球基地）不重问 ⇒ 保护「连续 3 次失败熔断」冻结契约。
  //   · 把越界项明列为禁用，要求 AI 严格复用候选原文措辞与动作序列，让它自己纠错；
  //     第二次输出仍要过完整三关，仍越界 ⇒ 沿用原口径整功能点 ai_failed（PRD 行 511）。
  //   · 重问调用失败 ⇒ 保留第一次的拒绝结果（失败仍可见，绝不伪造成 AI 成功）。
  const firstRejection = rejection;
  // ⚠ R84：已经做过一次「结构纠错重问」的候选不再叠加第二次重问，
  //   保证每个候选最多 2 次 LLM 调用（不破坏 AI_CIRCUIT_THRESHOLD 冻结契约）。
  const shouldRepair = !didShapeRepair && (firstRejection?.reason === 'anchor'
    || (firstRejection?.reason === 'residual'
      && firstRejection.rejectedTerms.length > 0
      && firstRejection.rejectedTerms.length <= AI_RESIDUAL_REPAIR_MAX_SINGLE_TERMS
      && firstRejection.rejectedTerms.every(isSingleCharTerm)));
  if (shouldRepair && firstRejection) {
    const rejectedOnFirstPass = {
      anchors: firstRejection.rejectedAnchors,
      terms: firstRejection.rejectedTerms,
    };
    const repairPrompt = buildPrompt(rejectedOnFirstPass);
    appendAiLog('ai_rejected_terms.log', JSON.stringify({
      reason: 'safety_repair',
      rejectedAnchors: rejectedOnFirstPass.anchors,
      rejectedTerms: rejectedOnFirstPass.terms,
      promptTail: repairPrompt.slice(-320),
    }, null, 2) + '\n');
    try {
      const repairRes = await aiClient.complete({ prompt: repairPrompt, system, temperature: 0.3 });
      const repairText = (repairRes?.text ?? '').trim();
      appendAiLog('ai_response_text.log', `--- AI REPAIR TEXT ---\n${repairText}\n\n`);
      const repaired = repairText ? parseAiJson(repairText) : null;
      if (repaired) {
        // ⭐ R84：纠错重问的产出同样必须过内容完整性闸，避免「越修越脏」。
        const repairIntegrity = integrityGate(repaired);
        if (repairIntegrity) return repairIntegrity;
        refined = repaired;
        rejection = checkAiRefinementSafety(repaired, ctx, candidate, trustedEvidence);
        if (!rejection) {
          console.warn(
            `[ai-case] AI 越界纠错重问通过：原越界项=${JSON.stringify({
              anchors: rejectedOnFirstPass.anchors.slice(0, 12),
              terms: rejectedOnFirstPass.terms.slice(0, 12),
            })}`,
          );
        }
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.warn(`[ai-case] AI 越界纠错重问调用失败：${message}`);
    }
  }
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
  // ⭐ R84：把确定性候选原文一并交给形态关，用于区分「候选自带的数字」与
  //   「AI 搬运的数据行记录值」，避免误杀真实的列数 / 枚举值。
  const violations = checkAiRefinementFormat(
    outcome.text,
    `${candidate.operation}\n${candidate.expected}`,
  );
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

