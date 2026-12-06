/** 轻量化语义去重、合体增重与鱼王稀有度跃升算法（零外部依赖，支持中英文混合文本）。 */
import { RARITY_META, type FishEvidenceItem, type FishRarity, type FishRecordView } from '../shared/types.ts'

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
  const raw = `${sourceTitle.trim().toLowerCase()}|${(sourceUrl ?? '').trim().toLowerCase()}|${excerpt.trim().slice(0, 120).toLowerCase()}`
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

/** 在同池塘历史鱼中做相似匹配：先拦截已放生杂鱼，再判断合体增重。 */
export function evaluateFishDedup(
  candidateText: string,
  pondFish: readonly FishRecordView[],
  threshold = 0.42,
): DedupDecision {
  let bestReleased: { fish: FishRecordView; score: number } | null = null
  let bestActive: { fish: FishRecordView; score: number } | null = null

  for (const existing of pondFish) {
    if (existing.state === 'archived') continue
    const existingText = `${existing.title} ${existing.summary}`
    const score = computeTextSimilarity(candidateText, existingText)
    if (existing.state === 'released') {
      if (!bestReleased || score > bestReleased.score) {
        bestReleased = { fish: existing, score }
      }
    } else if (!bestActive || score > bestActive.score) {
      bestActive = { fish: existing, score }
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
