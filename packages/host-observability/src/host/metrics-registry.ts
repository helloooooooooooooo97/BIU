import {
  Counter,
  Gauge,
  Histogram,
  Registry,
  collectDefaultMetrics,
  type DefaultMetricsCollectorConfiguration,
  type PrometheusContentType,
} from 'prom-client'
import { BoundedMap } from '@biu/web-client/cache'

const SANITIZED_NAME_CACHE_MAX = 1024
const MAX_SANITIZE_INPUT_LEN = 128
const MAX_DYNAMIC_GAUGES = 256
const MAX_DYNAMIC_GAUGE_SERIES = 128
const sanitizedNameCache = new BoundedMap<string, string>(SANITIZED_NAME_CACHE_MAX)

export function getSanitizedNameCacheStats(): { size: number; maxSize: number } {
  return { size: sanitizedNameCache.size, maxSize: sanitizedNameCache.maxSize }
}

export type MetricLabels = Record<string, string>

export class RingBuffer<T> {
  private readonly items: Array<T | undefined>
  private head = 0
  private count = 0
  readonly capacity: number

  constructor(capacity: number) {
    this.capacity = Math.max(1, Math.floor(capacity))
    this.items = new Array<T | undefined>(this.capacity)
  }

  push(item: T): void {
    this.items[(this.head + this.count) % this.capacity] = item
    if (this.count < this.capacity) this.count += 1
    else this.head = (this.head + 1) % this.capacity
  }

  get length(): number {
    return this.count
  }

  latest(): T | undefined {
    if (this.count === 0) return undefined
    return this.items[(this.head + this.count - 1) % this.capacity]
  }

  toArray(): T[] {
    const out = new Array<T>(this.count)
    for (let i = 0; i < this.count; i += 1) {
      out[i] = this.items[(this.head + i) % this.capacity] as T
    }
    return out
  }

  toArrayReverse(): T[] {
    const out = new Array<T>(this.count)
    for (let i = 0; i < this.count; i += 1) {
      out[i] = this.items[(this.head + this.count - 1 - i) % this.capacity] as T
    }
    return out
  }

  clear(): void {
    this.items.fill(undefined)
    this.head = 0
    this.count = 0
  }
}

export function round2(value: number): number {
  return Number.isFinite(value) ? Math.round(value * 100) / 100 : 0
}

function pickSorted(sorted: readonly number[], quantile: number): number {
  const q = Math.min(1, Math.max(0, quantile))
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1))
  return sorted[idx] ?? 0
}

export function computePercentile(values: readonly number[], quantile: number): number {
  if (values.length === 0) return 0
  return pickSorted([...values].sort((a, b) => a - b), quantile)
}

export function computePercentiles(values: readonly number[]): { p50: number; p95: number; p99: number; max: number } {
  if (values.length === 0) return { p50: 0, p95: 0, p99: 0, max: 0 }
  const sorted = [...values].sort((a, b) => a - b)
  return {
    p50: pickSorted(sorted, 0.5),
    p95: pickSorted(sorted, 0.95),
    p99: pickSorted(sorted, 0.99),
    max: sorted[sorted.length - 1] ?? 0,
  }
}

export function sanitizePrometheusName(raw: string): string {
  const input = String(raw ?? '').slice(0, MAX_SANITIZE_INPUT_LEN)
  const cached = sanitizedNameCache.get(input)
  if (cached !== undefined) return cached
  const cleaned = input.replace(/[^a-zA-Z0-9_:]/g, '_').replace(/_+/g, '_').replace(/^_+/, '')
  const result = !cleaned ? 'metric' : /^[0-9]/.test(cleaned) ? `m_${cleaned}` : cleaned
  sanitizedNameCache.set(input, result)
  return result
}

export type ScrapeCollector = () => Array<{ name: string; help?: string; value: number; labels?: MetricLabels }>

export interface MetricsRegistryOptions {
  collectDefaultMetrics?: boolean
  defaultMetricsConfig?: Omit<DefaultMetricsCollectorConfiguration<PrometheusContentType>, 'register'>
}

interface DynamicGaugeSlot {
  help: string
  labelKey: string
  labelNames: string[]
  gauge: Gauge<string>
  activeLabelSignatures: Set<string> | null
}

function buildLabelSignature(labelNames: readonly string[], labels?: MetricLabels): string {
  if (labelNames.length === 1) {
    return labels?.[labelNames[0]!] ?? ''
  }
  let sig = ''
  for (let i = 0; i < labelNames.length; i += 1) {
    if (i > 0) sig += '\x00'
    sig += labels?.[labelNames[i]!] ?? ''
  }
  return sig
}

export class MetricsRegistry {
  readonly promRegistry = new Registry()
  private readonly collectors = new Map<string, ScrapeCollector>()
  private readonly dynamicGauges = new Map<string, DynamicGaugeSlot>()
  private defaultMetricsEnabled = false
  private inFlightRender: Promise<string> | null = null

  constructor(opts?: MetricsRegistryOptions) {
    if (opts?.collectDefaultMetrics) this.enableDefaultMetrics(opts.defaultMetricsConfig)
  }

  enableDefaultMetrics(config?: Omit<DefaultMetricsCollectorConfiguration<PrometheusContentType>, 'register'>): void {
    if (this.defaultMetricsEnabled) return
    this.defaultMetricsEnabled = true
    collectDefaultMetrics({ ...config, register: this.promRegistry })
  }

