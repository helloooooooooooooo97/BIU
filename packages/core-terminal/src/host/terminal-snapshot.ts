/**
 * Zero-dependency, VT/ANSI-aware bounded terminal snapshot buffer and compactor.
 *
 * Designed to avoid replaying hundreds of kilobytes of stale pre-clear output
 * and redundant carriage-return spinner/progress frames on WebSocket reconnect
 * or hidden-tab reveal, while preserving active terminal private modes
 * (including DECSET 2031 theme-notify, alt-screen, bracketed paste, focus
 * reporting, and mouse tracking).
 */

export const DEFAULT_MAX_SNAPSHOT_BYTES = 256 * 1024

export interface TerminalSnapshotBufferOptions {
  /** Maximum raw byte budget retained before evicting oldest chunks (default 256 KiB). */
  maxBytes?: number
}

export interface TrackedTerminalModes {
  /** DECSET 2031: color scheme / theme change notifications (`\x1b[?2031h`). */
  themeNotify: boolean
  /** Active alternate screen buffer mode (`1049`, `1047`, or `47`), or `null` for normal screen. */
  altScreen: '1049' | '1047' | '47' | null
  /** DECSET 2004: bracketed paste mode (`\x1b[?2004h`). */
  bracketedPaste: boolean
  /** DECSET 1004: focus reporting (`\x1b[?1004h`). */
  focusReporting: boolean
  /** Active DEC mouse tracking modes (1000, 1002, 1003, 1005, 1006, 1015). */
  mouseModes: Set<number>
}

const TRACKED_MOUSE_MODES = new Set([1000, 1002, 1003, 1005, 1006, 1015])
const MAX_CARRYOVER_ESC_LEN = 64

function createEmptyModes(): TrackedTerminalModes {
  return {
    themeNotify: false,
    altScreen: null,
    bracketedPaste: false,
    focusReporting: false,
    mouseModes: new Set<number>(),
  }
}

function cloneModes(src: TrackedTerminalModes): TrackedTerminalModes {
  return {
    themeNotify: src.themeNotify,
    altScreen: src.altScreen,
    bracketedPaste: src.bracketedPaste,
    focusReporting: src.focusReporting,
    mouseModes: new Set(src.mouseModes),
  }
}

function resetModes(modes: TrackedTerminalModes): void {
  modes.themeNotify = false
  modes.altScreen = null
  modes.bracketedPaste = false
  modes.focusReporting = false
  modes.mouseModes.clear()
}

function applyDecPrivateModes(modes: TrackedTerminalModes, paramStr: string, enabled: boolean): void {
  if (!paramStr) return
  const parts = paramStr.split(';')
  for (const part of parts) {
    if (!part) continue
    const code = Number.parseInt(part, 10)
    if (!Number.isFinite(code)) continue
    if (code === 2031) {
      modes.themeNotify = enabled
    } else if (code === 1049 || code === 1047 || code === 47) {
      const tag = String(code) as '1049' | '1047' | '47'
      if (enabled) {
        modes.altScreen = tag
      } else if (modes.altScreen === tag || code === 1049) {
        modes.altScreen = null
      }
    } else if (code === 2004) {
      modes.bracketedPaste = enabled
    } else if (code === 1004) {
      modes.focusReporting = enabled
    } else if (TRACKED_MOUSE_MODES.has(code)) {
      if (enabled) modes.mouseModes.add(code)
      else modes.mouseModes.delete(code)
    }
  }
}

/**
 * Extract any leading contiguous DECSET-enable sequences (`\x1b[?...h`) at the
 * very start of `suffix` before any text or other escape sequence so we avoid
 * duplicating already-leading mode prefixes without missing modes toggled later
 * mid-suffix.
 */
function readLeadingDecsetEnablePrefix(suffix: string): string {
  let i = 0
  const len = suffix.length
  while (i < len && suffix.charCodeAt(i) === 0x1b) {
    const tok = readEscToken(suffix, i)
    if (tok.kind === 'csi' && tok.finalChar === 'h' && tok.params?.startsWith('?')) {
      i = tok.end
      continue
    }
    break
  }
  return i > 0 ? suffix.slice(0, i) : ''
}

/**
 * Format active terminal modes as standalone DECSET sequences so downstream
 * scanners (such as `replayEndsWithThemeNotify` checking literal `\x1b[?2031h`)
 * always observe exact canonical tokens.
 */
