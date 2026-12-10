/** 租户级小岛配置读写：每座小岛即一篇贴有 #小岛 超标签的原生 /pages 页面，零私有表、零隐藏注释。 */
import {
  ANGLER_ROLE_PRESETS,
  createDefaultPondPluginConfig,
  createPondFromTemplate,
  FISH_TAG_TEMPLATE,
  ISLAND_DECOR_CATALOG,
  ISLAND_DECOR_SLOT_IDS,
  ISLAND_TAG_TEMPLATE,
  POND_FISHERY_KEYS,
  POND_TEMPLATES,
  type AnglerHatStyle,
  type BaitRecord,
  type IslandDecorPlacement,
  type PondAnglerConfig,
  type PondConfig,
  type PondFisheryKey,
  type PondMapPos,
  type PondPluginConfig,
  type PondSourceConfig,
  type PondTemplateKey,
  type SourceKind,
} from '../shared/types.ts'
import type { DatabaseLike, DbRecordLike } from './db-types.ts'
import {
  findManagedTag,
  listWorkspaceTags,
  mergeRecordTag,
  normalizeRecordTag,
  removeRecordTag,
} from './tags-bootstrap.ts'

const STARTER_POND_ORDER: Record<string, number> = {
  'pond-req': 0,
  'pond-sol': 1,
  'pond-task': 2,
}

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  const num = Number(value)
  if (!Number.isFinite(num)) return fallback
  return Math.max(min, Math.min(max, Math.round(num)))
}

function clampFloat(value: unknown, fallback: number, min: number, max: number): number {
  const num = Number(value)
  if (!Number.isFinite(num)) return fallback
  return Math.max(min, Math.min(max, Number(num.toFixed(2))))
}

function nonEmpty(value: unknown, fallback: string): string {
  const s = typeof value === 'string' ? value.trim() : ''
  return s || fallback
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : value == null ? '' : String(value).trim()
}

const VALID_FISHERY_KEYS = new Set<string>(POND_FISHERY_KEYS)

/** 白名单校验并标准化所属中国钓场键名，非法或缺失默认回退至 'xisha'（西沙玻璃海）。 */
export function parseFisheryKey(raw: unknown): PondFisheryKey {
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (VALID_FISHERY_KEYS.has(trimmed)) {
      return trimmed as PondFisheryKey
    }
  }
  return 'xisha'
}

function asTemplateKey(value: unknown): PondTemplateKey {
  if (value === 'requirement' || value === 'solution' || value === 'task' || value === 'custom') return value
  return 'custom'
}

function asSourceKind(value: unknown): SourceKind {
  const valid: SourceKind[] = ['web_search', 'rss_feed', 'github_repo', 'doc_collection', 'user_seed', 'upstream_pond']
  return valid.includes(value as SourceKind) ? (value as SourceKind) : 'web_search'
}

function parseJsonValue<T>(raw: unknown, fallback: T): T {
  if (raw == null || raw === '') return fallback
  if (typeof raw !== 'string') return raw as T
  try {
    return JSON.parse(raw) as T
  } catch {
    return fallback
  }
}

function parseMapPos(raw: unknown): PondMapPos | undefined {
  if (!raw) return undefined
  if (typeof raw === 'string') {
    const parts = raw.split(',').map((s) => Number(s.trim()))
    if (parts.length === 2 && Number.isFinite(parts[0]) && Number.isFinite(parts[1])) {
      return {
        gx: clampInt(parts[0], 0, -6, 6),
        gz: clampInt(parts[1], 0, -6, 6),
      }
    }
    return undefined
  }
  if (typeof raw === 'object') {
    const obj = raw as { gx?: unknown; gz?: unknown }
    if (Number.isFinite(Number(obj.gx)) && Number.isFinite(Number(obj.gz))) {
      return {
        gx: clampInt(obj.gx, 0, -6, 6),
        gz: clampInt(obj.gz, 0, -6, 6),
      }
    }
  }
  return undefined
}

function formatMapPos(pos?: PondMapPos): string {
  if (!pos || !Number.isFinite(pos.gx) || !Number.isFinite(pos.gz)) return ''
  return `${Math.round(pos.gx)},${Math.round(pos.gz)}`
}