  getPromRegistry(): Registry {
    return this.promRegistry
  }

  counter(name: string, help: string, labelNames: readonly string[] = []): Counter<string> {
    const safeName = sanitizePrometheusName(name)
    const existing = this.promRegistry.getSingleMetric(safeName)
    if (existing instanceof Counter) return existing
    return new Counter({ name: safeName, help, labelNames: [...labelNames], registers: [this.promRegistry] })
  }

  gauge(name: string, help: string, labelNames: readonly string[] = []): Gauge<string> {
    const safeName = sanitizePrometheusName(name)
    const existing = this.promRegistry.getSingleMetric(safeName)
    if (existing instanceof Gauge) return existing
    return new Gauge({ name: safeName, help, labelNames: [...labelNames], registers: [this.promRegistry] })
  }

  histogram(name: string, help: string, buckets: readonly number[], labelNames: readonly string[] = []): Histogram<string> {
    const safeName = sanitizePrometheusName(name)
    const existing = this.promRegistry.getSingleMetric(safeName)
    if (existing instanceof Histogram) return existing
    return new Histogram({
      name: safeName,
      help,
      buckets: [...buckets],
      labelNames: [...labelNames],
      registers: [this.promRegistry],
    })
  }

  registerCollector(name: string, collector: ScrapeCollector): () => void {
    this.collectors.set(name, collector)
    return () => {
      if (this.collectors.get(name) === collector) this.collectors.delete(name)
    }
  }

  reset(): void {
    this.promRegistry.resetMetrics()
  }

  private syncDynamicCollectors(): void {
    const grouped = new Map<
      string,
      { help: string; labelNames: Set<string> | null; samples: Array<{ labels?: MetricLabels; value: number }> }
    >()
    for (const collector of this.collectors.values()) {
      let samples: ReturnType<ScrapeCollector>
      try {
        samples = collector()
      } catch {
        continue
      }
      if (!Array.isArray(samples)) continue
      for (const sample of samples) {
        try {
          if (!sample || typeof sample !== 'object') continue
          if (!Number.isFinite(sample.value)) continue
          const metricName = sanitizePrometheusName(sample.name)
          if (!this.dynamicGauges.has(metricName) && this.promRegistry.getSingleMetric(metricName)) continue
          let group = grouped.get(metricName)
          if (!group) {
            if (grouped.size >= MAX_DYNAMIC_GAUGES) continue
            group = { help: sample.help ?? metricName, labelNames: null, samples: [] }
            grouped.set(metricName, group)
          }
          if (group.samples.length >= MAX_DYNAMIC_GAUGE_SERIES) continue
          let safeLabels: MetricLabels | undefined
          if (sample.labels && typeof sample.labels === 'object') {
            const entries = Object.entries(sample.labels)
            if (entries.length > 0) {
              safeLabels = {}
              if (!group.labelNames) group.labelNames = new Set()
              for (const [key, val] of entries) {
                group.labelNames.add(key)
                safeLabels[key] = String(val ?? '').slice(0, 128)
              }
            }
          }
          group.samples.push({ labels: safeLabels, value: sample.value })
        } catch {
          continue
        }
      }
    }

    for (const [name] of this.dynamicGauges) {
      if (!grouped.has(name)) {
        this.promRegistry.removeSingleMetric(name)
        this.dynamicGauges.delete(name)
      }
    }

    for (const [metricName, group] of grouped) {
      const labelNames = group.labelNames ? [...group.labelNames].sort() : []
      const labelKey = labelNames.length > 0 ? labelNames.join(',') : ''
      let slot = this.dynamicGauges.get(metricName)
      const recreated = !slot || slot.labelKey !== labelKey || slot.help !== group.help
      if (recreated) {
        this.promRegistry.removeSingleMetric(metricName)
        const gauge = new Gauge({ name: metricName, help: group.help, labelNames, registers: [this.promRegistry] })
        slot = {
          help: group.help,
          labelKey,
          labelNames,
          gauge,
          activeLabelSignatures: labelNames.length > 0 ? new Set() : null,
        }
        this.dynamicGauges.set(metricName, slot)
      }

      if (labelNames.length === 0) {
        // Unlabeled gauge: directly overwrite the single value without reset()
        for (const s of group.samples) {
          slot!.gauge.set(s.value)
        }
      } else {
        const nextSignatures = new Set<string>()
        for (const s of group.samples) {
          nextSignatures.add(buildLabelSignature(labelNames, s.labels))
        }
        if (!recreated && slot!.activeLabelSignatures) {
          for (const prev of slot!.activeLabelSignatures) {
            if (!nextSignatures.has(prev)) {
              slot!.gauge.reset()
              break
            }
          }
        }
        slot!.activeLabelSignatures = nextSignatures
        for (const s of group.samples) {
          if (s.labels && Object.keys(s.labels).length > 0) slot!.gauge.set(s.labels, s.value)
          else slot!.gauge.set(s.value)
        }
      }
    }
  }

  renderPrometheus(): Promise<string> {
    if (this.inFlightRender) return this.inFlightRender
    const p = (async () => {
      this.syncDynamicCollectors()
      return await this.promRegistry.metrics()
    })().finally(() => {
      if (this.inFlightRender === p) this.inFlightRender = null
    })
    this.inFlightRender = p
    return p
  }
}