function formatModePrefix(modes: TrackedTerminalModes, suffix: string): string {
  const leading = readLeadingDecsetEnablePrefix(suffix)
  const parts: string[] = []
  if (modes.altScreen) {
    const seq = `\x1b[?${modes.altScreen}h`
    if (!leading.includes(seq)) parts.push(seq)
  }
  if (modes.bracketedPaste) {
    const seq = '\x1b[?2004h'
    if (!leading.includes(seq)) parts.push(seq)
  }
  if (modes.focusReporting) {
    const seq = '\x1b[?1004h'
    if (!leading.includes(seq)) parts.push(seq)
  }
  if (modes.mouseModes.size > 0) {
    const sorted = Array.from(modes.mouseModes).sort((a, b) => a - b)
    for (const m of sorted) {
      const seq = `\x1b[?${m}h`
      if (!leading.includes(seq)) parts.push(seq)
    }
  }
  if (modes.themeNotify) {
    const seq = '\x1b[?2031h'
    if (!leading.includes(seq)) parts.push(seq)
  }
  return parts.join('')
}

type EscTokenKind = 'csi' | 'osc' | 'dcs' | 'ris' | 'esc' | 'incomplete'

interface EscToken {
  kind: EscTokenKind
  end: number
  /** For CSI tokens, the final byte (e.g. 'h', 'l', 'J', 'H', 'm', 'K'). */
  finalChar?: string
  /** For CSI tokens, the parameter substring (e.g. '?2031', '2', '1;1'). */
  params?: string
}

/**
 * Parse a single ESC sequence starting at `start` (where `text.charCodeAt(start) === 0x1b`).
 */
function readEscToken(text: string, start: number): EscToken {
  const len = text.length
  if (start + 1 >= len) {
    return { kind: 'incomplete', end: len }
  }
  const next = text.charCodeAt(start + 1)

  // CSI: ESC [ <params 0x30-0x3f>* <intermediates 0x20-0x2f>* <final 0x40-0x7e>
  if (next === 0x5b) {
    let i = start + 2
    while (i < len) {
      const c = text.charCodeAt(i)
      if (c >= 0x40 && c <= 0x7e) {
        return {
          kind: 'csi',
          end: i + 1,
          params: text.slice(start + 2, i),
          finalChar: text[i],
        }
      }
      if (c < 0x20 || c > 0x3f) {
        // Malformed CSI; consume up to here so we don't swallow valid text.
        return { kind: 'esc', end: i }
      }
      i += 1
    }
    return { kind: 'incomplete', end: len }
  }

  // OSC: ESC ] ... (BEL | ESC \)
  if (next === 0x5d) {
    let i = start + 2
    while (i < len) {
      const c = text.charCodeAt(i)
      if (c === 0x07) {
        return { kind: 'osc', end: i + 1 }
      }
      if (c === 0x1b && i + 1 < len && text.charCodeAt(i + 1) === 0x5c) {
        return { kind: 'osc', end: i + 2 }
      }
      i += 1
    }
    return { kind: 'incomplete', end: len }
  }

  // DCS (P=0x50), SOS (X=0x58), PM (^=0x5e), APC (_=0x5f): terminated by ST (ESC \)
  if (next === 0x50 || next === 0x58 || next === 0x5e || next === 0x5f) {
    let i = start + 2
    while (i < len) {
      if (text.charCodeAt(i) === 0x1b && i + 1 < len && text.charCodeAt(i + 1) === 0x5c) {
        return { kind: 'dcs', end: i + 2 }
      }
      i += 1
    }
    return { kind: 'incomplete', end: len }
  }

  // RIS: ESC c
  if (next === 0x63) {
    return { kind: 'ris', end: start + 2 }
  }

  // 3-byte charset designation / intermediate ESC sequences: ESC <0x20-0x2f>+ <0x30-0x7e>
  if (next >= 0x20 && next <= 0x2f) {
    let i = start + 2
    while (i < len && text.charCodeAt(i) >= 0x20 && text.charCodeAt(i) <= 0x2f) {
      i += 1
    }
    if (i >= len) return { kind: 'incomplete', end: len }
    return { kind: 'esc', end: i + 1 }
  }

  // 2-byte ESC sequence (e.g. ESC 7, ESC 8, ESC =, ESC >)
  return { kind: 'esc', end: start + 2 }
}

