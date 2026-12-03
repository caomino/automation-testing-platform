/**
 * @file sessionFailureEvidence.ts
 * @description 会话失效（二次探索落在登录页）时，判定已有证据是否必须原样保留。
 *
 * ⛔ 2026-11-23 R62 真机事故（batch_deb5a416，4 个 evidence_missing）：
 *   旧实现在会话失效分支对 `missingFeatureIds` **无条件写入一份全空证据**，
 *   直接覆盖了真库里本来带真实表头 / 数据行 / 动作入口的旧证据
 *   ⇒ 生成内核由「有内容」变成 `hasContent=false`、动作入口数组变空
 *   ⇒ 触发「证据缺少功能点动作入口」身份判据 ⇒ 功能点从可生成掉成 evidence_missing。
 *   这是 2026-11-15「删证据反而制造报错」事故的第六次同型变体（这次是覆盖，不是删除）。
 *
 * ✅ 正解：会话失效是**采集没进行**，不是「证据被证伪」。
 *   · 已有任何实质证据（字段 / 表格 / 动作入口 / 状态 / 覆盖键）⇒ 一律原样保留；
 *   · 只有「上一轮会话失效写下的空壳标注」才允许重写（它没有信息，覆盖零损失）。
 *
 * 判据只看**数据结构**，零系统名 / 零中文文案清单 / 零阈值（HARD RULE #0）。
 */
import type { FeatureEvidence } from '@test-platform/contracts';

/** 是否为「无实质内容、仅用于提示的采集失败标注」。 */
export function isHollowFailureMarker(evidence: FeatureEvidence | undefined): boolean {
  if (!evidence) return true;
  if (evidence.needsReview !== true) return false;
  return (evidence.states?.length ?? 0) === 0
    && (evidence.fields?.length ?? 0) === 0
    && (evidence.tables?.length ?? 0) === 0
    && (evidence.actionEntries?.length ?? 0) === 0
    && (evidence.coverageKeys?.length ?? 0) === 0
    && !evidence.structuredDesign;
}

/** 会话失效时是否必须保留已有证据（返回 true ⇒ 绝不覆盖）。 */
export function shouldRetainOnSessionFailure(evidence: FeatureEvidence | undefined): boolean {
  return !isHollowFailureMarker(evidence);
}
