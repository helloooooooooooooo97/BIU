/** 轻量化语义去重、合体增重与鱼王稀有度跃升算法（零外部依赖，支持中英文混合文本）。 */
import { RARITY_META, type FishEvidenceItem, type FishRarity, type FishRecordView } from '../shared/types.ts'

const TRACKING_QUERY_EXACT = new Set([
  'ref',
  'ref_src',
  'ref_url',
  'fbclid',
  'gclid',
  'spm',
  'from',
  'source',
  'share',
  'si',
  'feature',
  'igshid',
  'mc_cid',
  'mc_eid',
])

/** 标准化来源 URL：去除 hash、尾斜杠以及 utm_* 等常见追踪参数，便于跨钓手同源判重。 */
export function normalizeSourceUrl(raw?: string): string {
  const trimmed = (raw ?? '').trim()
  if (!trimmed) return ''
  try {
    const parsed = new URL(trimmed)
    parsed.hash = ''
    const kept = new URLSearchParams()
    const entries = [...parsed.searchParams.entries()].sort(([a], [b]) => a.localeCompare(b))
    for (const [key, val] of entries) {
      const lower = key.toLowerCase()
      if (lower.startsWith('utm_') || TRACKING_QUERY_EXACT.has(lower)) continue
      kept.append(key, val)
    }
    const qs = kept.toString()
    const cleanPath = parsed.pathname.replace(/\/+$/, '')
    return `${parsed.protocol.toLowerCase()}//${parsed.host.toLowerCase()}${cleanPath}${qs ? `?${qs}` : ''}`
  } catch {
    return trimmed
      .replace(/#.*$/, '')
      .replace(/\/+$/, '')
      .toLowerCase()
  }
}

const DOMAIN_CONCEPT_PATTERNS: Array<{ token: string; pattern: RegExp }> = [
  { token: 'rate_limit', pattern: /\b(?:rate[\s-]?limit(?:ing|ed|s)?|ratelimit|throttl(?:e|ing|ed)|429)\b|限流|频控|速率限制|频率限制/i },
  { token: 'rpm', pattern: /\b(?:req(?:uests?)?\/min|rpm)\b|每分钟(?:请求|调用|次数)/i },
  { token: 'rps', pattern: /\b(?:req(?:uests?)?\/s(?:ec)?|rps|qps)\b|每秒(?:请求|调用|并发)/i },
  { token: 'timeout', pattern: /\b(?:time[\s-]?out|504|deadline\s+exceeded)\b|超时/i },
  { token: 'oom', pattern: /\b(?:oom|out\s+of\s+memory|memory\s+leak)\b|内存泄漏|内存溢出/i },
  { token: 'auth', pattern: /\b(?:oauth|jwt|rbac|sso|401|403|unauthorized|forbidden)\b|鉴权|权限控制|登录态/i },
  { token: 'pagination', pattern: /\b(?:pagination|cursor\s+pag|page\s*size)\b|分页/i },
  { token: 'cache', pattern: /\b(?:cach(?:e|ing)|cdn|redis)\b|缓存/i },
  { token: 'retry', pattern: /\b(?:retr(?:y|ies|ying)|backoff|idempoten(?:t|cy))\b|重试|退避|幂等/i },
  { token: 'webhook', pattern: /\bwebhooks?\b/i },
  { token: 'websocket', pattern: /\b(?:websockets?|ws\b|sse|server-sent\s+events?)\b|长连接|断线重连/i },
  { token: 'pricing', pattern: /\b(?:pricing|billing|subscription|paywall|quota)\b|定价|计费|配额|收费/i },
  { token: 'dedup', pattern: /\b(?:dedup(?:licat(?:e|ion))?)\b|去重|判重/i },
  { token: 'backpressure', pattern: /\b(?:back[\s-]?pressure|circuit[\s-]?breaker)\b|背压|熔断/i },
  { token: 'concurrency', pattern: /\b(?:deadlock|race\s+condition|concurren(?:t|cy))\b|死锁|竞态|并发冲突/i },
  { token: 'streaming', pattern: /\b(?:streaming|chunked)\b|流式输出|流式传输/i },
  { token: 'latency', pattern: /\b(?:latency|p95|p99|cold\s+start)\b|延迟|冷启动/i },
  { token: 'sandbox', pattern: /\b(?:sandbox|worktree|isolation)\b|沙箱|隔离/i },
  { token: 'export', pattern: /\b(?:csv|pdf|xlsx|markdown\s+export)\b|导出/i },
  { token: 'dark_mode', pattern: /\b(?:dark\s*mode|theme\s*switch)\b|暗黑模式|深色模式/i },
  { token: 'shortcut', pattern: /\b(?:hotkey|shortcut|keybinding)\b|快捷键/i },
  { token: 'connection_pool', pattern: /\b(?:connection\s+pool|pool\s+exhaust)\b|连接池/i },
  { token: 'indexing', pattern: /\b(?:vector\s+index|full[\s-]?text|embedding|rerank|chunking)\b|索引|向量检索|分词/i },
]

/** 提取高区分度的技术数值指标（如 180 req/min、3 req/s、429）与领域概念集合（排除泛项目名）。 */
export function extractDomainSignatures(text: string): { metrics: Set<string>; concepts: Set<string> } {
  const metrics = new Set<string>()
  const concepts = new Set<string>()
  const lower = text.toLowerCase()

  // 1. 数值 + 单位表达式（如 "180 req/min", "3 req/s", "500ms", "128k tokens"）
  const metricRe =
    /(\d+(?:\.\d+)?)\s*(req(?:uests?)?\/min|req(?:uests?)?\/s(?:ec)?|rpm|rps|qps|tps|ms|sec|min|mb|gb|kb|hz|fps|tokens?|%|条|次|秒|分钟|小时|天)(?![a-z0-9])/gi
  for (const m of lower.matchAll(metricRe)) {
    const num = m[1]
    let unit = m[2].toLowerCase()
    if (unit === 'requests/min' || unit === 'request/min') unit = 'req/min'
    else if (unit === 'requests/s' || unit === 'request/s' || unit === 'req/sec' || unit === 'requests/sec' || unit === 'request/sec') unit = 'req/s'
    else if (unit === 'tokens') unit = 'token'
    metrics.add(`${num}${unit}`)
  }

  // 2. 具象 HTTP 状态码 / 错误码（4xx / 5xx）
  const statusRe = /\b(400|401|403|404|408|409|413|422|429|500|502|503|504)\b/g
  for (const m of lower.matchAll(statusRe)) {
    metrics.add(`http:${m[1]}`)
  }

  // 3. 领域概念归一化
  for (const spec of DOMAIN_CONCEPT_PATTERNS) {
    if (spec.pattern.test(text)) {
      concepts.add(spec.token)
    }
  }

  return { metrics, concepts }
}

/** 提取中英文混合特征集合（中文 2-gram + 英文/数字词元）。 */
export function extractTextShingles(text: string): Set<string> {
  const clean = text
    .toLowerCase()
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/[^\p{L}\p{N}\u4e00-\u9fff]+/gu, ' ')
    .trim()
  const out = new Set<string>()
  if (!clean) return out

  const latinWords = clean.match(/[a-z0-9]{2,}/g) ?? []
  for (const w of latinWords) out.add(w)

  const cjkChunks = clean.match(/[\u4e00-\u9fff]+/g) ?? []
  for (const chunk of cjkChunks) {
    if (chunk.length === 1) {
      out.add(chunk)
      continue
    }
    for (let i = 0; i < chunk.length - 1; i += 1) {
      out.add(chunk.slice(i, i + 2))
    }
  }
  return out
}

