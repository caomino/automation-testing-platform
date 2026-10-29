# 实施计划 · 人工探索「按钮级对齐」（第一次探索变更同步）

| 项 | 值 |
|---|---|
| 阶段 | Superpowers Phase 3 — Implementation Planning |
| 依据 | `docs/designs/人工探索-按钮级对齐-design.md`（**用户已签收 2026-10-26**） |
| 纪律 | **TDD**（先写失败测试 → 最小实现 → 重构）；契约只加**可选**字段；**HARD RULE #0 自查**（零系统名/零框架类名/零文案清单）；**HARD RULE #1**（改动即提交、即补测试、交付前实跑） |
| 完成定义 | 设计 §7 的 **10 条验收全绿** + 真实系统实跑 + **页面/按钮/数据/报错四项**逐项验证 |
| 前置基线 | engine-mcp `153/153` 绿（2026-10-26 15:55 记录）；`tsc --noEmit` 0 错 |

---

## 0. 起点盘点（写计划时的实测发现，避免计划失真）

工作区存在**上一轮未提交改动**（`git status`）：

| 文件 | 状态 | 内容 |
|---|---|---|
| `packages/engine-mcp/src/menu-explorer.ts` | M | 已接入 `page-probe`：内容指纹修复 ✅、就地采按钮 `collectActionsAfterClick` ✅、`actionsByKey` 状态 ✅ |
| `packages/engine-mcp/src/page-probe.ts` | ??（新增未跟踪） | 导航区识别 / 内容指纹 / 按钮抽取 / 动作词表 —— **单一真源，本轮正式接线** |
| `packages/engine-mcp/src/autohub/` | ??（新增未跟踪） | ⚠ **按项目铁律应保持缺失**（存在会让运行期走 `exploreViaAutoHub` 硬编码假模板树）→ **本轮先确认去留，不擅自删** |

**发现的一处断点（本轮必修）**：`menu-explorer.ts:1750` 调用
`toModuleNodes(nav, ctx, undefined, state.urlByKey)` —— **第三个参数（`actionsByKey`）仍传 `undefined`**，
即「就地采到的按钮被写进了 `state.actionsByKey`，但**从未回填进树**」。
→ 本轮 T2 把它接上，否则「就地采按钮」等于白做。

---

## 1. 任务总览（11 项，按依赖排序）

| # | 任务 | 层 | 依赖 | 状态 |
|---|---|---|---|---|
| T0 | **基线确认 + 工作区未提交改动处置** | 全局 | — | ⬜ |
| T1 | **契约加可选字段** `actionKind/actionSelector/actionText` | contracts | T0 | ⬜ |
| T2 | **S1-S3 单一真源接线**：page-probe 正式化 + `actionsByKey` 回填 + stage-explore 重复实现删除 | engine-mcp + stage-explore | T0 | ⬜ |
| T3 | **契约测试**（兼容性 + 新字段 + 非法值） | contracts | T1 | ⬜ |
| T4 | **D3 节点字段对齐**：`mergeManualSupplement` 建节点写入三字段 | stage-explore | T1,T2 | ⬜ |
| T5 | **D2 去重口径收窄**：同父+同名 | stage-explore + app | T4 | ⬜ |
| T6 | **D1 录制器改造（后端）**：逐 frame 注入 + 点击后即时快照采全页按钮 + 真落地才算菜单 | orchestrator | T2 | ⬜ |
| T7 | **前端层级推导**：支持「菜单 → 其下自动采到的按钮 + 人工点的按钮」 | app | T6 | ⬜ |
| T8 | **待入树列表按菜单分组** | app | T7 | ⬜ |
| T9 | **补测**：各层单测 + 契约测试 | 全 | T1-T8 | ⬜ |
| T10 | **真机实跑 + 10 条验收逐项验证** | e2e | T9 | ⬜ |

```
T0 ─┬─ T1 ─ T3 ─┐
     │            ├─ T4 ─ T5 ─┐
     └─ T2 ───────┘            ├─ T7 ─ T8 ─┐
                 T6 ───────────┘            ├─ T9 ─ T10
```

---

