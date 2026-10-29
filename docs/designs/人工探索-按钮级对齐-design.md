# 设计文档 · 人工探索「按钮级对齐」（第一次探索变更同步）

| 项 | 值 |
|---|---|
| 阶段 | Superpowers Phase 1 — Brainstorming（**需求已拍板，未写代码**） |
| 日期 | 2026-10-26 |
| 触发 | 用户诉求：「人工探索要人工点击菜单后取到菜单和按钮，支持采集人工点击的按钮，需要去重；第一次探索功能变更，人工探索需要同步变更」 |
| 依据 | `docs/designs/人工补充-两段式-design.md`（已签收，两段式形态不变）+ `docs/explore-precision-redesign.md` §9（第一次探索边界反转）+ `docs/EXPLORATION_REDESIGN_OVERVIEW.md` |
| 状态 | **待用户签收**（签收后进入 Phase 3 写 plan.md） |
| 铁律 | HARD RULE #0（零系统指纹）· HARD RULE #1（改动即提交/即补测试/交付前实跑） |

---

## 1. 需求陈述（用户原话 + 已拍板）

> 人工探索要人工点击菜单后，取到菜单和按钮；支持采集人工点击的按钮；需要进行去重。
> 目前第一次探索功能变更，人工探索需要同步变更。

**拍板记录（2026-10-26）**：

| # | 决策点 | 结论 |
|---|---|---|
| Q1 | 人工点菜单后，页面里的按钮怎么收？ | **自动抽全页 + 人工点的都收** |
| Q2 | 去重按什么算重？ | **同父 + 同名 才算重**（不同页面的同名按钮各自保留） |
| Q3 | 「第一次探索变更」同步哪几项？ | **对齐第一次探索的按钮级颗粒度**：`用户管理(page) > 添加/修改(action)`（详 §5） |
| Q4 | 弹窗里的按钮怎么归属？ | **归到触发它的那个菜单下**（不另建 page） |
| Q5 | 全量按钮的采集时机？ | **点击后即时快照**（在人工当时看到的那一页里直接抽，不重放导航） |
| Q6 | 要不要做「部件剔除」？ | **要：真落地才算菜单**（点「全屏」「消息」这类部件 → 只记点击，不产节点、不产按钮） |
| Q7 | 采集到的大量条目怎么进树？ | **保留待入树列表，按菜单分组**（保留一键「全部入树」） |

---

## 2. 现状核对（代码为准，不凭文档）

### 2.1 人工探索 = 「人工补充」两段式

| 环节 | 现状位置 | 行为 |
|---|---|---|
| 开启 | `packages/app/src/screens/Explore.tsx:475` | → `POST /api/store/explore/start-recording`，复用**登录阶段接管浏览器**（`stage-login/index.ts:94 getTakeoverEngine`） |
| 录制 | `packages/orchestrator/server.ts:649-805` | 注入 `window.__tpClicks` 捕获器；逐次记录 `url/text/selector/timestamp/kind(menu\|action)/domLevel/menuPath/parentMenu/actionKind` |
| 层级 | `packages/app/src/services/pendingHierarchy.ts` | 按 `menuPath`（真实 ul/li 祖先链）建父子，与点击顺序无关（已修「点击顺序=层级」串深链问题） |
| 入树 | `Explore.tsx:596` → `POST /api/store/promote-manual` → `stage-explore/index.ts:107 mergeManualSupplement` | 走冻结契约，带 URL/type，落库 |

### 2.2 已确认的三处真实缺陷（本次要修）

| # | 缺陷 | 位置 | 后果 |
|---|---|---|---|
| D1 | **全量按钮不采**：人工点菜单只记菜单本身，页面里的按钮要人一个一个点才收 | `server.ts:763-802` capture 逻辑 | 人工探索产出只有 page 级，颗粒度落后第一次探索一个层级 |
| D2 | **去重口径过宽**：后端「全树同名即跳过」 | `stage-explore/index.ts:133 labelExists` | 两个页面各有一个「新增」，补录第二个被**无声吞掉**（不报错、不提示） |
| D3 | **字段未对齐**：人工 action 节点丢失 `actionKind/actionSelector/actionText` | `stage-explore/index.ts:144-155` 建节点处 + 契约 `ClickStep` 无这些字段 | 人工节点进用例阶段时，动作语义要重新猜；与自动探索节点不同构 |