function isHomeCursorCsi(params: string, finalChar: string): boolean {
  if (finalChar !== 'H' && finalChar !== 'f') return false
  return params === '' || params === ';' || params === '1' || params === '1;' || params === ';1' || params === '1;1'
}

function isClusterNeutralCsi(params: string, finalChar: string): boolean {
  if (isHomeCursorCsi(params, finalChar)) return true
  if (finalChar === 'm' && (params === '' || params === '0')) return true
  if ((finalChar === 'h' || finalChar === 'l') && (params === '?25' || params === '?2026')) return true
  return false
}

/**
 * Streaming mode scanner used to track terminal modes across evicted chunks
 * even when an escape sequence is split across chunk boundaries.
 */
class StreamingModeScanner {
  readonly modes: TrackedTerminalModes = createEmptyModes()
  private carryover = ''

  get pendingCarryover(): string {
    return this.carryover
  }

  feed(chunk: string): void {
    if (!chunk) return
    const text = this.carryover ? this.carryover + chunk : chunk
    this.carryover = ''

    let i = 0
    const len = text.length
    while (i < len) {
      const escIdx = text.indexOf('\x1b', i)
      if (escIdx < 0) break
      const tok = readEscToken(text, escIdx)
      if (tok.kind === 'incomplete') {
        // Keep a bounded tail so split DECSET/RIS sequences resolve on the next chunk.
        const tail = text.slice(escIdx)
        if (tail.length <= MAX_CARRYOVER_ESC_LEN) {
          this.carryover = tail
        }
        break
      }
      if (tok.kind === 'ris') {
        resetModes(this.modes)
      } else if (
        tok.kind === 'csi' &&
        (tok.finalChar === 'h' || tok.finalChar === 'l') &&
        tok.params?.startsWith('?')
      ) {
        applyDecPrivateModes(this.modes, tok.params.slice(1), tok.finalChar === 'h')
      }
      i = tok.end
    }
  }

  reset(): void {
    resetModes(this.modes)
    this.carryover = ''
  }
}

/**
 * Split a single line (without trailing `\n`) on standalone `\r` characters
 * that appear outside ANSI escape sequences.
 */
function splitLineOnStandaloneCr(line: string): string[] {
  const segments: string[] = []
  let segStart = 0
  let i = 0
  const len = line.length

  while (i < len) {
    const ch = line.charCodeAt(i)
    if (ch === 0x1b) {
      const tok = readEscToken(line, i)
      i = tok.end
      continue
    }
    if (ch === 0x0d) {
      segments.push(line.slice(segStart, i))
      segStart = i + 1
      i += 1
      continue
    }
    i += 1
  }
  segments.push(line.slice(segStart))
  return segments
}

interface SegmentAnalysis {
  /** True when the segment only contains printable text, SGR (`m`), or horizontal erase (`K`/`G`). */
  collapsible: boolean
  /** True when the segment contains EL (`\x1b[K`, `\x1b[0K`, or `\x1b[2K`). */
  erasesLine: boolean
  /** Approximate visible character count (excluding ANSI escapes). */
  visibleLen: number
  /** Last SGR sequence seen in this segment if it did not end with an SGR reset, else `null`. */
  trailingSgr: string | null
  /** True when the segment starts with an SGR reset (`\x1b[0m` or `\x1b[m`) before any text. */
  startsWithSgrReset: boolean
}

