/**
 * @file pageIdentity.ts
 * @description 页面真名解析（证据侧页面身份 → 文案里的页面标签）。
 *
 * ## 要解决的问题（批8 · D-05）
 *   页面标签此前恒为「子模块 + 的 + 测试点」的**拼接**（如「我的流程的列表」）——
 *   那是两个表格字段的拼法，不是**页面名**；公司金标准写的是「在【检查室】页面」
 *   （页面真名）。
 *
 * ## 判据（证据侧优先，取不到就诚实降级）
 *   ① **导航路径末段**：平台自己的菜单定位符 `menu:一级>二级>页面` ⇒ 末段即最深一级页面
 *      （路径由模块 / 页面祖先链生成，见 stage-feature 的 `sourceSelector` 产出）。
 *   ② **证据里的页面入口**（`pageEntry`）：本身是可读页面名才用；
 *      若是 URL / 定位符 / CSS 选择器 ⇒ **不可用**（地址不是页面名）。
 *   ③ 都没有 ⇒ 返回**空串** ⇒ 调用方回落到旧拼接（**诚实降级，不臆造**）。
 *
 * ## 为什么不用「功能点表的功能点列」当页面名
 *   金标准九列表里「功能点」列基本置空（页面身份由「子模块」承担），
 *   而「功能点」列的取值常常是**动作**（查询 / 新增 / 列表）——
 *   拿它当页面标签会产出「在【查询】页面」这种「动作当页面」的错文案。
 *
 * ## 为什么不用 URL 的末段（route slug）
 *   真实证据里 `pageUrl` / `pageEntry` 是完整地址（如 `…/bpm/process/myProcess`），
 *   末段是**路由标识**（`myProcess`），不是页面的**显示名**（`我的流程`）——
 *   拿它当页面名 = 臆造 ⇒ 不做。
 *
 * ⚠ 判据只依赖**平台自己的数据形态**（定位符前缀、URL 形态、选择器形态），
 *   不含任何系统名 / 页面名 / 控件名硬编码（HARD RULE #0）。
 */
import type { FeatureEvidence, FeatureProfile } from '@test-platform/contracts';
import { stripTrailingPunctuation } from './companyStyle';

/** 平台自己的菜单路径定位符前缀（stage-feature 产出，orchestrator / stage-case 消费）。 */
const NAV_PATH_PREFIX = 'menu:';

/** 平台自己的其它定位符前缀（`click:` / `design:…` 等）—— 是定位符，不是页面名。 */
const LOCATOR_PREFIX = /^(click|design|openapi|workflow|nav|page|step):/i;

/** URL 形态（`http://` / `https://` / `ftp://` …）—— 是地址，不是页面名。 */
const URL_LIKE = /^[a-z][a-z0-9+.-]*:\/\//i;

/** CSS 选择器的起始符（`#` `.` `[` `]` `>` `+` `~` `*`）。 */
const SELECTOR_START = /^[#.[\]>+~*]/;

/** CSS 选择器里的结构性符号（出现即判定为选择器，不是页面名）。 */
const SELECTOR_SYMBOLS = ['(', ')', '[', ']', '{', '}', '<', '>', '|', '\\', '^', '$'];

/** 页面身份的输入（档案 + 证据）。 */
export interface PageIdentityInput {
  /** 功能点档案（探索侧透传：含导航路径 / 页面 URL / 父模块） */
  profile?: FeatureProfile;
  /** 功能点证据（只读探索产物：含页面入口 / 页面 URL） */
  evidence?: FeatureEvidence;
}

/**
 * 求**页面真名**（证据侧页面身份）。
 *
 * @param input 档案 + 证据
 * @returns 页面真名；**拿不到时返回空串**（调用方诚实降级，不得臆造）
 */
export function resolvePageRealName(input: PageIdentityInput): string {
  const fromProfileNav = navPathPageName(input.profile?.sourceSelector);
  if (fromProfileNav) return fromProfileNav;
  const entry = input.evidence?.pageEntry;
  const fromEntryNav = navPathPageName(entry);
  if (fromEntryNav) return fromEntryNav;
  return readablePageName(entry);
}

/**
 * 导航路径的**末段** = 页面名。
 *
 * ⚠ 只有平台自己的 `menu:` 定位符才算导航路径 ——
 *   CSS 选择器里也可能有 `>`（如 `div > span`）⇒ 不能按「含 `>`」判定。
 *
 * @param selector 定位符（`menu:` 形态的导航路径，或别的形态）
 */
function navPathPageName(selector: string | undefined): string {
  const raw = String(selector ?? '').trim();
  if (!raw.startsWith(NAV_PATH_PREFIX)) return '';
  const segments = raw
    .slice(NAV_PATH_PREFIX.length)
    .split('>')
    .map((segment) => segment.trim())
    .filter((segment) => segment.length > 0);
  if (segments.length === 0) return '';
  // 末段 = 最深一级（页面）；更浅的段是模块层级，不是页面名。
  return readablePageName(segments[segments.length - 1]);
}

/**
 * 可读页面名：排除 URL、平台定位符、CSS 选择器、空串。
 *
 * @param value 候选页面名
 */
function readablePageName(value: string | undefined): string {
  const raw = String(value ?? '').trim();
  if (!raw) return '';
  if (URL_LIKE.test(raw)) return '';
  if (LOCATOR_PREFIX.test(raw)) return '';
  if (SELECTOR_START.test(raw)) return '';
  if (SELECTOR_SYMBOLS.some((symbol) => raw.includes(symbol))) return '';
  return stripTrailingPunctuation(raw);
}
