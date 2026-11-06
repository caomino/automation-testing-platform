/**
 * @file types.ts
 * @description engine-mcp DOM 语义抽象层类型 — 框架无关，只读标准 HTML 语义
 * @frozen v1.0 — 适配 95% 系统的核心抽象，类型只允许加可选字段
 */
import type { ModuleNode, CaseRow, ExecutionStepResult, ScreenshotRef, ExploredElement, ContainerState, UncoveredItem } from '@test-platform/contracts';
import type { AIClient } from '@test-platform/infra-ai';

/** 语义化 DOM 节点（不依赖 Vue/React/jQuery，只读标准 HTML 语义；70 项矩阵落点） */
export interface SemanticNode {
  /** 标签名（div/button/input/table/a/form/select/li...） */
  tag: string;
  /** aria role（如有） */
  role?: string;
  /** 可见文本（截断至 200 字） */
  text?: string;
  /** 表单 DOM name（仅原生 name 属性，不含 aria-label/title，避免与可读标签混淆） */
  name?: string;
  /** aria-label 独立字段（与 name 分离，优先作为可读标签） */
  ariaLabel?: string;
  /** 关联 <label> 文本（控件被 label 包裹或 for 关联） */
  labelFor?: string;
  /**
   * 显式关联标签文本（`<label for="控件id">` 的文本）。
   * 与 `labelFor`（包裹式 closest）分离：后台表单大量用 for 关联而非包裹，
   * 只认包裹会��字段名退化为 DOM token。**只在原优先级链全空时兜底**（批次 B，2026-10-27）。
   */
  labelByFor?: string;
  /** aria-labelledby 引用元素的文本（无障碍标准关联，同样仅作兜底） */
  labelByAria?: string;
  /** 是否为表格行选择类复选框（btSelectAll/btSelectItem 等），应排除出表单字段采集 */
  isSelectionControl?: boolean;
  /** input/select/button 类型 */
  type?: string;
  /** input placeholder 文本 */
  placeholder?: string;
  /** 稳定 CSS selector（优先 id → data-* → 位置路径） */
  selector: string;
  /** href（链接） */
  href?: string;
  /** 子节点 */
  children: SemanticNode[];
  /** 视口矩形 */
  rect?: { x: number; y: number; w: number; h: number };
  /** 是否可交互（点击/输入/选择） */
  interactive: boolean;
  /** 是否数据写操作控件（input/textarea/提交按钮等；只读模式红线禁用） */
  isDataControl: boolean;

  // —— @T3 字段约束语义（只读抽取，不写数据） —— //
  /** 是否必填（required / aria-required / * 标记） */
  required?: boolean;
  /** 最小长度（minlength 属性或校验规则） */
  minLength?: number;
  /** 最大长度（maxlength 属性） */
  maxLength?: number;
  /** 数值最小值（min 属性） */
  minimum?: number;
  /** 数值最大值（max 属性） */
  maximum?: number;
  /** 格式正则（pattern 属性 / aria 描述 / data-rule） */
  pattern?: string;
  /** 枚举可选项（select option / radio / checkbox-group 文本） */
  options?: string[];
  /** 是否多选（multiple 属性） */
  multiple?: boolean;
  /** 是否只读（readonly 属性） */
  readonly?: boolean;
  /** 是否禁用（disabled 属性） */
  disabled?: boolean;
  /** 当前选中状态（checkbox/radio 等） */
  checked?: boolean;
  /** 只读状态采集的实际 DOM 语义；不作为通用 contracts 输出。 */
  ariaHasPopup?: string;
  safeReadOnlyOpener?: boolean;
  /** 表格列头（仅 tag=TABLE 节点） */
  columns?: string[];
  /** 当前页可见行数（仅 tag=TABLE 节点） */
  rowCount?: number;
  /** 是否有分页（含分页控件/文本） */
  hasPagination?: boolean;
  /** 分页信息文本（如 "第 1/10 页"） */
  paginationInfo?: string;
  /** 是否有排序（表头 sortable / aria-sort） */
  hasSorting?: boolean;
  /** 可排序列 */
  sortableColumns?: string[];
  /** 是否有筛选（筛选区/筛选按钮） */
  hasFilter?: boolean;
  /** 筛选字段名 */
  filterFields?: string[];
  /** 是否为虚拟列表 */
  isVirtualList?: boolean;
  /** 已安全读取到的嵌套容器 */
  containers?: ContainerState[];
  /** 无法安全读取的语义边界 */
  uncovered?: UncoveredItem[];
}

