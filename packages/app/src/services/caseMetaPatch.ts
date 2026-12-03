/**
 * @file caseMetaPatch.ts
 * @description 屏④「应用配置到 Excel」的写入补丁唯一真源（PRD §6.3）。
 *
 * PRD：「空值不得覆盖已有值（除非用户清空）」。
 * 纯函数无法区分「用户主动清空」与「表单停留在旧系统导致的空值」，
 * 因此由调用方传入 `touched`（用户在配置弹窗里实际编辑过的字段）：
 *   - 非空差异 ⇒ 一律写入；
 *   - 空值差异 ⇒ 只有该字段被 touched 才写入（用户亲手清空）；
 *   - 两边都空 / 值相同 ⇒ 不写入。
 *
 * ⛔ 不写死系统名 / 字段名清单当过滤条件：字段集合就是 MetaHeader 的类型定义本身。
 */
import type { MetaHeader } from '../context';

export const META_PATCH_FIELDS = [
  'system', 'testPointId', 'testPoint', 'testers', 'clientStaff', 'developerStaff',
  'firstTestDate', 'regressionDate', 'conclusionRule', 'precondition',
] as const satisfies readonly (keyof MetaHeader)[];

export function diffMetaPatch(
  base: MetaHeader,
  form: MetaHeader,
  touched?: ReadonlySet<string>,
): Partial<MetaHeader> {
  const patch: Record<string, string> = {};
  for (const key of META_PATCH_FIELDS) {
    const before = String(base[key] ?? '').trim();
    const after = String(form[key] ?? '').trim();
    if (after === before) continue;
    if (!after && !touched?.has(key)) continue;
    patch[key] = after;
  }
  return patch as Partial<MetaHeader>;
}
