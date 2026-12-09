import { useCallback, useSyncExternalStore, type ComponentType } from 'react'
import { Service, type Context } from 'cordis'
import { useCordisService } from '@biu/web-slots'
import { registerBlockAssets } from '@biu/type-file-system'
import { clientLog } from '@biu/web-client/event-log'
import { setPageBlockPluginPhase } from './page-block-meta.ts'
import { rememberSlashBlock } from './slash-memory.ts'
import { tEditor } from './locales/index.ts'

export type HeadingLevel = 1 | 2 | 3

export type HeadingReplacement = {
  className?: string
  style?: string
  label?: string
}

export type PageBlockViewProps = {
  data: Record<string, unknown>
  update: (patch: Record<string, unknown>, opts?: { replace?: boolean }) => void
  writable: boolean
  selected?: boolean
}

/** 斜杠菜单分类。'basic' 进「基础模块」；其它字符串各自成组。 */
export const BASIC_BLOCK_TYPE = 'basic'

export type EditorBlockSpec = {
  kind: string
  /** 写入文档的插件 id（与 export const name / manifest.id 相同）。编辑器不推断。 */
  plugin: string
  label: string
  /**
   * 块类型：插件自己声明。'basic' 与标题/列表等基础块同组；
   * 不写则用 kind（画板、算法题各自一类，不混进基础模块）。
   */
  blockType?: string
  /** 斜杠分组标题。默认：basic →「基础模块」，否则用 label。 */
  blockTypeLabel?: string
  hint?: string
  aliases?: string[]
  /** false：仍能渲染已有块，但不进斜杠菜单。 */
  slash?: boolean
  /** 插入时的块 data。每块都有 title；不写则用「当前页面名 + 组件类型名」。 */
  defaults?: Record<string, unknown> | (() => Record<string, unknown>)
  /**
   * data 里哪些字段是资产引用。string[] 为顶层字段；函数返回引用值。
   * 不声明则宿主无法登记，资产可能被 GC 回收。
   */
  assets?: import('@biu/type-file-system').BlockAssetsDecl
  View: ComponentType<PageBlockViewProps>
}

export type SlashInsert =
  | 'paragraph'
  | 'heading1'
  | 'heading2'
  | 'heading3'
  | 'bullet'
  | 'ordered'
  | 'quote'
  | 'code'
  | 'divider'
  | 'image'
  | 'table'
  | 'math'
  | 'mathInline'

export type SlashCommandSpec = {
  id: string
  label?: string
  hint?: string
  aliases?: string[]
  insert?: SlashInsert
}

let bound: BlockEditorService | undefined
let generation = 0
const waiters = new Set<() => void>()

function noteEditorBinding() {
  generation += 1
  for (const fn of waiters) fn()
}

export function getBlockEditor() {
  return bound
}

/** 优先从当前 React 树所属 Cordis Context 读取 blockEditor，避免多 Context 串台；无 Provider 时回退兼容单例。 */
export function useBlockEditor(): BlockEditorService | undefined {
  return useCordisService<BlockEditorService>('blockEditor') ?? bound
}

export class BlockEditorService extends Service {
  private headings = new Map<HeadingLevel, HeadingReplacement>()
  private extras: SlashCommandSpec[] = []
  private customBlocks = new Map<string, EditorBlockSpec>()
  private seq = 0
  private listeners = new Set<() => void>()

  constructor(ctx: Context) {
    super(ctx, 'blockEditor')
    bound = this
    noteEditorBinding()
    ctx.effect(() => () => {
      if (bound === this) {
        bound = undefined
        noteEditorBinding()
      }
    })
  }

  subscribe = (fn: () => void) => {
    this.listeners.add(fn)
    return () => this.listeners.delete(fn)
  }

  version = () => this.seq

  headingView(level: number) {
    return this.headings.get(level as HeadingLevel)
  }

  block(kind: string) {
    return this.customBlocks.get(kind)
  }

  blocks() {
    return [...this.customBlocks.values()]
  }

  slashCommands() {
    return [...this.extras]
  }

