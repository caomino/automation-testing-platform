/**
 * @file evidenceGate.ts
 * @description 功能点证据门（spec §6.2）：对每个功能点独立判定其专属证据是否可复用，
 *              形成 missingFeatureIds。禁止用"全局 exploredElements 非空"代替逐功能点判断。
 */
import type { FeatureEvidence, FeatureProfile } from '@test-platform/contracts';

export interface EvidenceGateResult {
  /** 是否拥有可用于本功能点的专属证据 */
  hasEvidence: boolean;
  /** 证据是否通过一致性校验（不通过则降级为 needs_review，不阻断生成） */
  consistent: boolean;
  /**
   * ⭐ 2026-11-15：**证据身份**是否与当前功能点/系统/版本/入口对得上。
   *
   * 与 `consistent` 的区别（真实库交叉核对，OA batch_d77b6b56 / 85 点）：
   *   `consistent` 会把「缺 create/update 动作状态」这类**质量瑕疵**也算进去，
   *   但那 25 条证据上一批**全部是 generated**（成功产出用例）。
   *   若按 `consistent=false` 在 case 起点**删除**证据 ⇒ 会话一旦失效它们从
   *   generated 掉成 evidence_missing ⇒ 反而制造报错（第五次「修过头」）。
   *
   * 语义边界：
   *   · identityConsistent=false ⇒ 证据可能属于**别的页面/系统/版本**（串味风险）⇒ 必须丢弃重采；
   *   · consistent=false 但 identityConsistent=true ⇒ 证据身份正确、只是质量有瑕疵
   *     ⇒ **绝不能删**，交给二次探索增量补采；补采失败也仍有旧证据兜底产出用例。
   *
   * 判据只用结构事实（ID / 系统 / 版本 / 入口同源 / 动作入口对应），
   * 零系统名、零中文控件清单（HARD RULE #0）。
   */
  identityConsistent: boolean;
  /**
   * ⭐ 2026-11-17：身份冲突中「版本不一致」需要单独的 **revision_conflict** 状态。
   *   消费侧原先靠 `reasons.some(r => r.includes('版本'))` 这种中文文案子串判定，
   *   与 HARD RULE #0 冲突且脆弱。改为结构化布尔，判定与原因文案彻底解耦。
   */
  revisionConflict: boolean;
  reasons: string[];
}

export interface EvidenceGateOptions {
  systemId?: string;
  featureRevision?: string;
}

/**
 * 同站判定（通用判据）：origin 一致即视为同一入口。
 * path/search/hash 均不可作入口一致性依据：AdminLTE 多 tab iframe 形态的主文档 URL
 * 恒为 /index（功能页真实地址在 iframe src），SPA hash 路由带 hash —— path 级比较
 * 会对「点击进入了正确功能页」的证据误判入口不一致（真实事故 17/29）。跨站（外链
 * 官网/帮助页的证据）仍被 origin 级拦截。
 */
function sameDocumentUrl(a: string, b: string): boolean {
  try {
    return new URL(a).origin === new URL(b).origin;
  } catch {
    return a === b;
  }
}

/**
 * 判定字段名是否疑似 DOM name/id token 泄漏（如 theSelect、btSelectAll、userName）。
 * 纯英文/数字标识符、无中文字符、长度适中 → 视为不可读 token，是采集阶段未过滤干净的脏数据标志。
 * 与 featureEvidenceExplorer.isLeakedToken 同源（stage-case 不依赖 orchestrator，故就近内联一份）。
 *
 * ⚠ 2026-11-13：补 **带分隔符的 ASCII 标识符** 形态（kebab-case / snake_case）。
 *   真机事故：OA 采集器的 label 优先级链最后兜底是 DOM `name` 属性
 *   ⇒ 产出 cost-form / worked-form / empInfo-form 等字段名，
 *   实测 **43/79 行**用例含此类英文 token（用户原话「测试用例中出现不明英文」）。
 *   采集侧（orchestrator）已按「页面上可见才算可读标签」把这类字段丢弃；
 *   本侧同源补判 ⇒ 旧证据（重新采集前落库的）会被判为不可信 ⇒ 触发重新采集，闭环。
 *
 * ⚠ 为什么此处可以无条件拦 kebab-case：
 *   本判据的**后果**是「该证据不可信 ⇒ 需重新采集」，**不是**直接改写用例文案；
 *   重新采集后（采集侧已修）这类字段根本不会入库 ⇒ 不存在误杀风险。
 *   （采集侧才是「丢弃字段」的地方，那里必须用可见性判据以免误杀英文可读标签。）
 */
function isLeakedTokenName(name: string | undefined): boolean {
  if (!name) return false;
  const text = String(name).trim();
  if (!text || text.length > 40) return false;
  if (/[\u4e00-\u9fff]/.test(text)) return false; // 含中文 ⇒ 可读标签
  // 形态①：纯英文/数字标识符（theSelect / btSelectItem / userName）
  if (/^[A-Za-z][A-Za-z0-9_]*$/.test(text)) return true;
  // 形态②：合成序号 token（fi3 / user2 / col1 / fi-3）
  if (/^[A-Za-z]{1,8}[-_]?\d{1,6}$/.test(text)) return true;
  // 形态③（2026-11-13）：带分隔符的机器标识符（cost-form / worked-form / emp-info）
  return /^[A-Za-z][A-Za-z0-9]*(?:[-_][A-Za-z0-9]+)+$/.test(text);
}

