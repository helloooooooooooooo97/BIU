import type { Context } from 'cordis'
import type { YjsRoomManager } from '@biu/host-storage/yjs-room-manager'
import type { ActiveDocChannel, DocSubscription, PendingProjection } from './types.ts'
import { runInTenantContext } from './wire-helpers.ts'

export interface ProjectionController {
  enqueueChannelWrite: <T>(channelKey: string, task: () => Promise<T>) => Promise<T>
  scheduleProjection: (sub: DocSubscription, accountId: string) => void
  flushProjectionForChannel: (channelKey: string) => void
  flushPendingProjections: () => void
  flushPendingProjectionsAsync: () => Promise<void>
  clearPendingProjections: () => void
}

export function createProjectionController(deps: {
  ctx: Context
  roomManager: YjsRoomManager
  projectDebounceMs: number
  docChannels: Map<string, ActiveDocChannel>
  isDisposed: () => boolean
}): ProjectionController {
  const { ctx, roomManager, projectDebounceMs, docChannels, isDisposed } = deps
  const pendingProjections = new Map<string, PendingProjection>()
  const inflightProjections = new Set<Promise<void>>()

  const enqueueChannelWrite = <T>(channelKey: string, task: () => Promise<T>): Promise<T> => {
    const channel = docChannels.get(channelKey)
    if (!channel) return task()
    const run = channel.writeChain.then(task, task)
    channel.writeChain = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  const runProjectionNow = (key: string, pending: PendingProjection): Promise<void> => {
    pendingProjections.delete(key)
    const driver = pending.sqlDriver
    const p = enqueueChannelWrite(key, async () => {
      try {
        await runInTenantContext(pending.accountId, pending.workspaceId, () =>
          roomManager.projectRoomAsync(driver, pending.collection, pending.recordId),
        )
      } catch (err) {
        ctx.logger?.('database')?.warn(
          `yjs projectRoomAsync failed (${pending.collection}/${pending.recordId}): ${String(err)}`,
        )
      }
    })
    inflightProjections.add(p)
    void p
      .finally(() => {
        inflightProjections.delete(p)
      })
      .catch(() => undefined)
    return p
  }

  const scheduleProjection = (sub: DocSubscription, accountId: string) => {
    if (isDisposed()) return
    const key = sub.channelKey
    const existing = pendingProjections.get(key)
    if (existing) clearTimeout(existing.timer)
    const entry: PendingProjection = {
      timer: setTimeout(() => {
        void runProjectionNow(key, entry).catch(() => undefined)
      }, projectDebounceMs),
      sqlDriver: sub.sqlDriver,
      collection: sub.collection,
      recordId: sub.recordId,
      workspaceId: sub.workspaceId,
      accountId,
    }
    entry.timer.unref?.()
    pendingProjections.set(key, entry)
  }

  const flushProjectionForChannel = (channelKey: string) => {
    const pending = pendingProjections.get(channelKey)
    if (!pending) return
    clearTimeout(pending.timer)
    void runProjectionNow(channelKey, pending).catch(() => undefined)
  }

  const flushPendingProjections = () => {
    for (const [key, pending] of [...pendingProjections.entries()]) {
      clearTimeout(pending.timer)
      void runProjectionNow(key, pending).catch(() => undefined)
    }
  }

  const flushPendingProjectionsAsync = async () => {
    const triggered: Array<Promise<void>> = []
    for (const [key, pending] of [...pendingProjections.entries()]) {
      clearTimeout(pending.timer)
      const res = runProjectionNow(key, pending)
      if (res) triggered.push(res)
    }
    const all = [...new Set([...triggered, ...inflightProjections])]
    if (all.length > 0) await Promise.allSettled(all)
  }

  const clearPendingProjections = () => {
    for (const pending of pendingProjections.values()) {
      clearTimeout(pending.timer)
    }
    pendingProjections.clear()
  }

  return {
    enqueueChannelWrite,
    scheduleProjection,
    flushProjectionForChannel,
    flushPendingProjections,
    flushPendingProjectionsAsync,
    clearPendingProjections,
  }
}
