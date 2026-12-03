/**
 * @file caseFieldMapping.ts
 * @description 功能点行（九列）↔ 用例字段 的映射层（P1 绑定内核）
 *  集中维护"测试点标识 / 测试内容 / 子系统头"的取列逻辑，避免散落各处导致维度错位。
 */
import { DEFAULT_FEATURE_COLUMNS, type FeatureRow } from '@test-platform/contracts';
import { baseOfTestPointId } from './featureScope';

const FC = DEFAULT_FEATURE_COLUMNS;

/** 从功能点行取"测试点标识"（用例编号绑定键，4 段 base_NN） */
export const featureIdFromFeatureRow = (r: FeatureRow): string => r[FC.testPointId] ?? '';

/** 从功能点行取"测试内容"（= 测试点；缺失时回退功能点名） */
export const caseContentFromFeatureRow = (r: FeatureRow): string => r[FC.testPoint] || r[FC.featureName] || '';

/**
 * 从功能点行抽取**用例块 meta 头**（不是行级字段）。
 *
 * ⭐ 2026-11-14 按主规格 §5.3 / §6 修正取列（此前把 meta 头取成了行级值）：
 *   - `testPointId` ← 功能点表列 9 去掉 `_NN` 后的 **3 段 base**（如 `QYYX_PZ_JCX`）；
 *   - `testPoint`   ← 功能点表列 7「功能点」= **页面名**（如"检查室"），不是列 8 的按钮名。
 * 按钮名（列 8）属于用例表「测试内容」列，由 `caseContentFromFeatureRow` 负责，两者不可混用。
 */
export const mapFeatureRowToCaseHeader = (r: FeatureRow) => ({
  systemName: r[FC.systemName],
  mainModule: r[FC.mainModule],
  subModule: r[FC.subModule],
  featureName: r[FC.featureName],
  testPoint: r[FC.featureName] || r[FC.testPoint] || '',
  testPointId: baseOfTestPointId(r[FC.testPointId] ?? ''),
});
