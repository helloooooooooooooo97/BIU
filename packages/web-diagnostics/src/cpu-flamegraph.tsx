import { useRef, useState } from 'react'
import {
  ArrowDownTrayIcon,
  ArrowPathIcon,
  ArrowUpTrayIcon,
  CpuChipIcon,
  MagnifyingGlassMinusIcon,
} from '@heroicons/react/24/outline'
import { useT } from '@biu/public-i18n/react'
import { downloadCpuProfileText } from './api.ts'
import { DIAGNOSTICS_I18N_NS, ensureDiagnosticsLocales } from './locales/index.ts'
import { ensureProVizStyle } from './pro-viz-styles.ts'
import {
  formatCount,
  formatMs,
  type CapturedCpuProfileBundle,
  type DiagnosticsSnapshot,
  type V8CpuProfile,
  type V8CpuProfileNode,
} from './types.ts'

ensureDiagnosticsLocales()

export interface DiagnosticsCpuFlamegraphTabProps {
  snapshot: DiagnosticsSnapshot
  latestBundle: CapturedCpuProfileBundle | null
  isProfiling: boolean
  onCaptureProfile: (durationSec?: number) => void | Promise<void>
  onBundleLoaded?: (bundle: CapturedCpuProfileBundle) => void
}

export type CpuModuleKind = 'app' | 'deps' | 'node' | 'idle'

export interface ParsedFlameNode {
  id: number
  parentId: number | null
  depth: number
  functionName: string
  url: string
  lineNumber: number | null
  columnNumber: number | null
  locationLabel: string
  hotspotKey: string
  moduleKind: CpuModuleKind
  selfUs: number
  totalUs: number
  selfPct: number
  totalPct: number
  startUs: number
  children: number[]
}

export interface CpuHotspotRow {
  key: string
  functionName: string
  url: string
  lineNumber: number | null
  columnNumber: number | null
  locationLabel: string
  moduleKind: CpuModuleKind
  selfUs: number
  totalUs: number
  selfPct: number
  totalPct: number
  callSites: number
  heaviestNodeId: number
}

export interface ParsedCpuProfile {
  rootId: number
  totalUs: number
  rawSpanUs: number
  activeUs: number
  sampleCount: number
  nodeCount: number
  maxDepth: number
  nodesById: Map<number, ParsedFlameNode>
  rowsByDepth: ParsedFlameNode[][]
  hotspots: CpuHotspotRow[]
}

const CAPTURE_DURATIONS = [5, 10, 20] as const
const SYNTHETIC_ROOT_ID = -1

export function classifyCpuFrameModule(functionName: string, url: string): CpuModuleKind {
  const fn = functionName.trim()
  const cleanUrl = url.trim()
  if (fn === '(idle)') return 'idle'
  if (cleanUrl.includes('node_modules')) return 'deps'
  if (
    cleanUrl.includes('@biu/') ||
    /(?:^|[\\/])(?:packages|host|web|electron)(?:[\\/]|$)/.test(cleanUrl)
  ) {
    return 'app'
  }
  if (
    cleanUrl.startsWith('node:') ||
    cleanUrl.startsWith('internal/') ||
    cleanUrl.startsWith('v8/') ||
    (!cleanUrl && (fn.startsWith('(') || fn === 'native'))
  ) {
    return 'node'
  }
  if (cleanUrl.length > 0) return 'app'
  return 'node'
}