## T0 — 基线确认 + 未提交改动处置

**文件**：`packages/engine-mcp/src/menu-explorer.ts`、`packages/engine-mcp/src/page-probe.ts`、`packages/engine-mcp/src/autohub/`

**步骤**：
1. `git diff` 复核 `menu-explorer.ts` 的未提交改动是否与本轮目标一致（是 → 保留并在本轮一起提交）。
2. `page-probe.ts` → **纳入 git**（新增文件必须 `git add`，否则提交后同事看不到）。
3. `src/autohub/` → **向用户确认去留**（项目铁律：应保持缺失）。**本轮不擅自删**，先隔离验证不受影响。
4. 基线门禁记录：engine-mcp `tsc --noEmit` ✅、`vitest` 153/153 ✅。

**验证**：`git status` 干净可解释；`pnpm --filter @test-platform/engine-mcp typecheck && test` 全绿。

---

## T1 — 契约加可选字段

**文件**：`packages/contracts/src/types/ManualSupplement.ts`

**改动**（只加可选，不改既有字段语义）：
```ts
export interface ClickStep {
  selector: string;
  text: string;
  url: string;
  timestamp: number;
  kind?: 'menu' | 'action';
  parentMenu?: string;
  /** v1.2 新增（可选）：动作语义（contracts.ActionKind）—— 与 ModuleNode.actionKind 同源 */
  actionKind?: ActionKind;
  /** v1.2 新增（可选）：动作元素稳定选择器 —— 与 ModuleNode.actionSelector 同源 */
  actionSelector?: string;
  /** v1.2 新增（可选）：动作原文 —— 与 ModuleNode.actionText 同源 */
  actionText?: string;
}
```
> `ActionKind` 从 `../types/ModuleNode.js` 导入（contracts 内部类型，无外部依赖）。
> ⚠ **不放进 `ClickPath`**：`ClickPath` 描述的是「一次点击路径」，三字段是**单步元素**属性 → 属 `ClickStep`。

**验证**：`npx tsc -p packages/contracts/tsconfig.json --noEmit` 0 错。

---

## T2 — S1-S3 单一真源接线 + `actionsByKey` 回填（**核心**）

### T2.1 page-probe 正式化为共享真源

**文件**：`packages/engine-mcp/src/page-probe.ts`（新增文件）

**改动**：
- 从 `index.ts` 导出对外需要的部分：
  ```ts
  export { getActionExtractScript, getContentFingerprintScript, classifyActionType, rawActionsToSpecs } from './page-probe.js';
  export type { ActionSpec, RawAction } from './page-probe.js';
  ```
- ⚠ **依赖方向**：`engine-mcp` ← `stage-explore`（stage-explore 已依赖 engine-mcp）→ **engine-mcp 不得 import stage-explore**（否则循环依赖）。实施前跑 `pnpm madge` 确认。

### T2.2 `actionsByKey` 回填（修断点）

**文件**：`packages/engine-mcp/src/menu-explorer.ts:1750`

**改动**：
```ts
// 现状：toModuleNodes(nav, ctx, undefined, state.urlByKey)  ← actionsByKey 传 undefined，
//       「就地采到的按钮写进了 state.actionsByKey 却从未回填进树」= 就地采集等于白做。
// 改为：传入 state.actionsByKey，让 toModuleNodes 的 actionsByKey 通道把 action 挂成子节点。
const tree = toModuleNodes(nav, ctx, state.actionsByKey, state.urlByKey);
```
> `nav-tree.ts:174` 已有该通道：`actionsByKey.get(n.key)` → `actionToModule(a, id, ...)` → action 子节点。**机制现成，只需接线**。

### T2.3 删除 stage-explore 的重复实现

**文件**：`packages/stage-explore/src/pageActionExplorer.ts`

