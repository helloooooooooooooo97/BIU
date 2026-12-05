import {
  Counter,
  Gauge,
  Histogram,
  Registry,
  collectDefaultMetrics,
  type DefaultMetricsCollectorConfiguration,
  type PrometheusContentType,
} from 'prom-client'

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

function sanitizeLabelName(raw: string): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9_]/g, '_').replace(/_+/g, '_')
  if (!cleaned) return 'label'
  return /^[0-9]/.test(cleaned) ? `l_${cleaned}` : cleaned
}

function escapeHelp(text: string): string {
  return text.replace(/\\/g, '\\\\').replace(/\n/g, '\\n')
}

function escapeLabelValue(value: string | number): string {
  return String(value).replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/"/g, '\\"')
}

function encodeLabels(labels?: MetricLabels): { key: string; normalized: MetricLabels } {
  if (!labels) return { key: '', normalized: {} }
  const rawKeys = Object.keys(labels)
  if (rawKeys.length === 0) return { key: '', normalized: {} }
  const sanitizedPairs: Array<[string, string]> = []
  for (const rawKey of rawKeys) {
    const k = sanitizeLabelName(rawKey)
    const v = String(labels[rawKey] ?? '')
    sanitizedPairs.push([k, v])
  }
  const sortedKeys = sanitizedPairs.map(([k]) => k).sort()
  const normalized: MetricLabels = {}
  for (const [k, v] of sanitizedPairs) {
    normalized[k] = v
  }
  const parts: string[] = []
  for (const k of sortedKeys) {
    parts.push(`${k}=${JSON.stringify(normalized[k] ?? '')}`)
  }
  return { key: parts.join(','), normalized }
}

function formatLabels(labels: Record<string, string | number>, extra?: [string, string]): string {
  const entries = Object.entries(labels)
  if (extra) entries.push(extra)
  if (entries.length === 0) return ''
  const rendered = entries.map(([k, v]) => `${sanitizeLabelName(k)}="${escapeLabelValue(v)}"`).join(',')
  return `{${rendered}}`
}

function formatNumber(n: number): string {
  if (Number.isNaN(n)) return 'NaN'
  if (n === Infinity) return '+Inf'
  if (n === -Infinity) return '-Inf'
  return String(n)
}

function normalizeLabelNames(names?: readonly string[]): string[] {
  if (!names || names.length === 0) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const raw of names) {
    const safe = sanitizeLabelName(raw)
    if (!seen.has(safe)) {
      seen.add(safe)
      out.push(safe)
    }
  }
  return out
}

interface PromInternalCounterOrGauge {
  name: string
  help: string
  type: 'counter' | 'gauge'
  collect?: () => void | Promise<void>
  hashMap?: Record<string, { value: number; labels: Record<string, string | number> }>
}

interface PromInternalHistogram {
  name: string
  help: string
  type: 'histogram'
  collect?: () => void | Promise<void>
  upperBounds?: readonly number[]
  hashMap?: Record<
    string,
    {
      labels: Record<string, string | number>
      bucketValues: Record<number, number>
      sum: number
      count: number
    }
  >
}

type PromInternalMetric = PromInternalCounterOrGauge | PromInternalHistogram

