/**
 * @file ManualSupplement.ts
 * @description 人工补录数据类型 — 探索阶段人工补充
 * @contract ExploreInput.manualSupplement
 * @frozen v1.0（v1.1 追加**可选**字段 `kind`/`parentMenu`/`menuUrl`；v1.2 追加**可选**字段
 *              `actionKind`/`actionSelector`/`actionText`/`pageActions`，向后兼容，未改动既有字段语义）
 */
import type { ActionKind } from './TestDesign';

/** 人工点击路径记录 */
export interface ClickPath {
  /** 点击序列 */
  steps: ClickStep[];
  /** 归属模块（自动推断或人工选择） */
  inferredModule: string;
  /** 置信度（0-1） */
  confidence: number;
  /**
   * v1.1 新增（可选）：该菜单页自身 URL（与 steps 内按钮的 url 区分开）
   * @since 2026-09-21 「人工补充最小颗粒度到按钮/功能」需求
   */
  menuUrl?: string;
}

/** 页面内按钮快照条目（人工点菜单时**就地采集**到的该页真实按钮，detect-only 不点击） */
export interface PageActionSnapshot {
  /** 按钮可见文字 */
  text: string;
  /** 按钮稳定选择器（用例阶段靠它二次定位） */
  selector: string;
  /** 按钮所在页面的真实落地 URL */
  url?: string;
  /** 动作语义（与 ModuleNode.actionKind 同一枚举、同一词表） */
  actionKind?: ActionKind;
  /** 归一化动作标签（如「新增」「导出」） */
  actionLabel?: string;
}

/** 单次点击步骤 */
export interface ClickStep {
  /** 点击元素的 CSS selector 或文字描述 */
  selector: string;
  /** 元素可见文字 */
  text: string;
  /** 页面 URL */
  url: string;
  /** 时间戳 */
  timestamp: number;
  /**
   * v1.1 新增（可选）：本次点击的类别
   * - `menu`   = 导航菜单项（决定「归属哪个菜单」）
   * - `action` = 页面内按钮/功能（人工补充的**最小颗粒度**，入树为 `type='action'`）
   */
  kind?: 'menu' | 'action';
  /** v1.1 新增（可选）：`kind='action'` 时，该按钮/功能**归属的菜单名** */
  parentMenu?: string;
  /**
   * v1.2 新增（可选）：动作语义 —— 与 `ModuleNode.actionKind` 同源同枚举。
   * @since 2026-10-26 「人工探索按钮级对齐」：使人工产出的 action 节点与
   *        自动探索产出的 action 节点**字段同构**，用例阶段无需重新猜测语义。
   */
  actionKind?: ActionKind;
  /** v1.2 新增（可选）：动作元素稳定选择器 —— 与 `ModuleNode.actionSelector` 同义 */
  actionSelector?: string;
  /** v1.2 新增（可选）：动作原文 —— 与 `ModuleNode.actionText` 同义 */
  actionText?: string;
  /**
   * v1.2 新增（可选）：`kind='menu'` 时，该菜单落地页**就地采集**到的页面内按钮快照。
   *
   * 用途：人工只需点一次菜单，平台即在**人工当时看到的那一页**内直接读 DOM
   * （detect-only，绝不点击按钮），把该页真实按钮全量收下 —— 与自动探索的按钮级
   * 颗粒度对齐，无需人工逐个点按钮。
   */
  pageActions?: PageActionSnapshot[];
  /**
   * v1.3 新增（可选）：**点击因果**信号 —— 本次点击后**哪个导航容器的项被整体替换**。
   *
   * ## 为什么需要（2026-10-27 真实 OA 形态取证）
   *   有些系统的**顶级导航栏**（顶栏一级菜单）与**二级/三级菜单**（侧栏）
   *   在 DOM 上是**两个平级容器**，既没有嵌套、也不共享祖先 ⇒
   *   `menuPath`（li 祖先链）拿不到父子关系。
   *   但它们之间有**行为上的因果**：
   *   点顶栏「我的办公」→ 侧栏换成「我的流程/已办任务/待办任务」；
   *   点顶栏「项目管理」→ 侧栏换成「项目台账/项目进度/立项审批」。
   *   ⇒ **「点击后哪个容器的项变了」= 父子关系的唯一可靠来源**。
   *
   * ## 字段含义
   *   · `group` —— 被替换的导航容器方位：`top`（顶栏）/ `side`（侧栏）/ `right`（右侧竖条）/ `other`
   *   · `items` —— 该容器**替换后**的项清单（即应归属本次点击菜单的子菜单）
   *
   * ⚠ 纯**结构 + 几何 + 行为**判据，零类名、零文案清单、零系统名。
   */
  navChange?: {
    group: 'top' | 'side' | 'right' | 'other';
    items: string[];
  };
  /**
   * v1.3 新增（可选）：**本项自己所属的导航容器方位**（top/side/right/other）。
   *
   * 与 `navChange.group` 配对使用：前端据此判定
   * 「当前点到的这一项，是不是上一次换组后出现的那一组里的项」
   * ⇒ 若是，则它**归属**那一次点击的菜单（顶级导航栏 ↔ 二三级菜单的父子关系）。
   */
  navGroup?: 'top' | 'side' | 'right' | 'other';
  /**
   * v1.4 新增（可选）：**合成补采**标记。
   *
   * ## 为什么需要（2026-10-28 真实 OA 形态取证）
   *   人工探索是 **detect-only**（只记录「用户点过什么」）。
   *   但系统**默认激活**的一级菜单（如 OA 的「我的办公」）**用户根本不需要点**
   *   —— 进页面它就是激活态 ⇒ 永远不会产生点击记录 ⇒ 模块树里**永远缺失**
   *   （用户实测：二次进入也缺失）。
   *   即使用户去点它，因内容不变会被判 landed=false ⇒ 被前端过滤 ⇒ 同样缺失。
   *
   * 修法：录制器识别导航区的**当前激活项**（组内颜色离群项，零类名/零文案清单），
   * 若它尚未被记录过，就**合成**一条菜单记录（synthetic=true）。
   *
   * ## 语义
   *   · 它就是**当前正在展示**的那一页的入口 ⇒ landed=true（不是 UI 部件）。
   *   · 层级按顶级项处理（根级），其子菜单通过 navChange 归属。
   */
  synthetic?: boolean;
}

/** 人工补充数据（v1.5：两段式 — 弹窗录制 → 待入树列表 → 选中行入树） */
export interface ManualSupplement {
  /** 人工点击路径 */
  clickPath: ClickPath[];
  /** 插入位置 */
  insertPosition: 'above' | 'below' | 'end';
  /** 相对于哪个节点插入（end 时为 null） */
  relativeToNodeId: string | null;
}