**改动**：
- `getActionExtractScript()` → 改为从 `@test-platform/engine-mcp` 导入并**加 `excludeGlobalNav` 参数透传**。
- `classifyActionType()` → 改为 re-export engine-mcp 的唯一实现（保持对外导出名不变，避免破坏既有 import）。
- `ACTION_DICTIONARY` → 删除（唯一真源在 engine-mcp）。
- `extractPageActions()` 的 `engine.navigate(page.url)` 路径 → **保留**（路由独有页如 `/user/add` 只能 URL 直达，见记忆铁律），但**普通菜单页**的按钮由 engine-mcp 就地采集提供 → `menuFusion.collectPageActionsIntoTree` 需避免**重复采**（同一页既有就地采的又有 navigate 采的 → 同名 action 重复）。

**⚠ 冲突消解口径**：`mergeActions`（`menuFusion.ts:81`）已按 `type:label` 去重 → 就地采的与 navigate 采的同名 action **自动合并为一条**，不产生重复行。需实测确认。

**验证**：
- `pnpm --filter @test-platform/engine-mcp typecheck && test`（153 + 新增）全绿。
- `pnpm --filter @test-platform/stage-explore typecheck && test` 全绿。
- `pnpm madge` 无循环依赖。

---

## T3 — 契约测试（TDD 先红后绿）

**文件**：`packages/contracts/src/__tests__/manualSupplement.test.ts`（已有文件，追加）

**用例**：
1. 旧形状（无新字段）仍通过校验 —— **向后兼容**。
2. 新形状带 `actionKind:'create'` + `actionSelector` + `actionText` 通过校验。
3. `actionKind` 非法值（如 `'foo'`）**不通过**。
4. `actionKind` 省略时通过（可选性）。

**验证**：`cd packages/contracts && ./node_modules/.bin/vitest run src/__tests__/manualSupplement.test.ts` 全绿。

---

## T4 — D3 节点字段对齐

**文件**：`packages/stage-explore/src/index.ts:142-155`（`mergeManualSupplement` 建节点处）

**改动**：
```ts
const actionNode: ModuleNode = {
  ...
  // ↓↓↓ 新增三字段：与第一次探索产出的 action 节点同构（D3）
  actionKind: last?.actionKind,
  actionSelector: last?.actionSelector ?? last?.selector,
  actionText: last?.actionText ?? last?.text,
  ...
};
```
> ⚠ `actionKind` 必须**直接透传**，不得在 stage-explore 重新分类（否则与自动探索的词表可能漂移，违背 S3 单一真源）。
> ⚠ `actionKind` 类型是 `contracts.ActionKind`；契约 `ClickStep.actionKind` 也用同一枚举 → 无转换。

**验证**：`packages/stage-explore` 新增 3 条单测（url/type/actionKind+actionSelector+actionText 写入）。

---

## T5 — D2 去重口径收窄为「同父 + 同名」

### T5.1 后端

**文件**：`packages/stage-explore/src/index.ts:133-134`

**改动**：
```ts
// 现状：全树递归找同名 → 跨页同名按钮（A 页「新增」、B 页「新增」）会被无声吞掉（D2）。
// 改为：只在**目标父节点**范围内找同名 —— 跨父同名必须各自保留（用户拍板 Q2）。
const labelExists = (nodes: ModuleNode[], label: string): boolean =>
  nodes.some((n) => n.label === label || labelExists(n.children || [], label));
```
→ 新增 `siblingScope` 参数：
- `insertPosition === 'end'` → 查 `target.node.children`（该父节点下）
- `above/below` → 查 `target.siblings`（同级）
- 根级 → 查根数组

**⚠ 幂等性不能丢**：连续入树同一菜单 3 次不得产生 3 个同名节点（既有单测覆盖）→ 根级/同级作用域仍能检出 → 幂等保持。

### T5.2 前端

**文件**：`packages/app/src/screens/Explore.tsx:52`（`pathExistsInTree`）

**改动**：按同一口径实现「同父+同名」判定（需传入父节点上下文）。

**验证**：
- 后端单测：① 跨父同名 → **两条都在**；② 同父同名 → 跳过；③ 连续入树同名 → 幂等（既有测试须仍绿）。
- 前端单测：同父同名 → 标「已去重」；跨父同名 → 标「待入树」。

---

## T6 — D1 录制器改造（后端，**最重的一块**）

**文件**：`packages/orchestrator/server.ts:628-860`（start-recording / stop-recording）