function parseSpeciesOptions(raw: unknown): string[] | undefined {
  if (Array.isArray(raw)) {
    const list = [...new Set(raw.map((x) => String(x ?? '').trim()).filter(Boolean))]
    return list.length > 0 ? list : undefined
  }
  if (typeof raw === 'string' && raw.trim()) {
    const trimmed = raw.trim()
    if (trimmed.startsWith('[')) {
      const parsed = parseJsonValue<unknown[]>(trimmed, [])
      if (Array.isArray(parsed)) {
        const list = [...new Set(parsed.map((x) => String(x ?? '').trim()).filter(Boolean))]
        return list.length > 0 ? list : undefined
      }
    }
    const list = [...new Set(trimmed.split(/[,，、\n]/).map((x) => x.trim()).filter(Boolean))]
    return list.length > 0 ? list : undefined
  }
  return undefined
}

const VALID_HAT_STYLES: AnglerHatStyle[] = ['straw', 'bucket', 'goggles', 'captain']
const VALID_DECOR_IDS = new Set(ISLAND_DECOR_CATALOG.map((item) => item.id))
const VALID_SLOT_IDS = new Set<string>(ISLAND_DECOR_SLOT_IDS)

function normalizeAnglerEntry(
  raw: Partial<PondAnglerConfig> | undefined,
  fallback: PondAnglerConfig,
  idx: number,
): PondAnglerConfig {
  const preset = ANGLER_ROLE_PRESETS[idx % ANGLER_ROLE_PRESETS.length]
  const src = raw ?? fallback
  const hatStyle = VALID_HAT_STYLES.includes(src.hatStyle as AnglerHatStyle)
    ? (src.hatStyle as AnglerHatStyle)
    : (fallback.hatStyle ?? preset.hatStyle)
  const outfitColor =
    typeof src.outfitColor === 'string' && /^#[0-9a-fA-F]{6}$/.test(src.outfitColor.trim())
      ? src.outfitColor.trim()
      : (fallback.outfitColor ?? preset.outfitColor)
  return {
    id: nonEmpty(src.id, idx === 0 ? fallback.id : `${fallback.id}-${idx + 1}`),
    name: nonEmpty(src.name, idx === 0 ? fallback.name : preset.name),
    persona: nonEmpty(src.persona, idx === 0 ? fallback.persona : preset.persona),
    agentId: typeof src.agentId === 'string' ? src.agentId.trim() : '',
    rodDepth:
      src.rodDepth === 'shallow' || src.rodDepth === 'standard' || src.rodDepth === 'deep'
        ? src.rodDepth
        : preset.rodDepth,
    autoMode: src.autoMode === 'interval' ? 'interval' : 'manual',
    intervalMinutes: clampInt(src.intervalMinutes, 60, 5, 1440),
    enabled: typeof src.enabled === 'boolean' ? src.enabled : true,
    activeBaitId: typeof src.activeBaitId === 'string' && src.activeBaitId.trim() ? src.activeBaitId.trim() : null,
    hatStyle,
    outfitColor,
  }
}

export function normalizeBait(raw: Partial<BaitRecord>, fallbackIdx = 0, fallbackPondId: string | null = null): BaitRecord {
  const pondId =
    typeof raw.pondId === 'string' && raw.pondId.trim()
      ? raw.pondId.trim()
      : fallbackPondId
  return {
    id: nonEmpty(raw.id, `bait-${fallbackIdx + 1}`),
    pondId,
    name: nonEmpty(raw.name, '通用鱼饵'),
    kind: raw.kind === 'seed_idea' || raw.kind === 'fish_ref' ? raw.kind : 'instruction',
    prompt: typeof raw.prompt === 'string' ? raw.prompt.trim() : '',
    sourceFishPath: typeof raw.sourceFishPath === 'string' && raw.sourceFishPath.trim() ? raw.sourceFishPath.trim() : undefined,
    sourceFishTitle: typeof raw.sourceFishTitle === 'string' && raw.sourceFishTitle.trim() ? raw.sourceFishTitle.trim() : undefined,
    sourcePondId: typeof raw.sourcePondId === 'string' && raw.sourcePondId.trim() ? raw.sourcePondId.trim() : undefined,
    timesUsed: clampInt(raw.timesUsed, 0, 0, 1_000_000),
    fishKept: clampInt(raw.fishKept, 0, 0, 1_000_000),
    createdAt: typeof raw.createdAt === 'number' ? raw.createdAt : Date.now(),
  }
}

