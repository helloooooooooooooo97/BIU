import { tableColWidthVar } from './table-window.ts'
import { fsT } from './locales/index.ts'

export type NativeTagChipItem = {
  id: string
  label: string
  tone: string
}

export type NativeTitleBadgeSpec = {
  tone: string
  text: string
  tip: string
}

export type NativeTitleSpec = {
  kind: 'title'
  label: string
  emoji?: string
  iconKind: string
  active: boolean
  treeOn: boolean
  depth: number
  hasKids: boolean
  collapsed: boolean
  prefetchPath?: string
  shareScope?: NativeTitleBadgeSpec
  shareRole?: NativeTitleBadgeSpec
  openPickAttrs?: Record<string, string>
  showMore?: boolean
}

export type NativeCellSpec =
  | { kind: 'text'; text: string }
  | { kind: 'bool'; on: boolean; writable: boolean }
  | { kind: 'tags'; items: NativeTagChipItem[] }
  | NativeTitleSpec
  | { kind: 'portal' }

export type NativeTitleAction = 'open' | 'split' | 'more' | 'tree-toggle' | 'emoji'
export type NativeTitleActionHandler = (
  rowId: string,
  action: NativeTitleAction,
  payload?: { emoji?: string; anchor?: HTMLElement },
) => void

const nativeTitleHandlers = new WeakMap<object, NativeTitleActionHandler>()

export function registerNativeTitleHandler(key: object, handler: NativeTitleActionHandler) {
  nativeTitleHandlers.set(key, handler)
}

export function getNativeTitleHandler(key: object | undefined | null): NativeTitleActionHandler | undefined {
  return key ? nativeTitleHandlers.get(key) : undefined
}

export type NativeCellDescribe = {
  spec: NativeCellSpec
  pinLeft?: number
  pinEdge?: boolean
  cellClass?: string
  pickAttrs?: Record<string, string | undefined>
}

export type NativePoolRowInput = {
  key: string
  index: number
  top: number
  recordId: string
  active: boolean
  delayMs: number
  pickAttrs?: Record<string, string>
  cells: Array<{
    colKey: string
    stamp: string
    describe: NativeCellDescribe
  }>
}

export type NativePoolFrame = {
  rows: NativePoolRowInput[]
  pinCount: number
  padLeft: number
  padRight: number
  visibleColKeys: string[]
}

export type PortalCellMount = {
  id: string
  rowKey: string
  colKey: string
  td: HTMLTableCellElement
  host: HTMLSpanElement
}

export type NativeRowPoolStats = {
  rowsCreated: number
  rowsRecycled: number
  cellsCreated: number
  cellsRecycled: number
  nativeCellsPainted: number
  portalCellsMounted: number
}

const SVG_NS = 'http://www.w3.org/2000/svg'
const CHECK_PATH_D =
  'M12.416 3.376a.75.75 0 0 1 .208 1.04l-5 7.5a.75.75 0 0 1-1.154.114l-3-3a.75.75 0 0 1 1.06-1.06l2.353 2.353 4.493-6.74a.75.75 0 0 1 1.04-.207Z'
const CHEVRON_RIGHT_D =
  'M6.22 4.22a.75.75 0 0 1 1.06 0l3.25 3.25a.75.75 0 0 1 0 1.06l-3.25 3.25a.75.75 0 0 1-1.06-1.06L8.94 8 6.22 5.28a.75.75 0 0 1 0-1.06Z'
const VIEW_COLUMNS_D =
  'M9.836 3h-3.67v10h3.67V3ZM11.336 13H13.5a1.5 1.5 0 0 0 1.5-1.5v-7A1.5 1.5 0 0 0 13.5 3h-2.164v10ZM2.5 3h2.166v10H2.5A1.5 1.5 0 0 1 1 11.5v-7A1.5 1.5 0 0 1 2.5 3Z'
const ARROWS_OUT_D =
  'M2.75 9a.75.75 0 0 1 .75.75v1.69l2.22-2.22a.75.75 0 0 1 1.06 1.06L4.56 12.5h1.69a.75.75 0 0 1 0 1.5h-3.5a.75.75 0 0 1-.75-.75v-3.5A.75.75 0 0 1 2.75 9ZM2.75 7a.75.75 0 0 0 .75-.75V4.56l2.22 2.22a.75.75 0 0 0 1.06-1.06L4.56 3.5h1.69a.75.75 0 0 0 0-1.5h-3.5a.75.75 0 0 0-.75.75v3.5c0 .414.336.75.75.75ZM13.25 9a.75.75 0 0 0-.75.75v1.69l-2.22-2.22a.75.75 0 1 0-1.06 1.06l2.22 2.22H9.75a.75.75 0 0 0 0 1.5h3.5a.75.75 0 0 0 .75-.75v-3.5a.75.75 0 0 0-.75-.75ZM13.25 7a.75.75 0 0 1-.75-.75V4.56l-2.22 2.22a.75.75 0 1 1-1.06-1.06l2.22-2.22H9.75a.75.75 0 0 1 0-1.5h3.5a.75.75 0 0 1 .75.75v3.5a.75.75 0 0 1-.75.75Z'
