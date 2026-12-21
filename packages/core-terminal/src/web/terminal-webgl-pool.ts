import { WebglAddon } from '@xterm/addon-webgl'
import type { IDisposable, ITerminalAddon } from '@xterm/xterm'

export const DEFAULT_MAX_WEBGL_CONTEXTS = 4

export interface WebglAddonLike extends ITerminalAddon {
  onContextLoss?: (listener: () => void) => IDisposable
  clearTextureAtlas?: () => void
  dispose(): void
}

export interface WebglTerminalLike {
  loadAddon(addon: ITerminalAddon): void
}

export interface TerminalWebGLPoolOptions {
  maxContexts?: number
  createAddon?: () => WebglAddonLike
}

export interface AcquireWebglOptions {
  /**
   * When false, only reuses an existing slot or claims a free slot without evicting
   * another active visible terminal's WebGL2 context (avoids LRU thrash on clicks
   * across 5+ visible split panes). Defaults to true.
   */
  allowEvict?: boolean
}

interface PoolEntry {
  terminal: WebglTerminalLike
  addon: WebglAddonLike
  contextLossDisposable?: IDisposable
  disposing: boolean
}

function safeDispose(disposable?: { dispose?: () => void } | null): void {
  if (!disposable || typeof disposable.dispose !== 'function') return
  try {
    disposable.dispose()
  } catch {
    /* ignore WebGL teardown failures in headless/lost-context environments */
  }
}

function isDefaultWebGL2Available(): boolean {
  return typeof globalThis !== 'undefined' && typeof globalThis.WebGL2RenderingContext === 'function'
}

/**
 * Global LRU pool capping active @xterm/addon-webgl contexts across the page.
 * Evicts the least-recently-used context or hidden-tab context cleanly so xterm.js
 * automatically falls back to its built-in renderer without hitting browser WebGL limits.
 */
export class TerminalWebGLPool {
  private readonly maxContexts: number
  private readonly createAddon: () => WebglAddonLike | null
  private readonly active = new Map<string, PoolEntry>()

  constructor(options: TerminalWebGLPoolOptions = {}) {
    const rawMax = options.maxContexts ?? DEFAULT_MAX_WEBGL_CONTEXTS
    this.maxContexts = Number.isFinite(rawMax) && rawMax > 0 ? Math.floor(rawMax) : DEFAULT_MAX_WEBGL_CONTEXTS
    this.createAddon =
      options.createAddon ?? (() => (isDefaultWebGL2Available() ? new WebglAddon() : null))
  }

  get size(): number {
    return this.active.size
  }

  has(id: string): boolean {
    return this.active.has(id)
  }

  /** Returns active terminal IDs ordered from LRU (index 0) to MRU (last index). */
  getActiveIds(): string[] {
    return Array.from(this.active.keys())
  }

  /** Promotes an already-attached terminal to the MRU position. */
  touch(id: string): boolean {
    const existing = this.active.get(id)
    if (!existing || existing.disposing) return false
    this.active.delete(id)
    this.active.set(id, existing)
    return true
  }

  /**
   * Lazily attaches a WebglAddon to an active visible terminal.
   * Returns true if WebGL is active on this terminal, false on graceful fallback.
   */
  acquire(id: string, terminal: WebglTerminalLike, options?: AcquireWebglOptions): boolean {
    const existing = this.active.get(id)
    if (existing && !existing.disposing) {
      if (existing.terminal === terminal) {
        this.touch(id)
        return true
      }
      this.release(id)
    }

    if (this.active.size >= this.maxContexts && options?.allowEvict === false) {
      return false
    }

    while (this.active.size >= this.maxContexts) {
      const oldestId = this.active.keys().next().value as string | undefined
      if (oldestId === undefined) break
      this.release(oldestId)
    }

    let addon: WebglAddonLike | null = null
    let contextLossDisposable: IDisposable | undefined
    let lostDuringLoad = false

    try {
      addon = this.createAddon()
      if (!addon) {
        return false
      }
      if (typeof addon.onContextLoss === 'function') {
        contextLossDisposable = addon.onContextLoss(() => {
          lostDuringLoad = true
          this.release(id)
        })
      }
      terminal.loadAddon(addon)
    } catch {
      safeDispose(contextLossDisposable)
      safeDispose(addon)
      return false
    }

    if (lostDuringLoad || !addon) {
      safeDispose(contextLossDisposable)
      safeDispose(addon)
      return false
    }

    this.active.set(id, {
      terminal,
      addon,
      contextLossDisposable,
      disposing: false,
    })
    return true
  }

  /** Releases and disposes the WebGL addon for a terminal, falling back to xterm's built-in renderer. */
  release(id: string): boolean {
    const entry = this.active.get(id)
    if (!entry || entry.disposing) return false
    entry.disposing = true
    this.active.delete(id)
    safeDispose(entry.contextLossDisposable)
    safeDispose(entry.addon)
    return true
  }

  /** Clears the WebGL texture atlas for a terminal (e.g., after font or theme changes). */
  clearTextureAtlas(id: string): void {
    const entry = this.active.get(id)
    if (!entry || entry.disposing) return
    try {
      entry.addon.clearTextureAtlas?.()
    } catch {
      /* ignore */
    }
  }

  /** Releases all active WebGL contexts in the pool. */
  disposeAll(): void {
    for (const id of Array.from(this.active.keys())) {
      this.release(id)
    }
  }
}

export const terminalWebGLPool = new TerminalWebGLPool()