### T6.1 逐 frame 注入（解 R1：iframe 内点击收不到）

**现状**：`server.ts:649` 用 `engine.evaluate(...)` → `page.evaluate` → **只注入主 frame**。
**问题**：跨 frame 事件**不冒泡到父 document** → iframe 功能页里的按钮人工点了也录不到。

**改动**：
- 录制器需要拿到 **frame 列表**并在每个 frame 内独立注入捕获器。
- ⚠ **引擎接口边界**：`McpEngine` 只有 `evaluate`（主 frame）。方案：
  - **优先**：在 `engine-mcp` 增加一个**可选**方法 `evaluateInAllFrames?(fn: string): Promise<Array<{url: string; isMain: boolean; result: any}>>`（PlaywrightEngine 实现），供录制器使用。
  - **兜底**：`McpEngine` 是 @frozen 契约？→ 查证：`McpEngine` 在 `packages/engine-mcp/src/types.ts`，**不在 contracts**（contracts 只冻结 `ModuleNode`/`ManualSupplement` 等数据契约）→ 可加**可选**方法，不破坏实现。
  - 若 `evaluateInAllFrames` 不存在（McpAdapter 等）→ 退回只注入主 frame，并在 UI 提示「当前引擎不支持 iframe 内采集」。

### T6.2 点击后即时快照采全页按钮（解 D1，实现 Q5）

**改动**（在 capture 处理器内）：
```
点击（kind=menu）
  → 记录原始点击
  → 等渲染稳定（复用 waitSettled 思路：固定时长 + load 事件）
  → 落地判定（Q6）：主 URL 变 / 新可见 iframe / **内容区指纹变**（复用 page-probe.getContentFingerprintScript）
  → 落地 → 在**该 frame 内**跑 getActionExtractScript({excludeGlobalNav: isMain}) → 按钮条目
  → 未落地 → 只记点击，不产节点、不产按钮（Q6）
```
> **落地判定必须用 `getContentFingerprintScript()`**（内容区聚焦版），**不能用** `body.innerText.slice(0,300)` —— 后者是已确认缺陷（导航区文本占满前 300 字 → 真菜单被误杀）。
> ⚠ **子 frame 一律 `excludeGlobalNav:false`**（R2：iframe 内元素几乎都"贴边"，用主 frame 几何会整块误判成侧栏 → 按钮全灭）。

### T6.3 stop-recording 返回结构扩展

**现状**：`stop-recording` 返回 `clickPath: { steps: clicks }`（**单个** clickPath 对象，非数组 —— 与契约 `ManualSupplement.clickPath: ClickPath[]` 不一致，是历史遗留）。

**改动**：
- 返回 `steps` 中每条补齐：`actionKind`（来自录制器分类）、`actionSelector`、`actionText`、以及**该菜单页快照采到的按钮列表**。
- 快照按钮的载体：新增可选字段 `pageActions?: Array<{ text; selector; actionKind; actionSelector; url }>` 挂在**对应 menu 步骤**上。
  - ⚠ 契约 `ClickStep` 是 @frozen → 加**可选**字段 `pageActions?`（沿用 v1.1/v1.2 的加可选字段先例）。

**验证**：
- 后端注入脚本在**真实站点 + fixture** 上实测：点菜单 → 快照按钮列表非空且归属正确。
- iframe 场景实测：子 frame 内点击能被记录、子 frame 内按钮能被采到。

---

## T7 — 前端层级推导扩展

**文件**：`packages/app/src/services/pendingHierarchy.ts`、`packages/app/src/screens/Explore.tsx`

**改动**：
1. `derivePendingHierarchy`：对每个 menu 步骤，除产出菜单条目外，**再产出该页快照的按钮条目**（`kind:'action'`，`parentSeq` = 该菜单条目 seq，`depth` = 菜单 depth + 1）。
2. **人工点的按钮**与**自动采的按钮**按「同父 + 同名」合并（Q2）—— 同名只留一条（人工点过的优先，保留人工证据）。
3. `ClickStepInput` 加 `pageActions?` 字段。
4. `pendingToClickPath`（`Explore.tsx:69`）把 `actionKind/actionSelector/actionText` **透传**进契约 `ClickStep`（否则 T4 的三字段拿不到值）。