const ELLIPSIS_HORIZONTAL_D =
  'M2 8a1.5 1.5 0 1 1 3 0 1.5 1.5 0 0 1-3 0ZM6.5 8a1.5 1.5 0 1 1 3 0 1.5 1.5 0 0 1-3 0ZM12.5 6.5a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3Z'

const SCOPE_ICON_PATHS: Record<string, readonly string[]> = {
  shared: [
    'M8.5 4.5a2.5 2.5 0 1 1-5 0 2.5 2.5 0 0 1 5 0ZM10.9 12.006c.11.542-.348.994-.9.994H2c-.553 0-1.01-.452-.902-.994a5.002 5.002 0 0 1 9.803 0ZM14.002 12h-1.59a2.556 2.556 0 0 0-.04-.29 6.476 6.476 0 0 0-1.167-2.603 3.002 3.002 0 0 1 3.633 1.911c.18.522-.283.982-.836.982ZM12 8a2 2 0 1 0 0-4 2 2 0 0 0 0 4Z',
  ],
  workspace: [
    'M8 8a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5ZM3.156 11.763c.16-.629.44-1.21.813-1.72a2.5 2.5 0 0 0-2.725 1.377c-.136.287.102.58.418.58h1.449c.01-.077.025-.156.045-.237ZM12.847 11.763c.02.08.036.16.046.237h1.446c.316 0 .554-.293.417-.579a2.5 2.5 0 0 0-2.722-1.378c.374.51.653 1.09.813 1.72ZM14 7.5a1.5 1.5 0 1 1-3 0 1.5 1.5 0 0 1 3 0ZM3.5 9a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3ZM5 13c-.552 0-1.013-.455-.876-.99a4.002 4.002 0 0 1 7.753 0c.136.535-.324.99-.877.99H5Z',
  ],
  personal: [
    'M8 8a3 3 0 1 0 0-6 3 3 0 0 0 0 6ZM12.735 14c.618 0 1.093-.561.872-1.139a6.002 6.002 0 0 0-11.215 0c-.22.578.254 1.139.872 1.139h9.47Z',
  ],
}

const ROLE_ICON_PATHS: Record<string, readonly string[]> = {
  manage: [
    'M8.5 1.709a.75.75 0 0 0-1 0 8.963 8.963 0 0 1-4.84 2.217.75.75 0 0 0-.654.72 10.499 10.499 0 0 0 5.647 9.672.75.75 0 0 0 .694-.001 10.499 10.499 0 0 0 5.647-9.672.75.75 0 0 0-.654-.719A8.963 8.963 0 0 1 8.5 1.71Zm2.34 5.504a.75.75 0 0 0-1.18-.926L7.394 9.17l-1.156-.99a.75.75 0 1 0-.976 1.138l1.75 1.5a.75.75 0 0 0 1.078-.106l2.75-3.5Z',
  ],
  edit: [
    'M13.488 2.513a1.75 1.75 0 0 0-2.475 0L6.75 6.774a2.75 2.75 0 0 0-.596.892l-.848 2.047a.75.75 0 0 0 .98.98l2.047-.848a2.75 2.75 0 0 0 .892-.596l4.261-4.262a1.75 1.75 0 0 0 0-2.474Z',
    'M4.75 3.5c-.69 0-1.25.56-1.25 1.25v6.5c0 .69.56 1.25 1.25 1.25h6.5c.69 0 1.25-.56 1.25-1.25V9A.75.75 0 0 1 14 9v2.25A2.75 2.75 0 0 1 11.25 14h-6.5A2.75 2.75 0 0 1 2 11.25v-6.5A2.75 2.75 0 0 1 4.75 2H7a.75.75 0 0 1 0 1.5H4.75Z',
  ],
  comment: [
    'M1 8.74c0 .983.713 1.825 1.69 1.943.764.092 1.534.164 2.31.216v2.351a.75.75 0 0 0 1.28.53l2.51-2.51c.182-.181.427-.286.684-.294a44.298 44.298 0 0 0 3.837-.293C14.287 10.565 15 9.723 15 8.74V4.26c0-.983-.713-1.825-1.69-1.943a44.447 44.447 0 0 0-10.62 0C1.712 2.435 1 3.277 1 4.26v4.482ZM5.5 6.5a1 1 0 1 1-2 0 1 1 0 0 1 2 0Zm2.5 1a1 1 0 1 0 0-2 1 1 0 0 0 0 2Zm3.5 0a1 1 0 1 0 0-2 1 1 0 0 0 0 2Z',
  ],
  read: [
    'M8 9.5a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3Z',
    'M1.38 8.28a.87.87 0 0 1 0-.566 7.003 7.003 0 0 1 13.238.006.87.87 0 0 1 0 .566A7.003 7.003 0 0 1 1.379 8.28ZM11 8a3 3 0 1 1-6 0 3 3 0 0 1 6 0Z',
  ],
}

