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
    const idx = (this.head + this.count) % this.capacity
    this.items[idx] = item
    if (this.count < this.capacity) {
      this.count += 1
    } else {
      this.head = (this.head + 1) % this.capacity
    }
  }

  get length(): number {
    return this.count
  }

  latest(): T | undefined {
    if (this.count === 0) return undefined
    const idx = (this.head + this.count - 1) % this.capacity
    return this.items[idx]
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
  if (!Number.isFinite(value)) return 0
  return Math.round(value * 100) / 100
}

export function computePercentile(values: readonly number[], quantile: number): number {
  if (values.length === 0) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const q = Math.min(1, Math.max(0, quantile))
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1))
  return sorted[idx] ?? 0
}

export function computePercentiles(values: readonly number[]): { p50: number; p95: number; p99: number; max: number } {
  if (values.length === 0) return { p50: 0, p95: 0, p99: 0, max: 0 }
  const sorted = [...values].sort((a, b) => a - b)
  const pick = (q: number) => {
    const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1))
    return sorted[idx] ?? 0
  }
  return {
    p50: pick(0.5),
    p95: pick(0.95),
    p99: pick(0.99),
    max: sorted[sorted.length - 1] ?? 0,
  }
}

export function sanitizePrometheusName(raw: string): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9_:]/g, '_').replace(/_+/g, '_').replace(/^_+/, '')
  if (!cleaned) return 'metric'
  return /^[0-9]/.test(cleaned) ? `m_${cleaned}` : cleaned
}

function escapeHelp(text: string): string {
  return text.replace(/\\/g, '\\\\').replace(/\n/g, '\\n')
}

function escapeLabelValue(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/"/g, '\\"')
}

function encodeLabels(labels?: MetricLabels): { key: string; normalized: MetricLabels } {
  if (!labels) return { key: '', normalized: {} }
  const keys = Object.keys(labels).sort()
  if (keys.length === 0) return { key: '', normalized: {} }
  const normalized: MetricLabels = {}
  const parts: string[] = []
  for (const k of keys) {
    const v = String(labels[k] ?? '')
    normalized[k] = v
    parts.push(`${k}=${JSON.stringify(v)}`)
  }
  return { key: parts.join(','), normalized }
}

function formatLabels(labels: MetricLabels, extra?: [string, string]): string {
  const entries = Object.entries(labels)
  if (extra) entries.push(extra)
  if (entries.length === 0) return ''
  const rendered = entries.map(([k, v]) => `${sanitizePrometheusName(k)}="${escapeLabelValue(v)}"`).join(',')
  return `{${rendered}}`
}

function formatNumber(n: number): string {
  if (Number.isNaN(n)) return 'NaN'
  if (n === Infinity) return '+Inf'
  if (n === -Infinity) return '-Inf'
  return String(n)
}

const DEFAULT_MAX_SERIES = 500
const OVERFLOW_KEY = '__overflow__'
const OVERFLOW_LABELS: MetricLabels = { overflow: 'true' }

export class CounterMetric {
  readonly kind = 'counter' as const
  private readonly series = new Map<string, { labels: MetricLabels; value: number }>()
  private readonly maxSeries: number

  constructor(
    readonly name: string,
    readonly help: string,
    opts?: { maxSeries?: number },
  ) {
    this.maxSeries = Math.max(1, opts?.maxSeries ?? DEFAULT_MAX_SERIES)
  }

  inc(labels?: MetricLabels, delta = 1): void {
    if (!Number.isFinite(delta) || delta < 0) return
    const { key, normalized } = encodeLabels(labels)
    let entry = this.series.get(key)
    if (!entry) {
      if (this.series.size >= this.maxSeries) {
        entry = this.series.get(OVERFLOW_KEY)
        if (!entry) {
          entry = { labels: OVERFLOW_LABELS, value: 0 }
          this.series.set(OVERFLOW_KEY, entry)
        }
      } else {
        entry = { labels: normalized, value: 0 }
        this.series.set(key, entry)
      }
    }
    entry.value += delta
  }

