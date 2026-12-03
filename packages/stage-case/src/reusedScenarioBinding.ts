import type { CaseRow } from '@test-platform/contracts';

/**
 * 同页跨功能点复用同一覆盖场景时，把该步文案绑定到**当前功能点自身的测试点名**。
 *
 * ## 背景（2026-11-16 OA 真机重复问题根因 B 的保守修）
 * 二次探索按页面采证，同一页面的多个功能点会拿到**同一套 coverageKeys**，
 * 于是「列表 / 更多 / 申请」等不同测试点被渲染成逐字相同的 Step。
 * 真机实测：跨用例组重复 42.76%，而金标准仅 1.03%。
 *
 * ## 为什么只改文案、不删场景
 * 用户裁定「只改生成侧保守修、不重采」⇒ **覆盖率与步数必须保持不变**。
 * 删除重复场景会让部分功能点掉到 0 步 ⇒ G-1 从 100% 掉下去，属五次「修过头」的老路。
 * 因此这里只让重复场景携带**自身证据**（功能点表第 8 列测试点名）以区分归属。
 *
 * ## 通用性（HARD RULE #0）
 * - 页面身份 = `featurePaths[featureId]`（URL 结构事实），**零系统名 / 零域名清单**；
 * - 测试点名来自**功能点表数据**，不是中英文 UI 文案清单，也不参与任何识别/过滤判定；
 * - 仅识别**平台自产句式**「在【X】页面，…」（`composeOperation` 的固定前缀），
 *   不是被测系统 UI 文案；AI 润色等其它形态一律原样保留（宁可留噪声）；
 * - 页面 URL 缺失 / 无覆盖键 / 同一功能点内 ⇒ **不处理**，避免跨页误伤未知系统。
 *
 * @returns 新数组；未命中的行原样返回（不修改入参）
 */
export function bindReusedScenariosToTestPoint(
  rows: readonly CaseRow[],
  featurePaths: Record<string, string> = {},
): CaseRow[] {
  /** pageUrl → coverageKey → 首次产出该功能点的 featureId */
  const claimed = new Map<string, Map<string, string>>();
  return rows.map((row) => {
    const page = (featurePaths[row.featureId] ?? '').trim();
    const testPoint = (row.targetTestPoint ?? '').trim();
    const keys = row.coverageKeys ?? [];
    if (!page || !testPoint || keys.length === 0) return row as CaseRow;

    let byKey = claimed.get(page);
    if (!byKey) {
      byKey = new Map<string, string>();
      claimed.set(page, byKey);
    }
    const reused = keys.some((key) => {
      const first = byKey!.get(key);
      return first !== undefined && first !== row.featureId;
    });
    for (const key of keys) {
      if (!byKey!.has(key)) byKey!.set(key, row.featureId);
    }
    if (!reused) return row as CaseRow;

    const operation = row.operation ?? '';
    const match = /^(在【[^】]+】页面，)([\s\S]*)$/.exec(operation);
    if (!match) return row as CaseRow;
    if (match[2].includes(`【${testPoint}】`)) return row as CaseRow;
    return {
      ...row,
      operation: `${match[1]}通过【${testPoint}】入口${match[2]}`,
    } as CaseRow;
  });
}

/**
 * ⭐ 2026-11-17（expected 复用泛化，生成侧保守修第二步）
 *
 * ## 真机事实（R33 `batch_dce9fdea`）
 * operation 重复率已由 `bindReusedScenariosToTestPoint` 压到 1.63%，但 **expected 仍有
 * 55.1% 重复**（245 步 / 110 种），金标准是 9.7%。最大簇
 * 「新增表单结构可读取，字段状态符合页面定义」被 **16 个不同页面**逐字复用：
 * expected 是纯场景模板句，没有携带功能点自身的页面 / 测试点身份 ⇒ 两侧不对称。
 *
 * ## 判据（HARD RULE #0：零系统名 / 零 UI 文案清单）
 * - 只对**同一 expected 被 ≥2 个不同 featureId 复用**的簇动手；唯一文案逐字不动；
 * - 锚点 = 「页面名（从**平台自产句式** `在【X】页面` 反解）+ 功能点表第 8 列测试点名」，
 *   两者都是**数据**而非识别用的中英文控件清单；
 * - 页面 URL 缺失 / 页面名不可解析 / 测试点为空 / 含结构括号 ⇒ **整簇不改写**
 *   （宁可留噪声，不误伤未知系统；已有四次「修过头」教训）；
 * - 同一功能点内的重复（组内重复）不属跨组重复，不处理。
 *
 * ## 边界
 * 只改 `expected` 一个字段：**不删场景、不改步数、不改覆盖键、不改 operation**
 * ⇒ G-1 覆盖率与 AC-42 语义完全不变（与 operation 侧保守修同口径）。
 *
 * @returns 新数组；未命中的行原样返回（不修改入参）
 */
export function bindReusedExpectedToTestPoint(
  rows: readonly CaseRow[],
  featurePaths: Record<string, string> = {},
): CaseRow[] {
  /** expected 文案 → 使用它的行下标 */
  const byExpected = new Map<string, number[]>();
  rows.forEach((row, index) => {
    const expected = (row.expected ?? '').trim();
    if (!expected) return;
    const group = byExpected.get(expected);
    if (group) group.push(index);
    else byExpected.set(expected, [index]);
  });

  const rewritten = new Map<number, string>();
  for (const [expected, indexes] of byExpected) {
    if (new Set(indexes.map((i) => rows[i].featureId)).size < 2) continue;
    /** 簇内逐行求锚点；任一行不可绑定 ⇒ 整簇放弃（保守） */
    const anchors: string[] = [];
    let allBindable = true;
    for (const index of indexes) {
      const row = rows[index];
      const testPoint = (row.targetTestPoint ?? '').trim();
      const page = (featurePaths[row.featureId] ?? '').trim();
      const pageMatch = /^在【([^】]+)】页面/.exec(row.operation ?? '');
      const pageName = pageMatch?.[1]?.trim() ?? '';
      const structural = /[【】]/;
      if (!page || !testPoint || !pageName
        || structural.test(testPoint) || structural.test(pageName)
        || expected.startsWith(`【${pageName}·${testPoint}】`)) {
        allBindable = false;
        break;
      }
      anchors.push(`【${pageName}·${testPoint}】`);
    }
    if (!allBindable) continue;
    indexes.forEach((index, i) => rewritten.set(index, `${anchors[i]}${expected}`));
  }

  if (rewritten.size === 0) return rows as CaseRow[];
  return rows.map((row, index) => {
    const expected = rewritten.get(index);
    return expected ? { ...row, expected } as CaseRow : row as CaseRow;
  });
}
