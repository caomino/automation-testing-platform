/**
 * @file featureScope.ts
 * @description 功能点表「页面身份」的取值链（用户 2026-10-26 拍板口径）。
 *
 * 规则：**测试点取功能点表格中的功能点字段；如果为空则取上一级子模块；以此类推。**
 * 即页面身份沿「功能点 → 子模块 → 主模块 → 系统名称」逐级向上回退，取第一个非空值。
 *
 * 业务背景：
 *   - 公司金标准《区域影像测试用例.xls》的九列功能点表中，「功能点」列基本置空
 *     （全表仅 1 格非空），页面身份由「子模块」（页面名，纵向合并）承担；
 *   - 用例表以**页面为块**：一块 = 一个页面 = 该页面下各测试点（添加/修改/删除…）各一条用例；
 *   - 因此「块名 / meta 头测试点」必须取到**页面级身份**，不能是按钮原文，也不能是空串。
 *
 * 边界：纯取值，不做任何分类或猜测；全部为空时返回空串（由调用方决定如何标注）。
 */
import { DEFAULT_FEATURE_COLUMNS, type FeatureRow } from '@test-platform/contracts';

const FC = DEFAULT_FEATURE_COLUMNS;

/** 页面身份回退链的各层级（由近及远） */
export interface FeatureScopeChain {
  /** 功能点列（列 6） */
  feature: string;
  /** 子模块列（列 5） */
  subModule: string;
  /** 主模块列（列 4） */
  mainModule: string;
  /** 系统名称列（列 3） */
  systemName: string;
}

/** 从九列功能点行解析出页面身份链（各列原始值，未回退） */
export function readFeatureScopeChain(row: FeatureRow): FeatureScopeChain {
  return {
    feature: (row[FC.featureName] ?? '').trim(),
    subModule: (row[FC.subModule] ?? '').trim(),
    mainModule: (row[FC.mainModule] ?? '').trim(),
    systemName: (row[FC.systemName] ?? '').trim(),
  };
}

/**
 * 逐级回退求页面身份：功能点 → 子模块 → 主模块 → 系统名称。
 * 全部为空时返回空串（调用方按 needs_review / DEFAULT 兜底处理，不伪造）。
 */
export function resolveFeatureScope(chain: FeatureScopeChain): string {
  // 逐级回退：功能点 → 子模块 → 主模块 → 系统名称。
  // 纯空白视为空值（表格里常见的占位空格），避免把「   」当成有效页面身份。
  const pick = (value: string): string => {
    const trimmed = (value ?? '').trim();
    return trimmed.length > 0 ? trimmed : '';
  };
  return pick(chain.feature) || pick(chain.subModule) || pick(chain.mainModule) || pick(chain.systemName) || '';
}

/** 便捷函数：直接从功能点行求页面身份 */
export function resolveFeatureScopeOfRow(row: FeatureRow): string {
  return resolveFeatureScope(readFeatureScopeChain(row));
}

/**
 * 求页面身份的「3 段 base」（用例编号前缀 / meta 头测试点标识）。
 *
 * 金标准：meta 头「测试点标识」= 3 段 base（如 `QYYX_PZ_JCX`），**不含** `_NN`；
 * 用例编号 = `{base}_{NN}`。本页从功能点标识列（base_NN）反解 base ——
 * 去掉末尾的 `_NN`（含碰撞去重后缀 `_C01`）即得 base。
 */
export function baseOfTestPointId(testPointId: string): string {
  // 形如 `{base}_NN` 或 `{base}_NN_C01`（跨分组 base 碰撞时的去重后缀）→ 取 base。
  const m = /^(.*)_(?:\d{2})(?:_C\d{2})?$/.exec(testPointId ?? '');
  return m ? m[1] : (testPointId ?? '');
}