function makeIconSvg(paths: readonly string[], className: string): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg')
  svg.setAttribute('aria-hidden', 'true')
  svg.setAttribute('viewBox', '0 0 16 16')
  svg.setAttribute('fill', 'currentColor')
  svg.setAttribute('class', className)
  for (let i = 0; i < paths.length; i += 1) {
    const path = document.createElementNS(SVG_NS, 'path')
    path.setAttribute('fill-rule', 'evenodd')
    path.setAttribute('clip-rule', 'evenodd')
    path.setAttribute('d', paths[i]!)
    svg.appendChild(path)
  }
  return svg
}

function makeCheckSvg(): SVGSVGElement {
  return makeIconSvg([CHECK_PATH_D], 'size-3')
}

type PooledCellSlot = {
  td: HTMLTableCellElement
  colKey: string
  lastStamp: string
  lastMode: NativeCellSpec['kind'] | ''
  lastPickKeys: string[]
  portalHost: HTMLSpanElement | null
  cellWrap: HTMLSpanElement | null
  textSpan: HTMLSpanElement | null
  boolHost: HTMLElement | null
  boolBox: HTMLSpanElement | null
  boolCheck: SVGSVGElement | null
  tagsWrap: HTMLSpanElement | null
  titleHost: HTMLSpanElement | null
  titleTreeEl: HTMLElement | null
  titleTreeSvg: SVGSVGElement | null
  titleIconWrap: HTMLSpanElement | null
  titleIconBtn: HTMLButtonElement | null
  titleIconGlyph: HTMLSpanElement | null
  titleTextSpan: HTMLSpanElement | null
  titleBadges: HTMLSpanElement | null
  titleScopeBadge: HTMLSpanElement | null
  titleScopeTone: string
  titleRoleBadge: HTMLSpanElement | null
  titleRoleTone: string
  titleToolsSlot: HTMLSpanElement | null
  titleOpenBtn: HTMLButtonElement | null
  titleMoreBtn: HTMLButtonElement | null
  titleOpenPickKeys: string[]
}

type PooledRowSlot = {
  tr: HTMLTableRowElement
  activeKey: string
  cellsByKey: Map<string, PooledCellSlot>
  orderSig: string
  padLeftTd: HTMLTableCellElement
  padRightTd: HTMLTableCellElement
  fillTd: HTMLTableCellElement
  lastPickKeys: string[]
}

function applyBoxWidth(td: HTMLTableCellElement, colKey: string) {
  const w = `var(${tableColWidthVar(colKey)})`
  td.style.width = w
  td.style.minWidth = w
  td.style.maxWidth = w
}

function applyPadWidth(td: HTMLTableCellElement, px: number) {
  const v = `${px}px`
  td.style.width = v
  td.style.minWidth = v
  td.style.maxWidth = v
}

function syncDataAttrs(el: HTMLElement, next: Record<string, string | undefined> | undefined, prevKeys: string[]): string[] {
  for (const key of prevKeys) {
    if (!next || next[key] === undefined) el.removeAttribute(key)
  }
  const kept: string[] = []
  if (next) {
    for (const [key, value] of Object.entries(next)) {
      if (value === undefined) continue
      if (el.getAttribute(key) !== value) el.setAttribute(key, value)
      kept.push(key)
    }
  }
  return kept
}

function clearNativeChildren(slot: PooledCellSlot) {
  if (slot.cellWrap) {
    slot.cellWrap.remove()
    slot.cellWrap = null
    slot.textSpan = null
    slot.boolHost = null
    slot.boolBox = null
    slot.boolCheck = null
    slot.tagsWrap = null
  }
  if (slot.titleHost) {
    slot.titleHost.remove()
    slot.titleHost = null
    slot.titleTreeEl = null
    slot.titleTreeSvg = null
    slot.titleIconWrap = null
    slot.titleIconBtn = null
    slot.titleIconGlyph = null
    slot.titleTextSpan = null
    slot.titleBadges = null
    slot.titleScopeBadge = null
    slot.titleScopeTone = ''
    slot.titleRoleBadge = null
    slot.titleRoleTone = ''
  }
  if (slot.titleToolsSlot) {
    slot.titleToolsSlot.remove()
    slot.titleToolsSlot = null
    slot.titleOpenBtn = null
    slot.titleMoreBtn = null
    slot.titleOpenPickKeys = []
  }
}

function ensurePortalHost(slot: PooledCellSlot): HTMLSpanElement {
  if (!slot.portalHost) {
    const host = document.createElement('span')
    host.className = 'fsdb-portal-host'
    host.style.display = 'contents'
    slot.td.appendChild(host)
    slot.portalHost = host
  } else if (slot.portalHost.style.display !== 'contents') {
    slot.portalHost.style.display = 'contents'
  }
  return slot.portalHost
}

function ensureCellWrap(slot: PooledCellSlot): HTMLSpanElement {
  if (!slot.cellWrap) {
    const wrap = document.createElement('span')
    wrap.className = 'fsdb-cell'
    slot.td.appendChild(wrap)
    slot.cellWrap = wrap
  }
  return slot.cellWrap
}