/** 一次受保护的只读点击结果。blocked/unsupported 时调用方不得继续采集该状态。 */
export interface ReadOnlyClickResult {
  status: 'performed' | 'blocked' | 'unsupported';
  beforeUrl?: string;
  afterUrl?: string;
  reason?: string;
  writeRequest?: { method: string; url: string };
  download?: boolean;
}

export type ReadOnlyClickPurpose = 'action' | 'sample' | 'container';

/** 浏览器原子命令 */
export type BrowserCommand =
  | { kind: 'navigate'; url: string }
  | { kind: 'click'; selector: string }
  | { kind: 'fill'; selector: string; value: string }
  | { kind: 'select'; selector: string; value: string }
  | { kind: 'press'; selector: string; key: string }
  | { kind: 'wait'; selector: string }
  | { kind: 'screenshot'; path: string }
  | { kind: 'dom'; selector?: string };

/** 引擎类型：mcp（通过 @playwright/mcp 代理）| direct（Playwright 直连） */
export type EngineType = 'mcp' | 'direct';

/** 引擎配置 */
export interface EngineConfig {
  /** 引擎类型：mcp（通过 MCP 工具）| direct（Playwright 直连） */
  engineType?: EngineType;
  /** 无头模式 */
  headless: boolean;
  /** 浏览器可执行路径（复用已装 chromium；缺省由 Playwright 自动定位） */
  executablePath?: string;
  /** 视口 */
  viewport?: { width: number; height: number };
  /** 超时（ms） */
  timeoutMs?: number;
  /** 只读探索模式：禁止任何数据写操作（陕西人大红线） */
  readOnly?: boolean;
  /** 人为接管登录的可见浏览器（遇验证码/SSO 时人在同一浏览器补完） */
  manualTakeover?: boolean;
  /** MCP Server 启动命令（仅 engineType=mcp 时生效） */
  mcpCommand?: string;
  /** MCP Server 启动参数（仅 engineType=mcp 时生效） */
  mcpArgs?: string[];
  /** Playwright Storage State（包含 cookies、localStorage 等会话信息） */
  /** 用于在不同阶段（Login -> Explore -> Feature -> Case）之间复用登录状态 */
  storageState?: PlaywrightStorageState;
  /** 所属子系统 ID（探索产出 ModuleNode 的 subsystemId 来源） */
  subsystemId?: string;
  /** 系统 ID（探索产出 ModuleNode 的 system 根节点标识） */
  systemId?: string;
  /** 可选 AI 客户端：仅在调用方显式注入时启用（受应用层 AI 开关门控），不注入则纯结构化探索 */
  ai?: AIClient;
  /** @新增 只读点击安全策略：strict=仅放行 a[href]/dialog/safe-opener（默认）；allow_all=放行所有非写操作按钮（新增/详情/查询等），仍拦截提交/保存/删除/导出/导入/审核等写操作与危险导航 */
  readOnlyClickPolicy?: 'strict' | 'allow_all';
  /** @新增 真实页直点模式：跳过只读沙箱副本，直接在当前（用户可见的登录浏览器）页面上点击 ——
   *  用于用例生成的二次探索：用户需亲眼看到"像人一样点菜单/点按钮"，页面保持真实渲染。
   *  安全不依赖沙箱：写操作词按钮硬拦截 + 点击期间 route 拦截写请求 + 客户端写入守卫 + 下载/弹窗拦截照常生效。 */
  clickOnLivePage?: boolean;
  /** @新增 playwright-mcp 长驻 HTTP 服务地址（stdio 在 Windows 有管道死锁，默认 http://localhost:8931/mcp） */
  mcpHttpUrl?: string;
  /** @新增 连接已运行浏览器（用户 Chrome / agent-browser）的 CDP 端点：复用其已登录会话，免验证码独立开窗 */
  cdpUrl?: string;
  /** @新增 单次 MCP 工具调用的超时（ms）。
   *  浏览器通道已死时 `browser_snapshot` 会挂到 SDK 默认的 90s；
   *  该值让单次调用更快失败，调用方（编排器）能及时回落而非整段被总预算掐断。 */
  mcpToolTimeoutMs?: number;
}

/** Playwright Storage State 类型定义 */
export interface PlaywrightStorageState {
  cookies: Array<{
    name: string;
    value: string;
    domain: string;
    path: string;
    expires: number;
    httpOnly: boolean;
    secure: boolean;
    sameSite: 'Strict' | 'Lax' | 'None';
  }>;
  origins: Array<{
    origin: string;
    localStorage: Array<{
      name: string;
      value: string;
    }>;
  }>;
}