function analyzeCrSegment(seg: string): SegmentAnalysis {
  let i = 0
  const len = seg.length
  let visibleLen = 0
  let erasesLine = false
  let trailingSgr: string | null = null
  let startsWithSgrReset = false
  let sawVisible = false

  while (i < len) {
    const ch = seg.charCodeAt(i)
    if (ch === 0x1b) {
      const tok = readEscToken(seg, i)
      if (tok.kind !== 'csi') {
        return {
          collapsible: false,
          erasesLine: false,
          visibleLen,
          trailingSgr: null,
          startsWithSgrReset: false,
        }
      }
      const params = tok.params ?? ''
      const fc = tok.finalChar ?? ''
      if (fc === 'm' && !params.startsWith('?')) {
        const rawSeq = seg.slice(i, tok.end)
        const isReset = params === '' || params === '0'
        if (!sawVisible && isReset) startsWithSgrReset = true
        trailingSgr = isReset ? null : rawSeq
      } else if (fc === 'K' && (params === '' || params === '0' || params === '2')) {
        erasesLine = true
      } else if (fc === 'G' && (params === '' || params === '1')) {
        // CHA to column 1 is equivalent to CR horizontal positioning
      } else {
        // Any other CSI (cursor move, DECSET, clear screen, scroll, etc.) acts as a barrier
        return {
          collapsible: false,
          erasesLine: false,
          visibleLen,
          trailingSgr: null,
          startsWithSgrReset: false,
        }
      }
      i = tok.end
      continue
    }
    // Control chars other than tab (0x09) act as barriers (e.g. backspace 0x08, vertical tab)
    if (ch < 0x20 && ch !== 0x09) {
      return {
        collapsible: false,
        erasesLine: false,
        visibleLen,
        trailingSgr: null,
        startsWithSgrReset: false,
      }
    }
    // Count surrogate pairs as 1 visible character
    if (ch >= 0xd800 && ch <= 0xdbff && i + 1 < len) {
      const lo = seg.charCodeAt(i + 1)
      if (lo >= 0xdc00 && lo <= 0xdfff) {
        i += 2
        visibleLen += 1
        sawVisible = true
        continue
      }
    }
    visibleLen += 1
    sawVisible = true
    i += 1
  }

  return {
    collapsible: true,
    erasesLine,
    visibleLen,
    trailingSgr,
    startsWithSgrReset,
  }
}

function collapseCollapsibleRun(run: string[], analyses: SegmentAnalysis[]): string {
  if (run.length <= 1) return run[0] ?? ''

  // Handle trailing empty segments (e.g. `"prompt> \r"` where `\r` is at end of line)
  let trailingCrs = 0
  let endIdx = run.length - 1
  while (endIdx > 0 && run[endIdx] === '') {
    trailingCrs += 1
    endIdx -= 1
  }

  const effectiveCount = endIdx + 1
  if (effectiveCount <= 1) {
    return run[0]! + '\r'.repeat(trailingCrs)
  }

  const finalSeg = run[endIdx]!
  const finalAnalysis = analyses[endIdx]!

  let maxPriorVisible = 0
  let carriedSgr: string | null = null
  for (let j = 0; j < endIdx; j += 1) {
    const a = analyses[j]!
    if (a.visibleLen > maxPriorVisible) maxPriorVisible = a.visibleLen
    if (a.trailingSgr !== null) {
      carriedSgr = a.trailingSgr
    } else if (a.startsWithSgrReset) {
      carriedSgr = null
    }
  }

  // Collapse when:
  // 1) >= 3 non-empty segments (repeated spinner/progress overwrite run), OR
  // 2) final segment erases the line (`\x1b[K` / `\x1b[2K`), OR
  // 3) final segment completely covers all earlier segments by visible width.
  const shouldCollapse =
    effectiveCount >= 3 ||
    finalAnalysis.erasesLine ||
    finalAnalysis.visibleLen >= maxPriorVisible

  if (!shouldCollapse) {
    return run.join('\r')
  }

  const sgrPrefix = carriedSgr && !finalAnalysis.startsWithSgrReset ? carriedSgr : ''
  return sgrPrefix + finalSeg + (trailingCrs > 0 ? '\r' : '')
}

function compactLineCarriageReturns(line: string): string {
  if (line.indexOf('\r') === -1) return line
  const segments = splitLineOnStandaloneCr(line)
  if (segments.length <= 1) return line

  const out: string[] = []
  let run: string[] = []
  let runAnalyses: SegmentAnalysis[] = []

  const flushRun = () => {
    if (run.length === 0) return
    out.push(collapseCollapsibleRun(run, runAnalyses))
    run = []
    runAnalyses = []
  }

  for (const seg of segments) {
    const analysis = analyzeCrSegment(seg)
    if (!analysis.collapsible) {
      flushRun()
      out.push(seg)
    } else {
      run.push(seg)
      runAnalyses.push(analysis)
    }
  }
  flushRun()

  return out.join('\r')
}

/**
 * Collapse redundant carriage-return (`\r`) spinner/progress overwrite runs on
 * each line while leaving `\r\n` line endings, ANSI control sequences, and
 * UTF-8 text intact.
 */
