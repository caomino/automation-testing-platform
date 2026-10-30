import { describe, expect, it } from 'vitest';
import {
  detectBundlerHelpers,
  toSafeBrowserExpression,
  toSafeBrowserExpressionWithProxy,
} from '../src/eval-expr.js';

/**
 * 序列化边界净化的回归测试。
 *
 * 真实事故（2026-10-28/29）：生产构建下 esbuild/vite 的 keepNames 注入被压缩改名
 * （`__name` → `_name`），而函数源码被 `toString()` 后送进浏览器执行 ⇒
 * `page.evaluate ReferenceError: _name is not defined`。
 */
describe('eval-expr（序列化边界净化）', () => {
  it('识别源码里实际出现的 bundler helper 名（含压缩形态）', () => {
    const src = 'var f = _name(function () {}, "f"); var g = __publicField({}, "k", 1);';
    const names = detectBundlerHelpers(src);
    expect(names).toContain('_name');
    expect(names).toContain('__publicField');
  });

  it('不把常见业务前缀的私有函数误判为 helper', () => {
    const names = detectBundlerHelpers('var a = _getUser(); var b = _isReady();');
    expect(names).not.toContain('_getUser');
    expect(names).not.toContain('_isReady');
  });

  it('生成的表达式里声明了压缩形态的 helper（页面端不会 ReferenceError）', () => {
    const src = 'var f = _name(function () { return 1; }, "f"); return f();';
    const expr = toSafeBrowserExpression(`(function(){ ${src} })`);
    expect(expr).toContain('var _name = function');
    expect(expr).toContain('__name = function');
  });

  it('Proxy 兜底表达式只对下划线标识符放行（不掩盖真实错误）', () => {
    const expr = toSafeBrowserExpressionWithProxy('(function(){ return 1; })');
    expect(expr).toContain('with (__wbProxy)');
    expect(expr).toContain("k.charAt(0) === '_'");
  });

  it('参数对象与参数数组都支持', () => {
    const objExpr = toSafeBrowserExpression('(function (a) { return a.x; })', { x: 1 });
    expect(objExpr).toContain('[{"x":1}]');
    const arrExpr = toSafeBrowserExpression('(function (a, b) { return a + b; })', [1, 2]);
    expect(arrExpr).toContain('[1,2]');
  });

  it('在真实 Node 环境里求值：压缩形态的 helper 调用不会抛 ReferenceError', () => {
    // 模拟压缩后的产物：`__name` 被改名为 `_name`（真实形态是**函数**）
    // @ts-expect-error 故意引用构建产物里的 bundler helper（浏览器端未定义，正是要测的场景）
    // eslint-disable-next-line no-var -- 刻意用 var：压缩产物的真实形态就是 var，改成 const 会改变测试语义
    const minified = function () { var f = _name(function () { return 42; }, 'f'); return f(); };
    const result = new Function(`return (${toSafeBrowserExpression(minified)});`)();
    expect(result).toBe(42);
  });

  it('未压缩形态（__name）同样可用', () => {
    // @ts-expect-error 同上（未压缩形态的 helper 也不在 TS 的全局声明里）
    // eslint-disable-next-line no-var -- 刻意用 var：压缩产物的真实形态就是 var
    const plain = function () { var f = __name(function () { return 7; }, 'f'); return f(); };
    const result = new Function(`return (${toSafeBrowserExpression(plain)});`)();
    expect(result).toBe(7);
  });

  it('真实业务错误仍会抛出（不被 Proxy 兜底掩盖）', () => {
    // 非下划线标识符未定义 ⇒ 必须照常抛 ReferenceError
    // @ts-expect-error 故意引用不存在的变量（应照常抛错）
    const broken = function () { return notDefinedAnywhere; };
    expect(() => new Function(`return (${toSafeBrowserExpression(broken)});`)()).toThrow(/notDefinedAnywhere/);
  });
});