function paintNativeTitleSpec(slot: PooledCellSlot, spec: NativeTitleSpec) {
  let host = slot.titleHost
  if (!host) {
    host = document.createElement('span')
    host.className = 'fsdb-title-host has-row-tools'
    slot.td.appendChild(host)
    slot.titleHost = host

    const iconWrap = document.createElement('span')
    iconWrap.className = 'fsdb-table-record-icon'
    const iconBtn = document.createElement('button')
    iconBtn.type = 'button'
    iconBtn.className = 'fsdb-table-emoji-btn'
    iconBtn.setAttribute('data-native-title-action', 'emoji')
    const iconGlyph = document.createElement('span')
    iconBtn.appendChild(iconGlyph)
    iconWrap.appendChild(iconBtn)
    host.appendChild(iconWrap)
    slot.titleIconWrap = iconWrap
    slot.titleIconBtn = iconBtn
    slot.titleIconGlyph = iconGlyph

    const textSpan = document.createElement('span')
    textSpan.className = 'fsdb-title-text'
    host.appendChild(textSpan)
    slot.titleTextSpan = textSpan
  }

  if (spec.active) {
    if (!host.hasAttribute('data-record-active')) host.setAttribute('data-record-active', '')
  } else if (host.hasAttribute('data-record-active')) {
    host.removeAttribute('data-record-active')
  }

  if (spec.prefetchPath) {
    if (host.dataset.prefetchPath !== spec.prefetchPath) host.dataset.prefetchPath = spec.prefetchPath
  } else if (host.dataset.prefetchPath !== undefined) {
    delete host.dataset.prefetchPath
  }

  const nextPad = spec.treeOn && spec.depth > 0 ? `${spec.depth * 16}px` : ''
  if (host.style.paddingLeft !== nextPad) host.style.paddingLeft = nextPad

  // Tree toggle control (button when hasKids, hidden placeholder when treeOn & leaf, removed when !treeOn)
  if (spec.treeOn) {
    const needBtn = spec.hasKids
    const isBtn = slot.titleTreeEl?.tagName === 'BUTTON'
    if (!slot.titleTreeEl || isBtn !== needBtn) {
      slot.titleTreeEl?.remove()
      const treeEl = document.createElement(needBtn ? 'button' : 'span')
      const svg = makeIconSvg([CHEVRON_RIGHT_D], 'size-[14px]')
      treeEl.appendChild(svg)
      if (needBtn) {
        ;(treeEl as HTMLButtonElement).type = 'button'
        treeEl.className = 'tasks-tree-toggle'
        treeEl.setAttribute('data-native-title-action', 'tree-toggle')
      } else {
        treeEl.className = 'tasks-tree-toggle is-empty'
        treeEl.setAttribute('aria-hidden', 'true')
      }
      host.insertBefore(treeEl, slot.titleIconWrap)
      slot.titleTreeEl = treeEl
      slot.titleTreeSvg = svg
    }
    if (needBtn && slot.titleTreeEl && slot.titleTreeSvg) {
      slot.titleTreeEl.setAttribute('aria-label', spec.collapsed ? fsT('browser.expandChildren') : fsT('browser.collapseChildren'))
      slot.titleTreeEl.setAttribute('aria-expanded', spec.collapsed ? 'false' : 'true')
      slot.titleTreeSvg.setAttribute(
        'class',
        `size-[14px] sidebar-chevron${spec.collapsed ? '' : ' is-open'}`,
      )
    }
  } else if (slot.titleTreeEl) {
    slot.titleTreeEl.remove()
    slot.titleTreeEl = null
    slot.titleTreeSvg = null
  }

  // Icon / Emoji button
  const iconBtn = slot.titleIconBtn!
  const iconGlyph = slot.titleIconGlyph!
  const emoji = spec.emoji ?? ''
  iconBtn.title = emoji ? fsT('browser.changeIcon') : fsT('browser.setIcon')
  iconBtn.setAttribute('aria-label', emoji ? fsT('browser.changeIconOf', { label: spec.label }) : fsT('browser.setIconOf', { label: spec.label }))
  if (emoji) {
    if (iconGlyph.className !== 'biu-record-icon biu-record-icon-emoji fsdb-record-emoji') {
      iconGlyph.className = 'biu-record-icon biu-record-icon-emoji fsdb-record-emoji'
    }
    if (iconGlyph.hasAttribute('data-icon')) iconGlyph.removeAttribute('data-icon')
    iconGlyph.setAttribute('aria-hidden', 'true')
    if (iconGlyph.textContent !== emoji) iconGlyph.textContent = emoji
  } else {
    if (iconGlyph.className !== 'fsdb-record-mark is-sm') {
      iconGlyph.className = 'fsdb-record-mark is-sm'
    }
    if (iconGlyph.getAttribute('data-icon') !== spec.iconKind) {
      iconGlyph.setAttribute('data-icon', spec.iconKind)
    }
    iconGlyph.setAttribute('aria-hidden', 'true')
    if (iconGlyph.textContent) iconGlyph.textContent = ''
  }

  // Title text
  const textSpan = slot.titleTextSpan!
  if (textSpan.textContent !== spec.label) textSpan.textContent = spec.label

  // Share scope & role meta badges
  if (spec.shareScope || spec.shareRole) {
    if (!slot.titleBadges) {
      const badges = document.createElement('span')
      badges.className = 'fsdb-title-badges'
      host.appendChild(badges)
      slot.titleBadges = badges
    }
    const badges = slot.titleBadges
    if (spec.shareScope) {
      if (!slot.titleScopeBadge || slot.titleScopeTone !== spec.shareScope.tone) {
        slot.titleScopeBadge?.remove()
        const badge = document.createElement('span')
        badge.setAttribute('data-testid', 'fsdb-title-scope-icon')
        badge.className = `fsdb-title-scope is-${spec.shareScope.tone}`
        badge.setAttribute('data-scope', spec.shareScope.tone)
        badge.appendChild(
          makeIconSvg(SCOPE_ICON_PATHS[spec.shareScope.tone] ?? SCOPE_ICON_PATHS.personal!, 'size-[14px]'),
        )
        badges.insertBefore(badge, slot.titleRoleBadge)
        slot.titleScopeBadge = badge
        slot.titleScopeTone = spec.shareScope.tone
      }
      slot.titleScopeBadge.setAttribute('data-dock-tip', spec.shareScope.tip)
      slot.titleScopeBadge.setAttribute('aria-label', spec.shareScope.tip)
    } else if (slot.titleScopeBadge) {
      slot.titleScopeBadge.remove()
      slot.titleScopeBadge = null
      slot.titleScopeTone = ''
    }
    if (spec.shareRole) {
      if (!slot.titleRoleBadge || slot.titleRoleTone !== spec.shareRole.tone) {
        slot.titleRoleBadge?.remove()
        const badge = document.createElement('span')
        badge.setAttribute('data-testid', 'fsdb-title-role-icon')
        badge.className = `fsdb-title-role is-${spec.shareRole.tone}`
        badge.setAttribute('data-role', spec.shareRole.tone)
        badge.appendChild(
          makeIconSvg(ROLE_ICON_PATHS[spec.shareRole.tone] ?? ROLE_ICON_PATHS.read!, 'size-[14px]'),
        )
        badges.appendChild(badge)
        slot.titleRoleBadge = badge
        slot.titleRoleTone = spec.shareRole.tone
      }
      slot.titleRoleBadge.setAttribute('data-dock-tip', spec.shareRole.tip)
      slot.titleRoleBadge.setAttribute('aria-label', spec.shareRole.tip)
    } else if (slot.titleRoleBadge) {
      slot.titleRoleBadge.remove()
      slot.titleRoleBadge = null
      slot.titleRoleTone = ''
    }
  } else if (slot.titleBadges) {
    slot.titleBadges.remove()
    slot.titleBadges = null
    slot.titleScopeBadge = null
    slot.titleScopeTone = ''
    slot.titleRoleBadge = null
    slot.titleRoleTone = ''
  }

  // Row hover open controls (.tasks-row-tools-slot)
  if (!slot.titleToolsSlot) {
    const toolsSlot = document.createElement('span')
    toolsSlot.className = 'tasks-row-tools-slot'
    const aside = document.createElement('span')
    aside.className = 'tasks-title-aside'

    const splitBtn = document.createElement('button')
    splitBtn.type = 'button'
    splitBtn.className = 'tasks-icon-btn tasks-title-open'
    splitBtn.setAttribute('data-testid', 'record-title-split')
    splitBtn.setAttribute('data-native-title-action', 'split')
    splitBtn.setAttribute('aria-label', fsT('browser.openInRightSplit'))
    splitBtn.setAttribute('title', fsT('browser.openInRightSplit'))
    splitBtn.appendChild(makeIconSvg([VIEW_COLUMNS_D], 'size-[14px]'))
    aside.appendChild(splitBtn)

    const zoom = document.createElement('span')
    zoom.className = 'tasks-title-zoom'
    const openBtn = document.createElement('button')
    openBtn.type = 'button'
    openBtn.className = 'tasks-icon-btn tasks-title-open'
    openBtn.setAttribute('data-testid', 'record-title-open')
    openBtn.setAttribute('data-native-title-action', 'open')
    openBtn.setAttribute('data-biu-action', 'open')
    openBtn.setAttribute('aria-label', fsT('browser.openInNewTab'))
    openBtn.setAttribute('title', fsT('browser.openInNewTab'))
    openBtn.appendChild(makeIconSvg([ARROWS_OUT_D], 'size-[14px]'))
    zoom.appendChild(openBtn)
    aside.appendChild(zoom)

    const moreBtn = document.createElement('button')
    moreBtn.type = 'button'
    moreBtn.className = 'tasks-icon-btn tasks-title-open tasks-title-more'
    moreBtn.setAttribute('data-testid', 'record-title-more')
    moreBtn.setAttribute('data-native-title-action', 'more')
    moreBtn.setAttribute('aria-label', fsT('toolbar.moreActions'))
    moreBtn.setAttribute('title', fsT('toolbar.moreActions'))
    moreBtn.appendChild(makeIconSvg([ELLIPSIS_HORIZONTAL_D], 'size-[14px]'))
    aside.appendChild(moreBtn)

    toolsSlot.appendChild(aside)
    slot.td.appendChild(toolsSlot)
    slot.titleToolsSlot = toolsSlot
    slot.titleOpenBtn = openBtn
    slot.titleMoreBtn = moreBtn
  }

  if (slot.titleMoreBtn) {
    slot.titleMoreBtn.style.display = spec.showMore ? '' : 'none'
  }
  if (slot.titleOpenBtn) {
    slot.titleOpenPickKeys = syncDataAttrs(slot.titleOpenBtn, spec.openPickAttrs, slot.titleOpenPickKeys)
  }
  slot.lastMode = 'title'
}

