/**
 * @file trustedAiEvidence.ts
 * @description AI 润色链路的「可信证据实体」单一真源（R84）。
 *
 * ## 背景（2026-11-24 用户真机截图取证）
 * 最新批次 `batch_ade328fd-…` 的导出件里出现两类内容语义硬伤：
 *   ① **真实业务数据被写进用例**：`进入【列表】对应视图，列表表头展示序号、名称…6 列，
 *      数据行展示 1、付俊涛、汉阴县智融大数据集团有限公司、13709158328 及编辑、删除`；
 *   ② **用例存在乱码**：`在【\ufffd\ufffd\ufffd办任务】页面…`。
 * 真库 `featureEvidence.tables` 里确实存在「一条真实数据行被兜底当成表头列」的结构：
 *   `OA_LXR_X_01.tables[1].columns = ['1','付俊涛','…有限公司','13709158328','-','编辑 删除']`。
 * 而 AI prompt 的「表格列=」、锚点允许集、残词允许集**都直接 flatMap 所有 table.columns**，
 * 于是数据行值被当成可信实体喂给 AI，AI 引用后安全门反而放行。
 * 确定性生成侧（`actionScenarioEngine.trustedColumnNames`）早已有「整表丢弃」防线，
 * 离线同口径验证确定性候选不含业务数据 / 不含替换字符 ⇒ 问题集中在 AI 侧**不同源**。
 *
 * ## 修法（HARD RULE #0：零系统指纹）
 * 只认**文本形态**：
 *   · 编码损坏字符（Unicode 替换字符 / 控制字符 / 私用区 / 非字符 / 孤立代理）；
 *   · 记录值形态（纯数字 / 日期时间戳 / 时长 / 金额等具值文本）；
 *   · 表头 label 的装饰符（`*…：`）——用于把「脏 label」和「数据值」区分开，
 *     避免误丢真实表头表（否则会把 `AI 引用脏表格列名核心名` 的冻结回归打挂）。
 * ⛔ 不含任何系统名 / 页面名 / 字段名 / 公司名 / 人名 / 中文 UI 文案清单。
 * ⛔ 不删证据、不改覆盖键、不改证据代际；只产出一份「给 AI 看与给安全门判定用」的干净视图，
 *    判定侧与 prompt 侧**共用同一份**，从根上杜绝两侧口径漂移。
 */
import type { FeatureEvidence } from '@test-platform/contracts';
import { isRecordLikeColumnLabel, normalizeDisplayWhitespace } from './companyStyle';

/**
 * **编码损坏字符**（跨语言通用，Unicode 标准自带，零系统信息）。
 *
 * · U+FFFD REPLACEMENT CHARACTER：解码失败最典型的产物（真机乱码即此字符）；
 * · C0/C1 控制字符（排除 \t \n \r —— DOM 文本里的排版空白由归一处理，不是乱码）；
 * · 孤立代理项、私用区（BMP + Plane 15/16）、非字符；
 * 这些字符**不可能**是给人读的字段名 / 列名 / 按钮名的一部分。
 */
const CORRUPTED_TEXT_RE = /[\uFFFD\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\uD800-\uDFFF\uE000-\uF8FF\uFDD0-\uFDEF\uFFFE\uFFFF]|[\u{F0000}-\u{FFFFD}]|[\u{100000}-\u{10FFFD}]/u;

/** 文本是否含编码损坏字符（用于证据过滤 + AI 产出形态关，同一把尺子）。 */
export function hasCorruptedText(raw: string | undefined): boolean {
  if (!raw) return false;
  return CORRUPTED_TEXT_RE.test(String(raw));
}

/** 去掉编码损坏字符（用于 prompt 里的上下文文本；不改写候选与证据本身）。 */
export function scrubCorruptedText(raw: string | undefined): string {
  if (!raw) return '';
  return String(raw).replace(new RegExp(CORRUPTED_TEXT_RE.source, 'gu'), '').trim();
}

/**
 * **表头 label 装饰符**（首尾）。页面 label 常带 `*…：` / 必填星号，
 * 这类文本**即使很长也不是数据值**；用它把「脏 label」与「真实记录值」分开，
 * 否则复用 `isRecordLikeColumnLabel` 的「长度 >24 即丢弃」会把真表头整表误杀。
 */
const HEADER_DECORATION_RE = /^[*＊※•·:：,，、。.．\-—_\s]|[*＊※•·:：,，、。.．\-—_\s]$/u;