export function normalizePond(raw: Partial<PondConfig>, fallbackIdx = 0, collection = '/pages'): PondConfig {
  const templateKey = asTemplateKey(raw.templateKey)
  const id = nonEmpty(raw.id, `pond-${fallbackIdx + 1}`)
  const base = createPondFromTemplate(id, nonEmpty(raw.name, POND_TEMPLATES[templateKey].label), templateKey)

  const sourcesRaw: unknown[] = Array.isArray(raw.sources) ? raw.sources : base.sources
  const sources: PondSourceConfig[] = sourcesRaw
    .filter((s): s is Partial<PondSourceConfig> => Boolean(s && typeof s === 'object'))
    .map((s, idx) => ({
      id: nonEmpty(s.id, `src-${id}-${idx + 1}`),
      kind: asSourceKind(s.kind),
      name: nonEmpty(s.name, '信息源'),
      target: typeof s.target === 'string' ? s.target.trim() : '',
      enabled: typeof s.enabled === 'boolean' ? s.enabled : true,
      weight: clampFloat(s.weight, 1.0, 0.1, 3.0),
    }))

  const wmIn = raw.waterMemory ?? base.waterMemory
  const rawAnglers =
    Array.isArray(raw.anglers) && raw.anglers.length > 0
      ? raw.anglers
      : raw.angler
        ? [raw.angler]
        : [base.angler]
  const seenAnglerIds = new Set<string>()
  const anglers: PondAnglerConfig[] = []
  for (let i = 0; i < rawAnglers.length && anglers.length < 5; i += 1) {
    const entry = normalizeAnglerEntry(rawAnglers[i], base.angler, i)
    if (seenAnglerIds.has(entry.id)) continue
    seenAnglerIds.add(entry.id)
    anglers.push(entry)
  }
  if (raw.angler && !raw.anglers) {
    anglers[0] = normalizeAnglerEntry(raw.angler, base.angler, 0)
  }
  const leadAngler = anglers[0] ?? normalizeAnglerEntry(base.angler, base.angler, 0)

  const seenSlots = new Set<string>()
  const decorations: IslandDecorPlacement[] = Array.isArray(raw.decorations)
    ? (raw.decorations as unknown[])
        .filter((d): d is Partial<IslandDecorPlacement> => Boolean(d && typeof d === 'object'))
        .map((d) => ({
          slotId: typeof d.slotId === 'string' ? d.slotId.trim() : '',
          itemId: typeof d.itemId === 'string' ? d.itemId.trim() : '',
          rotation: ((clampInt(d.rotation, 0, -16, 16) % 4) + 4) % 4,
        }))
        .filter((d) => {
          if (!VALID_SLOT_IDS.has(d.slotId) || !VALID_DECOR_IDS.has(d.itemId)) return false
          if (seenSlots.has(d.slotId)) return false
          seenSlots.add(d.slotId)
          return true
        })
    : []

  const subjectIn = (raw.subject ?? {}) as Partial<PondConfig['subject']>
  const mapPos = parseMapPos(raw.mapPos)
  const fisheryKey = parseFisheryKey(raw.fisheryKey)

  return {
    id,
    pagePath: `${collection}/${id}`,
    name: nonEmpty(raw.name, base.name),
    templateKey,
    fisheryKey,
    description: typeof raw.description === 'string' ? raw.description.trim() : base.description,
    accentColor: nonEmpty(raw.accentColor, base.accentColor),
    mapPos,
    subject: {
      projectName: typeof subjectIn.projectName === 'string' ? subjectIn.projectName.trim() : '',
      projectPath: typeof subjectIn.projectPath === 'string' ? subjectIn.projectPath.trim() : '',
      topic: typeof subjectIn.topic === 'string' ? subjectIn.topic.trim() : '',
      targetUsers: typeof subjectIn.targetUsers === 'string' ? subjectIn.targetUsers.trim() : '',
    },
    maxPendingHooks: clampInt(raw.maxPendingHooks, base.maxPendingHooks, 1, 50),
    downstreamPondId: typeof raw.downstreamPondId === 'string' && raw.downstreamPondId.trim() ? raw.downstreamPondId.trim() : null,
    fishSpeciesOptions:
      Array.isArray(raw.fishSpeciesOptions) && raw.fishSpeciesOptions.length > 0
        ? [...new Set(raw.fishSpeciesOptions.map((x) => String(x ?? '').trim()).filter(Boolean))]
        : base.fishSpeciesOptions,
    schemaFields:
      Array.isArray(raw.schemaFields) && raw.schemaFields.length > 0
        ? raw.schemaFields
            .filter((f): f is { key: string; label: string; hint: string } => Boolean(f && typeof f === 'object' && f.key))
            .map((f) => ({
              key: String(f.key).trim(),
              label: nonEmpty(f.label, String(f.key)),
              hint: typeof f.hint === 'string' ? f.hint.trim() : '',
            }))
        : base.schemaFields,
    sources,
    waterMemory: {
      goal: nonEmpty(wmIn.goal, base.waterMemory.goal),
      constraints: Array.isArray(wmIn.constraints)
        ? wmIn.constraints.map((c) => String(c ?? '').trim()).filter(Boolean)
        : base.waterMemory.constraints,
      tasteProfile: typeof wmIn.tasteProfile === 'string' ? wmIn.tasteProfile.trim() : '',
      antiPatterns: Array.isArray(wmIn.antiPatterns)
        ? wmIn.antiPatterns
            .filter((a) => a && typeof a === 'object' && a.reasonTag)
            .slice(0, 20)
            .map((a) => ({
              reasonTag: String(a.reasonTag).trim(),
              summary: typeof a.summary === 'string' ? a.summary.trim() : '',
              hitCount: clampInt(a.hitCount, 1, 1, 9999),
            }))
        : [],
      lastEvolvedAt: typeof wmIn.lastEvolvedAt === 'number' ? wmIn.lastEvolvedAt : null,
    },
    angler: leadAngler,
    anglers,
    decorations,
    autoContinue: Boolean(raw.autoContinue),
    status: raw.status === 'paused' || raw.status === 'depleted' ? raw.status : 'active',
    noiseBlockedCount: clampInt(raw.noiseBlockedCount, 0, 0, 1_000_000),
    createdAt: typeof raw.createdAt === 'number' ? raw.createdAt : base.createdAt,
  }
}