function renderPromMetricLines(metric: PromInternalMetric): string[] {
  if (typeof metric.collect === 'function') {
    try {
      const maybePromise = metric.collect()
      if (maybePromise && typeof (maybePromise as Promise<unknown>).catch === 'function') {
        ;(maybePromise as Promise<unknown>).catch(() => {})
      }
    } catch {
      // Ignore collector failures during synchronous scrape
    }
  }

  const lines = [`# HELP ${metric.name} ${escapeHelp(metric.help)}`, `# TYPE ${metric.name} ${metric.type}`]
  const entries = Object.values(metric.hashMap ?? {})

  if (metric.type === 'histogram') {
    const upperBounds = metric.upperBounds ?? []
    for (const entry of entries) {
      let cumulative = 0
      for (const bound of upperBounds) {
        cumulative += entry.bucketValues[bound] ?? 0
        lines.push(`${metric.name}_bucket${formatLabels(entry.labels, ['le', formatNumber(bound)])} ${cumulative}`)
      }
      lines.push(`${metric.name}_bucket${formatLabels(entry.labels, ['le', '+Inf'])} ${entry.count}`)
      lines.push(`${metric.name}_sum${formatLabels(entry.labels)} ${formatNumber(entry.sum)}`)
      lines.push(`${metric.name}_count${formatLabels(entry.labels)} ${entry.count}`)
    }
    return lines
  }

  for (const entry of entries) {
    lines.push(`${metric.name}${formatLabels(entry.labels)} ${formatNumber(entry.value)}`)
  }
  return lines
}

/**
 * Synchronously render all metrics registered on an isolated `prom-client` `Registry`
 * in Prometheus text exposition format (v0.0.4).
 */
export function renderPromRegistrySync(registry: Registry): string {
  const chunks: string[] = []
  const metrics = registry.getMetricsAsArray() as unknown as PromInternalMetric[]
  for (const metric of metrics) {
    chunks.push(renderPromMetricLines(metric).join('\n'))
  }
  return chunks.length > 0 ? chunks.join('\n\n') + '\n' : '\n'
}

const DEFAULT_MAX_SERIES = 500
const OVERFLOW_KEY = '__overflow__'
const OVERFLOW_LABELS: MetricLabels = { overflow: 'true' }

export interface MetricOptions {
  maxSeries?: number
  labelNames?: readonly string[]
  registry?: Registry
}

export class CounterMetric {
  readonly kind = 'counter' as const
  private readonly series = new Map<string, { labels: MetricLabels; value: number }>()
  private readonly maxSeries: number
  private readonly promRegistry: Registry
  private labelNames: string[]
  private promCounter: Counter<string>

  constructor(
    readonly name: string,
    readonly help: string,
    opts?: MetricOptions,
  ) {
    this.maxSeries = Math.max(1, opts?.maxSeries ?? DEFAULT_MAX_SERIES)
    this.promRegistry = opts?.registry ?? new Registry()
    this.labelNames = normalizeLabelNames(opts?.labelNames)
    this.promCounter = this.createPromCounter(this.labelNames)
  }

  private createPromCounter(labelNames: string[]): Counter<string> {
    this.promRegistry.removeSingleMetric(this.name)
    return new Counter({
      name: this.name,
      help: this.help,
      labelNames,
      registers: [this.promRegistry],
    })
  }

  private ensureLabelsRegistered(labels: MetricLabels): boolean {
    let added = false
    for (const key of Object.keys(labels)) {
      if (!this.labelNames.includes(key)) {
        this.labelNames.push(key)
        added = true
      }
    }
    if (!added) return false
    this.promCounter = this.createPromCounter(this.labelNames)
    for (const entry of this.series.values()) {
      if (Object.keys(entry.labels).length > 0) {
        this.promCounter.inc(entry.labels, entry.value)
      } else {
        this.promCounter.inc(entry.value)
      }
    }
    return true
  }

  get promMetric(): Counter<string> {
    return this.promCounter
  }

  inc(labels?: MetricLabels, delta = 1): void {
    if (!Number.isFinite(delta) || delta < 0) return
    const { key, normalized } = encodeLabels(labels)
    let entry = this.series.get(key)
    let targetLabels: MetricLabels
    if (!entry) {
      if (this.series.size >= this.maxSeries) {
        targetLabels = OVERFLOW_LABELS
        entry = this.series.get(OVERFLOW_KEY)
        if (!entry) {
          entry = { labels: OVERFLOW_LABELS, value: 0 }
          this.series.set(OVERFLOW_KEY, entry)
        }
      } else {
        targetLabels = normalized
        entry = { labels: normalized, value: 0 }
        this.series.set(key, entry)
      }
    } else {
      targetLabels = entry.labels
    }
    entry.value += delta
    if (!this.ensureLabelsRegistered(targetLabels)) {
      if (Object.keys(targetLabels).length > 0) {
        this.promCounter.inc(targetLabels, delta)
      } else {
        this.promCounter.inc(delta)
      }
    }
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
    this.promCounter.reset()
  }