function paintNativeSpec(slot: PooledCellSlot, spec: Exclude<NativeCellSpec, { kind: 'portal' }>) {
  if (slot.lastMode === 'portal') {
    // 绝不清空 portalHost 内部子节点，避免 React 卸载旧 Portal 时触发 removeChild NotFoundError。
    if (slot.portalHost) slot.portalHost.style.display = 'none'
  } else if (slot.lastMode && slot.lastMode !== spec.kind) {
    clearNativeChildren(slot)
  }

  if (spec.kind === 'title') {
    paintNativeTitleSpec(slot, spec)
    return
  }

  const wrap = ensureCellWrap(slot)

  if (spec.kind === 'text') {
    if (!spec.text) {
      if (slot.textSpan) {
        slot.textSpan.remove()
        slot.textSpan = null
      }
      slot.lastMode = 'text'
      return
    }
    if (!slot.textSpan) {
      const span = document.createElement('span')
      wrap.appendChild(span)
      slot.textSpan = span
    }
    if (slot.textSpan.textContent !== spec.text) {
      slot.textSpan.textContent = spec.text
    }
    slot.lastMode = 'text'
    return
  }

  if (spec.kind === 'bool') {
    const needBtn = spec.writable
    const isBtn = slot.boolHost?.tagName === 'BUTTON'
    if (!slot.boolHost || isBtn !== needBtn) {
      wrap.textContent = ''
      const host = document.createElement(needBtn ? 'button' : 'span')
      if (needBtn) {
        ;(host as HTMLButtonElement).type = 'button'
        host.className = 'fsdb-boolbtn'
        host.setAttribute('data-native-bool', '1')
      } else {
        host.className = 'fsdb-bool'
      }
      const box = document.createElement('span')
      host.appendChild(box)
      wrap.appendChild(host)
      slot.boolHost = host
      slot.boolBox = box
      slot.boolCheck = null
    }
    const host = slot.boolHost
    const box = slot.boolBox!
    if (needBtn) {
      host.setAttribute('aria-pressed', spec.on ? 'true' : 'false')
    } else {
      host.setAttribute('title', spec.on ? fsT('browser.yes') : fsT('browser.no'))
    }
    box.className = `fsdb-boolbox${spec.on ? ' is-on' : ''}${spec.writable ? '' : ' is-locked'}`
    if (spec.on) {
      if (!slot.boolCheck) {
        slot.boolCheck = makeCheckSvg()
        box.appendChild(slot.boolCheck)
      }
    } else if (slot.boolCheck) {
      slot.boolCheck.remove()
      slot.boolCheck = null
    }
    slot.lastMode = 'bool'
    return
  }

  // kind === 'tags'
  if (!spec.items.length) {
    if (slot.tagsWrap) {
      slot.tagsWrap.remove()
      slot.tagsWrap = null
    }
    slot.lastMode = 'tags'
    return
  }
  if (!slot.tagsWrap) {
    const tags = document.createElement('span')
    tags.className = 'biu-tags'
    wrap.appendChild(tags)
    slot.tagsWrap = tags
  }
  const tags = slot.tagsWrap
  // Reuse existing chip spans in place when possible
  while (tags.children.length > spec.items.length) {
    tags.lastElementChild?.remove()
  }
  for (let i = 0; i < spec.items.length; i += 1) {
    const item = spec.items[i]!
    let chip = tags.children[i] as HTMLSpanElement | undefined
    let labelEl: HTMLSpanElement | null = null
    if (!chip) {
      chip = document.createElement('span')
      chip.className = 'biu-tag'
      labelEl = document.createElement('span')
      labelEl.className = 'biu-tag-label'
      chip.appendChild(labelEl)
      tags.appendChild(chip)
    } else {
      labelEl = chip.firstElementChild as HTMLSpanElement | null
      if (!labelEl) {
        labelEl = document.createElement('span')
        labelEl.className = 'biu-tag-label'
        chip.appendChild(labelEl)
      }
    }
    chip.setAttribute('data-tag-id', item.id)
    chip.setAttribute('title', item.label)
    chip.style.setProperty('--biu-tag', item.tone)
    if (labelEl.textContent !== item.label) labelEl.textContent = item.label
  }
  slot.lastMode = 'tags'
}

