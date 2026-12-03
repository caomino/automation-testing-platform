/**
 * @file caseStats.ts
 * @description 当前系统当前代用例产物的统计口径（工作台「用例数（本系统）」唯一真源）。
 *
 * ⛔ 不得从 `execModules` 反推用例数：那是「执行阶段」的模块态，
 *    未执行过的系统恒为 0 ⇒ 工作台显示 0 而屏④ 有 19 组（2026-11-14 真机事故）。
 */
import type { CaseGroupView } from '../context';

export interface CurrentCaseStats {
  /** 用例组数（= 用例编号数） */
  groups: number;
  /** 步骤总数 */
  steps: number;
}

export function currentCaseStats(groups: CaseGroupView[]): CurrentCaseStats {
  const list = Array.isArray(groups) ? groups : [];
  return {
    groups: list.length,
    steps: list.reduce((sum, g) => sum + (Array.isArray(g?.steps) ? g.steps.length : 0), 0),
  };
}