export function gateFeatureEvidence(
  featureId: string,
  profile: FeatureProfile | undefined,
  evidence: FeatureEvidence | undefined,
  pagePath?: string,
  options?: EvidenceGateOptions,
): EvidenceGateResult {
  const reasons: string[] = [];
  /** 身份类原因单独收集：只有这些才允许在消费层丢弃证据。见 EvidenceGateResult.identityConsistent。 */
  const identityReasons: string[] = [];
  let revisionConflict = false;
  const addIdentityReason = (reason: string): void => {
    identityReasons.push(reason);
    reasons.push(reason);
  };

  if (!evidence) {
    return {
      hasEvidence: false,
      consistent: false,
      identityConsistent: false,
      revisionConflict: false,
      reasons: ['无当前功能点专属证据'],
    };
  }
  if (evidence.featureId && evidence.featureId !== featureId) {
    addIdentityReason('证据 featureId 与当前功能点不一致');
  }
  if (options?.systemId && evidence.systemId !== options.systemId) {
    addIdentityReason(evidence.systemId ? '证据系统与当前系统不一致' : '证据缺少当前系统身份');
  }
  if (options?.featureRevision && evidence.featureRevision !== options.featureRevision) {
    revisionConflict = true;
    addIdentityReason(evidence.featureRevision ? '证据功能点版本与当前版本不一致' : '证据缺少当前功能点版本身份');
  }
  // 入口定位符只有「页内动作入口」才对得上 actionEntries。'menu:' 前缀是**页面进入路径**
  // （二次探索按菜单文本逐级点击所用），不可能出现在按钮 actionEntries 里 ——
  // 把它当动作入口比对会让每个功能点恒被判「证据缺少功能点动作入口」（真实事故：全量阻断）。
  const expectedEntry = [profile?.clickSelector, profile?.sourceSelector]
    .find((selector): selector is string => !!selector && !selector.startsWith('menu:'));
  // 仅当功能点档案已明确动作类型（非未知 other）时，才对证据动作类型做一致性校验；
  // 档案为 other（探索未识别）而证据经页面反推得到具体类型属正向纠偏，不应判为不一致。
  if (profile && evidence.actionKind && evidence.actionKind !== profile.actionKind && profile.actionKind !== 'other') {
    reasons.push('证据动作类型与功能点档案不一致');
  }
  const requiredActionState = profile && (['create', 'update', 'detail'] as string[]).includes(profile.actionKind)
    ? profile.actionKind as FeatureEvidence['states'][number]
    : undefined;
  if (requiredActionState && !evidence.states.includes(requiredActionState)) {
    reasons.push(`证据缺少${requiredActionState}动作状态`);
  }
  if (pagePath && evidence.pageUrl && pagePath.startsWith('http') && evidence.pageUrl.startsWith('http')) {
    if (!sameDocumentUrl(pagePath, evidence.pageUrl)) addIdentityReason('证据页面路径与功能点入口不一致');
  }
  if ((options?.systemId || options?.featureRevision) && !evidence.pageEntry) {
    addIdentityReason('证据缺少功能点页面入口身份');
  }
  if (pagePath && evidence.pageEntry && /^https?:\/\//i.test(pagePath) && /^https?:\/\//i.test(evidence.pageEntry)) {
    if (!sameDocumentUrl(pagePath, evidence.pageEntry)) addIdentityReason('证据页面入口与功能点入口不一致');
  }
  if (expectedEntry && !identityReasons.some((reason) => reason.includes('页面路径'))) {
    const matchingEntry = evidence.actionEntries.some((entry) =>
      entry.selector === expectedEntry || entry.ref === expectedEntry,
    );
    if (!matchingEntry) {
      addIdentityReason(evidence.actionEntries.length > 0
        ? '证据动作入口与功能点档案不一致'
        : '证据缺少功能点动作入口');
    }
  }
  const hasContent =
    (evidence.fields?.length ?? 0) > 0
    || (evidence.actionEntries?.length ?? 0) > 0
    || (evidence.tables?.length ?? 0) > 0
    || !!evidence.structuredDesign;
  if (!hasContent) {
    reasons.push('证据缺少可生成场景的字段/入口/表格/设计信息');
  }
  // 字段名疑似 DOM token 泄漏（theSelect/btSelectAll/userName 等）：说明该证据来自未净化的采集，
  // 不应作为可信证据复用，强制判为不一致 → 触发重新采集，终结"改了代码却毫无变化"的脏证据无限复用。
  const leakedFields = (evidence.fields ?? []).filter((field) => isLeakedTokenName(field.name ?? field.ref));
  if (leakedFields.length > 0) {
    reasons.push(`证据字段名疑似 DOM token 泄漏（${leakedFields.slice(0, 3).map((field) => field.name ?? field.ref).join('/')} 等 ${leakedFields.length} 个），需重新采集`);
  }

  return {
    hasEvidence: true,
    consistent: reasons.length === 0,
    identityConsistent: identityReasons.length === 0,
    revisionConflict,
    reasons,
  };
}
