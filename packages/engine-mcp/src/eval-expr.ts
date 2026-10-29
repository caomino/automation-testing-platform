/**
 * 序列化边界净化：让「函数源码 → 浏览器执行」这条链路**对打包器 helper 免疫**。
 *
 * ## 问题背景（真实事故，2026-10-28 / 10-29）
 * esbuild / vite 的 `keepNames` 会在编译产物里注入形如
 * `__name(fn, "foo")` 的包装调用；**开启压缩后 helper 名会被改名**
 * （`__name` → `_name`），而这些 helper **只存在于构建产物中**，
 * 一旦函数源码被 `toString()` 后送进浏览器执行，就会：
 *
 * ```
 * page.evaluate ReferenceError: _name is not defined at eval (page.evaluate:31130)
 * ```
 *
 * ## 既有做法为何不够
 * - `mcp-adapter` 曾在页面端声明 `var __name = (t, v) => t;` ——
 *   但这个名字是**字符串字面量**（构建时不会被改名），
 *   而被序列化的源码里 helper 已被改名 ⇒ **两边对不上** ⇒ 同样炸。
 * - `menu-explorer` 用 `.replace(/__name\s*\([^)]*\)\s*;?/g, '')` 在序列化边界剥除 ——
 *   但只认 `__name`，**剥不掉压缩后的 `_name`**。
 * - 直连引擎的 `evaluate` 直接把函数交给 Playwright（内部 `toString()`），
 *   **完全没有这层防护** ⇒ 生产构建下必然失败（登录复用检查因此永远失败）。
 *
 * ## 本工具的正解（通用，不依赖任何具体 helper 名）
 * 1. **动态检测**：扫描源码里出现的所有「下划线开头」的标识符调用（bundler helper 的命名约定），
 *    在页面端**按实际出现的名字**声明 no-op 包装（`__name(fn, "x")` → 返回 `fn`，语义等价）。
 * 2. **Proxy 兜底**（仅直连引擎的字符串求值路径可用）：
 *    用 `with(new Proxy(...))` 让**任何未定义的下划线标识符**都变成 no-op 函数，
 *    同时**非下划线标识符仍照常抛错**（不掩盖真实 bug）。
 *
 * ⚠ 零系统指纹：只依赖「打包器 helper 以 `_` 开头」这一通用命名约定。
 */

/** esbuild keepNames / class-fields 等 helper 的已知名字（含压缩形态）。 */
const KNOWN_BUNDLER_HELPERS = [
  '__name', '_name',
  '__publicField', '_publicField',
  '__esm', '_esm',
  '__export', '_export',
  '__copyProps', '_copyProps',
  '__toESM', '_toESM',
  '__toCommonJS', '_toCommonJS',
  '__decorateClass', '_decorateClass',
  '__decorateParam', '_decorateParam',
  '__propKey', '_propKey',
  '__getOwnPropDesc', '_getOwnPropDesc',
  '__defNormalProp', '_defNormalProp',
  '__defProps', '_defProps',
  '__spreadValues', '_spreadValues',
  '__objSpread', '_objSpread',
  '__await', '_await',
  '__async', '_async',
  '__rest', '_rest',
] as const;

/**
 * 扫描源码里**实际出现**的 bundler helper 名（下划线开头的标识符调用）。
 *
 * 只认「下划线开头」+ 「像 helper 的短名」⇒ 避免把业务函数（`_getUser`）误当 helper。
 */
export function detectBundlerHelpers(src: string): string[] {
  const found = new Set<string>();
  const re = /\b(__[A-Za-z][A-Za-z0-9_$]*|_[A-Za-z][A-Za-z0-9_$]*)\s*\(/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(src)) !== null) {
    const name = m[1] as string;
    // 已知 helper ⇒ 一定收
    if ((KNOWN_BUNDLER_HELPERS as readonly string[]).includes(name)) {
      found.add(name);
      continue;
    }
    // 未知但**形似** helper：`__` + 短名，或 `_` + 短名（≤ 24 字符）且不是常见业务前缀
    if (name.startsWith('__')) {
      found.add(name);
    } else if (name.length <= 24 && !/^_(get|set|is|has|to|from|with|for|in|of|on|do|new)/.test(name)) {
      found.add(name);
    }
  }
  return [...found];
}

/**
 * 生成页面端 no-op 声明：把 helper 调用包成「返回第一个实参」的函数。
 * `__name(fn, "foo")` → `__name(fn, "foo")` 求值为 `fn`（保持语义）。
 */
function buildHelperDeclarations(names: string[]): string {
  const all = [...new Set([...names, ...KNOWN_BUNDLER_HELPERS])];
  return all
    .map((n) => `var ${n} = function (a) { return a; };`)
    .join(' ');
}

/**
 * 把「函数 + 参数」转成**可在浏览器安全求值**的表达式字符串。
 *
 * @param fn   函数对象或函数源码字符串
 * @param args 参数数组（会被 JSON 内联，闭包不可用 —— 与既有约定一致）
 * @returns 可直接交给 `page.evaluate(string)` / `browser_evaluate` 的表达式
 */
export function toSafeBrowserExpression(
  fn: string | ((...args: any[]) => any),
  args: any[] | Record<string, unknown> = [],
): string {
  const src = typeof fn === 'function' ? fn.toString() : String(fn);
  const helpers = detectBundlerHelpers(src);
  const decls = buildHelperDeclarations(helpers);
  // 参数既支持数组（逐参数 apply），也支持**单个对象**（原代码形如 `fn(argsObj)`）
  const callArgs = Array.isArray(args) ? args : [args];
  const argsLiteral = JSON.stringify(callArgs);
  return `(function(){ ${decls} return (${src}).apply(null, ${argsLiteral}); })()`;
}

/**
 * 生成**带 Proxy 兜底**的表达式（仅适用于非 strict 的字符串求值路径，如 Playwright `page.evaluate(string)`）。
 *
 * 用 `with(new Proxy({}, { has, get }))` 让**任何未定义的下划线标识符**都变成
 * 「返回第一个实参」的 no-op 函数（bundler helper 的语义）；
 * **非下划线标识符仍照常抛 ReferenceError** ⇒ 不掩盖真实 bug。
 */
export function toSafeBrowserExpressionWithProxy(
  fn: string | ((...args: any[]) => any),
  args: any[] | Record<string, unknown> = [],
): string {
  const src = typeof fn === 'function' ? fn.toString() : String(fn);
  const helpers = detectBundlerHelpers(src);
  const decls = buildHelperDeclarations(helpers);
  const callArgs = Array.isArray(args) ? args : [args];
  const argsLiteral = JSON.stringify(callArgs);
  return `(function(){ ${decls} var __wbProxy = new Proxy({}, { has: function (t, k) { return typeof k === 'string' && k.charAt(0) === '_'; }, get: function (t, k) { return function (a) { return a; }; } }); with (__wbProxy) { return (${src}).apply(null, ${argsLiteral}); } })()`;
}