/** 一个列名是否「看起来就是数据行里的具体值」。零系统名 / 零中文词表。 */
export function looksLikeRecordValue(raw: string): boolean {
  const text = normalizeDisplayWhitespace(String(raw ?? ''));
  if (!text) return false;
  if (HEADER_DECORATION_RE.test(text)) return false;
  if (hasCorruptedText(text)) return false;
  if (!isRecordLikeColumnLabel(text)) return false;
  // `isRecordLikeColumnLabel` 的「长度 > 24」是**兜底**而非证据：长 label / 脏 DOM 文本
  // 也常超 24 字。只有同时具备明确「值形态」时才据此判为记录值。
  const hasValueShape = /^[\d\s\-./:%]+$/u.test(text)
    || /\d{4}[-/]\d{1,2}[-/]\d{1,2}/u.test(text)
    || /\d{1,2}:\d{2}(?::\d{2})?/u.test(text)
    || (text.match(/\d+/gu) ?? []).length >= 3;
  if (text.length > 24 && !hasValueShape) return false;
  return true;
}

/**
 * 这张表是否是**可信表头表**：
 * 只要有一列是「数据行具体值」⇒ 整张表是「数据行冒充表头」⇒ 全部列都不可信。
 *
 * ⚠ 与确定性生成侧 `trustedColumnNames` 的「整表丢弃」同思路，但判据更窄：
 *    只对**具值形态**列触发，脏 label 表（带装饰符、脚本片段）不误丢。
 * ⚠ 不含编码损坏字符的列由 `cleanName` 逐列剔除；整表全脏时自然不提供任何列名。
 */
export function isTrustedHeaderTable(columns: readonly unknown[]): boolean {
  const cols = (columns ?? []).map((c) => normalizeDisplayWhitespace(String(c ?? '')));
  if (cols.length === 0) return true;
  return !cols.some(looksLikeRecordValue);
}

function cleanName(raw: unknown): string {
  const text = String(raw ?? '');
  return hasCorruptedText(text) ? '' : text;
}

function cleanList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw.map((item) => cleanName(item)).filter(Boolean);
}

/**
 * 产出 AI 链路专用的**干净证据视图**。
 *
 * ⚠ 只做「读取时净化」：不写库、不改原证据对象、不删覆盖键 / 状态 / 缺口记录，
 *    因此不会让 `generated` 掉成 `evidence_missing`（见项目铁律）。
 * ⚠ 返回的仍是 `FeatureEvidence` 形态 ⇒ `collectAnchorTerms` /
 *    `collectAllowedNarrativeChars` / prompt 三处传同一份即可，无需各写一套过滤。
 */
export function sanitizeAiEvidence(evidence: FeatureEvidence | undefined): FeatureEvidence | undefined {
  if (!evidence) return evidence;
  const out: Record<string, unknown> = { ...evidence };

  out.fields = (evidence.fields ?? []).map((field) => {
    const next: Record<string, unknown> = { ...field };
    next.name = cleanName(field.name);
    if (Array.isArray((field as { options?: unknown[] }).options)) {
      next.options = cleanList((field as { options?: unknown[] }).options);
    }
    return next;
  });

  out.actionEntries = (evidence.actionEntries ?? []).map((entry) => ({
    ...entry,
    text: cleanName(entry.text),
    selector: cleanName(entry.selector),
    ref: cleanName(entry.ref),
  }));

  out.tables = (evidence.tables ?? [])
    .filter((table) => isTrustedHeaderTable(table.columns ?? []))
    .map((table) => {
      const next: Record<string, unknown> = {
        ...table,
        ref: cleanName(table.ref),
        selector: cleanName(table.selector),
        columns: cleanList(table.columns),
      };
      if (Array.isArray((table as { sortableColumns?: unknown[] }).sortableColumns)) {
        next.sortableColumns = cleanList((table as { sortableColumns?: unknown[] }).sortableColumns);
      }
      if (Array.isArray((table as { filterFields?: unknown[] }).filterFields)) {
        next.filterFields = cleanList((table as { filterFields?: unknown[] }).filterFields);
      }
      return next;
    });

  out.containers = (evidence.containers ?? []).map((container) => ({
    ...container,
    label: cleanName(container.label),
    kind: cleanName(container.kind),
  }));
  out.states = cleanList(evidence.states);

  return out as unknown as FeatureEvidence;
}
