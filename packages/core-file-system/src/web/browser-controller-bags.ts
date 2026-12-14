/**
 * Controller "bag" 类型集中定义。
 *
 * use-browser-controller.ts 把十几个 hook 的返回值打包往下传（非 ref 快照）。
 * 之前这些参数在 browser-controller-helpers.ts 里被写成 `any`（113 处），
 * 等于把整个浏览器控制器的类型检查关掉。这里用 `ReturnType<typeof hook>`
 * 把每个 bag 还原成真实类型，helpers 侧按名字引用。
 */
import type { DbRecord } from '@biu/type-file-system'
import type { useBrowserBulkUi } from './use-browser-bulk-ui.ts'
import type { useBrowserCellSelection } from './use-browser-cell-selection.ts'
import type { useBrowserDetailController } from './use-browser-detail-controller.ts'
import type { useBrowserDetailLoader } from './use-browser-detail-loader.ts'
import type { useBrowserDetailState } from './use-browser-detail-state.ts'
import type { useBrowserPopovers } from './use-browser-popovers.ts'
import type { useBrowserRowReorder } from './use-browser-row-reorder.tsx'
import type { useBrowserShellChrome } from './use-browser-shell-chrome.ts'
import type { useBrowserTableModel } from './use-browser-table-model.ts'
import type { useBrowserViewActions } from './use-browser-view-actions.ts'
import type { useBrowserViewConfig } from './use-browser-view-config.ts'
import type { useBrowserViewLifecycle } from './use-browser-view-lifecycle.ts'
import type { useBrowserMutations, useBrowserTableNav, useBrowserViewCrud } from './table-ref-helpers.ts'
import type { SavedView } from './saved-view.ts'
import type { Dispatch, SetStateAction } from 'react'
import type { EditorContentConflictState, EditorDoc } from '@biu/type-file-system/editor-doc'
import type { BrowserDataActions } from './browser-data-store.ts'
import type { ColumnHeaderMenuTarget } from './column-header-menu.tsx'
import type { TableCellCursor } from './table-keys.ts'
import type { CrumbTarget } from './sidebar-nav.ts'
import type { cellFieldWritable, markCellOn } from './use-browser-cell-selection.ts'
import type { jumpTag } from './tag-catalog.ts'
import type { useViewDisplayApplier } from './use-browser-view-display.ts'
import type { peekListCache } from './browser-list-cache.ts'

/** useBrowserViewConfig 的返回值：状态 + 20 个 setter。 */
export type ViewConfigBag = ReturnType<typeof useBrowserViewConfig>
export type PopoversBag = ReturnType<typeof useBrowserPopovers>
export type BulkUiBag = ReturnType<typeof useBrowserBulkUi>
export type ShellChromeBag = ReturnType<typeof useBrowserShellChrome>
export type TableModelBag = ReturnType<typeof useBrowserTableModel>
export type ViewLifecycleBag = ReturnType<typeof useBrowserViewLifecycle>
export type ViewCrudBag = ReturnType<typeof useBrowserViewCrud>
export type ViewActionsBag = ReturnType<typeof useBrowserViewActions>
export type DetailCtrlBag = ReturnType<typeof useBrowserDetailController>
export type RowReorderBag = ReturnType<typeof useBrowserRowReorder>
export type MutationsBag = ReturnType<typeof useBrowserMutations>
export type CellSelectionBag = ReturnType<typeof useBrowserCellSelection>
export type TableNavBag = ReturnType<typeof useBrowserTableNav>
export type DetailStateBag<OriginNav = unknown> = ReturnType<
  typeof useBrowserDetailState<OriginNav>
>
export type DetailLoaderBag = ReturnType<typeof useBrowserDetailLoader>

/** 视图生命周期挂钩的"外部回调"来源：缓存读取、列表视图重绘、显示态原子应用。 */
export type ViewLifecycleCallbacks = {
  peekBrowserCache: typeof peekListCache
  paintListedViews: (path: string) => SavedView[]
  applyViewDisplay: ApplyViewDisplayFn
}