/** MCP 引擎接口（冻结）— 所有 stage 经此控制浏览器 */
export interface McpEngine {
  /** 启动浏览器 */
  launch(): Promise<void>;
  /** 导航 */
  navigate(url: string): Promise<void>;
  /** DOM 语义抽象：抓取当前页语义化节点树（框架无关） */
  extractSemanticDom(rootSelector?: string): Promise<SemanticNode[]>;
  /** 探索：返回模块树（供 stage-explore 消费） */
  exploreModules(): Promise<ModuleNode[]>;
  /** 二次探索：提取指定 URL 页面的可交互元素（供 stage-case 生成真实用例） */
  extractPageElements(url?: string): Promise<ExploredElement[]>;
  /** 执行单条浏览器命令 */
  runStep(cmd: BrowserCommand): Promise<ExecutionStepResult>;
  /**
   * 仅供证据采集使用的点击。实现必须在点击前核验 DOM 语义，并在窗口内阻止写请求与下载。
   * 缺省代表该引擎不具备可证明的只读点击能力，采集器必须不点击。
   */
  runReadOnlyClick?(selector: string, purpose: ReadOnlyClickPurpose): Promise<ReadOnlyClickResult>;
  /** 执行一条用例（解析步骤/操作，供 stage-execute 消费） */
  runCase(row: CaseRow): Promise<ExecutionStepResult[]>;
  /** 截图 */
  screenshot(path: string): Promise<ScreenshotRef>;
  /** 获取当前 Storage State（用于跨阶段会话复用） */
  getStorageState(): Promise<PlaywrightStorageState>;
  /** 获取当前页面 URL */
  getCurrentUrl(): Promise<string>;
  /** 提取当前会话 Cookie（登录后捕获，供跨子系统复用门户会话） */
  getSessionCookies(): Promise<string[]>;
  /** 提取当前会话请求头（含鉴权头，供复用） */
  getSessionHeaders(): Promise<Record<string, string>>;
  /** 提取当前会话 Token（localStorage/sessionStorage，供复用） */
  getSessionTokens(): Promise<string[]>;
  /**
   * 抓取当前页面全部 localStorage + sessionStorage（任意 key，不限固定白名单）。
   * 用于跨重载会话保持：context.storageState() 不抓取 sessionStorage，而 sessionStorage
   * 在完整 page.goto 重载后必然清空且无法靠外部回灌恢复，故需本方法额外捕获。
   */
  getAllStorageTokens(): Promise<Array<{ storage: 'local' | 'session'; name: string; value: string }>>;
  /**
   * 注册页面初始化脚本：在每次导航/页面脚本执行前注入，可在 SPA 启动前写回会话存储，
   * 从而跨重载无失真恢复登录态（含 sessionStorage）。arg 作为唯一参数传入脚本。
   */
  addInitScript(fn: (arg?: unknown) => void, arg?: unknown): Promise<void>;
  /**
   * 注册**字符串形式**的初始化脚本（每次导航 / **每个 frame** 加载前注入）。
   *
   * ## 为什么需要字符串版本（2026-10-26 人工探索「按钮级对齐」真实浏览器实测发现）
   * 人工录制器必须注入到**每个 frame 且每次加载都注入**：
   *   · 跨 frame 的 DOM 事件不冒泡到父 document → 只注入主 frame 则 iframe 内点击录不到；
   *   · tab-iframe 型系统点菜单会让 iframe **整页重载** → 之前注入的脚本随之丢失
   *     → 重载后的 iframe 内的人工点击又录不到（真实浏览器实测暴露此缺陷）。
   * `addInitScript(fn)` 只接受**函数** → 会被 esbuild(keepNames) 注入 `__name(...)`
   *   而浏览器内无该 helper → ReferenceError → 静默失效（历史上踩过）。
   * 故本方法接受**纯字符串**（Playwright 的 `{ content }` 形式）→ 天然免疫该问题。
   */
  addInitScriptString?(src: string): Promise<void>;
  /** 注入复用会话（将门户会话的 cookies/headers/tokens 应用到当前上下文，实现跨子系统复用） */
  applySession(state: { cookies: string[]; headers?: Record<string, string>; tokens?: string[] }): Promise<void>;
  /** 等待指定毫秒数（用于 SPA 渲染/页面跳转等待） */
  waitForTimeout(ms: number): Promise<void>;
  /** 在页面上下文执行任意表达式（用于人工补录点击录制等场景） */
  evaluate<T = any>(fn: string | ((...args: any[]) => T), ...args: any[]): Promise<T>;
  /**
   * 在**每个 frame**（主 frame + 全部子 iframe）里执行同一段表达式，返回逐 frame 的结果。
   *
   * ## 存在的原因（人工探索「按钮级对齐」2026-10-26）
   * `evaluate` 只作用于**主 frame**。而「人工点菜单」这套录制必须解决一个硬问题：
   * **跨 frame 的事件不冒泡到父 document** → 只在主 frame 挂 click 监听器的话，
   *   iframe 型系统（tab-iframe / AdminLTE 类）里人工点 iframe 内的按钮，**根本录不到**。
   *   且 iframe 内的内容区**不能用主 frame 视口**做几何剔除（局部视口极小 → 全被当成侧栏）。
   *
   * ## 契约
   *  · 返回数组**按 frame 顺序**给出 `{ url, isMain, result }`；
   *  · 跨域 / 已卸载 frame → 该项 `result` 为 `undefined`，**不抛错**（调用方自行容错）；
   *  · 可选方法：未实现时调用方应退回只处理主 frame。
   */
  evaluateInFrames?<T = any>(
    fn: string | ((...args: any[]) => T),
    ...args: any[]
  ): Promise<Array<{ url: string; isMain: boolean; result: T | undefined }>>;
  /** 关闭 */
  close(): Promise<void>;
}

