/**
 * @file ExploreSchema.ts
 * @description ExploreInput/Output 的 zod schema（ModuleNode 递归）
 * @frozen v1.0
 */
import { z } from 'zod';
import type { ExploreInput, ExploreOutput } from '../stages/ExploreContract';
import type { ModuleNode } from '../types/ModuleNode';
import { SessionHandleSchema } from './LoginSchema';
import { ActionKindSchema } from './TestDesignSchema';

export const ModuleNodeSchema: any = z.lazy(() =>
  z.object({
    id: z.string(),
    label: z.string(),
    parentId: z.string().nullable(),
    subsystemId: z.string(),
    type: z.enum(['system', 'module', 'page', 'action']),
    status: z.enum(['covered', 'needs_review', 'unexplored']),
    children: z.array(ModuleNodeSchema),
    url: z.string().optional(),
    pageTitle: z.string().optional(),
    evidenceId: z.string().optional(),
    depth: z.number(),
    manuallyAdded: z.boolean().optional(),
    reviewReason: z.string().optional(),
    actionKind: ActionKindSchema.optional(),
    actionSelector: z.string().optional(),
    actionText: z.string().optional(),
  }),
);

/** v1.2 新增（可选）：页面内按钮快照条目（人工点菜单时就地采集到的该页真实按钮） */
export const PageActionSnapshotSchema = z.object({
  text: z.string(),
  selector: z.string(),
  url: z.string().optional(),
  actionKind: ActionKindSchema.optional(),
  actionLabel: z.string().optional(),
});

export const ClickStepSchema = z.object({
  selector: z.string(),
  text: z.string(),
  url: z.string(),
  timestamp: z.number(),
  /**
   * v1.1 新增（**可选**，向后兼容）：本次点击的类别。
   * - `menu`   = 导航菜单项（决定"归属哪个菜单"）
   * - `action` = 页面内的按钮/功能（人工补充的**最小颗粒度**）
   */
  kind: z.enum(['menu', 'action']).optional(),
  /** v1.1 新增（可选）：`kind='action'` 时，该按钮/功能归属的菜单名 */
  parentMenu: z.string().optional(),
  /**
   * v1.2 新增（可选）：动作语义 —— 与 ModuleNode.actionKind 同一枚举同一词表。
   * 使人工产出的 action 节点与自动探索产出的 action 节点字段同构。
   */
  actionKind: ActionKindSchema.optional(),
  /** v1.2 新增（可选）：动作元素稳定选择器 —— 与 ModuleNode.actionSelector 同义 */
  actionSelector: z.string().optional(),
  /** v1.2 新增（可选）：动作原文 —— 与 ModuleNode.actionText 同义 */
  actionText: z.string().optional(),
  /**
   * v1.2 新增（可选）：`kind='menu'` 时，该菜单落地页就地采集到的页面内按钮快照。
   * 人工点一次菜单即收下该页真实按钮（detect-only，绝不点击）。
   */
  pageActions: z.array(PageActionSnapshotSchema).optional(),
});

export const ClickPathSchema = z.object({
  steps: z.array(ClickStepSchema),
  inferredModule: z.string(),
  confidence: z.number().min(0).max(1),
  /** v1.1 新增（可选）：该菜单页自身的 URL（与 steps 内按钮的 url 区分开） */
  menuUrl: z.string().optional(),
});

export const ManualSupplementSchema = z.object({
  clickPath: z.array(ClickPathSchema),
  insertPosition: z.enum(['above', 'below', 'end']),
  relativeToNodeId: z.union([z.string(), z.null()]),
});

export const McpExplorationCheckpointSchema = z.object({
  checkpointId: z.string(),
  visitedNodeIds: z.array(z.string()),
  frontier: z.array(z.string()),
  savedAt: z.number(),
});

export const ExploreInputSchema = z.object({
  sessionHandle: SessionHandleSchema,
  subsystemId: z.string(),
  systemUrl: z.string().optional(),
  resumeFrom: z.string().optional(),
  manualSupplement: ManualSupplementSchema.optional(),
  readOnlyClickPolicy: z.enum(['strict', 'allow_all']).optional(),
});

export const ExploreOutputSchema = z.object({
  moduleTree: z.array(ModuleNodeSchema),
  coverage: z.object({
    visited: z.number(),
    total: z.number(),
    frontier: z.array(z.string()),
  }),
  needsReview: z.array(z.string()),
  checkpoint: McpExplorationCheckpointSchema,
});

export function validateExploreInput(v: unknown): ExploreInput {
  return ExploreInputSchema.parse(v) as ExploreInput;
}
export function validateExploreOutput(v: unknown): ExploreOutput {
  return ExploreOutputSchema.parse(v) as ExploreOutput;
}