export function formatCpuLocation(
  url: string,
  lineNumber: number | null,
  columnNumber: number | null,
): string {
  const clean = url.trim()
  if (!clean) return '(native)'
  let displayUrl = clean.replace(/^file:\/\//, '')
  const markerMatch = /(?:^|\/)(packages\/.+|web\/.+|host\/.+|electron\/.+|node_modules\/.+)$/.exec(
    displayUrl,
  )
  if (markerMatch?.[1]) {
    displayUrl = markerMatch[1]
  }
  if (lineNumber != null && lineNumber >= 0) {
    if (columnNumber != null && columnNumber >= 0) {
      return `${displayUrl}:${lineNumber}:${columnNumber}`
    }
    return `${displayUrl}:${lineNumber}`
  }
  return displayUrl
}

function tryCoerceCpuProfile(rawText: string): V8CpuProfile | null {
  try {
    const parsed = JSON.parse(rawText) as Partial<V8CpuProfile> | null
    if (parsed && typeof parsed === 'object' && Array.isArray(parsed.nodes)) {
      return {
        nodes: parsed.nodes,
        startTime: typeof parsed.startTime === 'number' ? parsed.startTime : 0,
        endTime: typeof parsed.endTime === 'number' ? parsed.endTime : 0,
        ...(Array.isArray(parsed.samples) ? { samples: parsed.samples } : {}),
        ...(Array.isArray(parsed.timeDeltas) ? { timeDeltas: parsed.timeDeltas } : {}),
      }
    }
    return null
  } catch {
    return null
  }
}

function isSystemIdleFrame(functionName: string): boolean {
  const fn = functionName.trim()
  return fn === '(idle)' || fn === '(program)'
}

export function parseV8CpuProfile(
  profile: V8CpuProfile | null | undefined,
  opts?: { hideIdle?: boolean },
): ParsedCpuProfile | null {
  if (!profile || !Array.isArray(profile.nodes) || profile.nodes.length === 0) {
    return null
  }
  const hideIdle = Boolean(opts?.hideIdle)
  const rawNodesById = new Map<number, V8CpuProfileNode>()
  for (const node of profile.nodes) {
    if (node && typeof node.id === 'number') {
      rawNodesById.set(node.id, node)
    }
  }
  if (rawNodesById.size === 0) return null

  const selfUsById = new Map<number, number>()
  const hasSamples = Array.isArray(profile.samples) && profile.samples.length > 0
  let sampleCount = 0

  if (hasSamples && profile.samples) {
    sampleCount = profile.samples.length
    const hasDeltas = Array.isArray(profile.timeDeltas) && profile.timeDeltas.length > 0
    const spanFallback =
      profile.endTime > profile.startTime
        ? profile.endTime - profile.startTime
        : profile.samples.length * 1000
    const defaultDelta = spanFallback / Math.max(1, profile.samples.length)

    for (let i = 0; i < profile.samples.length; i += 1) {
      const nodeId = profile.samples[i]!
      const rawDelta = hasDeltas ? profile.timeDeltas?.[i] : undefined
      const delta =
        typeof rawDelta === 'number' && Number.isFinite(rawDelta) ? Math.max(0, rawDelta) : defaultDelta
      selfUsById.set(nodeId, (selfUsById.get(nodeId) ?? 0) + delta)
    }
  } else {
    let totalHits = 0
    for (const node of rawNodesById.values()) {
      const hits = typeof node.hitCount === 'number' && Number.isFinite(node.hitCount) ? Math.max(0, node.hitCount) : 0
      totalHits += hits
    }
    sampleCount = totalHits
    const span =
      profile.endTime > profile.startTime
        ? profile.endTime - profile.startTime
        : Math.max(1, totalHits) * 1000
    if (totalHits > 0) {
      for (const node of rawNodesById.values()) {
        const hits =
          typeof node.hitCount === 'number' && Number.isFinite(node.hitCount) ? Math.max(0, node.hitCount) : 0
        if (hits > 0) {
          selfUsById.set(node.id, (hits / totalHits) * span)
        }
      }
    }
  }

  let rawAttributedUs = 0
  let rawIdleUs = 0
  for (const [id, us] of selfUsById.entries()) {
    rawAttributedUs += us
    const fn = rawNodesById.get(id)?.callFrame?.functionName ?? ''
    if (fn.trim() === '(idle)') {
      rawIdleUs += us
    }
  }
  const rawSpanUs =
    rawAttributedUs > 0
      ? rawAttributedUs
      : profile.endTime > profile.startTime
        ? profile.endTime - profile.startTime
        : 0
  const activeUs = Math.max(0, rawAttributedUs - rawIdleUs)

  const referencedAsChild = new Set<number>()
  for (const node of rawNodesById.values()) {
    for (const childId of node.children ?? []) {
      if (childId !== node.id && rawNodesById.has(childId)) {
        referencedAsChild.add(childId)
      }
    }
  }

  const rootCandidates: number[] = []
  for (const node of profile.nodes) {
    if (rawNodesById.has(node.id) && !referencedAsChild.has(node.id)) {
      rootCandidates.push(node.id)
    }
  }
  if (rootCandidates.length === 0) {
    rootCandidates.push(profile.nodes[0]!.id)
  }

  let rootId: number
  if (rootCandidates.length === 1) {
    rootId = rootCandidates[0]!
  } else {
    rootId = SYNTHETIC_ROOT_ID
    rawNodesById.set(SYNTHETIC_ROOT_ID, {
      id: SYNTHETIC_ROOT_ID,
      callFrame: { functionName: '(root)', url: '' },
      children: rootCandidates,
    })
  }

  const nodesById = new Map<number, ParsedFlameNode>()
  const visited = new Set<number>()

  const buildSubtree = (nodeId: number, parentId: number | null, depth: number): number => {
    if (visited.has(nodeId)) return 0
    const raw = rawNodesById.get(nodeId)
    if (!raw) return 0
    visited.add(nodeId)

    const fn = (raw.callFrame?.functionName || '(anonymous)').trim() || '(anonymous)'
    const url = (raw.callFrame?.url ?? '').trim()
    const line =
      typeof raw.callFrame?.lineNumber === 'number' && raw.callFrame.lineNumber >= 0
        ? raw.callFrame.lineNumber
        : null
    const col =
      typeof raw.callFrame?.columnNumber === 'number' && raw.callFrame.columnNumber >= 0
        ? raw.callFrame.columnNumber
        : null
    const moduleKind = classifyCpuFrameModule(fn, url)
    const hiddenByIdleFilter = hideIdle && nodeId !== rootId && isSystemIdleFrame(fn)
    const selfUs = hiddenByIdleFilter ? 0 : (selfUsById.get(nodeId) ?? 0)

    const validChildren: number[] = []
    let childrenUs = 0
    for (const childId of raw.children ?? []) {
      if (!visited.has(childId) && rawNodesById.has(childId)) {
        const childTotal = buildSubtree(childId, nodeId, depth + 1)
        if (nodesById.has(childId)) {
          if (!hideIdle || childTotal > 0) {
            validChildren.push(childId)
            childrenUs += childTotal
          } else {
            nodesById.delete(childId)
          }
        }
      }
    }

    const totalUs = selfUs + childrenUs
    if (hiddenByIdleFilter && totalUs <= 0) {
      return 0
    }

    validChildren.sort((a, b) => {
      const aTotal = nodesById.get(a)?.totalUs ?? 0
      const bTotal = nodesById.get(b)?.totalUs ?? 0
      return bTotal - aTotal
    })

    const locationLabel = formatCpuLocation(url, line, col)
    const hotspotKey = `${fn}\0${url}\0${line ?? -1}`

    nodesById.set(nodeId, {
      id: nodeId,
      parentId,
      depth,
      functionName: fn,
      url,
      lineNumber: line,
      columnNumber: col,
      locationLabel,
      hotspotKey,
      moduleKind,
      selfUs,
      totalUs,
      selfPct: 0,
      totalPct: 0,
      startUs: 0,
      children: validChildren,
    })
    return totalUs
  }

  const rootTotalUs = buildSubtree(rootId, null, 0)
  const denomUs = rootTotalUs > 0 ? rootTotalUs : 1
  const rowsByDepth: ParsedFlameNode[][] = []
  let maxDepth = 0

  const layoutSubtree = (nodeId: number, startOffsetUs: number) => {
    const node = nodesById.get(nodeId)
    if (!node) return
    node.startUs = startOffsetUs
    node.selfPct = rootTotalUs > 0 ? (node.selfUs / denomUs) * 100 : 0
    node.totalPct = rootTotalUs > 0 ? (node.totalUs / denomUs) * 100 : 0
    if (node.depth > maxDepth) maxDepth = node.depth
    while (rowsByDepth.length <= node.depth) {
      rowsByDepth.push([])
    }
    rowsByDepth[node.depth]!.push(node)

    let cursor = startOffsetUs
    for (const childId of node.children) {
      const child = nodesById.get(childId)
      if (!child) continue
      layoutSubtree(childId, cursor)
      cursor += child.totalUs
    }
  }

  layoutSubtree(rootId, 0)

  const hotspotMap = new Map<
    string,
    {
      row: CpuHotspotRow
      heaviestTotalUs: number
    }
  >()

  const aggregateHotspots = (nodeId: number, activeAncestorKeys: Set<string>) => {
    const node = nodesById.get(nodeId)
    if (!node) return
    const isRootPlaceholder = nodeId === rootId && node.functionName === '(root)' && node.selfUs === 0
    const alreadyInStack = activeAncestorKeys.has(node.hotspotKey)

    if (!isRootPlaceholder && (node.selfUs > 0 || node.totalUs > 0)) {
      const existing = hotspotMap.get(node.hotspotKey)
      if (!existing) {
        hotspotMap.set(node.hotspotKey, {
          row: {
            key: node.hotspotKey,
            functionName: node.functionName,
            url: node.url,
            lineNumber: node.lineNumber,
            columnNumber: node.columnNumber,
            locationLabel: node.locationLabel,
            moduleKind: node.moduleKind,
            selfUs: node.selfUs,
            totalUs: node.totalUs,
            selfPct: 0,
            totalPct: 0,
            callSites: 1,
            heaviestNodeId: node.id,
          },
          heaviestTotalUs: node.totalUs,
        })
      } else {
        existing.row.selfUs += node.selfUs
        if (!alreadyInStack) {
          existing.row.totalUs += node.totalUs
        }
        existing.row.callSites += 1
        if (node.totalUs > existing.heaviestTotalUs) {
          existing.heaviestTotalUs = node.totalUs
          existing.row.heaviestNodeId = node.id
        }
      }
    }

    const nextAncestors = new Set(activeAncestorKeys)
    if (!isRootPlaceholder) {
      nextAncestors.add(node.hotspotKey)
    }
    for (const childId of node.children) {
      aggregateHotspots(childId, nextAncestors)
    }
  }

  aggregateHotspots(rootId, new Set<string>())

  const hotspots: CpuHotspotRow[] = []
  for (const { row } of hotspotMap.values()) {
    row.selfPct = rootTotalUs > 0 ? (row.selfUs / denomUs) * 100 : 0
    row.totalPct = rootTotalUs > 0 ? Math.min(100, (row.totalUs / denomUs) * 100) : 0
    hotspots.push(row)
  }

  return {
    rootId,
    totalUs: rootTotalUs,
    rawSpanUs,
    activeUs,
    sampleCount,
    nodeCount: rawNodesById.has(SYNTHETIC_ROOT_ID) ? rawNodesById.size - 1 : rawNodesById.size,
    maxDepth,
    nodesById,
    rowsByDepth,
    hotspots,
  }
}

function nodeMatchesQuery(node: ParsedFlameNode, needle: string): boolean {
  if (!needle) return false
  return (
    node.functionName.toLowerCase().includes(needle) ||
    node.locationLabel.toLowerCase().includes(needle) ||
    node.moduleKind.toLowerCase().includes(needle)
  )
}

function computeMatchedCpuSummary(
  parsed: ParsedCpuProfile,
  needle: string,
): { matchedIds: Set<number>; matchedUs: number; matchedPct: number } {
  const matchedIds = new Set<number>()
  if (!needle) return { matchedIds, matchedUs: 0, matchedPct: 0 }

  for (const node of parsed.nodesById.values()) {
    if (nodeMatchesQuery(node, needle)) {
      matchedIds.add(node.id)
    }
  }

  const sumTopMatchedUs = (nodeId: number): number => {
    const node = parsed.nodesById.get(nodeId)
    if (!node) return 0
    if (matchedIds.has(nodeId)) {
      return node.totalUs
    }
    let acc = 0
    for (const childId of node.children) {
      acc += sumTopMatchedUs(childId)
    }
    return acc
  }

  const matchedUs = sumTopMatchedUs(parsed.rootId)
  const matchedPct = parsed.totalUs > 0 ? Math.min(100, (matchedUs / parsed.totalUs) * 100) : 0
  return { matchedIds, matchedUs, matchedPct }
}

function formatUsToMs(us: number): string {
  return formatMs(us / 1000)
}

function formatPct1(pct: number): string {
  if (!Number.isFinite(pct) || pct <= 0) return '0.0%'
  if (pct >= 99.95) return '100%'
  return `${pct.toFixed(1)}%`
}

function collectSubtreeRows(
  parsed: ParsedCpuProfile,
  zoomNode: ParsedFlameNode,
  matchedIds: Set<number>,
): { ancestors: ParsedFlameNode[]; levels: ParsedFlameNode[][] } {
  const ancestors: ParsedFlameNode[] = []
  let curParentId = zoomNode.parentId
  while (curParentId != null) {
    const p = parsed.nodesById.get(curParentId)
    if (!p) break
    ancestors.unshift(p)
    curParentId = p.parentId
  }

  const levels: ParsedFlameNode[][] = []
  const zoomSpan = zoomNode.totalUs > 0 ? zoomNode.totalUs : 1
  const visit = (nodeId: number, relDepth: number) => {
    const node = parsed.nodesById.get(nodeId)
    if (!node) return
    const widthPct = (node.totalUs / zoomSpan) * 100
    if (relDepth > 0 && widthPct < 0.08 && !matchedIds.has(node.id)) {
      return
    }
    while (levels.length <= relDepth) {
      levels.push([])
    }
    levels[relDepth]!.push(node)
    for (const childId of node.children) {
      visit(childId, relDepth + 1)
    }
  }

  visit(zoomNode.id, 0)
  return { ancestors, levels }
}

export function DiagnosticsCpuFlamegraphTab({
  latestBundle,
  isProfiling,
  onCaptureProfile,
  onBundleLoaded,
}: DiagnosticsCpuFlamegraphTabProps) {
  ensureProVizStyle()
  const t = useT(DIAGNOSTICS_I18N_NS)
  const fileInputRef = useRef<HTMLInputElement | null>(null)

  const [durationSec, setDurationSec] = useState<number>(10)
  const [hideIdle, setHideIdle] = useState<boolean>(false)
  const [searchQuery, setSearchQuery] = useState<string>('')
  const [zoomNodeId, setZoomNodeId] = useState<number | null>(null)
  const [hoveredNodeId, setHoveredNodeId] = useState<number | null>(null)
  const [selectedHotspotKey, setSelectedHotspotKey] = useState<string>('')
  const [hotspotSort, setHotspotSort] = useState<'self' | 'total'>('self')
  const [includeIdleHotspots, setIncludeIdleHotspots] = useState<boolean>(false)
  const [loadError, setLoadError] = useState<string>('')
  const [importedState, setImportedState] = useState<{
    bundle: CapturedCpuProfileBundle
    baseProp: CapturedCpuProfileBundle | null
  } | null>(null)

  const activeBundle =
    importedState && importedState.baseProp === latestBundle ? importedState.bundle : latestBundle
  const resolvedProfile =
    activeBundle?.profile ?? (activeBundle?.rawText ? tryCoerceCpuProfile(activeBundle.rawText) : null)

  const parsed = parseV8CpuProfile(resolvedProfile, { hideIdle })
  const needle = searchQuery.trim().toLowerCase()
  const matchSummary = parsed
    ? computeMatchedCpuSummary(parsed, needle)
    : { matchedIds: new Set<number>(), matchedUs: 0, matchedPct: 0 }

  const activeZoomNode =
    parsed && zoomNodeId != null && parsed.nodesById.has(zoomNodeId)
      ? parsed.nodesById.get(zoomNodeId)!
      : parsed
        ? parsed.nodesById.get(parsed.rootId)!
        : null
  const isZoomed = Boolean(parsed && activeZoomNode && activeZoomNode.id !== parsed.rootId)

  const visibleFlame =
    parsed && activeZoomNode
      ? collectSubtreeRows(parsed, activeZoomNode, matchSummary.matchedIds)
      : { ancestors: [], levels: [] }

  const inspectedNode =
    parsed && hoveredNodeId != null && parsed.nodesById.has(hoveredNodeId)
      ? parsed.nodesById.get(hoveredNodeId)!
      : isZoomed
        ? activeZoomNode
        : null

  const filteredHotspots = parsed
    ? parsed.hotspots
        .filter((row) => includeIdleHotspots || row.moduleKind !== 'idle')
        .filter(
          (row) =>
            !needle ||
            row.functionName.toLowerCase().includes(needle) ||
            row.locationLabel.toLowerCase().includes(needle) ||
            row.moduleKind.toLowerCase().includes(needle),
        )
        .slice()
        .sort((a, b) =>
          hotspotSort === 'self'
            ? b.selfUs - a.selfUs || b.totalUs - a.totalUs
            : b.totalUs - a.totalUs || b.selfUs - a.selfUs,
        )
    : []

  const topSelfHotspot = parsed
    ? parsed.hotspots
        .filter((h) => h.moduleKind !== 'idle')
        .slice()
        .sort((a, b) => b.selfUs - a.selfUs)[0] ?? null
    : null

  const moduleLabelFor = (kind: CpuModuleKind): string => {
    if (kind === 'app') return t('cpu.legendApp')
    if (kind === 'deps') return t('cpu.legendDeps')
    if (kind === 'idle') return t('cpu.legendIdle')
    return t('cpu.legendNode')
  }

  const handleFileChange = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file) return
    const rawText = await file.text()
    const profile = tryCoerceCpuProfile(rawText)
    if (!profile) {
      setLoadError(t('cpu.invalidProfile'))
      return
    }
    setLoadError('')
    setZoomNodeId(null)
    setHoveredNodeId(null)
    setSelectedHotspotKey('')
    const nextBundle: CapturedCpuProfileBundle = {
      filename: file.name || `imported-${Date.now()}.cpuprofile`,
      profile,
      rawText,
    }
    setImportedState({ bundle: nextBundle, baseProp: latestBundle })
    onBundleLoaded?.(nextBundle)
  }

  const handleDownload = () => {
    if (!activeBundle) return
    const text =
      activeBundle.rawText || (resolvedProfile ? JSON.stringify(resolvedProfile, null, 2) : '')
    if (!text) return
    downloadCpuProfileText(text, activeBundle.filename || `biu-cpu-${Date.now()}.cpuprofile`)
  }

  return (
    <div className="biu-diag-section biu-viz-cpu-shell" data-testid="diag-tab-cpu-profiler">
      <div className="biu-diag-section-head">
        <div>
          <h4 className="biu-diag-section-title">{t('cpu.title')}</h4>
          <span className="biu-diag-muted">{t('cpu.subtitle')}</span>
        </div>
        {activeBundle ? (
          <span className="biu-diag-chip" data-testid="diag-cpu-active-filename">
            {activeBundle.filename}
          </span>
        ) : null}
      </div>

      <div className="biu-diag-toolbar">
        <div className="biu-diag-controls">
          <span className="biu-diag-select-label">{t('cpu.durationLabel')}</span>
          <div className="biu-diag-seg" role="group" aria-label={t('cpu.durationAria')}>
            {CAPTURE_DURATIONS.map((sec) => (
              <button
                key={sec}
                type="button"
                data-testid={`diag-cpu-dur-${sec}`}
                className={`biu-diag-seg-btn${durationSec === sec ? ' is-active' : ''}`}
                disabled={isProfiling}
                onClick={() => setDurationSec(sec)}
              >
                {sec}s
              </button>
            ))}
          </div>

          <button
            type="button"
            className="biu-diag-btn is-primary"
            data-testid="diag-cpu-capture-btn"
            disabled={isProfiling}
            onClick={() => void onCaptureProfile(durationSec)}
          >
            {isProfiling ? (
              <ArrowPathIcon className="biu-diag-spin" aria-hidden />
            ) : (
              <CpuChipIcon aria-hidden />
            )}
            {isProfiling
              ? t('cpu.capturingBtn', { sec: durationSec })
              : t('cpu.captureBtn', { sec: durationSec })}
          </button>

          <input
            ref={fileInputRef}
            type="file"
            accept=".cpuprofile,.json"
            data-testid="diag-cpu-file-input"
            style={{ display: 'none' }}
            onChange={(event) => void handleFileChange(event)}
          />
          <button
            type="button"
            className="biu-diag-btn"
            data-testid="diag-cpu-load-btn"
            onClick={() => fileInputRef.current?.click()}
          >
            <ArrowUpTrayIcon aria-hidden />
            {t('cpu.loadFileBtn')}
          </button>

          {activeBundle && resolvedProfile ? (
            <button
              type="button"
              className="biu-diag-btn"
              data-testid="diag-cpu-download-btn"
              onClick={handleDownload}
            >
              <ArrowDownTrayIcon aria-hidden />
              {t('cpu.downloadBtn')}
            </button>
          ) : null}
        </div>

        {parsed ? (
          <div className="biu-diag-controls">
            <input
              type="search"
              className="biu-diag-input"
              data-testid="diag-cpu-search"
              placeholder={t('cpu.searchPlaceholder')}
              value={searchQuery}
              onChange={(event) => setSearchQuery(event.target.value)}
            />
            {needle ? (
              <span className="biu-diag-tag is-accent" data-testid="diag-cpu-search-match">
                {t('cpu.searchMatchBadge', {
                  count: matchSummary.matchedIds.size,
                  pct: formatPct1(matchSummary.matchedPct),
                })}
              </span>
            ) : null}
            <button
              type="button"
              className={`biu-diag-btn${hideIdle ? ' is-primary' : ''}`}
              data-testid="diag-cpu-hide-idle-toggle"
              onClick={() => {
                setHideIdle((prev) => !prev)
                setZoomNodeId(null)
              }}
            >
              {hideIdle ? t('cpu.showIdleBtn') : t('cpu.hideIdleBtn')}
            </button>
            {isZoomed ? (
              <button
                type="button"
                className="biu-diag-btn"
                data-testid="diag-cpu-zoom-reset"
                onClick={() => setZoomNodeId(null)}
              >
                <MagnifyingGlassMinusIcon aria-hidden />
                {t('cpu.resetZoomBtn')}
              </button>
            ) : null}
          </div>
        ) : null}
      </div>

      {loadError ? (
        <div className="biu-diag-banner is-danger" data-testid="diag-cpu-load-error">
          {loadError}
        </div>
      ) : null}

      {!parsed ? (
        <div className="biu-diag-empty" data-testid="diag-cpu-empty">
          <div style={{ fontWeight: 600, marginBottom: 4 }}>{t('cpu.emptyTitle')}</div>
          <div>{t('cpu.emptyHint')}</div>
        </div>
      ) : (
        <>
          <div className="biu-diag-grid-4" data-testid="diag-cpu-kpis">
            <div className="biu-diag-card is-flat">
              <div className="biu-diag-card-label">{t('cpu.kpiTotalTime')}</div>
              <div className="biu-diag-kpi-val">{formatUsToMs(parsed.rawSpanUs)}</div>
            </div>
            <div className="biu-diag-card is-flat">
              <div className="biu-diag-card-label">{t('cpu.kpiActiveCpu')}</div>
              <div className="biu-diag-kpi-val">{formatUsToMs(parsed.activeUs)}</div>
            </div>
            <div className="biu-diag-card is-flat">
              <div className="biu-diag-card-label">{t('cpu.kpiSamples')}</div>
              <div className="biu-diag-kpi-val">
                {formatCount(parsed.sampleCount)} / {formatCount(parsed.nodeCount)}
              </div>
            </div>
            <div className="biu-diag-card is-flat">
              <div className="biu-diag-card-label">{t('cpu.kpiTopHotspot')}</div>
              <div
                className="biu-diag-code"
                style={{ fontWeight: 600, fontSize: '12.5px' }}
                title={topSelfHotspot ? `${topSelfHotspot.functionName} (${topSelfHotspot.locationLabel})` : ''}
              >
                {topSelfHotspot
                  ? `${topSelfHotspot.functionName} (${formatPct1(topSelfHotspot.selfPct)})`
                  : '—'}
              </div>
            </div>
          </div>

          <div className="biu-diag-toolbar">
            <div className="biu-viz-cpu-legend">
              <span className="biu-diag-chart-legend-item">
                <span className="biu-viz-cpu-swatch is-app" />
                {t('cpu.legendApp')}
              </span>
              <span className="biu-diag-chart-legend-item">
                <span className="biu-viz-cpu-swatch is-deps" />
                {t('cpu.legendDeps')}
              </span>
              <span className="biu-diag-chart-legend-item">
                <span className="biu-viz-cpu-swatch is-node" />
                {t('cpu.legendNode')}
              </span>
              <span className="biu-diag-chart-legend-item">
                <span className="biu-viz-cpu-swatch is-idle" />
                {t('cpu.legendIdle')}
              </span>
            </div>
          </div>

          <div className="biu-viz-cpu-detail-bar" data-testid="diag-cpu-frame-detail">
            {inspectedNode ? (
              <>
                <div className="biu-viz-cpu-detail-main">
                  <span
                    className={`biu-diag-tag ${
                      inspectedNode.moduleKind === 'app'
                        ? 'is-warn'
                        : inspectedNode.moduleKind === 'deps'
                          ? 'is-accent'
                          : inspectedNode.moduleKind === 'node'
                            ? 'is-ok'
                            : ''
                    }`}
                  >
                    {moduleLabelFor(inspectedNode.moduleKind)}
                  </span>
                  <span className="biu-viz-cpu-detail-fn">{inspectedNode.functionName}</span>
                  <span className="biu-viz-cpu-detail-loc">{inspectedNode.locationLabel}</span>
                </div>
                <div className="biu-viz-cpu-detail-metrics">
                  <span>
                    {t('cpu.frameSelf')}:{' '}
                    <strong>
                      {formatUsToMs(inspectedNode.selfUs)} ({formatPct1(inspectedNode.selfPct)})
                    </strong>
                  </span>
                  <span>
                    {t('cpu.frameTotal')}:{' '}
                    <strong>
                      {formatUsToMs(inspectedNode.totalUs)} ({formatPct1(inspectedNode.totalPct)})
                    </strong>
                  </span>
                </div>
              </>
            ) : (
              <span className="biu-diag-muted">{t('cpu.frameHint')}</span>
            )}
          </div>

          <div
            className="biu-viz-flame-stage"
            data-testid="diag-cpu-flamegraph"
            data-zoom-node={activeZoomNode ? String(activeZoomNode.id) : undefined}
            onMouseLeave={() => setHoveredNodeId(null)}
          >
            {visibleFlame.ancestors.map((anc) => (
              <div key={`anc-${anc.id}`} className="biu-viz-flame-row is-ancestor">
                <button
                  type="button"
                  className="biu-viz-flame-bar is-ancestor-crumb"
                  data-testid={`diag-cpu-crumb-${anc.id}`}
                  style={{ left: '0%', width: '100%' }}
                  title={`${anc.functionName} (${formatUsToMs(anc.totalUs)})`}
                  onMouseEnter={() => setHoveredNodeId(anc.id)}
                  onClick={() => setZoomNodeId(anc.id === parsed.rootId ? null : anc.id)}
                >
                  <span className="biu-viz-flame-label">
                    ↖ {anc.functionName} · {formatUsToMs(anc.totalUs)} ({formatPct1(anc.totalPct)})
                  </span>
                </button>
              </div>
            ))}

            {visibleFlame.levels.map((levelNodes, relIdx) => {
              const zoomOrigin = activeZoomNode ? activeZoomNode.startUs : 0
              const zoomSpan = activeZoomNode && activeZoomNode.totalUs > 0 ? activeZoomNode.totalUs : 1
              return (
                <div key={`lvl-${relIdx}`} className="biu-viz-flame-row">
                  {levelNodes.map((node) => {
                    const leftPct = Math.max(0, ((node.startUs - zoomOrigin) / zoomSpan) * 100)
                    const widthPct =
                      activeZoomNode && node.id === activeZoomNode.id && activeZoomNode.totalUs === 0
                        ? 100
                        : Math.min(100 - leftPct, Math.max(0.15, (node.totalUs / zoomSpan) * 100))
                    const isMatched = matchSummary.matchedIds.has(node.id)
                    const isSelectedHotspot =
                      selectedHotspotKey.length > 0 && node.hotspotKey === selectedHotspotKey
                    const isDimmed =
                      (needle.length > 0 && !isMatched) ||
                      (selectedHotspotKey.length > 0 && !isSelectedHotspot && needle.length === 0)
                    const classNames = [
                      'biu-viz-flame-bar',
                      `is-${node.moduleKind}`,
                      isMatched ? 'is-match' : '',
                      isSelectedHotspot ? 'is-selected' : '',
                      isDimmed ? 'is-dimmed' : '',
                    ]
                      .filter(Boolean)
                      .join(' ')

                    return (
                      <button
                        key={node.id}
                        type="button"
                        className={classNames}
                        data-testid={`diag-cpu-frame-${node.id}`}
                        data-module-kind={node.moduleKind}
                        data-matched={isMatched ? 'true' : undefined}
                        style={{
                          left: `${leftPct.toFixed(3)}%`,
                          width: `${widthPct.toFixed(3)}%`,
                        }}
                        title={`${node.functionName} (${node.locationLabel}) — Self: ${formatUsToMs(node.selfUs)} (${formatPct1(node.selfPct)}), Total: ${formatUsToMs(node.totalUs)} (${formatPct1(node.totalPct)})`}
                        onMouseEnter={() => setHoveredNodeId(node.id)}
                        onClick={() => {
                          setZoomNodeId(node.id === parsed.rootId ? null : node.id)
                          setHoveredNodeId(node.id)
                        }}
                      >
                        {widthPct >= 1.8 ? (
                          <span className="biu-viz-flame-label">
                            {node.functionName}{' '}
                            {widthPct >= 9 ? `(${formatPct1(node.totalPct)})` : ''}
                          </span>
                        ) : null}
                      </button>
                    )
                  })}
                </div>
              )
            })}
          </div>

          <div className="biu-diag-section">
            <div className="biu-diag-section-head">
              <div>
                <h4 className="biu-diag-section-title">
                  {t('cpu.hotspotsTitle', { count: filteredHotspots.length })}
                </h4>
                <span className="biu-diag-muted">{t('cpu.hotspotsSubtitle')}</span>
              </div>
              <div className="biu-diag-controls">
                <button
                  type="button"
                  className={`biu-diag-btn${includeIdleHotspots ? ' is-primary' : ''}`}
                  data-testid="diag-cpu-hotspots-idle-toggle"
                  onClick={() => setIncludeIdleHotspots((v) => !v)}
                >
                  {includeIdleHotspots ? t('cpu.hotspotsIncludeIdle') : t('cpu.hotspotsExcludeIdle')}
                </button>
                <div className="biu-diag-seg" role="group">
                  <button
                    type="button"
                    data-testid="diag-cpu-hotspots-sort-self"
                    className={`biu-diag-seg-btn${hotspotSort === 'self' ? ' is-active' : ''}`}
                    onClick={() => setHotspotSort('self')}
                  >
                    {t('cpu.hotspotsSortSelf')}
                  </button>
                  <button
                    type="button"
                    data-testid="diag-cpu-hotspots-sort-total"
                    className={`biu-diag-seg-btn${hotspotSort === 'total' ? ' is-active' : ''}`}
                    onClick={() => setHotspotSort('total')}
                  >
                    {t('cpu.hotspotsSortTotal')}
                  </button>
                </div>
              </div>
            </div>

            {filteredHotspots.length === 0 ? (
              <div className="biu-diag-empty">{t('cpu.hotspotsEmpty')}</div>
            ) : (
              <div className="biu-diag-table-wrap">
                <table className="biu-diag-table" data-testid="diag-cpu-hotspots-table">
                  <thead>
                    <tr>
                      <th>{t('cpu.colFunction')}</th>
                      <th className="is-num">{t('cpu.colSelfTime')}</th>
                      <th className="is-num">{t('cpu.colTotalTime')}</th>
                      <th>{t('cpu.colShare')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {filteredHotspots.slice(0, 40).map((row, idx) => {
                      const isRowSelected = selectedHotspotKey === row.key
                      const barPct = hotspotSort === 'self' ? row.selfPct : row.totalPct
                      return (
                        <tr
                          key={row.key}
                          className={`biu-viz-hotspot-row${isRowSelected ? ' is-selected' : ''}`}
                          data-testid={`diag-cpu-hotspot-row-${idx}`}
                          onClick={() => {
                            if (isRowSelected) {
                              setSelectedHotspotKey('')
                            } else {
                              setSelectedHotspotKey(row.key)
                              setHoveredNodeId(row.heaviestNodeId)
                            }
                          }}
                        >
                          <td>
                            <div className="biu-viz-hotspot-fn">
                              <span className={`biu-viz-cpu-swatch is-${row.moduleKind}`} />
                              <span className="biu-diag-code" style={{ fontWeight: 600 }}>
                                {row.functionName}
                              </span>
                              <span className="biu-diag-muted">{row.locationLabel}</span>
                            </div>
                          </td>
                          <td className="is-num">
                            <strong>{formatUsToMs(row.selfUs)}</strong>{' '}
                            <span className="biu-diag-muted">({formatPct1(row.selfPct)})</span>
                          </td>
                          <td className="is-num">
                            <strong>{formatUsToMs(row.totalUs)}</strong>{' '}
                            <span className="biu-diag-muted">({formatPct1(row.totalPct)})</span>
                          </td>
                          <td>
                            <div className="biu-viz-share-wrap">
                              <div className="biu-viz-share-track">
                                <div
                                  className={`biu-viz-share-fill is-${row.moduleKind}`}
                                  style={{ width: `${Math.min(100, Math.max(1.5, barPct)).toFixed(1)}%` }}
                                />
                              </div>
                              <span className="biu-diag-muted" style={{ minWidth: 42, textAlign: 'right' }}>
                                {formatPct1(barPct)}
                              </span>
                            </div>
                          </td>
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </>
      )}
    </div>
  )
}