/** 表格导航/渲染共用的行级回调。 */
export type TableNavCallbacks = {
  openRow: (row: DbRecord) => void
  cellFieldWritable: typeof cellFieldWritable
  markCellOn: typeof markCellOn
  jumpTag: typeof jumpTag
}

/** 打开视图的回调（视图菜单 / 视图操作都用）。 */
export type OpenViewFn = (view: SavedView) => void

/** 局部改写当前视图（viewCrud.patchActiveView）。 */
export type PatchActiveViewFn = (patch: Partial<SavedView>) => void

/** 浏览器外壳传入的导航回调（表/记录/面包屑）。 */
export type BrowserNavCallbacks = {
  onOpenTable: ((path: string, viewId?: string, opts?: { newTab?: boolean; split?: 'right' }) => void) | undefined
  onOpenRecord: ((recordId: string, viewId?: string | null, collection?: string) => void) | undefined
  onCloseRecord: (() => void) | undefined
  onCrumbTarget: ((target: CrumbTarget) => void) | undefined
}

/** useViewDisplayApplier 返回的原子 applier。 */
export type ApplyViewDisplayFn = ReturnType<typeof useViewDisplayApplier>

/** 详情控制器与详情加载器共用的回调签名。 */
export type DetailCallback = (...args: never[]) => void

/** assembleControllerState 里打包的十几个 hook 返回值。 */
export type ControllerBags = {
  viewConfig: ViewConfigBag
  popovers: PopoversBag
  bulkUi: BulkUiBag
  shellChrome: ShellChromeBag
  tableModel: TableModelBag
  lifecycle: ViewLifecycleBag
  viewCrud: ViewCrudBag
  viewActions: ViewActionsBag
  detailCtrl: DetailCtrlBag
  rowReorder: RowReorderBag
  mutations: MutationsBag
  cellSelection: CellSelectionBag
  tableNav: TableNavBag
}

/** 数据 store 的动作集合（setStat/setItems/setTotal/setGroupBuckets/setError/setPage...）。 */
export type DataActionsBag = BrowserDataActions

/** use-browser-controller 里散装 useState/setter 的集合（非 ref 快照）。 */
export type ControllerSettersBag = {
  setViews: Dispatch<SetStateAction<SavedView[]>>
  setActiveViewId: Dispatch<SetStateAction<string | null>>
  setRouteViewReady: Dispatch<SetStateAction<boolean>>
  setQuery: Dispatch<SetStateAction<string>>
  setGroupPages: Dispatch<SetStateAction<Record<string, number>>>
  setGroupFillKeys: Dispatch<SetStateAction<string[]>>
  setCollapsedGroups: Dispatch<SetStateAction<Record<string, boolean>>>
  setCollapsed: Dispatch<SetStateAction<Record<string, boolean>>>
  setTreeKidsByParent: Dispatch<SetStateAction<Record<string, DbRecord[]>>>
  setDetailRow: Dispatch<SetStateAction<DbRecord | null>>
  setDetailDoc: Dispatch<SetStateAction<EditorDoc | null>>
  setDetailYjsSnapshot: Dispatch<SetStateAction<string | null>>
  setDetailConflict: Dispatch<SetStateAction<EditorContentConflictState | null>>
  setActingKey: Dispatch<SetStateAction<{ rowId: string; actionId: string } | null>>
  setCellPop: Dispatch<SetStateAction<(TableCellCursor & { seed?: string }) | null>>
  setCellPickEpoch: Dispatch<SetStateAction<number>>
  setResizingCol: Dispatch<SetStateAction<string | null>>
  setColHeaderMenu: Dispatch<SetStateAction<ColumnHeaderMenuTarget | null>>
  setCreatingGroup: Dispatch<SetStateAction<string | null>>
}
