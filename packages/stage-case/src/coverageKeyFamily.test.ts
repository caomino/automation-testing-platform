import { describe, it, expect } from 'vitest';
import type { FeatureEvidence } from '@test-platform/contracts';
import {
  familyOfKey,
  foldCoverageKeys,
  findCoverageKeyFamily,
  normalizeCoverageKeyFamilies,
} from './coverageKeyFamily';

/**
 * 覆盖键族归一（批2 · T2-01）单元测试。
 *
 * ⚠ 本文件**刻意使用构造的假列名**（字段甲 / zzz / a.b 之类），
 *   而不是任何真实系统的列名 —— 用来证明折叠判据是**键的结构形态**，
 *   对任意命名成立（HARD RULE #0）。
 */

describe('覆盖键族归一：族键折叠', () => {
  it('N 个 list.column.* 折叠成 1 个族键，且列名集合完整保留', () => {
    const columns = ['字段甲', '字段乙', '字段丙', 'zzz', 'a.b'];
    const families = normalizeCoverageKeyFamilies(columns.map((name) => `list.column.${name}`));
    expect(families).toHaveLength(1);
    expect(families[0].familyKey).toBe('list.display');
    expect(families[0].familyId).toBe('list.columns');
    // 列名集合完整保留（顺序与输入一致）
    expect(families[0].labels).toEqual(columns);
    // 成员集合完整保留
    expect(families[0].members.map((member) => member.key)).toEqual(
      columns.map((name) => `list.column.${name}`),
    );
  });

  it('单成员时同样折叠为族键（规则不随成员数漂移）', () => {
    const families = normalizeCoverageKeyFamilies(['list.column.字段甲']);
    expect(families).toHaveLength(1);
    expect(families[0].familyKey).toBe('list.display');
    expect(families[0].labels).toEqual(['字段甲']);
  });

  it('list.headers 与 list.column.* 落入同一族（同一步）', () => {
    const families = normalizeCoverageKeyFamilies([
      'list.headers',
      'list.column.字段甲',
      'list.column.字段乙',
    ]);
    expect(families).toHaveLength(1);
    expect(families[0].familyKey).toBe('list.display');
    expect(families[0].labels).toEqual(['字段甲', '字段乙']);
    expect(families[0].members.map((member) => member.role)).toEqual(['header', 'column', 'column']);
  });

  it('list.display 与列键同族 ⇒ 列表展示只产出 1 步', () => {
    const families = normalizeCoverageKeyFamilies([
      'list.display',
      'list.headers',
      'list.column.字段甲',
      'list.column.字段乙',
    ]);
    expect(families).toHaveLength(1);
    expect(families[0].familyKey).toBe('list.display');
  });

  it('排序族：list.sort 与逐列排序键折叠为 1 个族键', () => {
    const families = normalizeCoverageKeyFamilies([
      'list.sort',
      'list.sort.字段甲',
      'list.sort.字段乙',
    ]);
    expect(families).toHaveLength(1);
    expect(families[0].familyKey).toBe('list.sort');
    expect(families[0].labels).toEqual(['字段甲', '字段乙']);
  });

  it('筛选族：逐字段筛选键折叠为 1 个族键', () => {
    const families = normalizeCoverageKeyFamilies([
      'list.search.字段甲',
      'list.search.字段乙',
    ]);
    expect(families).toHaveLength(1);
    expect(families[0].familyKey).toBe('list.search');
    expect(families[0].labels).toEqual(['字段甲', '字段乙']);
  });

  it('非 list 族不受影响：query.field.* 保持原样（本批不改 query 族）', () => {
    const keys = ['query.field.字段甲', 'query.field.字段乙', 'create.required.字段丙'];
    const families = normalizeCoverageKeyFamilies(keys);
    expect(families.map((family) => family.familyKey)).toEqual(keys);
    expect(families.every((family) => family.labels.length === 0)).toBe(true);
  });

  it('其它族与列表族共存时互不串扰', () => {
    const families = normalizeCoverageKeyFamilies([
      'list.display',
      'list.column.字段甲',
      'list.pagination',
      'list.empty',
      'list.sort.字段乙',
      'list.search.字段丙',
      'query.field.字段丁',
    ]);
    expect(families.map((family) => family.familyKey)).toEqual([
      'list.display',
      'list.pagination',
      'list.empty',
      'list.sort',
      'list.search',
      'query.field.字段丁',
    ]);
  });
});