  get(labels?: MetricLabels): number {
    const { key } = encodeLabels(labels)
    return this.series.get(key)?.value ?? 0
  }

  total(): number {
    let sum = 0
    for (const item of this.series.values()) sum += item.value
    return sum
  }

  seriesCount(): number {
    return this.series.size
  }

  reset(): void {
    this.series.clear()
  }

  render(): string[] {
    const lines = [`# HELP ${this.name} ${escapeHelp(this.help)}`, `# TYPE ${this.name} counter`]
    if (this.series.size === 0) {
      lines.push(`${this.name} 0`)
      return lines
    }
    for (const { labels, value } of this.series.values()) {
      lines.push(`${this.name}${formatLabels(labels)} ${formatNumber(value)}`)
    }
    return lines
  }
}

export class GaugeMetric {
  readonly kind = 'gauge' as const
  private readonly series = new Map<string, { labels: MetricLabels; value: number }>()
  private readonly maxSeries: number

  constructor(
    readonly name: string,
    readonly help: string,
    opts?: { maxSeries?: number },
  ) {
    this.maxSeries = Math.max(1, opts?.maxSeries ?? DEFAULT_MAX_SERIES)
  }

  set(value: number, labels?: MetricLabels): void {
    if (!Number.isFinite(value)) return
    const { key, normalized } = encodeLabels(labels)
    let entry = this.series.get(key)
    if (!entry) {
      if (this.series.size >= this.maxSeries) {
        entry = this.series.get(OVERFLOW_KEY)
        if (!entry) {
          entry = { labels: OVERFLOW_LABELS, value: 0 }
          this.series.set(OVERFLOW_KEY, entry)
        }
      } else {
        entry = { labels: normalized, value: 0 }
        this.series.set(key, entry)
      }
    }
    entry.value = value
  }

  inc(labels?: MetricLabels, delta = 1): void {
    this.set(this.get(labels) + delta, labels)
  }

  dec(labels?: MetricLabels, delta = 1): void {
    this.set(this.get(labels) - delta, labels)
  }

  get(labels?: MetricLabels): number {
    const { key } = encodeLabels(labels)
    return this.series.get(key)?.value ?? 0
  }

  reset(): void {
    this.series.clear()
  }

  render(): string[] {
    const lines = [`# HELP ${this.name} ${escapeHelp(this.help)}`, `# TYPE ${this.name} gauge`]
    if (this.series.size === 0) {
      lines.push(`${this.name} 0`)
      return lines
    }
    for (const { labels, value } of this.series.values()) {
      lines.push(`${this.name}${formatLabels(labels)} ${formatNumber(value)}`)
    }
    return lines
  }
}

interface HistogramSeries {
  labels: MetricLabels
  bucketCounts: number[]
  count: number
  sum: number
  max: number
  samples: RingBuffer<number>
}

export class HistogramMetric {
  readonly kind = 'histogram' as const
  readonly buckets: readonly number[]
  private readonly series = new Map<string, HistogramSeries>()
  private readonly maxSeries: number
  private readonly sampleSize: number

  constructor(
    readonly name: string,
    readonly help: string,
    buckets: readonly number[],
    opts?: { maxSeries?: number; sampleSize?: number },
  ) {
    this.buckets = [...buckets].filter((n) => Number.isFinite(n)).sort((a, b) => a - b)
    this.maxSeries = Math.max(1, opts?.maxSeries ?? DEFAULT_MAX_SERIES)
    this.sampleSize = Math.max(16, opts?.sampleSize ?? 512)
  }