/**
 * AG Grid 风格命令式原生行池引擎：
 * - 固定复用 <tr> 与 <td> DOM 槽位，稳态滚动期间 0 次 createElement / removeChild；
 * - 标准列（text / number / datetime / boolean / select / multi-select）原地改 DOM 零 React 开销；
 * - 复杂/自定义列（title / actions / sandbox 等）返回宿主 <td> 列表，由 React createPortal 精准挂载。
 */
export class NativeRowPool {
  private tbody: HTMLTableSectionElement
  private activeByKey = new Map<string, PooledRowSlot>()
  private freeSlots: PooledRowSlot[] = []
  readonly stats: NativeRowPoolStats = {
    rowsCreated: 0,
    rowsRecycled: 0,
    cellsCreated: 0,
    cellsRecycled: 0,
    nativeCellsPainted: 0,
    portalCellsMounted: 0,
  }

  constructor(tbody: HTMLTableSectionElement) {
    this.tbody = tbody
  }

  resetStats() {
    this.stats.rowsCreated = 0
    this.stats.rowsRecycled = 0
    this.stats.cellsCreated = 0
    this.stats.cellsRecycled = 0
    this.stats.nativeCellsPainted = 0
    this.stats.portalCellsMounted = 0
  }

  private createRowSlot(): PooledRowSlot {
    const tr = document.createElement('tr')
    const padLeftTd = document.createElement('td')
    padLeftTd.className = 'fsdb-col-pad'
    padLeftTd.setAttribute('aria-hidden', 'true')
    const padRightTd = document.createElement('td')
    padRightTd.className = 'fsdb-col-pad'
    padRightTd.setAttribute('aria-hidden', 'true')
    const fillTd = document.createElement('td')
    fillTd.className = 'fsdb-col-fill'
    fillTd.setAttribute('aria-hidden', 'true')
    this.tbody.appendChild(tr)
    this.stats.rowsCreated += 1
    return {
      tr,
      activeKey: '',
      cellsByKey: new Map(),
      orderSig: '',
      padLeftTd,
      padRightTd,
      fillTd,
      lastPickKeys: [],
    }
  }