export function normalizePondPluginConfig(raw: unknown): PondPluginConfig {
  const base = createDefaultPondPluginConfig()
  if (!raw || typeof raw !== 'object') return base
  const input = raw as Partial<PondPluginConfig>

  const rawCol = typeof input.defaultCollection === 'string' ? input.defaultCollection.trim() : ''
  const defaultCollection = rawCol ? (rawCol.startsWith('/') ? rawCol : `/${rawCol}`) : '/pages'

  const ponds =
    Array.isArray(input.ponds) && input.ponds.length > 0
      ? input.ponds.map((p, idx) => normalizePond(p, idx, defaultCollection))
      : base.ponds

  const baits: BaitRecord[] = Array.isArray(input.baits)
    ? (input.baits as unknown[])
        .filter((b): b is Partial<BaitRecord> => Boolean(b && typeof b === 'object'))
        .slice(0, 80)
        .map((b, idx) => normalizeBait(b, idx))
    : base.baits

  return {
    v: 1,
    islandTagId: nonEmpty(input.islandTagId, base.islandTagId),
    fishTagId: nonEmpty(input.fishTagId, base.fishTagId),
    defaultCollection,
    ponds,
    baits,
    recentFeedback: Array.isArray(input.recentFeedback) ? input.recentFeedback.slice(0, 60) : [],
  }
}

/** 将小岛配置序列化为 #小岛 超标签的结构化字段值（全部在 BIU 表格/详情面板原生可见）。 */
export function pondToIslandTagValues(pond: PondConfig, pondBaits: readonly BaitRecord[] = []): Record<string, unknown> {
  const anglers = Array.isArray(pond.anglers) && pond.anglers.length > 0 ? pond.anglers : [pond.angler]
  return {
    类型: pond.templateKey,
    状态: pond.status,
    简介: pond.description,
    主色: pond.accentColor,
    坐标: formatMapPos(pond.mapPos),
    钓场: parseFisheryKey(pond.fisheryKey),
    目标项目: pond.subject.projectName,
    项目目录: pond.subject.projectPath,
    聚焦主题: pond.subject.topic,
    目标用户: pond.subject.targetUsers,
    浮标上限: pond.maxPendingHooks,
    下游小岛: pond.downstreamPondId ?? '',
    自动续钓: Boolean(pond.autoContinue),
    拦截杂鱼数: pond.noiseBlockedCount,
    水域目标: pond.waterMemory.goal,
    偏好画像: pond.waterMemory.tasteProfile,
    鱼种: pond.fishSpeciesOptions.join(', '),
    结构字段: JSON.stringify(pond.schemaFields),
    数据源: JSON.stringify(pond.sources),
    水质记忆: JSON.stringify({
      constraints: pond.waterMemory.constraints,
      antiPatterns: pond.waterMemory.antiPatterns,
      lastEvolvedAt: pond.waterMemory.lastEvolvedAt,
    }),
    钓手编队: JSON.stringify(anglers),
    岛屿装饰: JSON.stringify(pond.decorations ?? []),
    鱼饵: JSON.stringify(pondBaits.slice(0, 40)),
  }
}