**验证**：`pendingHierarchy.test.ts` 追加用例：菜单 + 其下自动采到的按钮 → 层级正确；人工点的同名按钮 → 合并为一条。

---

## T8 — 待入树列表按菜单分组（Q7）

**文件**：`packages/app/src/screens/Explore.tsx:825-974`

**改动**：
- 列表按**所属菜单**分组（折叠/展开），组标题 = 菜单名 + 该组按钮数。
- 保留 `[入树]` / `[全部入树]` / `[修改]` / `[忽略]` / `[删除]`。
- 持久化不变（后端 `pending_trees` 表）。
- 录制步数上限保护（300 步）—— 录制器侧超限即停并提示。

**验证**：UI 实跑 —— 录制 → 列表按菜单分组显示 → 逐条/批量入树。

---

## T9 — 补测汇总

| 层 | 文件 | 覆盖点 |
|---|---|---|
| contracts | `src/__tests__/manualSupplement.test.ts` | 兼容性 / 新字段 / 非法值 / 可选性 |
| stage-explore | `src/index.manualSupplement.test.ts` | 三字段写入 / 跨父同名保留 / 同父同名跳过 / 幂等 |
| engine-mcp | `src/__tests__/page-probe.test.ts`（新增） | 内容指纹脚本合法性 / 按钮抽取脚本排除导航区 / 动作词表分类 |
| app | `src/__tests__/pendingHierarchy.test.ts` | 菜单+按钮层级 / 同名合并 |
| app | `src/screens/__tests__/workflow.test.tsx` | 列表分组渲染 |

**门禁**（全绿才算过）：
```bash
pnpm typecheck && pnpm lint && pnpm test
pnpm --filter @test-platform/engine-mcp test
pnpm --filter @test-platform/stage-explore test -- --pool=forks --poolOptions.forks.singleFork   # ⚠ 单线程
pnpm --filter @test-platform/contracts test
pnpm --filter @test-platform/app test
pnpm madge   # 无循环依赖
```

---

## T10 — 真机实跑 + 10 条验收逐项验证

**纪律（AGENTS.md HARD RULE #1）**：⛔ 禁「fixture + HTTP 200」宣称通过；必须**真开浏览器、点菜单、点按钮、看数据、看报错**。

**环境**：
- 唯一正确前端入口 = **http://localhost:5173**（serve `packages/app/dist`，`/api/*` → 3001）
- 3001 = `pnpm --filter @test-platform/orchestrator run server`（tsx 直跑源码，改动即时生效）
- ⚠ 3000 是遗留孤儿服务（页面开、按钮无反应）→ **不使用**
- 长期服务用 `nohup ... &`（⛔ 不用 `node -e spawn(detached).unref()`）

**逐条验收**（设计 §7）：

| # | 验收项 | 验证方式 |
|---|---|---|
| 1 | 点菜单取到菜单和按钮 | 人工点菜单 → 待入树列表出现该菜单(page) + 该页按钮(action)，形态 `用户管理 > 添加/修改` |
| 2 | 人工点的按钮也收 | 人工点页面内按钮 → 出现对应 action 条目 |
| 3 | 弹窗按钮归属正确 | 点「新增」弹窗 → 弹窗内按钮归到该菜单下，不另建 page |
| 4 | 部件不产节点 | 点顶栏「全屏」→ 只记点击，不产菜单/按钮节点 |
| 5 | 跨页同名不误杀 | A 页「新增」、B 页「新增」→ 两条都在 |
| 6 | 同父同名去重 | 同菜单下重复采到同名按钮 → 合并一条，标「已去重」 |
| 7 | 字段对齐 | 人工 action 节点带 `actionKind/actionSelector/actionText/url`，与自动节点同构 |
| 8 | iframe 系统可用 | 功能页在 iframe 的系统 → iframe 内按钮能录到、该页按钮能抽到 |
| 9 | 持久化 | 刷新页面 + 重启后端 → 列表与已入树节点仍在 |
| 10 | 实跑四项 | **页面渲染正常 / 按钮可点且行为正确 / 数据正确落库 / 服务日志与浏览器控制台无异常** |

