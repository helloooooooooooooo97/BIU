import type { CacheStatSnapshot } from '@biu/host-runtime/ports'
import { round2 } from '../metrics-registry.ts'
import { MAX_GAUGE_KEYS_PER_GROUP } from './constants.ts'

export type CacheStatProvider = () => { size: number; maxSize: number; hits?: number; misses?: number }

export class GaugeAndCacheRegistry {
  readonly gauges = new Map<string, () => Record<string, number>>()
  readonly cacheStats = new Map<string, CacheStatProvider>()

  registerGauge(name: string, fn: () => Record<string, number>): () => void {
    const clean = String(name ?? '').trim()
    if (!clean) return () => {}
    this.gauges.set(clean, fn)
    return () => {
      if (this.gauges.get(clean) === fn) this.gauges.delete(clean)
    }
  }

  registerCacheStat(name: string, fn: CacheStatProvider): () => void {
    const clean = String(name ?? '').trim()
    if (!clean) return () => {}
    this.cacheStats.set(clean, fn)
    return () => {
      if (this.cacheStats.get(clean) === fn) this.cacheStats.delete(clean)
    }
  }

  collectAllGauges(): Map<string, number> {
    const flat = new Map<string, number>()
    for (const [group, fn] of this.gauges) {
      try {
        const values = fn()
        if (!values || typeof values !== 'object') continue
        let seen = 0
        for (const key in values) {
          if (!Object.prototype.hasOwnProperty.call(values, key)) continue
          if (seen >= MAX_GAUGE_KEYS_PER_GROUP) break
          seen += 1
          let val: unknown
          try {
            val = values[key]
          } catch {
            continue
          }
          if (typeof val !== 'number' || !Number.isFinite(val)) continue
          flat.set(`${group}.${key}`, val)
          if (!flat.has(key)) flat.set(key, val)
        }
      } catch {
        continue
      }
    }
    return flat
  }

  readGaugeValue(keys: string[], fallback = 0, flat?: Map<string, number>): number {
    if (flat) {
      for (const k of keys) {
        const val = flat.get(k)
        if (val !== undefined) return val
      }
      return fallback
    }
    let evaluatedGroups: Map<string, Record<string, number> | null> | null = null
    for (const k of keys) {
      const dot = k.indexOf('.')
      if (dot <= 0) continue
      const group = k.slice(0, dot)
      const subKey = k.slice(dot + 1)
      if (!evaluatedGroups) evaluatedGroups = new Map()
      let values = evaluatedGroups.get(group)
      if (values === undefined) {
        const fn = this.gauges.get(group)
        if (!fn) {
          evaluatedGroups.set(group, null)
          continue
        }
        try {
          const res = fn()
          values = res && typeof res === 'object' ? res : null
        } catch {
          values = null
        }
        evaluatedGroups.set(group, values)
      }
      let val: unknown
      try {
        val = values?.[subKey]
      } catch {
        val = undefined
      }
      if (typeof val === 'number' && Number.isFinite(val)) return val
    }
    const map = this.collectAllGauges()
    for (const k of keys) {
      const val = map.get(k)
      if (val !== undefined) return val
    }
    return fallback
  }

  collectCacheStats(): CacheStatSnapshot[] {
    const out: CacheStatSnapshot[] = []
    for (const [name, fn] of this.cacheStats) {
      try {
        const res = fn()
        const size = Math.max(0, Number(res?.size) || 0)
        const maxSize = Math.max(0, Number(res?.maxSize) || 0)
        const utilization = maxSize > 0 ? round2(size / maxSize) : 0
        const hasHits = typeof res?.hits === 'number' && Number.isFinite(res.hits)
        const hasMisses = typeof res?.misses === 'number' && Number.isFinite(res.misses)
        if (hasHits || hasMisses) {
          const hits = Math.max(0, Math.floor(hasHits ? res.hits! : 0))
          const misses = Math.max(0, Math.floor(hasMisses ? res.misses! : 0))
          const total = hits + misses
          const hitRate = total > 0 ? round2(hits / total) : 0
          out.push({ name, size, maxSize, utilization, hits, misses, hitRate })
        } else {
          out.push({ name, size, maxSize, utilization })
        }
      } catch {
        /* ignore faulty cache stat provider */
      }
    }
    out.sort((a, b) => b.utilization - a.utilization || a.name.localeCompare(b.name))
    return out
  }
}
