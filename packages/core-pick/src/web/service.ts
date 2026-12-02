import { useSyncExternalStore } from 'react'
import { Service, type Context } from 'cordis'
import { pickKey, dedupePicks, type PickRef } from './types.ts'

export type PickHover = { top: number; left: number; width: number; height: number }
export type PickDraft = { text: string; send?: boolean }

let boundPick: PickService | undefined

export function getPick() {
  return boundPick
}

export class PickService extends Service {
  picking = false
  refs: PickRef[] = []
  hover: PickHover | null = null
  marquee: PickHover | null = null
  marqueeHits: PickHover[] = []
  draft: PickDraft | null = null
  private seq = 0
  private listeners = new Set<() => void>()

  constructor(ctx: Context) {
    super(ctx, 'pick')
    boundPick = this
    ctx.effect(() => () => {
      if (boundPick === this) boundPick = undefined
      this.listeners.clear()
    }, 'pick.lifecycle')
    if (typeof window !== 'undefined') {
      ctx.effect(() => {
        const onClosed = () => this.exit()
        window.addEventListener('biu:overlay-closed', onClosed)
        return () => window.removeEventListener('biu:overlay-closed', onClosed)
      })
    }
  }

  subscribe = (fn: () => void) => {
    this.listeners.add(fn)
    return () => this.listeners.delete(fn)
  }

  version = () => this.seq

  enter() {
    if (this.picking) return
    this.picking = true
    this.hover = null
    this.marquee = null
    this.marqueeHits = []
    this.bump()
    this.emitMode()
  }

  exit() {
    if (!this.picking && !this.hover && !this.marquee) return
    this.picking = false
    this.hover = null
    this.marquee = null
    this.marqueeHits = []
    this.bump()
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
      this.hover = null
      this.marquee = null
      this.marqueeHits = []
      this.bump()
      return
    }
    this.refs = dedupePicks([...this.refs, ...refs])
    this.hover = null
    this.marquee = null
    this.marqueeHits = []
    this.bump()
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
    if (typeof window === 'undefined') return
    window.dispatchEvent(new Event('biu:pick-attached'))
  }

  private emitMode() {
    if (typeof window === 'undefined') return
    window.dispatchEvent(new CustomEvent('biu:pick-mode', { detail: { picking: this.picking } }))
  }

  removeLast() {
    if (!this.refs.length) return
    this.refs = this.refs.slice(0, -1)
    this.bump()
  }

  remove(key: string) {
    const next = this.refs.filter((item) => pickKey(item) !== key)
    if (next.length === this.refs.length) return
    this.refs = next
    this.bump()
  }

  clear() {
    if (!this.refs.length) return
    this.refs = []
    this.bump()
  }

  setHover(hover: PickHover | null) {
    const prev = this.hover
    if (prev === hover) return
    if (
      prev && hover
      && prev.top === hover.top && prev.left === hover.left
      && prev.width === hover.width && prev.height === hover.height
    ) return
    this.hover = hover
    this.bump()
  }

  setMarquee(marquee: PickHover | null, hits: PickHover[] = []) {
    this.marquee = marquee
    this.marqueeHits = marquee ? hits : []
    if (marquee) this.hover = null
    this.bump()
  }

  private bump() {
    this.seq += 1
    for (const fn of this.listeners) fn()
  }
}

export function usePickState(pick?: PickService) {
  useSyncExternalStore(
    (fn) => (pick ? pick.subscribe(fn) : () => {}),
    () => pick?.version() ?? 0,
    () => 0,
  )
  return {
    picking: pick?.picking ?? false,
    refs: pick?.refs ?? [],
    hover: pick?.hover ?? null,
    marquee: pick?.marquee ?? null,
    marqueeHits: pick?.marqueeHits ?? [],
  }
}