  private getOrCreateCell(slot: PooledRowSlot, colKey: string): PooledCellSlot {
    let cell = slot.cellsByKey.get(colKey)
    if (cell) {
      this.stats.cellsRecycled += 1
      return cell
    }
    const td = document.createElement('td')
    td.dataset.colKey = colKey
    applyBoxWidth(td, colKey)
    cell = {
      td,
      colKey,
      lastStamp: '',
      lastMode: '',
      lastPickKeys: [],
      portalHost: null,
      cellWrap: null,
      textSpan: null,
      boolHost: null,
      boolBox: null,
      boolCheck: null,
      tagsWrap: null,
      titleHost: null,
      titleTreeEl: null,
      titleTreeSvg: null,
      titleIconWrap: null,
      titleIconBtn: null,
      titleIconGlyph: null,
      titleTextSpan: null,
      titleBadges: null,
      titleScopeBadge: null,
      titleScopeTone: '',
      titleRoleBadge: null,
      titleRoleTone: '',
      titleToolsSlot: null,
      titleOpenBtn: null,
      titleMoreBtn: null,
      titleOpenPickKeys: [],
    }
    slot.cellsByKey.set(colKey, cell)
    this.stats.cellsCreated += 1
    return cell
  }

  private syncRowColumns(slot: PooledRowSlot, frame: NativePoolFrame) {
    const sig = `${frame.pinCount}\0${frame.visibleColKeys.join('\0')}`
    applyPadWidth(slot.padLeftTd, Math.max(0, frame.padLeft))
    slot.padLeftTd.style.display = frame.padLeft > 0 ? '' : 'none'
    applyPadWidth(slot.padRightTd, Math.max(0, frame.padRight))
    slot.padRightTd.style.display = frame.padRight > 0 ? '' : 'none'
    if (slot.orderSig === sig) return
    slot.orderSig = sig

    const desired: HTMLTableCellElement[] = []
    const pinEnd = Math.min(frame.pinCount, frame.visibleColKeys.length)
    for (let i = 0; i < pinEnd; i += 1) {
      desired.push(this.getOrCreateCell(slot, frame.visibleColKeys[i]!).td)
    }
    desired.push(slot.padLeftTd)
    for (let i = pinEnd; i < frame.visibleColKeys.length; i += 1) {
      desired.push(this.getOrCreateCell(slot, frame.visibleColKeys[i]!).td)
    }
    desired.push(slot.padRightTd)
    desired.push(slot.fillTd)

    const tr = slot.tr
    // Pass 1: detach only stale <td>s leaving the horizontal window so still-visible <td>s are NEVER moved.
    const desiredSet = new Set<Element>(desired)
    let child = tr.firstElementChild
    while (child) {
      const next = child.nextElementSibling
      if (!desiredSet.has(child)) child.remove()
      child = next
    }

    // Pass 2: insert only newly entering (or reordered) <td>s; all still-visible <td>s hit cursor === target.
    let cursor = tr.firstElementChild
    for (let i = 0; i < desired.length; i += 1) {
      const target = desired[i]!
      if (cursor === target) {
        cursor = cursor.nextElementSibling
      } else {
        tr.insertBefore(target, cursor)
      }
    }
  }