  render(): string[] {
    return renderPromMetricLines(this.promCounter as unknown as PromInternalMetric)
  }
}

export class GaugeMetric {
  readonly kind = 'gauge' as const
  private readonly series = new Map<string, { labels: MetricLabels; value: number }>()
  private readonly maxSeries: number
  private readonly promRegistry: Registry
  private labelNames: string[]
  private promGauge: Gauge<string>

  constructor(
    readonly name: string,
    readonly help: string,
    opts?: MetricOptions,
  ) {
    this.maxSeries = Math.max(1, opts?.maxSeries ?? DEFAULT_MAX_SERIES)
    this.promRegistry = opts?.registry ?? new Registry()
    this.labelNames = normalizeLabelNames(opts?.labelNames)
    this.promGauge = this.createPromGauge(this.labelNames)
  }

  private createPromGauge(labelNames: string[]): Gauge<string> {
    this.promRegistry.removeSingleMetric(this.name)
    return new Gauge({
      name: this.name,
      help: this.help,
      labelNames,
      registers: [this.promRegistry],
    })
  }

  private ensureLabelsRegistered(labels: MetricLabels): boolean {
    let added = false
    for (const key of Object.keys(labels)) {
      if (!this.labelNames.includes(key)) {
        this.labelNames.push(key)
        added = true
      }
    }
    if (!added) return false
    this.promGauge = this.createPromGauge(this.labelNames)
    for (const entry of this.series.values()) {
      if (Object.keys(entry.labels).length > 0) {
        this.promGauge.set(entry.labels, entry.value)
      } else {
        this.promGauge.set(entry.value)
      }
    }
    return true
  }

  get promMetric(): Gauge<string> {
    return this.promGauge
  }

  set(value: number, labels?: MetricLabels): void {
    if (!Number.isFinite(value)) return
    const { key, normalized } = encodeLabels(labels)
    let entry = this.series.get(key)
    let targetLabels: MetricLabels
    if (!entry) {
      if (this.series.size >= this.maxSeries) {
        targetLabels = OVERFLOW_LABELS
        entry = this.series.get(OVERFLOW_KEY)
        if (!entry) {
          entry = { labels: OVERFLOW_LABELS, value: 0 }
          this.series.set(OVERFLOW_KEY, entry)
        }
      } else {
        targetLabels = normalized
        entry = { labels: normalized, value: 0 }
        this.series.set(key, entry)
      }
    } else {
      targetLabels = entry.labels
    }
    entry.value = value
    if (!this.ensureLabelsRegistered(targetLabels)) {
      if (Object.keys(targetLabels).length > 0) {
        this.promGauge.set(targetLabels, value)
      } else {
        this.promGauge.set(value)
      }
    }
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
    this.promGauge.reset()
  }