  observe(value: number, labels?: MetricLabels): void {
    if (!Number.isFinite(value) || value < 0) return
    const { key, normalized } = encodeLabels(labels)
    let entry = this.series.get(key)
    if (!entry) {
      if (this.series.size >= this.maxSeries) {
        entry = this.series.get(OVERFLOW_KEY)
        if (!entry) {
          entry = this.createSeries(OVERFLOW_LABELS)
          this.series.set(OVERFLOW_KEY, entry)
        }
      } else {
        entry = this.createSeries(normalized)
        this.series.set(key, entry)
      }
    }
    for (let i = 0; i < this.buckets.length; i += 1) {
      if (value <= this.buckets[i]!) {
        entry.bucketCounts[i]! += 1
        break
      }
    }
    entry.count += 1
    entry.sum += value
    if (value > entry.max) entry.max = value
    entry.samples.push(value)
  }

  private createSeries(labels: MetricLabels): HistogramSeries {
    return {
      labels,
      bucketCounts: new Array<number>(this.buckets.length).fill(0),
      count: 0,
      sum: 0,
      max: 0,
      samples: new RingBuffer<number>(this.sampleSize),
    }
  }

  quantiles(labels?: MetricLabels): { count: number; sum: number; p50: number; p95: number; p99: number; max: number } {
    if (labels !== undefined) {
      const { key } = encodeLabels(labels)
      const entry = this.series.get(key)
      if (!entry || entry.count === 0) return { count: 0, sum: 0, p50: 0, p95: 0, p99: 0, max: 0 }
      const p = computePercentiles(entry.samples.toArray())
      return { count: entry.count, sum: entry.sum, p50: p.p50, p95: p.p95, p99: p.p99, max: entry.max }
    }
    // Aggregate across all series
    let count = 0
    let sum = 0
    let max = 0
    const allSamples: number[] = []
    for (const entry of this.series.values()) {
      count += entry.count
      sum += entry.sum
      if (entry.max > max) max = entry.max
      for (const s of entry.samples.toArray()) allSamples.push(s)
    }
    if (count === 0) return { count: 0, sum: 0, p50: 0, p95: 0, p99: 0, max: 0 }
    const p = computePercentiles(allSamples)
    return { count, sum, p50: p.p50, p95: p.p95, p99: p.p99, max }
  }

  /**
   * Standard Prometheus linear interpolation quantile from histogram buckets.
   */
  bucketQuantile(q: number, labels?: MetricLabels): number {
    const entry = labels !== undefined ? this.series.get(encodeLabels(labels).key) : undefined
    const bucketCounts = new Array<number>(this.buckets.length).fill(0)
    let total = 0
    if (labels !== undefined) {
      if (!entry || entry.count === 0) return 0
      total = entry.count
      for (let i = 0; i < this.buckets.length; i += 1) bucketCounts[i] = entry.bucketCounts[i]!
    } else {
      for (const s of this.series.values()) {
        total += s.count
        for (let i = 0; i < this.buckets.length; i += 1) bucketCounts[i]! += s.bucketCounts[i]!
      }
      if (total === 0) return 0
    }
    const target = Math.min(1, Math.max(0, q)) * total
    let cumulative = 0
    let prevBound = 0
    for (let i = 0; i < this.buckets.length; i += 1) {
      const prevCum = cumulative
      cumulative += bucketCounts[i]!
      const upper = this.buckets[i]!
      if (cumulative >= target) {
        const inBucket = cumulative - prevCum
        if (inBucket <= 0) return upper
        const fraction = (target - prevCum) / inBucket
        return prevBound + (upper - prevBound) * fraction
      }
      prevBound = upper
    }
    return this.buckets[this.buckets.length - 1] ?? 0
  }

  reset(): void {
    this.series.clear()
  }