/** 将贴有 #小岛 超标签的原生 /pages 页面反序列化为 PondConfig 与该岛鱼饵列表。 */
export function islandRecordToPond(
  row: DbRecordLike,
  islandTagId: string,
  fallbackIdx = 0,
  collection = '/pages',
): { pond: PondConfig; baits: BaitRecord[] } | null {
  const recordId = asString(row.id)
  if (!recordId) return null
  const tagPayload = normalizeRecordTag(row.tag)
  if (!tagPayload.tags.includes(islandTagId)) return null
  const vals = tagPayload.values[islandTagId] ?? {}

  const templateKey = asTemplateKey(vals['类型'])
  const base = createPondFromTemplate(recordId, asString(row.title) || POND_TEMPLATES[templateKey].label, templateKey)

  const wmExtra = parseJsonValue<{
    constraints?: unknown
    antiPatterns?: unknown
    lastEvolvedAt?: unknown
  }>(vals['水质记忆'], {})

  const rawAnglers = parseJsonValue<PondAnglerConfig[] | undefined>(vals['钓手编队'], undefined)
  const rawSources = parseJsonValue<PondSourceConfig[] | undefined>(vals['数据源'], undefined)
  const rawSchemaFields = parseJsonValue<PondConfig['schemaFields'] | undefined>(vals['结构字段'], undefined)
  const rawDecorations = parseJsonValue<IslandDecorPlacement[] | undefined>(vals['岛屿装饰'], undefined)
  const rawBaits = parseJsonValue<Partial<BaitRecord>[]>(vals['鱼饵'], [])

  const createdAt = Number.isFinite(Number(row.createdAt)) && Number(row.createdAt) > 0
    ? Number(row.createdAt)
    : base.createdAt

  const pond = normalizePond(
    {
      id: recordId,
      name: asString(row.title) || base.name,
      templateKey,
      fisheryKey: parseFisheryKey(vals['钓场']),
      status: (asString(vals['状态']) as PondConfig['status']) || 'active',
      description: typeof vals['简介'] === 'string' ? vals['简介'] : base.description,
      accentColor: asString(vals['主色']) || base.accentColor,
      mapPos: parseMapPos(vals['坐标']),
      subject: {
        projectName: asString(vals['目标项目']),
        projectPath: asString(vals['项目目录']),
        topic: asString(vals['聚焦主题']),
        targetUsers: asString(vals['目标用户']),
      },
      maxPendingHooks: vals['浮标上限'] !== undefined && vals['浮标上限'] !== '' ? Number(vals['浮标上限']) : base.maxPendingHooks,
      downstreamPondId: asString(vals['下游小岛']) || null,
      autoContinue: Boolean(vals['自动续钓']),
      noiseBlockedCount: Number(vals['拦截杂鱼数'] ?? 0) || 0,
      fishSpeciesOptions: parseSpeciesOptions(vals['鱼种']) ?? base.fishSpeciesOptions,
      schemaFields: Array.isArray(rawSchemaFields) && rawSchemaFields.length > 0 ? rawSchemaFields : base.schemaFields,
      sources: Array.isArray(rawSources) ? rawSources : base.sources,
      waterMemory: {
        goal: asString(vals['水域目标']) || base.waterMemory.goal,
        tasteProfile: asString(vals['偏好画像']),
        constraints: Array.isArray(wmExtra.constraints)
          ? wmExtra.constraints.map((c) => String(c ?? '').trim()).filter(Boolean)
          : base.waterMemory.constraints,
        antiPatterns: Array.isArray(wmExtra.antiPatterns)
          ? (wmExtra.antiPatterns as PondConfig['waterMemory']['antiPatterns'])
          : [],
        lastEvolvedAt: typeof wmExtra.lastEvolvedAt === 'number' ? wmExtra.lastEvolvedAt : null,
      },
      anglers: Array.isArray(rawAnglers) && rawAnglers.length > 0 ? rawAnglers : undefined,
      decorations: Array.isArray(rawDecorations) ? rawDecorations : [],
      createdAt,
    },
    fallbackIdx,
    collection,
  )

  const baits: BaitRecord[] = Array.isArray(rawBaits)
    ? rawBaits
        .filter((b): b is Partial<BaitRecord> => Boolean(b && typeof b === 'object'))
        .slice(0, 40)
        .map((b, idx) => normalizeBait(b, idx, pond.id))
    : []

  return { pond, baits }
}