export function compactCarriageReturns(text: string): string {
  if (!text || text.indexOf('\r') === -1) return text

  const parts: string[] = []
  let pos = 0
  const len = text.length

  while (pos < len) {
    const nl = text.indexOf('\n', pos)
    if (nl < 0) {
      parts.push(compactLineCarriageReturns(text.slice(pos)))
      break
    }
    const isCrlf = nl > pos && text.charCodeAt(nl - 1) === 0x0d
    const lineEnd = isCrlf ? nl - 1 : nl
    const line = text.slice(pos, lineEnd)
    parts.push(compactLineCarriageReturns(line))
    parts.push(isCrlf ? '\r\n' : '\n')
    pos = nl + 1
  }

  return parts.join('')
}

/**
 * Compact a raw terminal replay stream by:
 * 1) Truncating obsolete output prior to the last full screen clear
 *    (RIS `\x1bc`, combined `2J`+`3J` clear clusters, or `2J` while remaining
 *    in alternate screen) while preserving active terminal private modes
 *    (DECSET 2031 theme-notify, alt-screen, bracketed paste, focus reporting,
 *    mouse tracking).
 * 2) Collapsing redundant `\r` spinner/progress overwrite runs on each line.
 */
export function compactTerminalReplay(
  raw: string,
  initialModes?: TrackedTerminalModes,
): string {
  const baseModes = initialModes ? cloneModes(initialModes) : createEmptyModes()
  if (!raw) {
    return formatModePrefix(baseModes, '')
  }

  const modes = cloneModes(baseModes)
  let truncateOffset = 0
  let truncateModes = cloneModes(baseModes)

  let altClearOffset = -1
  let altClearModes: TrackedTerminalModes | null = null

  // Track adjacent clear cluster (`2J` + `3J` in any order, with optional H/SGR/cursor hide)
  let clusterSaw2J = false
  let clusterSaw3J = false
  let clusterActive = false
  let clusterFullClearCommitted = false

  let i = 0
  const len = raw.length

  while (i < len) {
    const ch = raw.charCodeAt(i)
    if (ch !== 0x1b) {
      // Any non-ESC byte breaks an in-progress clear cluster
      clusterActive = false
      clusterSaw2J = false
      clusterSaw3J = false
      clusterFullClearCommitted = false
      const nextEsc = raw.indexOf('\x1b', i + 1)
      if (nextEsc < 0) break
      i = nextEsc
      continue
    }

    const tok = readEscToken(raw, i)
    if (tok.kind === 'incomplete') {
      break
    }

    if (tok.kind === 'ris') {
      resetModes(modes)
      truncateOffset = tok.end
      truncateModes = cloneModes(modes)
      altClearOffset = -1
      altClearModes = null
      clusterActive = false
      clusterSaw2J = false
      clusterSaw3J = false
      clusterFullClearCommitted = false
      i = tok.end
      continue
    }

    if (tok.kind === 'csi') {
      const params = tok.params ?? ''
      const fc = tok.finalChar ?? ''

      // DEC private mode toggles
      if ((fc === 'h' || fc === 'l') && params.startsWith('?')) {
        const prevAlt = modes.altScreen
        applyDecPrivateModes(modes, params.slice(1), fc === 'h')
        if (prevAlt !== null && modes.altScreen === null) {
          // Exited alt-screen: discard alt-screen-only truncation marker so normal scrollback stays intact
          altClearOffset = -1
          altClearModes = null
        }
        if (!isClusterNeutralCsi(params, fc)) {
          clusterActive = false
          clusterSaw2J = false
          clusterSaw3J = false
          clusterFullClearCommitted = false
        }
        i = tok.end
        continue
      }

      if (fc === 'J' && (params === '2' || params === '3')) {
        if (!clusterActive) {
          clusterActive = true
          clusterSaw2J = false
          clusterSaw3J = false
          clusterFullClearCommitted = false
        }
        if (params === '2') clusterSaw2J = true
        if (params === '3') clusterSaw3J = true

        if (clusterSaw2J && clusterSaw3J) {
          clusterFullClearCommitted = true
          truncateOffset = tok.end
          truncateModes = cloneModes(modes)
          altClearOffset = -1
          altClearModes = null
        } else if (params === '2' && modes.altScreen !== null) {
          altClearOffset = tok.end
          altClearModes = cloneModes(modes)
        }
        i = tok.end
        continue
      }

      if (isClusterNeutralCsi(params, fc)) {
        if (clusterFullClearCommitted && isHomeCursorCsi(params, fc)) {
          truncateOffset = tok.end
          truncateModes = cloneModes(modes)
        } else if (
          altClearOffset === i &&
          modes.altScreen !== null &&
          isHomeCursorCsi(params, fc)
        ) {
          altClearOffset = tok.end
          altClearModes = cloneModes(modes)
        }
        i = tok.end
        continue
      }
    }

    // Any other escape sequence ends the clear cluster
    clusterActive = false
    clusterSaw2J = false
    clusterSaw3J = false
    clusterFullClearCommitted = false
    i = tok.end
  }

  let effectiveOffset = truncateOffset
  let effectiveModes = truncateModes
  if (modes.altScreen !== null && altClearOffset > effectiveOffset && altClearModes) {
    effectiveOffset = altClearOffset
    effectiveModes = altClearModes
  }

  const keptRaw = effectiveOffset > 0 ? raw.slice(effectiveOffset) : raw
  const compactedBody = compactCarriageReturns(keptRaw)
  const modePrefix = formatModePrefix(effectiveModes, compactedBody)

  return modePrefix ? modePrefix + compactedBody : compactedBody
}