  sync(frame: NativePoolFrame): PortalCellMount[] {
    const nextKeys = new Set<string>()
    for (const row of frame.rows) nextKeys.add(row.key)

    // 1. Park rows that left the viewport back into freeSlots (never destroy <tr>)
    for (const [key, slot] of this.activeByKey) {
      if (nextKeys.has(key)) continue
      this.activeByKey.delete(key)
      slot.activeKey = ''
      slot.tr.style.display = 'none'
      slot.tr.removeAttribute('data-record-id')
      slot.tr.removeAttribute('data-row-key')
      slot.tr.removeAttribute('data-index')
      slot.tr.removeAttribute('data-row-top')
      this.freeSlots.push(slot)
    }

    const portals: PortalCellMount[] = []

    // 2. Mount or update active rows
    for (const row of frame.rows) {
      let slot = this.activeByKey.get(row.key)
      let newlyActivated = false
      if (!slot) {
        newlyActivated = true
        if (this.freeSlots.length > 0) {
          slot = this.freeSlots.pop()!
          this.stats.rowsRecycled += 1
        } else {
          slot = this.createRowSlot()
        }
        slot.activeKey = row.key
        this.activeByKey.set(row.key, slot)
        slot.tr.style.display = ''
      }

      const tr = slot.tr
      if (tr.dataset.recordId !== row.recordId) tr.dataset.recordId = row.recordId
      if (tr.dataset.rowKey !== row.key) tr.dataset.rowKey = row.key
      const idxStr = String(row.index)
      if (tr.dataset.index !== idxStr) tr.dataset.index = idxStr
      const topStr = String(row.top)
      if (tr.dataset.rowTop !== topStr) tr.dataset.rowTop = topStr
      const transform = `translate3d(0, ${row.top}px, 0)`
      if (tr.style.transform !== transform) tr.style.transform = transform
      const isEnter = newlyActivated && row.delayMs > 0
      const nextCls = [row.active ? 'is-active' : '', isEnter ? 'is-row-enter' : ''].filter(Boolean).join(' ')
      if (tr.className !== nextCls) tr.className = nextCls
      if (isEnter) {
        tr.style.setProperty('--fsdb-row-delay', `${row.delayMs}ms`)
      } else if (newlyActivated) {
        tr.style.removeProperty('--fsdb-row-delay')
      }
      slot.lastPickKeys = syncDataAttrs(tr, row.pickAttrs, slot.lastPickKeys)

      this.syncRowColumns(slot, frame)

      for (const cellInput of row.cells) {
        const cellSlot = this.getOrCreateCell(slot, cellInput.colKey)
        const { describe, stamp } = cellInput
        const td = cellSlot.td
        const pinCls = describe.pinLeft != null ? (describe.pinEdge ? 'is-pin-col is-pin-edge' : 'is-pin-col') : ''
        const tdCls = [pinCls, describe.cellClass ?? ''].filter(Boolean).join(' ')
        if (td.className !== tdCls) td.className = tdCls
        if (describe.pinLeft != null) {
          const pinPx = `${describe.pinLeft}px`
          if (td.style.getPropertyValue('--fsdb-pin-left') !== pinPx) {
            td.style.setProperty('--fsdb-pin-left', pinPx)
          }
        } else if (td.style.getPropertyValue('--fsdb-pin-left')) {
          td.style.removeProperty('--fsdb-pin-left')
        }
        cellSlot.lastPickKeys = syncDataAttrs(td, describe.pickAttrs, cellSlot.lastPickKeys)

        if (describe.spec.kind === 'portal') {
          if (cellSlot.lastMode !== 'portal') {
            clearNativeChildren(cellSlot)
            cellSlot.lastMode = 'portal'
          }
          const host = ensurePortalHost(cellSlot)
          cellSlot.lastStamp = stamp
          this.stats.portalCellsMounted += 1
          portals.push({
            id: `${row.key}\0${cellInput.colKey}`,
            rowKey: row.key,
            colKey: cellInput.colKey,
            td,
            host,
          })
        } else {
          if (cellSlot.lastStamp !== stamp || cellSlot.lastMode !== describe.spec.kind) {
            paintNativeSpec(cellSlot, describe.spec)
            cellSlot.lastStamp = stamp
            this.stats.nativeCellsPainted += 1
          }
        }
      }
    }

    return portals
  }

  destroy() {
    for (const slot of this.activeByKey.values()) slot.tr.remove()
    for (const slot of this.freeSlots) slot.tr.remove()
    this.activeByKey.clear()
    this.freeSlots = []
  }
}
