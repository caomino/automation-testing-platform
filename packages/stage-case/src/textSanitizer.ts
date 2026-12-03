/**
 * @file textSanitizer.ts
 * @description 文本清洗（批7 · T7-04）：把**不可读字符**换成**可读占位**。
 *
 * ## 背景（真实事故）
 *   实库 `case_generation_results` 里有 **6 条**失败原因含 **U+FFFD 替换字符**，形如
 *   `未��位到功能点入口：主模块「…」→ …` —— 「定」字被解成了两个替换字符。
 *   ⇒ 用户看到的是**乱码**，既读不懂原因，也无法据此定位问题。
 *
 * ## 判据（通用，零系统指纹）
 *   - **U+FFFD**（REPLACEMENT CHARACTER）：解码失败的痕迹 ⇒ **替换为可读占位**；
 *   - **孤立代理项**（UTF-16 里无法编码成 UTF-8 的码元）：同上；
 *   - **不可打印控制字符**（C0 / C1，保留 `\t` `\n` `\r`）：直接剔除。
 *
 * ## 处置原则
 *   ⛔ **不静默删掉**：损坏位置替换成 `〔不可读字符〕` ⇒ 既保留上下文，又让「这里坏了」可见。
 *
 * ⚠ 本模块只做**字符层**清洗，不改语义、不改文案风格。
 */

/** 不可读字符的**可读占位**（平台自有记号，零系统指纹）。 */
export const UNREADABLE_MARKER = '〔不可读字符〕';

/** 是否含**不可读字符**（U+FFFD / 孤立代理项 / 不可打印控制字符）。 */
export function hasUnreadableChars(text: string): boolean {
  if (!text) return false;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code === 0xfffd) return true;
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < text.length ? text.charCodeAt(i + 1) : 0;
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      i++;
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) return true;
    if (isNonPrintableControl(code)) return true;
  }
  return false;
}

/** 是否为不可打印控制字符（保留 `\t` `\n` `\r`）。 */
function isNonPrintableControl(code: number): boolean {
  if (code === 0x09 || code === 0x0a || code === 0x0d) return false;
  if (code < 0x20) return true;
  return code >= 0x7f && code <= 0x9f;
}

/**
 * 清洗文本：不可读字符 → `〔不可读字符〕`；不可打印控制字符 → 剔除。
 *
 * ⚠ **连续的替换字符合并为一个占位** —— 实库里的乱码常是「一个汉字被解成 2~3 个 U+FFFD」，
 *   逐个替换会得到 `〔不可读字符〕〔不可读字符〕` 这种噪声。
 *
 * @param text 原始文本
 * @returns 清洗后的文本（无可读性问题时**原样返回**）
 */
export function sanitizeText(text: string): string {
  if (!text) return text;
  if (!hasUnreadableChars(text)) return text;
  let out = '';
  let i = 0;
  while (i < text.length) {
    const code = text.charCodeAt(i);
    // ① 代理项对（合法 UTF-16）⇒ 原样保留
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += text[i] + text[i + 1];
        i += 2;
        continue;
      }
    }
    // ② 孤立代理项 / U+FFFD ⇒ 连续段合并为一个占位
    if ((code >= 0xd800 && code <= 0xdfff) || code === 0xfffd) {
      out += UNREADABLE_MARKER;
      i++;
      while (i < text.length) {
        const c = text.charCodeAt(i);
        if ((c >= 0xd800 && c <= 0xdfff) || c === 0xfffd) {
          i++;
          continue;
        }
        break;
      }
      continue;
    }
    // ③ 不可打印控制字符 ⇒ 剔除
    if (isNonPrintableControl(code)) {
      i++;
      continue;
    }
    out += text[i];
    i++;
  }
  return out;
}

/**
 * **删除**不可读字符（交付文案兜底，R84）。
 *
 * 与 `sanitizeText` 的区别：`sanitizeText` 用于**失败原因**，要把损坏位置显式标记出来
 * （`〔不可读字符〕`）；而用例正文是**给测试执行人读的操作说明**，放平台记号同样不可执行，
 * 因此这里只删损坏码元、保留其余可读文本。
 *
 * ⭐ 2026-11-24 真机：AI 响应日志里 `…共 9 列，列表区域内容完整呈现…` 完全干净，
 *   但交付用例里同一个字变成了 2 个 U+FFFD ⇒ 说明编码损坏可能发生在**生成之后的任何一环**
 *   （序列化 / 传输 / 合并 / 写库），只靠「拦 AI 输出」无法保证交付零乱码。
 *   ⇒ 在交付出口用同一把「字符形态」尺子兜底，零系统指纹（HARD RULE #0）。
 *
 * ⚠ 优先策略仍是**回退干净的确定性候选**（见 index.ts mergeAiText）；
 *   本函数只在候选也损坏时兜底，避免语义损失。
 */
export function stripUnreadableChars(text: string): string {
  if (!text || !hasUnreadableChars(text)) return text;
  let out = '';
  let i = 0;
  while (i < text.length) {
    const code = text.charCodeAt(i);
    // 合法代理项对（emoji / 扩展汉字）原样保留
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += text[i] + text[i + 1];
        i += 2;
        continue;
      }
    }
    if ((code >= 0xd800 && code <= 0xdfff) || code === 0xfffd || isNonPrintableControl(code)) {
      i += 1;
      continue;
    }
    out += text[i];
    i += 1;
  }
  return out;
}

/**
 * 清洗一组文本（逐条清洗，空串剔除）。
 *
 * ⚠ 清洗后**不得**变成空串 —— 若整条原因都被清空了，则替换成占位说明，
 *   否则该条原因会**凭空消失**（静默）。
 */
export function sanitizeTexts(texts: string[]): string[] {
  const result: string[] = [];
  for (const raw of texts ?? []) {
    const text = String(raw ?? '');
    if (!text.trim()) continue;
    const cleaned = sanitizeText(text).trim();
    result.push(cleaned || UNREADABLE_MARKER);
  }
  return result;
}