### 2.3 第一次探索侧的两处未闭环（要同步）

| # | 事项 | 状态 |
|---|---|---|
| E1 | **内容指纹缺陷**：落地判定取 `body.innerText.slice(0,300)`，而导航区文本通常排在 body 最前 → 前 300 字几乎全是导航文本 → 内容区变化落在窗口外 → 指纹不变 → `landed=false` → **真菜单被误杀** | `engine-mcp/src/menu-explorer.ts:891 pageFingerprint`；修复版已写好在 `engine-mcp/src/page-probe.ts:105 getContentFingerprintScript()`，**但未接线** |
| E2 | **按钮抽取脚本两份实现**：`stage-explore/pageActionExplorer.ts:74` 与 `engine-mcp/page-probe.ts:139` 各一份，后者多了 `excludeGlobalNav`（iframe 场景必需）与 frame 区分 | 两份会漂移；iframe 系统按前一份采会**把内容区整块误判成侧栏 → 按钮全灭** |

> 另：`engine-mcp/src/menu-explorer.ts` 已有未提交改动（顶栏部件判定 / 跨容器方向约束 / 认领项同容器约束），`engine-mcp/src/page-probe.ts` 与 `src/autohub/` 为未跟踪文件。本设计不推翻这些改动。

---

## 3. 目标产物形态

人工探索产出的树，与第一次探索**同构**：

```
系统管理 (module)
└─ 用户管理 (page)          ← 人工点菜单得到
   ├─ 添加 (action)          ← 自动抽全页得到
   ├─ 修改 (action)          ← 自动抽全页得到
   └─ 导出 (action)          ← 自动抽全页得到
```

人工亲手点过的按钮（含弹窗内的）同样落为 `action` 子节点，**归属触发它的那个菜单**（Q4）。

**节点字段对齐（ModuleNode 契约字段，@frozen 不改语义）**：

| ModuleNode 字段 | 人工探索产出 | 第一次探索产出 | 对齐要求 |
|---|---|---|---|
| `type` | menu→`page` / button→`action` | `page` / `action` | ✅ 已一致 |
| `url` | 真实落地 URL | 页面 URL | ✅ 已一致 |
| `actionKind` | 录制器按通用动词分类 | `classifyActionType` | ⚠ **需补**（D3）——两处必须用**同一份词表** |
| `actionSelector` | 元素稳定选择器 | 元素稳定选择器 | ⚠ **需补**（D3） |
| `actionText` | 按钮原文 | 按钮原文 | ⚠ **需补**（D3） |
| `status` | `covered` | `covered` | ✅ 已一致 |
| `manuallyAdded` | `true` | `false` | ✅ 已一致（且质量闸门已排除人工节点） |

> `actionKind/actionSelector/actionText` 在 `ModuleNode` 上**已存在**（契约 v1.0 已有），缺的是**契约 `ClickStep` 侧没有承载它们的字段**，以及 `mergeManualSupplement` 建节点时没写。修法 = `ClickStep` 加**可选**字段（沿用 v1.1 加 `kind/parentMenu/menuUrl` 的既有做法），不改既有字段语义。

---

## 4. 详细规则

### 4.1 采集时机（Q5：点击后即时快照）

```
人工点击（主 frame 或 iframe 内）
  → capture 记录原始点击（kind 判定沿用现有几何判据）
  → 若判定为「菜单项」：
       ① 等渲染稳定
       ② 落地判定（§4.2）
       ③ 落地 → 在**当时那个页面**内跑一次全量按钮抽取 → 按钮条目
       ④ 未落地 → 只记一次点击，**不产节点、不产按钮**（Q6）
```

**为什么即时快照而不是停止录制后重放导航**：
- 采到的就是人工当时看到的那一页（含当时展开的下拉、当时的弹窗上下文），零副作用；
- 重放导航会落到不同状态（弹窗已关、tab 已切、筛选条件丢失）→ 采到的东西与人工看到的不符。