/**
 * Safely slice the tail of a single oversized chunk so the kept suffix fits
 * within `targetUtf8Bytes` and never splits a UTF-16 surrogate pair at the
 * leading boundary.
 */
function sliceUtf8TailSafe(chunk: string, targetUtf8Bytes: number): { dropped: string; kept: string } {
  const budget = Math.max(1, targetUtf8Bytes)
  if (Buffer.byteLength(chunk, 'utf8') <= budget) {
    return { dropped: '', kept: chunk }
  }
  let start = chunk.length
  let usedBytes = 0
  while (start > 0) {
    const prevIdx = start - 1
    const code = chunk.charCodeAt(prevIdx)
    // Check if [prevIdx - 1, prevIdx] is a surrogate pair (4 UTF-8 bytes)
    if (code >= 0xdc00 && code <= 0xdfff && prevIdx > 0) {
      const hi = chunk.charCodeAt(prevIdx - 1)
      if (hi >= 0xd800 && hi <= 0xdbff) {
        if (usedBytes + 4 > budget && start < chunk.length) break
        usedBytes += 4
        start = prevIdx - 1
        continue
      }
    }
    const charBytes = code <= 0x7f ? 1 : code <= 0x7ff ? 2 : 3
    if (usedBytes + charBytes > budget && start < chunk.length) break
    usedBytes += charBytes
    start = prevIdx
  }
  return {
    dropped: chunk.slice(0, start),
    kept: chunk.slice(start),
  }
}

export class TerminalSnapshotBuffer {
  readonly maxBytes: number
  private chunks: string[] = []
  private byteLength = 0
  private readonly evictedScanner = new StreamingModeScanner()

  constructor(options?: TerminalSnapshotBufferOptions) {
    this.maxBytes = Math.max(1, options?.maxBytes ?? DEFAULT_MAX_SNAPSHOT_BYTES)
  }

  get bytes(): number {
    return this.byteLength
  }

  append(chunk: string): void {
    if (!chunk) return
    const bytes = Buffer.byteLength(chunk, 'utf8')
    if (bytes >= this.maxBytes) {
      // Feed all previously retained chunks into evicted mode tracker before replacing
      for (const prev of this.chunks) {
        this.evictedScanner.feed(prev)
      }
      const targetBytes = Math.max(1, Math.floor(this.maxBytes / 2))
      const { dropped, kept } = sliceUtf8TailSafe(chunk, targetBytes)
      if (dropped) this.evictedScanner.feed(dropped)
      this.chunks = [kept]
      this.byteLength = Buffer.byteLength(kept, 'utf8')
      return
    }

    this.chunks.push(chunk)
    this.byteLength += bytes
    while (this.byteLength > this.maxBytes && this.chunks.length > 1) {
      const removed = this.chunks.shift()!
      this.byteLength -= Buffer.byteLength(removed, 'utf8')
      this.evictedScanner.feed(removed)
    }
  }

  getRaw(): string {
    return this.chunks.length <= 1 ? (this.chunks[0] ?? '') : this.chunks.join('')
  }

  getSnapshot(): string {
    const carryover = this.evictedScanner.pendingCarryover
    const raw = carryover ? carryover + this.getRaw() : this.getRaw()
    return compactTerminalReplay(raw, this.evictedScanner.modes)
  }

  clear(): void {
    this.chunks = []
    this.byteLength = 0
    this.evictedScanner.reset()
  }
}