describe('覆盖键族归一：形态判据对任意命名成立', () => {
  it('任意后缀（含点、空格、英文、符号）都能被识别为同族成员', () => {
    const suffixes = ['zzz', 'a.b', 'A B', '字段-1', 'x/y', 'Q1', '列名（副本）'];
    const families = normalizeCoverageKeyFamilies(suffixes.map((name) => `list.column.${name}`));
    expect(families).toHaveLength(1);
    expect(families[0].labels).toEqual(suffixes);
  });

  it('后缀为空时不是有效成员（无法定位具体列）', () => {
    expect(familyOfKey('list.column.')).toBeUndefined();
    expect(familyOfKey('list.sort.')).toBeUndefined();
    expect(familyOfKey('list.search.')).toBeUndefined();
  });

  it('折叠结果对任意后缀集合都只有一个族键（规则不依赖具体命名）', () => {
    for (const suffix of ['a', 'zzz', '字段甲', 'a.b.c']) {
      const folded = foldCoverageKeys([`list.column.${suffix}`, `list.column.${suffix}x`]);
      expect(folded).toEqual(['list.display']);
    }
  });

  it('族键自身可幂等再折叠（已折叠的键不会二次漂移）', () => {
    const folded = foldCoverageKeys(['list.display', 'list.sort', 'list.search']);
    expect(folded).toEqual(['list.display', 'list.sort', 'list.search']);
    expect(foldCoverageKeys(folded)).toEqual(folded);
  });

  it('非族的键不被误判（结构前缀必须真的匹配）', () => {
    expect(familyOfKey('list.columns')).toBeUndefined();
    expect(familyOfKey('list.columnx.字段甲')).toBeUndefined();
    expect(familyOfKey('listcolumn.字段甲')).toBeUndefined();
  });
});

describe('覆盖键族归一：证据补齐实体名', () => {
  function tableEvidence(columns: string[], sortable: string[] = [], filters: string[] = []): FeatureEvidence {
    return {
      tables: [{
        ref: 't1',
        selector: 'table',
        columns,
        rowCount: 1,
        hasPagination: false,
        hasSorting: sortable.length > 0,
        hasFilter: filters.length > 0,
        sortableColumns: sortable,
        filterFields: filters,
      }],
    } as unknown as FeatureEvidence;
  }

  it('族内成员未携带列名时，用表格证据补齐列名清单（列名不丢）', () => {
    const families = normalizeCoverageKeyFamilies(['list.display'], tableEvidence(['字段甲', '字段乙']));
    expect(families[0].labels).toEqual(['字段甲', '字段乙']);
  });

  it('成员已携带的列名优先于证据补齐（已观测值不被覆盖）', () => {
    const families = normalizeCoverageKeyFamilies(
      ['list.column.字段甲'],
      tableEvidence(['字段甲', '字段乙']),
    );
    expect(families[0].labels).toEqual(['字段甲']);
  });

  it('排序族 / 筛选族各自补齐对应清单', () => {
    const evidence = tableEvidence(['字段甲'], ['字段甲'], ['字段乙']);
    const families = normalizeCoverageKeyFamilies(['list.sort', 'list.search'], evidence);
    expect(findCoverageKeyFamily(families, 'list.sort')?.labels).toEqual(['字段甲']);
    expect(findCoverageKeyFamily(families, 'list.search')?.labels).toEqual(['字段乙']);
  });

  it('无证据时不补齐（不臆造列名）', () => {
    const families = normalizeCoverageKeyFamilies(['list.display']);
    expect(families[0].labels).toEqual([]);
  });
});