/** 新建小岛页面时写入的干净可读 Markdown 正文（绝不含隐藏注释；后续更新配置不会覆盖用户编辑的正文）。 */
export function buildIslandInitialMarkdown(pond: PondConfig): string {
  const lines = [
    `# ${pond.name}`,
    '',
    pond.description ? `> ${pond.description}` : '> BIU 小岛原生页面：本岛钓到的所有鱼获将自动作为子页面沉淀在本页面下方。',
    '',
    '## 水域目标',
    pond.waterMemory.goal,
  ]
  if (pond.subject.projectName || pond.subject.topic) {
    lines.push('', '## 目标锚点')
    if (pond.subject.projectName) lines.push(`- **目标项目**：${pond.subject.projectName}`)
    if (pond.subject.projectPath) lines.push(`- **项目目录**：\`${pond.subject.projectPath}\``)
    if (pond.subject.topic) lines.push(`- **聚焦主题**：${pond.subject.topic}`)
    if (pond.subject.targetUsers) lines.push(`- **目标用户**：${pond.subject.targetUsers}`)
  }
  return `${lines.join('\n')}\n`
}

function sortPondsDeterministically(ponds: PondConfig[]): PondConfig[] {
  return [...ponds].sort((a, b) => {
    const rankA = a.id in STARTER_POND_ORDER ? STARTER_POND_ORDER[a.id] : 100
    const rankB = b.id in STARTER_POND_ORDER ? STARTER_POND_ORDER[b.id] : 100
    if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt
    if (rankA !== rankB) return rankA - rankB
    return a.id.localeCompare(b.id)
  })
}

async function writeInitialPageBody(db: DatabaseLike, path: string, content: string): Promise<void> {
  if (db.writeContent) {
    try {
      await db.writeContent(path, content)
      return
    } catch {
      /* fallback */
    }
  }
  try {
    await db.update(path, { body: content })
  } catch {
    /* ignore */
  }
}

export type LoadedPondConfig = {
  config: PondPluginConfig
  islandTagId: string | null
  fishTagId: string | null
  hasIslands: boolean
  /** 若本次读取已列出集合行，透传给调用方以复用（避免同一次 readState 重复 db.list('/pages')） */
  pageRows?: DbRecordLike[]
}

const MAX_ISLAND_PARSE_CACHE = 256

type CachedIslandParseEntry = {
  updatedAt: number
  islandTagId: string
  title: string
  rawTagSig: string
  pond: PondConfig
  baits: BaitRecord[]
}

const islandParseCaches = new WeakMap<DatabaseLike, Map<string, CachedIslandParseEntry>>()
const knownIslandParseCaches = new Set<Map<string, CachedIslandParseEntry>>()

function getIslandParseCache(db: DatabaseLike): Map<string, CachedIslandParseEntry> {
  let map = islandParseCaches.get(db)
  if (!map) {
    map = new Map()
    islandParseCaches.set(db, map)
    knownIslandParseCaches.add(map)
  }
  return map
}

function clonePondConfig(pond: PondConfig): PondConfig {
  return {
    ...pond,
    mapPos: pond.mapPos ? { ...pond.mapPos } : undefined,
    subject: { ...pond.subject },
    fishSpeciesOptions: [...pond.fishSpeciesOptions],
    schemaFields: pond.schemaFields.map((f) => ({ ...f })),
    sources: pond.sources.map((s) => ({ ...s })),
    waterMemory: {
      ...pond.waterMemory,
      constraints: [...pond.waterMemory.constraints],
      antiPatterns: pond.waterMemory.antiPatterns.map((a) => ({ ...a })),
    },
    angler: { ...pond.angler },
    anglers: pond.anglers ? pond.anglers.map((a) => ({ ...a })) : undefined,
    decorations: pond.decorations ? pond.decorations.map((d) => ({ ...d })) : undefined,
  }
}

export function invalidatePondConfigCache(db?: DatabaseLike, changedPath?: string): void {
  const targets = db ? (islandParseCaches.has(db) ? [islandParseCaches.get(db)!] : []) : [...knownIslandParseCaches]
  if (!changedPath || changedPath === '/pages' || changedPath.startsWith('/tags')) {
    for (const map of targets) map.clear()
    return
  }
  const suffix = `\0${changedPath}`
  for (const map of targets) {
    for (const key of map.keys()) {
      if (key.endsWith(suffix)) map.delete(key)
    }
  }
}