### 4.2 落地判定（Q6：真落地才算菜单）

**判据（与第一次探索同口径，行为维度）** —— 任一成立即判「落地」：

| # | 信号 | 说明 |
|---|---|---|
| ① | 主 frame URL 变化 | 真跳页 |
| ② | 出现新的可见 iframe（src 变化） | tab 型系统（功能页在 iframe 里），主 URL 不变但确实换页 |
| ③ | **内容区指纹变化** | 同页切换视图；指纹用 `page-probe.getContentFingerprintScript()`（聚焦内容区、排除导航区、全量散列、数字骨架化） |

⚠ **指纹必须用 E1 的修复版**，不能用现有的 `body.innerText.slice(0,300)` —— 否则导航区文本一长就恒判「未落地」，真菜单被误杀（这正是第一次探索已暴露的缺陷，人工探索不能重蹈）。

**「未落地」= 判定为 UI 部件** → 只保留一条点击痕迹供人看，不产菜单节点、不产按钮。

### 4.3 归属（Q4）

| 场景 | 归属 |
|---|---|
| 页面内按钮（自动抽全页） | 挂在该页 `page` 下 |
| 人工点的页面内按钮 | 同上 |
| 人工点的**弹窗内**按钮 | 挂在**触发它的那个菜单**下（不另建 page） |
| 人工在**菜单区域外**的点击（如顶栏头像、下拉项） | 不产功能点 |

### 4.4 去重（Q2：同父 + 同名）

**去重键 = `(父节点标识, 节点名)`**

| 层 | 规则 |
|---|---|
| 采集层 | 同一页快照内，`actionKind + 原文` 相同 → 合一条（与第一次探索 `rawActionsToSpecs` 口径一致） |
| 列表层 | 待入树列表内，同菜单下同名 → 标「已去重」，不重复展示 |
| 入树层 | `mergeManualSupplement` 改为**同父下同名**才跳过；跨父同名**必须保留**（修 D2） |
| 人工 vs 自动 | 人工补的按钮与自动已采到的按钮，按「同父 + 同名」合并为一条，**人工标记保留**（`manuallyAdded=true`），不产生重复行 |

⚠ 与现有实现差异：现 `labelExists` 是**全树**扫描同名 → 必须收窄到「目标父节点的直接子节点」。

### 4.5 待入树列表（Q7）

- 保留两段式：**录制 → 待入树列表 → 选中模块树某行 → 入树**；
- 列表**按菜单分组折叠**（避免一次几十条爆屏）；
- 保留 `[入树]` / `[全部入树]` / `[修改]` / `[忽略]`；
- 持久化不变（后端 `pending_trees` 表）；
- 录制步数上限保护（沿用 design 提议的 300 步上限）。

---

## 5. 与第一次探索的同步清单（Q3）

| # | 同步项 | 落点 | 为什么必须同步 |
|---|---|---|---|
| S1 | **内容指纹修复**：落地判定改用 `page-probe.getContentFingerprintScript()` | `engine-mcp/src/menu-explorer.ts:891 pageFingerprint` | 人工探索的落地判定（§4.2）直接复用它；修 E1 |
| S2 | **按钮抽取脚本单一真源**：删除 `stage-explore/pageActionExplorer.ts` 内重复实现，改为引用 `engine-mcp/page-probe.ts` | `stage-explore/src/pageActionExplorer.ts` → 引用 engine-mcp | 消除 E2 两份漂移；iframe 场景必须用 `excludeGlobalNav=false` 分支 |
| S3 | **动作词表单一真源**：`classifyActionType` 只保留 engine-mcp 一份，stage-explore 与录制器都引用它 | `engine-mcp/src/page-probe.ts:337` | D3 的前提：人工与自动的动作语义必须同源 |
| S4 | **人工节点字段对齐**：契约 `ClickStep` 加可选 `actionKind/actionSelector/actionText`；`mergeManualSupplement` 建节点时写入 | `contracts/src/types/ManualSupplement.ts` + `stage-explore/src/index.ts:144` | 修 D3，人工/自动节点同构 |
| S5 | **去重口径统一**：人工补的与自动采的按「同父 + 同名」合并 | `stage-explore/src/index.ts:133` + 前端 `Explore.tsx:52 pathExistsInTree` | 修 D2，两侧去重规则一致 |