export function computeTextSimilarity(a: string, b: string): number {
  const sa = extractTextShingles(a)
  const sb = extractTextShingles(b)
  if (sa.size === 0 || sb.size === 0) return 0
  let inter = 0
  for (const token of sa) {
    if (sb.has(token)) inter += 1
  }
  // Sørensen–Dice 系数对中英文短文本同义改写更稳健
  return (2 * inter) / (sa.size + sb.size)
}

/** 轻量稳定哈希，用于防止同一来源证据反复刷斤两。 */
export function hashEvidence(sourceTitle: string, sourceUrl: string | undefined, excerpt: string): string {
  const normUrl = normalizeSourceUrl(sourceUrl)
  const raw = `${sourceTitle.trim().toLowerCase()}|${normUrl}|${excerpt.trim().slice(0, 120).toLowerCase()}`
  let h = 2166136261
  for (let i = 0; i < raw.length; i += 1) {
    h ^= raw.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return `ev-${(h >>> 0).toString(36)}`
}

export type DedupDecision =
  | { kind: 'blocked_released'; matched: FishRecordView; score: number }
  | { kind: 'merge_existing'; matched: FishRecordView; score: number }
  | { kind: 'novel'; bestScore: number }

export type EvaluateFishDedupOptions = {
  threshold?: number
  sourceUrl?: string
}

function collectFishUrls(fish: FishRecordView): Set<string> {
  const out = new Set<string>()
  const primary = normalizeSourceUrl(fish.sourceUrl)
  if (primary) out.add(primary)
  for (const ev of fish.evidences ?? []) {
    const u = normalizeSourceUrl(ev.sourceUrl)
    if (u) out.add(u)
  }
  return out
}

function countIntersection(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  let n = 0
  for (const item of a) {
    if (b.has(item)) n += 1
  }
  return n
}

const SAME_URL_SIMILARITY_THRESHOLD = 0.25

/** 在同池塘历史鱼中做相似匹配：先拦截已放生杂鱼，再判断合体增重（支持同 URL 降阈值与高区分度数值/领域关键词重合）。 */
export function evaluateFishDedup(
  candidateText: string,
  pondFish: readonly FishRecordView[],
  thresholdOrOpts: number | EvaluateFishDedupOptions = 0.42,
  sourceUrlArg?: string,
): DedupDecision {
  const threshold = typeof thresholdOrOpts === 'number' ? thresholdOrOpts : (thresholdOrOpts.threshold ?? 0.42)
  const rawSourceUrl = typeof thresholdOrOpts === 'number' ? sourceUrlArg : (thresholdOrOpts.sourceUrl ?? sourceUrlArg)
  const candidateUrl = normalizeSourceUrl(rawSourceUrl)
  const candidateSig = extractDomainSignatures(candidateText)

  let bestReleased: { fish: FishRecordView; score: number } | null = null
  let bestActive: { fish: FishRecordView; score: number } | null = null

  for (const existing of pondFish) {
    if (existing.state === 'archived') continue
    const existingText = `${existing.title} ${existing.summary}`
    const baseScore = computeTextSimilarity(candidateText, existingText)

    if (existing.state === 'released') {
      if (!bestReleased || baseScore > bestReleased.score) {
        bestReleased = { fish: existing, score: baseScore }
      }
      continue
    }

    let effectiveScore = baseScore
    const sameUrl = Boolean(candidateUrl) && collectFishUrls(existing).has(candidateUrl)
    const existingSig = extractDomainSignatures(existingText)
    const sharedMetrics = countIntersection(candidateSig.metrics, existingSig.metrics)
    const sharedConcepts = countIntersection(candidateSig.concepts, existingSig.concepts)

    if (sameUrl && (baseScore >= SAME_URL_SIMILARITY_THRESHOLD || (sharedMetrics >= 1 && baseScore >= 0.12) || (sharedConcepts >= 1 && baseScore >= 0.18))) {
      effectiveScore = Math.max(effectiveScore, Math.min(0.92, threshold + 0.12 + baseScore * 0.3))
    } else if (
      (sharedMetrics >= 2 && (sharedConcepts >= 1 || baseScore >= 0.15)) ||
      (sharedMetrics >= 1 && sharedConcepts >= 1 && baseScore >= 0.22) ||
      (sharedConcepts >= 3 && baseScore >= 0.25)
    ) {
      effectiveScore = Math.max(effectiveScore, Math.min(0.88, threshold + 0.08 + baseScore * 0.3))
    }

    if (!bestActive || effectiveScore > bestActive.score) {
      bestActive = { fish: existing, score: effectiveScore }
    }
  }

  if (bestReleased && bestReleased.score >= threshold && (!bestActive || bestReleased.score >= bestActive.score)) {
    return { kind: 'blocked_released', matched: bestReleased.fish, score: bestReleased.score }
  }
  if (bestActive && bestActive.score >= threshold) {
    return { kind: 'merge_existing', matched: bestActive.fish, score: bestActive.score }
  }
  return { kind: 'novel', bestScore: Math.max(bestActive?.score ?? 0, bestReleased?.score ?? 0) }
}

/** 依据斤两与独立佐证数动态跃升稀有度（只升不降）。 */
export function computeUpgradedRarity(current: FishRarity, weight: number, corroborationCount: number): FishRarity {
  let target: FishRarity = current
  const promote = (next: FishRarity) => {
    if (RARITY_META[next].rank > RARITY_META[target].rank) target = next
  }
  if (corroborationCount >= 2 && weight >= 2.5) promote('rare')
  if (corroborationCount >= 4 && weight >= 5.0) promote('epic')
  if (corroborationCount >= 6 || weight >= 8.0) promote('legendary')
  return target
}

/** 计算合体增重增量：跨源交叉验证加成 1.5x，同源 0.8x。 */
export function computeMergeWeightDelta(existingSourceLabel: string, newSourceLabel: string): number {
  const sameSource =
    existingSourceLabel.trim().toLowerCase() !== '' &&
    existingSourceLabel.trim().toLowerCase() === newSourceLabel.trim().toLowerCase()
  return sameSource ? 0.8 : 1.5
}

/** 将结构化鱼卡拼装为可读 Markdown 正文，直接落入 BIU 原生 /pages。 */
export function buildFishMarkdown(params: {
  title: string
  summary: string
  species: string
  pondName: string
  payload: Record<string, string>
  schemaFields: Array<{ key: string; label: string }>
  evidences: FishEvidenceItem[]
  parentFishPath?: string
  versionNote?: string
}): string {
  const lines: string[] = [`# ${params.title}`, '']
  lines.push(`> 所属池塘：**${params.pondName}** · 鱼种：**${params.species}**`)
  if (params.parentFishPath) {
    lines.push(`> 上游血缘：\`${params.parentFishPath}\``)
  }
  lines.push('', '## 核心摘要', '', params.summary || '（待补充摘要）', '')

  const filledFields = params.schemaFields
    .map((f) => ({ label: f.label, val: (params.payload[f.key] ?? '').trim() }))
    .filter((item) => item.val)
  if (filledFields.length > 0) {
    lines.push('## 结构化洞察', '')
    for (const item of filledFields) {
      lines.push(`- **${item.label}**：${item.val}`)
    }
    lines.push('')
  }

  if (params.evidences.length > 0) {
    lines.push('## 来源证据', '')
    for (const ev of params.evidences) {
      const link = ev.sourceUrl ? `（[来源](${ev.sourceUrl})）` : ''
      lines.push(`- **${ev.sourceTitle}**${link}：${ev.excerpt}`)
    }
    lines.push('')
  }

  if (params.versionNote) {
    lines.push('## 深潜升级记录', '', `- ${params.versionNote}`, '')
  }

  return lines.join('\n')
}