  /** 往页面里插一块：只用这个。表的整页/行呈现走 databaseUi.registerView / registerRowView。 */
  registerBlock(spec: EditorBlockSpec) {
    const raw = spec as unknown as Record<string, unknown>
    const plugin = String(spec.plugin ?? '').trim()
    if (!plugin) throw new Error('editor block needs plugin id')
    const kind = String(spec.kind ?? '').trim()
    if (!kind) {
      const hint = 'type' in raw ? tEditor('service.typeHint') : ''
      throw new Error(`editor block needs kind${hint}`)
    }
    if (typeof spec.View !== 'function') {
      const wrong = ['render', 'component', 'Component'].find((k) => k in raw)
      const hint = wrong ? tEditor('service.viewHint', { wrong }) : ''
      throw new Error(`editor block "${kind}" needs View component function${hint}`)
    }
    if (spec.assets === undefined) {
      console.warn(tEditor('service.missingAssetsWarn', { plugin, kind }))
    } else {
      registerBlockAssets(kind, plugin, spec.assets)
    }
    const blockType = String(spec.blockType ?? kind).trim() || kind
    const hasCustomGroupLabel = Boolean(String(spec.blockTypeLabel ?? '').trim())
    const next: EditorBlockSpec = Object.defineProperties(
      { ...spec, kind, plugin, blockType },
      {
        label: {
          enumerable: true,
          get: () => spec.label,
        },
        hint: {
          enumerable: true,
          get: () => spec.hint,
        },
        blockTypeLabel: {
          enumerable: true,
          get: () =>
            (hasCustomGroupLabel ? String(spec.blockTypeLabel ?? '').trim() : '') ||
            (blockType === BASIC_BLOCK_TYPE ? tEditor('slash.basicGroup') : spec.label),
        },
      },
    )
    clientLog('info', 'page-block', tEditor('service.registerBlockLog', { kind, plugin }))
    return this.ctx.effect(() => {
      this.customBlocks.set(kind, next)
      if (spec.slash !== false) {
        rememberSlashBlock({
          kind,
          plugin,
          label: next.label,
          hint: next.hint ?? tEditor('slash.customBlock'),
          aliases: spec.aliases ?? [],
          blockType,
          blockTypeLabel: next.blockTypeLabel ?? next.label,
        })
      }
      setPageBlockPluginPhase(plugin, 'ready')
      this.bump()
      return () => {
        if (this.customBlocks.get(kind) === next) this.customBlocks.delete(kind)
        this.bump()
      }
    })
  }

  /** 给原生 H1 / H2 / H3 加皮肤（class/style/::before 标签）。不要包 Node View，否则方向键无法向上。 */
  replaceHeading(level: HeadingLevel, spec: HeadingReplacement) {
    return this.ctx.effect(() => {
      this.headings.set(level, spec)
      this.bump()
      return () => {
        if (this.headings.get(level) === spec) this.headings.delete(level)
        this.bump()
      }
    })
  }

  slash(spec: SlashCommandSpec) {
    return this.ctx.effect(() => {
      this.extras = [...this.extras.filter((item) => item.id !== spec.id), spec]
      this.bump()
      return () => {
        this.extras = this.extras.filter((item) => item !== spec)
        this.bump()
      }
    })
  }

  private bump() {
    this.seq += 1
    for (const fn of this.listeners) fn()
  }
}

export function useBlockEditorVersion(editor?: BlockEditorService) {
  const scoped = useBlockEditor()
  const active = editor ?? scoped
  const subscribe = useCallback(
    (fn: () => void) => {
      const svc = active ?? getBlockEditor()
      const off = svc ? svc.subscribe(fn) : () => undefined
      if (!active) waiters.add(fn)
      return () => {
        off()
        waiters.delete(fn)
      }
    },
    [active],
  )
  const getSnapshot = useCallback(
    () => generation + ((active ?? getBlockEditor())?.version() ?? 0),
    [active],
  )
  return useSyncExternalStore(subscribe, getSnapshot, () => 0)
}

/** 按 kind 细粒度订阅块 spec：仅在该 kind 注册/卸载时触发对应节点重渲染。 */
export function useBlockEditorSpec(kind: string, editor?: BlockEditorService): EditorBlockSpec | undefined {
  const scoped = useBlockEditor()
  const active = editor ?? scoped
  const subscribe = useCallback(
    (fn: () => void) => {
      const svc = active ?? getBlockEditor()
      const off = svc ? svc.subscribe(fn) : () => undefined
      if (!active) waiters.add(fn)
      return () => {
        off()
        waiters.delete(fn)
      }
    },
    [active],
  )
  const getSnapshot = useCallback(
    () => (active ?? getBlockEditor())?.block(kind),
    [active, kind],
  )
  return useSyncExternalStore(subscribe, getSnapshot, () => undefined)
}

declare module 'cordis' {
  interface Context {
    blockEditor: BlockEditorService
  }
}
