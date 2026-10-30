/**
 * ⛔ 静态守卫：被 `toString()` 注入浏览器的函数，**禁止引用模块级常量**。
 *
 * 背景（2026-10-29 真实事故）：
 *   `collectNavFn` 经 `toSafeBrowserExpression` → `fn.toString()` → 注入浏览器执行。
 *   `toSafeBrowserExpression` 只序列化「函数源码 + 参数」，**不注入模块级变量**。
 *   函数体内引用模块级 `export const` ⇒ 浏览器端 `ReferenceError`
 *   ⇒ 被同函数内 `catch { return false; }` 吞掉 ⇒ 菜单采集整块静默失效、零报错。
 *
 * 本守卫扫描所有「浏览器端脚本模板/函数」里的模块级常量引用并报错。
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(__dirname, '..');

/** 被注入浏览器的脚本来源：文件 + 提取方式 */
const BROWSER_SCRIPTS: Array<{ file: string; label: string; extract: (src: string) => string[] }> = [
  {
    file: 'menu-explorer.ts',
    label: 'collectNavFn（toString() 注入）',
    extract: (src) => {
      const start = src.indexOf('export function collectNavFn(');
      if (start < 0) return [];
      const end = src.indexOf('\nasync function collectNavAll', start);
      return [src.slice(start, end < 0 ? undefined : end)];
    },
  },
  {
    file: 'page-probe.ts',
    label: 'ACTION_EXTRACT_FN / CONTENT_FINGERPRINT_FN（模板字符串）',
    extract: (src) => {
      const out: string[] = [];
      // 模板字符串常量：const XXX_FN = `...`
      const re = /const\s+[A-Z][A-Z0-9_]*_FN\s*=\s*`/g;
      let m: RegExpExecArray | null;
      while ((m = re.exec(src))) {
        const bodyStart = m.index + m[0].length;
        const bodyEnd = src.indexOf('`;', bodyStart);
        if (bodyEnd < 0) continue;
        out.push(src.slice(bodyStart, bodyEnd));
      }
      return out;
    },
  },
];

/** 从源文件里收集模块级常量名 */
function moduleLevelConstants(src: string): string[] {
  const names = new Set<string>();
  const re = /^(?:export\s+)?const\s+([A-Za-z_][A-Za-z0-9_]*)\s*[:=]/gm;
  let m: RegExpExecArray | null;
  while ((m = re.exec(src))) names.add(m[1]);
  return [...names];
}

describe('浏览器端脚本自包含性守卫', () => {
  for (const target of BROWSER_SCRIPTS) {
    it(`${target.file} — ${target.label} 不得引用模块级常量`, () => {
      const path = join(ROOT, target.file);
      const src = readFileSync(path, 'utf8');
      const consts = moduleLevelConstants(src);
      const bodies = target.extract(src);
      expect(bodies.length, `未能从 ${target.file} 提取到浏览器端脚本，请更新提取逻辑`).toBeGreaterThan(0);

      const violations: string[] = [];
      for (const body of bodies) {
        for (const name of consts) {
          // 只查「代码引用」：排除注释行与字符串字面量里的出现
          const codeLines = body
            .split('\n')
            .filter((l) => !l.trim().startsWith('//') && !l.trim().startsWith('*') && !l.trim().startsWith('/*'));
          const code = codeLines.join('\n');
          const re = new RegExp(`(?<![\\w.'"\`])${name}(?![\\w])`);
          if (re.test(code)) violations.push(`${target.file}: 模块级常量 ${name} 被浏览器端脚本引用`);
        }
      }
      expect(
        violations,
        `⛔ 浏览器端脚本引用了模块级常量（注入浏览器后会 ReferenceError 并被 catch 静默吞掉）：\n${violations.join('\n')}`,
      ).toEqual([]);
    });
  }
});
