/**
 * @file scenarioContext.ts
 * @description 场景上下文（AI 润色 / 用例生成共用的**唯一**上下文形状）。
 *
 * ## 为什么从「模板场景引擎」里搬出来
 *   原 `templateScenarioEngine.ts` 里的**模板场景引擎**（五类场景 + 模板兜底文案）
 *   在批5 的动作矩阵重写后已**零生产调用** ⇒ 批7（T7-05）删除。
 *   但其中的 `ScenarioContext` **仍被 4 处消费**（AI 润色提示词、生成内核、场景上下文
 *   透传），⇒ 把它**单独保留**在一个名副其实的模块里，
 *   避免「文件名叫模板引擎、内容只剩一个类型」的名实不符。
 *
 * ⚠ 判据只依赖**上下文结构**（模块 / 功能 / 测试点 / 前置条件 / 知识库指令），
 *   零系统指纹（HARD RULE #0）。
 */
export interface ScenarioContext {
  subModule: string;
  featureName: string;
  testPoint: string;
  precondition: string;
  /**
   * **页面真名**（证据侧页面身份，见 `pageIdentity.resolvePageRealName`）。
   *
   * ⚠ 批8（D-05）：页面标签**优先**用它（金标准写的是「在【检查室】页面」这种页面真名，
   *   不是「子模块 + 的 + 测试点」的拼接）；
   * ⚠ 为空 = 证据侧拿不到页面身份 ⇒ 页面标签**诚实降级**为旧拼接，**不臆造**。
   */
  pageName?: string;
  /**
   * 知识库指令（用户 2026-10-27：用知识库中的提示词控制 AI 写测试用例）。
   * 由编排器按「系统级优先、否则项目级」解析后透传；为空时 AI 提示词与改动前逐字一致。
   * ⚠ 仅影响 AI 的**文风与组织方式**；`isSafeAiRefinement` 的实体安全校验不受影响。
   */
  knowledgeInstructions?: string;
}