**同步后的一致性承诺**：同一系统，人工探索与第一次探索产出的树**结构同构、字段同构、去重同规则** → 用例阶段可统一处理，无需区分来源。

---

## 6. 关键技术风险（动手前必须解决）

| # | 风险 | 说明 | 拟处置 |
|---|---|---|---|
| R1 | **iframe 内的人工点击收不到** | 现有 capture 只注入**主 frame**（`server.ts:649` → `engine.evaluate` → `page.evaluate`）。跨 frame 的事件**不冒泡到父 document** → iframe 功能页里的按钮人工点了也录不到 | 录制器需**逐 frame 注入**（`page.frames()`），并区分主/子 frame；`page-probe` 的 `excludeGlobalNav` 参数正是为此准备 |
| R2 | **iframe 场景按钮全灭** | 用主 frame 视口做几何剔除，iframe 内元素几乎都「贴边」→ 内容区整块被判成侧栏 → 按钮采到 0 | 子 frame 一律走 `excludeGlobalNav=false`（改用 ARIA 导航语义保守排除） |
| R3 | **人工点「删除/清空」会真执行** | capture 监听不阻止默认行为，人工点写操作 → 真删数据 | 录制阶段**只监听不改变行为**是人工操作的本质；但需在 UI 上明确提示「录制期间的操作会真实生效」，并保留危险词提示 |
| R4 | **人工点的弹窗按钮与自动抽的全页按钮重复** | 弹窗打开后按钮进 DOM，人工点它 → 与快照条目重复 | 统一按「同父 + 同名」合并（§4.4） |
| R5 | **`manuallyAdded` 影响质量闸门** | `assertActionGranularity` 已排除 `manuallyAdded` 节点 | ✅ 现状已处理（`stage-explore/index.ts:238`），无需改动 |
| R6 | **契约 @frozen** | 需给 `ClickStep` 加字段 | 只加**可选**字段，不改既有字段语义；补契约测试（沿用 v1.1 的做法） |

---

## 7. 验收标准（判定「还差多少」的唯一依据）

1. **点菜单取到菜单和按钮**：人工点一个菜单 → 待入树列表出现该菜单（page）+ 该页按钮（action），形态 `用户管理 > 添加/修改`。
2. **人工点的按钮也收**：人工点页面内按钮 → 出现对应 action 条目。
3. **弹窗按钮归属正确**：点「新增」弹窗 → 弹窗内按钮归到该菜单下，不另建 page。
4. **部件不产节点**：点顶栏「全屏」这类不落地项 → 只记点击，不产菜单/按钮节点。
5. **跨页同名不误杀**：A 页「新增」、B 页「新增」→ 两条都在。
6. **同父同名去重**：同菜单下重复采到同名按钮 → 合并为一条，标「已去重」。
7. **字段对齐**：人工 action 节点带 `actionKind/actionSelector/actionText/url`，与自动节点同构。
8. **iframe 系统可用**：功能页在 iframe 的系统（tab 型）→ 人工点 iframe 内按钮能录到、该页按钮能抽到。
9. **持久化**：刷新页面 + 重启后端，待入树列表与已入树节点仍在。
10. **实跑验证**：真实系统跑通，逐项验证**页面 / 按钮 / 数据 / 报错**四项；门禁 `pnpm typecheck / lint / test / verify` 全绿。

---

## 8. 明确不做（避免范围蔓延）

- 不改两段式交互骨架（录制 → 待入树 → 选中行入树）——Q7 已确认保留。
- 不做「零操作自动补录」——人工探索就是要人点。
- 不引入 AI 推断归属——用结构 + 几何 + 行为判据（Q2 靠「同父+同名」，不靠语义猜测）。
- 不碰 `contracts` 既有字段语义，只加可选字段。
- 不写死任何系统 / 框架 / 域名的判据。
