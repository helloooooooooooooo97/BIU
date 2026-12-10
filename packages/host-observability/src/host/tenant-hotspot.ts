import { BoundedMap } from '@biu/web-client/cache'
import type { DiagnosticsSnapshot } from '@biu/host-runtime/ports'
import { round2 } from './metrics-registry.ts'

const MAX_WORKSPACES = 500
const MAX_WORKSPACE_ID_LEN = 128
const BUCKET_MS = 60_000
const WINDOW_BUCKETS = 60

interface MinuteBucket {
  minute: number
  httpRequests: number
  sqlCount: number
  sqlTotalMs: number
  wsBroadcasts: number
}

interface WorkspaceSlot {
  buckets: Map<number, MinuteBucket>
  activeAgents: number
  lastSeenAt: number
}

export class TenantHotspotTracker {
  private readonly workspaces = new BoundedMap<string, WorkspaceSlot>(MAX_WORKSPACES)

  private normalizeWorkspaceId(raw: string): string {
    if (typeof raw !== 'string') return ''
    const trimmed = raw.length > MAX_WORKSPACE_ID_LEN * 2 ? raw.slice(0, MAX_WORKSPACE_ID_LEN * 2).trim() : raw.trim()
    return trimmed.slice(0, MAX_WORKSPACE_ID_LEN)
  }

  private getBucket(workspaceId: string, now = Date.now()): MinuteBucket | null {
    const clean = this.normalizeWorkspaceId(workspaceId)
    if (!clean) return null
    const safeNow = Number.isFinite(now) && now > 0 ? now : Date.now()
    let slot = this.workspaces.get(clean)
    if (!slot) {
      slot = { buckets: new Map(), activeAgents: 0, lastSeenAt: safeNow }
      this.workspaces.set(clean, slot)
    }
    if (safeNow > slot.lastSeenAt) slot.lastSeenAt = safeNow
    const currentMinute = Math.floor(safeNow / BUCKET_MS)
    const maxMinute = Math.floor(slot.lastSeenAt / BUCKET_MS)
    const minKeep = maxMinute - WINDOW_BUCKETS + 1
    if (currentMinute < minKeep) return null

    const existing = slot.buckets.get(currentMinute)
    if (existing) return existing

    // Prune expired buckets and guarantee hard cap <= WINDOW_BUCKETS even under clock skew
    for (const minute of slot.buckets.keys()) {
      if (minute < minKeep) slot.buckets.delete(minute)
    }
    while (slot.buckets.size >= WINDOW_BUCKETS) {
      let oldestMinute = Infinity
      for (const minute of slot.buckets.keys()) {
        if (minute < oldestMinute) oldestMinute = minute
      }
      if (!Number.isFinite(oldestMinute)) break
      slot.buckets.delete(oldestMinute)
    }

    const fresh: MinuteBucket = {
      minute: currentMinute,
      httpRequests: 0,
      sqlCount: 0,
      sqlTotalMs: 0,
      wsBroadcasts: 0,
    }
    slot.buckets.set(currentMinute, fresh)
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
      const clean = this.normalizeWorkspaceId(wsId)
      if (!clean || !Number.isFinite(count) || count <= 0) continue
      let slot = this.workspaces.get(clean)
      if (!slot) {
        slot = { buckets: new Map(), activeAgents: count, lastSeenAt: now }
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
      for (const b of slot.buckets.values()) {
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