**必须同时验证第一次探索侧未被改坏**：
- 第一次探索在真实系统上仍产出完整菜单树 + 按钮级 action（T2.2 的 `actionsByKey` 回填是新增行为，须确认不产生重复 action、不串页）。

---

## 检查点与汇报纪律

```
T0 → T1/T2/T3 → T4/T5 → T6 → T7 → T8 → T9 → T10
 ↑基线        ↑契约+接线  ↑字段+去重 ↑录制器 ↑前端   ↑分组 ↑测试 ↑实跑
```

每个检查点**贴实际命令输出**，不通过的继续排查，**不宣称完成**。
T10 未全绿 → 不得告知任务完成。

---

## 执行结果（2026-10-26 完成）

### 提交
| commit | 内容 |
|---|---|
| `fe65cfe` | S1-S3 单一真源接线 + 修复 `actionsByKey` 从未回填进树 |
| `4b03cee` | 契约 v1.2 字段 + 去重口径同父同名 + 录制器逐 frame 注入 + 前端分组 |
| `97a824d` | **真实浏览器实测暴露的 3 个缺陷**修复 + `addInitScriptString` |

> 并行会话 `bfc9370` 补上了「DOM 就地采按钮 → 搬运到路由基线」这一段，
> 与本任务的「就地采按钮 → 进入 DOM 树」首尾贯通（实测真实系统树里「AI对话」下确有按钮）。

### 真机验证（真实 Chromium + 真实线上系统，**禁 fixture+200 假通过**）

| 脚本 | 场景 | 结果 |
|---|---|---|
| `verify-manual-recorder.mjs` | tab-iframe 型（主 frame 侧栏 + 子 iframe 功能页） | **13/13** |
| `verify-manual-recorder-spa.mjs` | 纯 SPA（主 frame 内路由切换） | **8/8** |
| `verify-manual-recorder-real.mjs` | **真实线上系统**（demo.ruoyi.vip，tab-iframe） | **9/9** |
| `verify-manual-frontend.mjs` | 前端真实浏览器 + 真实后端 HTTP | **15/15** |

### 实测暴露并修复的 3 个「只在真机现形」的缺陷
1. **落地判据漏「可见 iframe src 变」** → tab-iframe 型系统点菜单（改 iframe src，
   数量/URL/指纹都不变）被**判死** → 补第四信号。
2. **iframe 重载后录制器丢失** → 点菜单让 iframe 整页重载 → 重载后 iframe 内点击录不到
   → 新增 `addInitScriptString`（字符串形式，免疫 keepNames），注册为初始化脚本。
3. **按钮快照采错页面 + 子 frame 按钮被误判成菜单** → 主 frame 采到的是侧栏/顶栏；
   子 frame 局部视口小 → 元素都「贴边」→ 被判成导航区 → 动作语义丢失
   → 改为**穿透可见同源 iframe** 采集 + **子 frame 内不做导航区判定** + 两处几何阈值完全对齐。

### 门禁
engine-mcp **163/163** · stage-explore **86/86** · contracts **147/147** ·
app（本次相关）**29/29**（pendingHierarchy 25 + manualE2E 4）· 全量 `tsc --noEmit` 0 错 ·
改动文件 lint 零新增（server.ts 的 6 个为既有，已用基线对比确认）。

### 已知边界（如实记录，未修）
- **同名菜单在不同父下** → 按 label 定位父节点会有歧义（自动探索树里已有「系统管理 > 用户管理」
  时，人工补录的同名根节点其按钮可能被挂到前者下）。文案相同无法区分，需人工在树里调整。
- **顶栏若只有图标按钮而无链接** → 其按钮会被采为功能点（`excludeGlobalNav` 要求区域内
  ≥3 个菜单型子项）。**自动探索同口径**，非人工探索独有。
- 「平台自开浏览器 → 真人点击 → 停止录制」这条**内置链路**仍需人参与（浏览器实例不受
  自动化控制）；本轮以「同一段录制器脚本 + 真实浏览器真实点击」覆盖其全部逻辑。
