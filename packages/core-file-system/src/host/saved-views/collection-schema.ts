import type { CollectionSpec } from '@biu/type-file-system'
import {
  VIEW_COLUMNS_DESCRIPTION,
  VIEW_FILTERS_DESCRIPTION,
  VIEW_FILTER_TREE_DESCRIPTION,
  VIEW_SORTS_DESCRIPTION,
} from '../../query-logic.ts'

export const VIEWS_COLLECTION_BLURB =
  '各表已保存的视图。列表 db_list /views。新建 db_create /views records=[{title, tablePath, mode}]，tablePath 如 /pages。改列 db_update 写 columns 数组或 JSON 数组字符串，标签属性列 key 为 tag::<标签id>::<字段key>。改筛选 db_update 写 filters 或 filterTree（JSON 字符串）。filters 扁平等于：{"project":"biu","status":"open"}。OR/复杂条件用 filterTree：{"kind":"group","combinator":"or","children":[{"kind":"rule","field":"tag","op":"eq","value":"dp"},{"kind":"rule","field":"status","op":"eq","value":"open"}]}。rule.op=eq|neq|contains|not_contains|is_empty|not_empty|gt|lt|within，value 是字符串。排序 sorts：[{"field":"title","dir":"asc"}]。同一数据类型至少保留一个视图。'

export const VIEWS_COLLECTION_SCHEMA: CollectionSpec['schema'] = {
  builtins: ['appearance', 'audit'],
  columns: ['title', 'table', 'mode', 'locked', 'sortField', 'sortDir', 'query', 'groupBy', 'pageSize'],
  fields: {
    title: { type: 'string', label: '视图', writable: true },
    table: { type: 'select', label: '来源表', computed: true },
    tablePath: { type: 'string', label: '表路径', writable: true },
    viewId: { type: 'string', label: '视图 ID' },
    mode: { type: 'string', label: '呈现', writable: true },
    locked: { type: 'boolean', label: '锁定配置', writable: true },
    createdBy: { type: 'person', label: '创建者', writable: false },
    sortField: { type: 'string', label: '排序字段', writable: true },
    sortDir: { type: 'select', label: '升降序', writable: true, enum: ['asc', 'desc'] },
    sorts: { type: 'string', label: '排序', writable: true, description: VIEW_SORTS_DESCRIPTION },
    query: { type: 'string', label: '搜索', writable: true },
    groupBy: { type: 'string', label: '分组', writable: true },
    groupConfig: { type: 'string', label: '分组配置', writable: true },
    tree: { type: 'boolean', label: '树形' },
    wrap: { type: 'boolean', label: '换行' },
    truncate: { type: 'boolean', label: '截断' },
    rowNumbers: { type: 'boolean', label: '序号' },
    freezeTitle: { type: 'boolean', label: '冻结标题列' },
    freezeUntil: { type: 'string', label: '冻结至此列', writable: true },
    pageSize: { type: 'number', label: '每页', writable: true },
    rank: { type: 'number', label: '顺序', writable: true },
    columns: {
      type: 'multi-select',
      label: '列',
      writable: true,
      description: VIEW_COLUMNS_DESCRIPTION,
      example: ['title', 'tag', 'tag::tag::category'],
    },
    filters: { type: 'string', label: '筛选', writable: true, description: VIEW_FILTERS_DESCRIPTION },
    filterTree: { type: 'string', label: '筛选树', writable: true, description: VIEW_FILTER_TREE_DESCRIPTION },
    columnSummaries: {
      type: 'string',
      label: '列统计',
      writable: true,
      description: '每列底部统计方式，JSON 对象：{ "<columnKey>": "sum"|"avg"|"count"|... }',
    },
    columnViews: {
      type: 'string',
      label: '属性视图',
      writable: true,
      description:
        '每列的属性沙箱视图选择，JSON 对象：标签属性列仅存 { activeId }（代码由标签字段 fields[*].views 持有），原生非标签列可内联 { activeId, items: [{ id, name, code }] }。',
    },
    sandboxViews: {
      type: 'string',
      label: '表级沙箱视图',
      writable: true,
      description: '表级自定义沙箱呈现视图列表，JSON 数组：[{ id, name, code, data }]。',
    },
    detailViews: {
      type: 'string',
      label: '详情内容模板',
      writable: true,
      description:
        '外部视图持有的记录详情内容沙箱模板列表（JSON 数组）；对应的 .jsx 源码用 db_file path=/views/<表名>::<viewId> name=<file> 读写。',
      example: [{ id: 'content-1', name: '自定义内容', kind: 'sandbox', file: 'view-content-1.jsx', dataFile: '' }],
    },
    detailPropViews: {
      type: 'string',
      label: '详情属性模板',
      writable: true,
      description:
        '外部视图持有的记录详情属性沙箱模板列表（JSON 数组）；对应的 .jsx 源码用 db_file path=/views/<表名>::<viewId> name=<file> 读写。',
      example: [{ id: 'prop-1', name: '自定义属性', kind: 'sandbox', file: 'view-prop-1.jsx', dataFile: '' }],
    },
    detailLayouts: {
      type: 'string',
      label: '详情布局模板',
      writable: true,
      description:
        '外部视图持有的记录详情布局列表（JSON 数组），每项同时组合 propViewId（default|source|hidden|detailPropViews[*].id）和 contentViewId（doc|outline|source|hidden|detailViews[*].id）。',
      example: [{ id: 'layout-1', name: '详情模板', propViewId: 'prop-1', contentViewId: 'doc', sort: 'doc', filterKinds: [] }],
    },
    defaultDetailLayoutId: {
      type: 'string',
      label: '默认详情布局',
      writable: true,
      description: '从本视图打开记录详情时默认继承的布局 ID（对应 detailLayouts[*].id；置空表示默认视图）。',
    },
    recordTemplates: {
      type: 'string',
      label: '视图模板',
      writable: true,
      description:
        '视图持有的记录模板列表（JSON 数组），通用支持 title / emoji / description / defaults / body，/agents 视图还支持 agent 子配置（baseMode / tools / extraTools / skills / runtime / provider / model / acp*）。官方内置模板全局只读，不落盘。',
    },
  },
}