  render(): string[] {
    const lines = [`# HELP ${this.name} ${escapeHelp(this.help)}`, `# TYPE ${this.name} histogram`]
    if (this.series.size === 0) {
      for (const b of this.buckets) {
        lines.push(`${this.name}_bucket{le="${formatNumber(b)}"} 0`)
      }
      lines.push(`${this.name}_bucket{le="+Inf"} 0`)
      lines.push(`${this.name}_sum 0`)
      lines.push(`${this.name}_count 0`)
      return lines
    }
    for (const { labels, bucketCounts, count, sum } of this.series.values()) {
      let cumulative = 0
      for (let i = 0; i < this.buckets.length; i += 1) {
        cumulative += bucketCounts[i]!
        lines.push(`${this.name}_bucket${formatLabels(labels, ['le', formatNumber(this.buckets[i]!)])} ${cumulative}`)
      }
      lines.push(`${this.name}_bucket${formatLabels(labels, ['le', '+Inf'])} ${count}`)
      lines.push(`${this.name}_sum${formatLabels(labels)} ${formatNumber(round2(sum))}`)
      lines.push(`${this.name}_count${formatLabels(labels)} ${count}`)
    }
    return lines
  }
}

export type ScrapeCollector = () => Array<{ name: string; help?: string; value: number; labels?: MetricLabels }>

export class MetricsRegistry {
  private readonly metrics = new Map<string, CounterMetric | GaugeMetric | HistogramMetric>()
  private readonly collectors = new Map<string, ScrapeCollector>()

  counter(name: string, help: string, opts?: { maxSeries?: number }): CounterMetric {
    const safeName = sanitizePrometheusName(name)
    const existing = this.metrics.get(safeName)
    if (existing && existing.kind === 'counter') return existing
    const metric = new CounterMetric(safeName, help, opts)
    this.metrics.set(safeName, metric)
    return metric
  }

  gauge(name: string, help: string, opts?: { maxSeries?: number }): GaugeMetric {
    const safeName = sanitizePrometheusName(name)
    const existing = this.metrics.get(safeName)
    if (existing && existing.kind === 'gauge') return existing
    const metric = new GaugeMetric(safeName, help, opts)
    this.metrics.set(safeName, metric)
    return metric
  }

  histogram(
    name: string,
    help: string,
    buckets: readonly number[],
    opts?: { maxSeries?: number; sampleSize?: number },
  ): HistogramMetric {
    const safeName = sanitizePrometheusName(name)
    const existing = this.metrics.get(safeName)
    if (existing && existing.kind === 'histogram') return existing
    const metric = new HistogramMetric(safeName, help, buckets, opts)
    this.metrics.set(safeName, metric)
    return metric
  }

  registerCollector(name: string, collector: ScrapeCollector): () => void {
    this.collectors.set(name, collector)
    return () => {
      if (this.collectors.get(name) === collector) this.collectors.delete(name)
    }
  }

  reset(): void {
    for (const metric of this.metrics.values()) {
      if (metric.kind === 'counter' || metric.kind === 'histogram') {
        metric.reset()
      }
    }
  }

  renderPrometheus(): string {
    const chunks: string[] = []
    for (const metric of this.metrics.values()) {
      chunks.push(metric.render().join('\n'))
    }
    const groupedDynamic = new Map<string, { help: string; lines: string[] }>()
    for (const collector of this.collectors.values()) {
      let samples: ReturnType<ScrapeCollector>
      try {
        samples = collector()
      } catch {
        continue
      }
      for (const sample of samples) {
        if (!Number.isFinite(sample.value)) continue
        const metricName = sanitizePrometheusName(sample.name)
        let group = groupedDynamic.get(metricName)
        if (!group) {
          group = { help: sample.help ?? metricName, lines: [] }
          groupedDynamic.set(metricName, group)
        }
        const labelStr = sample.labels ? formatLabels(sample.labels) : ''
        group.lines.push(`${metricName}${labelStr} ${formatNumber(sample.value)}`)
      }
    }
    for (const [metricName, group] of groupedDynamic) {
      chunks.push(
        [`# HELP ${metricName} ${escapeHelp(group.help)}`, `# TYPE ${metricName} gauge`, ...group.lines].join('\n'),
      )
    }
    return chunks.join('\n\n') + '\n'
  }
}
