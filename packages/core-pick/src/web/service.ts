import { useCallback, useSyncExternalStore } from 'react'
import { Service, type Context } from 'cordis'
import { emitAppEvent, onAppEvent } from '@biu/web-client/app-events'
import { createExternalStore } from '@biu/web-client/external-store'
import { useCordisService } from '@biu/web-slots'
import { pickKey, dedupePicks, type PickRef } from './types.ts'

export type PickHover = { top: number; left: number; width: number; height: number }
export type PickDraft = { text: string; send?: boolean }
export type PickSnapshot = {
  picking: boolean
  refs: PickRef[]
  hover: PickHover | null
  marquee: PickHover | null
  marqueeHits: PickHover[]
}

const EMPTY_PICK_SNAPSHOT: PickSnapshot = {
  picking: false,
  refs: [],
  hover: null,
  marquee: null,
  marqueeHits: [],
}

let boundPick: PickService | undefined

export function getPick() {
  return boundPick
}

export class PickService extends Service {
  draft: PickDraft | null = null
  private store = createExternalStore<PickSnapshot>(EMPTY_PICK_SNAPSHOT)

  constructor(ctx: Context) {
    super(ctx, 'pick')
    boundPick = this
    ctx.effect(() => () => {
      if (boundPick === this) boundPick = undefined
    }, 'pick.lifecycle')
    if (typeof window !== 'undefined') {
      ctx.effect(() => onAppEvent('biu:overlay-closed', () => this.exit()))
    }
  }

  get picking(): boolean {
    return this.store.getSnapshot().picking
  }

  get refs(): PickRef[] {
    return this.store.getSnapshot().refs
  }

  get hover(): PickHover | null {
    return this.store.getSnapshot().hover
  }

  get marquee(): PickHover | null {
    return this.store.getSnapshot().marquee
  }

  get marqueeHits(): PickHover[] {
    return this.store.getSnapshot().marqueeHits
  }

  subscribe = (fn: () => void) => this.store.subscribe(fn)

  version = () => this.store.getVersion()

  getSnapshot = () => this.store.getSnapshot()

  enter() {
    if (this.picking) return
    this.store.set((prev) => ({
      ...prev,
      picking: true,
      hover: null,
      marquee: null,
      marqueeHits: [],
    }))
    this.emitMode()
  }

  exit() {
    const current = this.store.getSnapshot()
    if (!current.picking && !current.hover && !current.marquee) return
    this.store.set((prev) => ({
      ...prev,
      picking: false,
      hover: null,
      marquee: null,
      marqueeHits: [],
    }))
    this.emitMode()
  }

  toggle() {
    if (this.picking) this.exit()
    else this.enter()
  }

  add(ref: PickRef) {
    this.addMany([ref])
  }

  addMany(refs: PickRef[]) {
    if (!refs.length) {
      this.store.set((prev) => ({
        ...prev,
        hover: null,
        marquee: null,
        marqueeHits: [],
      }))
      return
    }
    this.store.set((prev) => ({
      ...prev,
      refs: dedupePicks([...prev.refs, ...refs]),
      hover: null,
      marquee: null,
      marqueeHits: [],
    }))
    // 选取模式下点一次对象就打开聊天窗；关窗后 picking=false，草稿同步不会再弹窗。
    if (this.picking && typeof window !== 'undefined') this.emitAttached()
  }

  /** 把选区交给对话框；不依赖选取模式。可带一句指令，composer 灌进输入框并可直接发送。 */
  attach(refs: PickRef[], draft?: PickDraft) {
    if (draft?.text.trim()) this.draft = { text: draft.text.trim(), send: Boolean(draft.send) }
    const picking = this.picking
    this.addMany(refs)
    if (!picking && typeof window !== 'undefined') this.emitAttached()
  }

  takeDraft() {
    const next = this.draft
    this.draft = null
    return next
  }

  private emitAttached() {
    emitAppEvent('biu:pick-attached')
  }

  private emitMode() {
    emitAppEvent('biu:pick-mode', { picking: this.picking })
  }

  removeLast() {
    if (!this.refs.length) return
    this.store.set((prev) => ({ ...prev, refs: prev.refs.slice(0, -1) }))
  }

  remove(key: string) {
    const current = this.refs
    const next = current.filter((item) => pickKey(item) !== key)
    if (next.length === current.length) return
    this.store.set((prev) => ({ ...prev, refs: next }))
  }

  clear() {
    if (!this.refs.length) return
    this.store.set((prev) => ({ ...prev, refs: [] }))
  }

  setHover(hover: PickHover | null) {
    const prev = this.hover
    if (prev === hover) return
    if (
      prev && hover
      && prev.top === hover.top && prev.left === hover.left
      && prev.width === hover.width && prev.height === hover.height
    ) return
    this.store.set((state) => ({ ...state, hover }))
  }

  setMarquee(marquee: PickHover | null, hits: PickHover[] = []) {
    this.store.set((prev) => ({
      ...prev,
      marquee,
      marqueeHits: marquee ? hits : [],
      hover: marquee ? null : prev.hover,
    }))
  }
}

export function usePickService(): PickService | undefined {
  return useCordisService<PickService>('pick') ?? boundPick
}

const NOOP_PICK_SUBSCRIBE = () => () => undefined
const GET_EMPTY_PICK_SNAPSHOT = () => EMPTY_PICK_SNAPSHOT

export function usePickState(pick?: PickService): PickSnapshot {
  const resolved = usePickService()
  const active = pick ?? resolved
  const subscribe = useCallback(
    (fn: () => void) => (active ? active.subscribe(fn) : NOOP_PICK_SUBSCRIBE()),
    [active],
  )
  const getSnapshot = useCallback(
    () => (active ? active.getSnapshot() : EMPTY_PICK_SNAPSHOT),
    [active],
  )
  return useSyncExternalStore(subscribe, getSnapshot, GET_EMPTY_PICK_SNAPSHOT)
}