export async function loadPondConfig(
  db: DatabaseLike,
  collection = '/pages',
  opts?: { prefetchedRows?: readonly DbRecordLike[]; wsId?: string },
): Promise<LoadedPondConfig> {
  const tags = await listWorkspaceTags(db)
  const islandTag = findManagedTag(tags, ISLAND_TAG_TEMPLATE)
  const fishTag = findManagedTag(tags, FISH_TAG_TEMPLATE)
  const islandTagId = islandTag?.id ?? null
  const fishTagId = fishTag?.id ?? null

  const ponds: PondConfig[] = []
  const baits: BaitRecord[] = []
  let pageRows: DbRecordLike[] | undefined = opts?.prefetchedRows ? [...opts.prefetchedRows] : undefined
  const wsKey = typeof opts?.wsId === 'string' && opts.wsId.trim() ? opts.wsId.trim() : 'local'
  const parseCache = getIslandParseCache(db)

  if (islandTagId) {
    try {
      if (!pageRows) {
        const res = await db.list(collection, undefined, { limit: 300, offset: 0 })
        pageRows = Array.isArray(res.items) ? res.items : []
      }
      for (const row of pageRows) {
        const recordId = asString(row.id)
        if (!recordId) continue
        const path = `${collection}/${recordId}`
        const cacheKey = `${wsKey}\0${path}`
        const rawUpdatedAt = Number(row.updatedAt)
        const hasValidUpdatedAt = Number.isFinite(rawUpdatedAt) && rawUpdatedAt > 0
        const title = asString(row.title)
        const rawTagSig = typeof row.tag === 'string' ? row.tag : JSON.stringify(row.tag ?? null)
        const cached = hasValidUpdatedAt ? parseCache.get(cacheKey) : undefined
        if (
          cached &&
          cached.updatedAt === rawUpdatedAt &&
          cached.islandTagId === islandTagId &&
          cached.title === title &&
          cached.rawTagSig === rawTagSig
        ) {
          parseCache.delete(cacheKey)
          parseCache.set(cacheKey, cached)
          ponds.push(clonePondConfig(cached.pond))
          baits.push(...cached.baits.map((b) => ({ ...b })))
          continue
        }
        const parsed = islandRecordToPond(row, islandTagId, ponds.length, collection)
        if (!parsed) continue
        if (hasValidUpdatedAt) {
          parseCache.delete(cacheKey)
          parseCache.set(cacheKey, {
            updatedAt: rawUpdatedAt,
            islandTagId,
            title,
            rawTagSig,
            pond: clonePondConfig(parsed.pond),
            baits: parsed.baits.map((b) => ({ ...b })),
          })
          if (parseCache.size > MAX_ISLAND_PARSE_CACHE) {
            const oldest = parseCache.keys().next().value
            if (oldest !== undefined) parseCache.delete(oldest)
          }
        }
        ponds.push(parsed.pond)
        baits.push(...parsed.baits)
      }
    } catch {
      pageRows = []
    }
  }

  const hasIslands = ponds.length > 0
  const fallback = createDefaultPondPluginConfig()
  const orderedPonds = hasIslands ? sortPondsDeterministically(ponds) : fallback.ponds
  baits.sort((a, b) => b.createdAt - a.createdAt)

  return {
    config: {
      v: 1,
      islandTagId: islandTagId ?? fallback.islandTagId,
      fishTagId: fishTagId ?? fallback.fishTagId,
      defaultCollection: collection,
      ponds: orderedPonds,
      baits: hasIslands ? baits.slice(0, 80) : [],
      recentFeedback: [],
    },
    islandTagId,
    fishTagId,
    hasIslands,
    pageRows,
  }
}