  render(): string[] {
    return renderPromMetricLines(this.promGauge as unknown as PromInternalMetric)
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

export interface HistogramMetricOptions extends MetricOptions {
  sampleSize?: number
}

export class HistogramMetric {
  readonly kind = 'histogram' as const
  readonly buckets: readonly number[]
  private readonly series = new Map<string, HistogramSeries>()
  private readonly maxSeries: number
  private readonly sampleSize: number
  private readonly promRegistry: Registry
  private labelNames: string[]
  private promHistogram: Histogram<string>

  constructor(
    readonly name: string,
    readonly help: string,
    buckets: readonly number[],
    opts?: HistogramMetricOptions,
  ) {
    this.buckets = [...buckets].filter((n) => Number.isFinite(n)).sort((a, b) => a - b)
    this.maxSeries = Math.max(1, opts?.maxSeries ?? DEFAULT_MAX_SERIES)
    this.sampleSize = Math.max(16, opts?.sampleSize ?? 512)
    this.promRegistry = opts?.registry ?? new Registry()
    this.labelNames = normalizeLabelNames(opts?.labelNames)
    this.promHistogram = this.createPromHistogram(this.labelNames)
  }

  private createPromHistogram(labelNames: string[]): Histogram<string> {
    this.promRegistry.removeSingleMetric(this.name)
    return new Histogram({
      name: this.name,
      help: this.help,
      buckets: [...this.buckets],
      labelNames,
      registers: [this.promRegistry],
    })
  }

  private ensureLabelsRegistered(labels: MetricLabels): boolean {
    let added = false
    for (const key of Object.keys(labels)) {
      if (!this.labelNames.includes(key)) {
        this.labelNames.push(key)
        added = true
      }
    }
    if (!added) return false
    this.promHistogram = this.createPromHistogram(this.labelNames)
    // Replay exact bucket counts / sum / count using prom-client's own zero() hashing
    const internal = this.promHistogram as unknown as PromInternalHistogram
    internal.hashMap = {}
    for (const entry of this.series.values()) {
      const beforeKeys = new Set(Object.keys(internal.hashMap))
      this.promHistogram.zero(entry.labels)
      const createdKey = Object.keys(internal.hashMap).find((k) => !beforeKeys.has(k))
      if (createdKey !== undefined) {
        const slot = internal.hashMap[createdKey]!
        for (let i = 0; i < this.buckets.length; i += 1) {
          slot.bucketValues[this.buckets[i]!] = entry.bucketCounts[i]!
        }
        slot.sum = entry.sum
        slot.count = entry.count
      }
    }
    return true
  }

  get promMetric(): Histogram<string> {
    return this.promHistogram
  }

  observe(value: number, labels?: MetricLabels): void {
    if (!Number.isFinite(value) || value < 0) return
    const { key, normalized } = encodeLabels(labels)
    let entry = this.series.get(key)
    let targetLabels: MetricLabels
    if (!entry) {
      if (this.series.size >= this.maxSeries) {
        targetLabels = OVERFLOW_LABELS
        entry = this.series.get(OVERFLOW_KEY)
        if (!entry) {
          entry = this.createSeries(OVERFLOW_LABELS)
          this.series.set(OVERFLOW_KEY, entry)
        }
      } else {
        targetLabels = normalized
        entry = this.createSeries(normalized)
        this.series.set(key, entry)
      }
    } else {
      targetLabels = entry.labels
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

    if (!this.ensureLabelsRegistered(targetLabels)) {
      if (Object.keys(targetLabels).length > 0) {
        this.promHistogram.observe(targetLabels, value)
      } else {
        this.promHistogram.observe(value)
      }
    }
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
    this.promHistogram.reset()
  }

  render(): string[] {
    return renderPromMetricLines(this.promHistogram as unknown as PromInternalMetric)
  }
}

export type ScrapeCollector = () => Array<{ name: string; help?: string; value: number; labels?: MetricLabels }>

export interface MetricsRegistryOptions {
  collectDefaultMetrics?: boolean
  defaultMetricsConfig?: Omit<DefaultMetricsCollectorConfiguration<PrometheusContentType>, 'register'>
}

interface DynamicGaugeSlot {
  help: string
  labelNamesKey: string
  gauge: Gauge<string>
}

export class MetricsRegistry {
  readonly promRegistry: Registry
  private readonly metrics = new Map<string, CounterMetric | GaugeMetric | HistogramMetric>()
  private readonly collectors = new Map<string, ScrapeCollector>()
  private readonly dynamicGauges = new Map<string, DynamicGaugeSlot>()
  private defaultMetricsEnabled = false

  constructor(opts?: MetricsRegistryOptions) {
    this.promRegistry = new Registry()
    if (opts?.collectDefaultMetrics) {
      this.enableDefaultMetrics(opts.defaultMetricsConfig)
    }
  }

  /**
   * Register `prom-client` default Node.js runtime metrics on this isolated registry.
   * Safe to call multiple times (idempotent) and never touches the global default registry.
   */
  enableDefaultMetrics(config?: Omit<DefaultMetricsCollectorConfiguration<PrometheusContentType>, 'register'>): void {
    if (this.defaultMetricsEnabled) return
    this.defaultMetricsEnabled = true
    collectDefaultMetrics({
      ...config,
      register: this.promRegistry,
    })
  }

  getPromRegistry(): Registry {
    return this.promRegistry
  }

  counter(name: string, help: string, opts?: Omit<MetricOptions, 'registry'>): CounterMetric {
    const safeName = sanitizePrometheusName(name)
    const existing = this.metrics.get(safeName)
    if (existing && existing.kind === 'counter') return existing
    const metric = new CounterMetric(safeName, help, { ...opts, registry: this.promRegistry })
    this.metrics.set(safeName, metric)
    return metric
  }

  gauge(name: string, help: string, opts?: Omit<MetricOptions, 'registry'>): GaugeMetric {
    const safeName = sanitizePrometheusName(name)
    const existing = this.metrics.get(safeName)
    if (existing && existing.kind === 'gauge') return existing
    const metric = new GaugeMetric(safeName, help, { ...opts, registry: this.promRegistry })
    this.metrics.set(safeName, metric)
    return metric
  }

  histogram(
    name: string,
    help: string,
    buckets: readonly number[],
    opts?: Omit<HistogramMetricOptions, 'registry'>,
  ): HistogramMetric {
    const safeName = sanitizePrometheusName(name)
    const existing = this.metrics.get(safeName)
    if (existing && existing.kind === 'histogram') return existing
    const metric = new HistogramMetric(safeName, help, buckets, { ...opts, registry: this.promRegistry })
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

  private syncDynamicCollectors(): void {
    const grouped = new Map<
      string,
      { help: string; labelNames: Set<string>; samples: Array<{ labels: MetricLabels; value: number }> }
    >()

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
        if (this.metrics.has(metricName)) continue
        let group = grouped.get(metricName)
        if (!group) {
          group = { help: sample.help ?? metricName, labelNames: new Set<string>(), samples: [] }
          grouped.set(metricName, group)
        }
        const { normalized } = encodeLabels(sample.labels)
        for (const key of Object.keys(normalized)) {
          group.labelNames.add(key)
        }
        group.samples.push({ labels: normalized, value: sample.value })
      }
    }

    // Remove dynamic gauges that are no longer emitted
    for (const [name] of this.dynamicGauges) {
      if (!grouped.has(name)) {
        this.promRegistry.removeSingleMetric(name)
        this.dynamicGauges.delete(name)
      }
    }

    // Create/refresh prom-client Gauge instances for active dynamic samples
    for (const [metricName, group] of grouped) {
      const labelNames = [...group.labelNames].sort()
      const labelNamesKey = labelNames.join(',')
      let slot = this.dynamicGauges.get(metricName)
      if (!slot || slot.labelNamesKey !== labelNamesKey || slot.help !== group.help) {
        this.promRegistry.removeSingleMetric(metricName)
        const gauge = new Gauge({
          name: metricName,
          help: group.help,
          labelNames,
          registers: [this.promRegistry],
        })
        slot = { help: group.help, labelNamesKey, gauge }
        this.dynamicGauges.set(metricName, slot)
      } else {
        slot.gauge.reset()
      }

      for (const sample of group.samples) {
        if (Object.keys(sample.labels).length > 0) {
          slot.gauge.set(sample.labels, sample.value)
        } else {
          slot.gauge.set(sample.value)
        }
      }
    }
  }

  renderPrometheus(): string {
    this.syncDynamicCollectors()
    return renderPromRegistrySync(this.promRegistry)
  }

  async renderPrometheusAsync(): Promise<string> {
    this.syncDynamicCollectors()
    return await this.promRegistry.metrics()
  }
}