/**
 * 会话捕获/注入引擎接口 — 扩展 McpEngine，确保会话管理方法可用
 * 所有真实引擎（PlaywrightEngine / McpPlaywrightAdapter）均实现此接口
 */
export interface SessionCapableEngine extends McpEngine {
  getSessionCookies(): Promise<string[]>;
  getSessionHeaders(): Promise<Record<string, string>>;
  getSessionTokens(): Promise<string[]>;
  applySession(state: { cookies: string[]; headers?: Record<string, string>; tokens?: string[] }): Promise<void>;
  /** 检查当前页面是否有登录表单（可选，用于会话复用判断） */
  hasLoginForm?(): Promise<boolean>;
  /** 导航并确保会话有效：先检查已登录，再应用保存的会话（可选，用于会话复用） */
  ensureSession?(
    url: string,
    sessionState?: { cookies?: string[]; headers?: Record<string, string>; tokens?: string[] }
  ): Promise<{ loggedIn: boolean; method: 'reuse' | 'applied' | 'anonymous' }>;
}

/**
 * 浏览器捕获引擎接口 — 扩展 SessionCapableEngine，支持 URL/标题/导航路径捕获
 * 用于子系统 URL 浏览器捕获场景（项目管理 → 子系统类型 → 打开浏览器捕获）
 */
export interface CaptureEngine extends SessionCapableEngine {
  /** 获取当前页面标题 */
  getCurrentTitle(): Promise<string>;
  /** 获取导航路径（从父门户到当前页面的 URL 列表） */
  getNavigationPath(): Promise<string[]>;
}

// --- MCP 适配器扩展类型 ---

/** @playwright/mcp 工具名 */
export type McpToolName =
  | 'browser_navigate'
  | 'browser_navigate_back'
  | 'browser_navigate_forward'
  | 'browser_reload'
  | 'browser_snapshot'
  | 'browser_click'
  | 'browser_hover'
  | 'browser_drag'
  | 'browser_type'
  | 'browser_fill_form'
  | 'browser_select_option'
  | 'browser_check'
  | 'browser_uncheck'
  | 'browser_press_key'
  | 'browser_wait_for'
  | 'browser_tabs'
  | 'browser_handle_dialog'
  | 'browser_take_screenshot'
  | 'browser_cookies'
  | 'browser_cookies_set'
  | 'browser_localstorage_get_all'
  | 'browser_localstorage_set'
  | 'browser_storage_state'
  | 'browser_network_requests'
  | 'browser_evaluate'
  | 'browser_console_messages';

/** MCP 工具调用参数（通用） */
export interface McpToolCallParams {
  [key: string]: unknown;
}

/** MCP 工具调用结果 */
export interface McpToolCallResult {
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
}

/** browser_snapshot 返回的节点条目 */
export interface McpSnapshotEntry {
  /** ref 标识（如 e15） */
  ref: string;
  /** 元素描述（如 'button "Submit"'） */
  description: string;
  /** 是否可交互 */
  interactive: boolean;
  /** 元素类型 */
  element?: string;
}

export type { ExploredElement };
