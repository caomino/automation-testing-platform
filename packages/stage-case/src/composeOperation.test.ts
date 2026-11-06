/**
 * @file composeOperation.test.ts
 * @description 「输入及操作说明」连贯句式的单测（2026-11-06）
 *
 * 判据来源：公司金标准 `区域影像测试用例.xls` 实解析 —
 *   「在【检查室】页面，随机在【院区/科室】下拉框选择一条数据，并录入【名称】等有效查询条件，点击【查询】按钮」
 * 旧实现是机械两段：「1. 进入【X】的【Y】页面\n2. <动作>」⇒ 与「步骤」列语义重复。
 */
import { describe, it, expect } from 'vitest';
import { composeOperation } from './actionScenarioEngine';

describe('operation 连贯动作句（对齐公司金标准）', () => {
  it('把「进入页面」压成前置状语，形成单句', () => {
    const result = composeOperation('检查室的查询', '清空[用户名]查询条件并点击[清空]控件执行查询');
    expect(result).toBe('在【检查室的查询】页面，清空【用户名】查询条件并点击【清空】控件执行查询');
  });

  it('不再出现机械的 1./2. 编号与换行', () => {
    const result = composeOperation('页面X', '查看内容');
    expect(result).not.toMatch(/^1\./);
    expect(result).not.toContain('\n');
  });

  it('动作自带「在…页面」状语时不重复前置', () => {
    const result = composeOperation('检查室', '在【检查室】页面，清空所有内容直接点击【保存】按钮');
    expect(result).toBe('在【检查室】页面，清空所有内容直接点击【保存】按钮');
    expect(result.match(/在【/g)?.length).toBe(1);
  });

  it('方括号标记统一转成中文方括号【】', () => {
    const result = composeOperation('页面Y', '查看表格列 [合同编号] 的列标题和单元格内容');
    expect(result).toContain('【合同编号】');
    expect(result).not.toContain('[合同编号]');
  });

  it('空动作不产生悬空逗号', () => {
    const result = composeOperation('页面Z', '');
    expect(result).toBe('在【页面Z】页面，');
  });

  it('不引入任何系统名或硬编码页面名（零系统指纹）', () => {
    const result = composeOperation('任意页面', '执行任意动作');
    const forbidden = ['ruoyi', 'bpms', 'adminlte', 'element-ui', 'antd'];
    for (const word of forbidden) {
      expect(result.toLowerCase().includes(word)).toBe(false);
    }
  });
});
