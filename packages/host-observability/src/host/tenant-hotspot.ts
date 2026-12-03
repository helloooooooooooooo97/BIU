import { BoundedMap } from '@biu/biu-ui/cache'
import type { DiagnosticsSnapshot } from '@biu/host-plugin-loader/ports'
import { round2 } from './metrics-registry.ts'

const MAX_WORKSPACES = 500
const BUCKET_MS = 60_000
const WINDOW_BUCKETS = 15

interface MinuteBucket {
  minute: number
  httpRequests: number
  sqlCount: number
  sqlTotalMs: number
  wsBroadcasts: number
}

interface WorkspaceSlot {
  buckets: MinuteBucket[]
  activeAgents: number
  lastSeenAt: number
}

export class TenantHotspotTracker {
  private readonly workspaces = new BoundedMap<string, WorkspaceSlot>(MAX_WORKSPACES)

  private getBucket(workspaceId: string, now = Date.now()): MinuteBucket | null {
    const clean = workspaceId.trim()
    if (!clean) return null
    let slot = this.workspaces.get(clean)
    if (!slot) {
      slot = { buckets: [], activeAgents: 0, lastSeenAt: now }
      this.workspaces.set(clean, slot)
    }
    slot.lastSeenAt = now
    const currentMinute = Math.floor(now / BUCKET_MS)
    const minKeep = currentMinute - WINDOW_BUCKETS + 1
    if (slot.buckets.length > 0 && slot.buckets[0]!.minute < minKeep) {
      slot.buckets = slot.buckets.filter((b) => b.minute >= minKeep)
    }
    const last = slot.buckets[slot.buckets.length - 1]
    if (last && last.minute === currentMinute) {
      return last
    }
    const fresh: MinuteBucket = {
      minute: currentMinute,
      httpRequests: 0,
      sqlCount: 0,
      sqlTotalMs: 0,
      wsBroadcasts: 0,
    }
    slot.buckets.push(fresh)
    return fresh
  }

  recordHttp(workspaceId: string, now = Date.now()): void {
    const bucket = this.getBucket(workspaceId, now)
    if (bucket) bucket.httpRequests += 1
  }

  recordSql(workspaceId: string, durationMs: number, now = Date.now()): void {
    const bucket = this.getBucket(workspaceId, now)
    if (!bucket) return
    bucket.sqlCount += 1
    if (Number.isFinite(durationMs) && durationMs >= 0) {
      bucket.sqlTotalMs += durationMs
    }
  }

  recordWsBroadcast(workspaceId: string, count = 1, now = Date.now()): void {
    const bucket = this.getBucket(workspaceId, now)
    if (bucket && count > 0) bucket.wsBroadcasts += count
  }

  setWorkspaceAgents(agentsByWorkspace: Record<string, number>, now = Date.now()): void {
    // Snapshot keys before touching BoundedMap entries
    for (const [, slot] of [...this.workspaces.entries()]) {
      slot.activeAgents = 0
    }
    for (const [wsId, count] of Object.entries(agentsByWorkspace)) {
      const clean = wsId.trim()
      if (!clean || !Number.isFinite(count) || count <= 0) continue
      let slot = this.workspaces.get(clean)
      if (!slot) {
        slot = { buckets: [], activeAgents: count, lastSeenAt: now }
        this.workspaces.set(clean, slot)
      } else {
        slot.activeAgents = count
        slot.lastSeenAt = now
      }
    }
  }

  getTopWorkspaces(limit = 20, windowMinutes = 5, now = Date.now()): DiagnosticsSnapshot['hotWorkspaces'] {
    const currentMinute = Math.floor(now / BUCKET_MS)
    const minMinute = currentMinute - Math.max(1, windowMinutes) + 1
    const rows: DiagnosticsSnapshot['hotWorkspaces'] = []

    for (const [workspaceId, slot] of [...this.workspaces.entries()]) {
      let httpRequests = 0
      let sqlCount = 0
      let sqlTotalMs = 0
      let wsBroadcasts = 0
      for (const b of slot.buckets) {
        if (b.minute < minMinute) continue
        httpRequests += b.httpRequests
        sqlCount += b.sqlCount
        sqlTotalMs += b.sqlTotalMs
        wsBroadcasts += b.wsBroadcasts
      }
      if (httpRequests === 0 && sqlCount === 0 && wsBroadcasts === 0 && slot.activeAgents === 0) {
        continue
      }
      rows.push({
        workspaceId,
        httpRequests,
        sqlCount,
        sqlTotalMs: round2(sqlTotalMs),
        wsBroadcasts,
        activeAgents: slot.activeAgents,
      })
    }

    rows.sort((a, b) => {
      const scoreA = a.httpRequests + a.sqlCount * 0.5 + a.sqlTotalMs * 0.1 + a.wsBroadcasts * 0.25 + a.activeAgents * 10
      const scoreB = b.httpRequests + b.sqlCount * 0.5 + b.sqlTotalMs * 0.1 + b.wsBroadcasts * 0.25 + b.activeAgents * 10
      return scoreB - scoreA
    })

    return rows.slice(0, limit)
  }

  getCacheStats(): { size: number; maxSize: number } {
    return { size: this.workspaces.size, maxSize: this.workspaces.maxSize }
  }

  reset(): void {
    this.workspaces.clear()
  }
}