/** 创建或更新单座小岛对应的原生 /pages 页面与 #小岛 超标签属性。 */
export async function savePondPage(
  db: DatabaseLike,
  islandTagId: string,
  pond: PondConfig,
  pondBaits: readonly BaitRecord[] = [],
  collection = '/pages',
): Promise<PondConfig> {
  const normalized = normalizePond(pond, 0, collection)
  const tplEmoji = POND_TEMPLATES[normalized.templateKey]?.emoji ?? '🪷'
  const candidatePath = `${collection}/${normalized.id}`

  let exists = false
  try {
    const existing = await db.read(candidatePath)
    exists = Boolean(existing?.value?.id)
  } catch {
    exists = false
  }

  let actualId = normalized.id
  if (!exists) {
    const created = await db.create(
      collection,
      [{ id: normalized.id, title: normalized.name, emoji: tplEmoji }],
      { scope: 'workspace' },
    )
    const entry = created.items?.[0] ?? created.created?.[0]
    actualId = asString(entry?.value?.id ?? entry?.id) || normalized.id
    normalized.id = actualId
    normalized.pagePath = `${collection}/${actualId}`
    await writeInitialPageBody(db, normalized.pagePath, buildIslandInitialMarkdown(normalized))
  } else {
    normalized.pagePath = `${collection}/${actualId}`
    await db.update(normalized.pagePath, { title: normalized.name, emoji: tplEmoji }).catch(async () => {
      await db.update(normalized.pagePath!, { title: normalized.name })
    })
  }

  const scopedBaits = pondBaits.map((b) => (b.pondId === actualId ? b : { ...b, pondId: actualId }))
  await mergeRecordTag(db, normalized.pagePath!, islandTagId, pondToIslandTagValues(normalized, scopedBaits))
  db.rememberScope?.(collection, actualId, 'workspace')
  invalidatePondConfigCache(db, normalized.pagePath!)
  if (normalized.pagePath !== candidatePath) {
    invalidatePondConfigCache(db, candidatePath)
  }
  return normalized
}

/** 删除一座小岛对应的 /pages 页面（优先软删除进回收站，其次硬删，不支持删除的集合则摘除 #小岛 标签）。 */
export async function deletePondPage(
  db: DatabaseLike,
  islandTagId: string,
  pondId: string,
  collection = '/pages',
): Promise<void> {
  const path = `${collection}/${pondId}`
  invalidatePondConfigCache(db, path)
  if (db.action) {
    try {
      await db.action(path, 'delete')
      invalidatePondConfigCache(db, path)
      return
    } catch {
      /* fallback */
    }
  }
  if (db.remove) {
    try {
      await db.remove(collection, { ids: [pondId] })
      invalidatePondConfigCache(db, path)
      return
    } catch {
      /* fallback */
    }
  }
  await removeRecordTag(db, path, islandTagId)
  invalidatePondConfigCache(db, path)
}

/** 全量同步配置中所有小岛页面与鱼饵（并清理已移除的小岛页面）。 */
export async function savePondConfig(db: DatabaseLike, config: PondPluginConfig): Promise<PondPluginConfig> {
  const normalized = normalizePondPluginConfig(config)
  const collection = normalized.defaultCollection || '/pages'
  const islandTagId = normalized.islandTagId

  const existingIds = new Set<string>()
  try {
    const res = await db.list(collection, undefined, { limit: 300, offset: 0 })
    const rows = Array.isArray(res.items) ? res.items : []
    for (const row of rows) {
      const id = asString(row.id)
      if (!id) continue
      const tagPayload = normalizeRecordTag(row.tag)
      if (tagPayload.tags.includes(islandTagId)) existingIds.add(id)
    }
  } catch {
    /* ignore */
  }

  const savedPonds: PondConfig[] = []
  const idMap = new Map<string, string>()

  for (const pond of normalized.ponds) {
    const originalId = pond.id
    const pondBaits = normalized.baits.filter((b) => b.pondId === originalId)
    const saved = await savePondPage(db, islandTagId, pond, pondBaits, collection)
    idMap.set(originalId, saved.id)
    savedPonds.push(saved)
  }

  // 若新建页面时宿主重新分配了 ID，同步修正下游小岛引用并二次落盘
  for (const pond of savedPonds) {
    if (pond.downstreamPondId && idMap.has(pond.downstreamPondId)) {
      const mapped = idMap.get(pond.downstreamPondId)!
      if (mapped !== pond.downstreamPondId) {
        pond.downstreamPondId = mapped
        const pondBaits = normalized.baits
          .filter((b) => b.pondId === pond.id || (b.pondId && idMap.get(b.pondId) === pond.id))
          .map((b) => ({ ...b, pondId: pond.id }))
        await savePondPage(db, islandTagId, pond, pondBaits, collection)
      }
    }
  }

  const keptIds = new Set(savedPonds.map((p) => p.id))
  for (const oldId of existingIds) {
    if (!keptIds.has(oldId)) {
      await deletePondPage(db, islandTagId, oldId, collection)
    }
  }

  const remappedBaits = normalized.baits.map((b) => ({
    ...b,
    pondId: b.pondId && idMap.has(b.pondId) ? idMap.get(b.pondId)! : b.pondId,
  }))

  invalidatePondConfigCache(db)
  return {
    ...normalized,
    ponds: savedPonds,
    baits: remappedBaits,
  }
}
