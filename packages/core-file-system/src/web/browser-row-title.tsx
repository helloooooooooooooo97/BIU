import { lazy, Suspense, useEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { useT } from '@biu/public-i18n/react'
import { FS_NAMESPACE, fsT } from './locales/index.ts'
import {
  ArrowsPointingOutIcon,
  ChevronRightIcon,
  EllipsisHorizontalIcon,
  ViewColumnsIcon,
} from '@heroicons/react/24/outline'
import { createExternalStore } from '@biu/web-client/external-store'
import { AcpCliIcon, resolveAcpCliIconKey } from '@biu/biu-ui/acp-cli-icon'
import { useFloatingPosition } from '@biu/biu-ui/floating-position'
import { RecordIconView } from '@biu/biu-ui/record-icon'
import { TOOLTIP_OVERLAY_Z, overlayPortalRoot, overlayZ } from '@biu/biu-ui/overlay-portal'
import { BiuOfficialAvatar } from '@biu/biu-ui/workspace-avatar'
import type { DbRecord } from '@biu/type-file-system'
import type { CollectionChrome } from '@biu/type-file-system/ui'
import { AGENTS_COLLECTION_PATH, PLUGINS_COLLECTION_PATH } from './database-path.ts'
import { idleTableIconKind } from './nav-glyphs.tsx'
import {
  RecordMark,
  recordPreviewMascot,
} from './record-mark.tsx'
import { cancelRecordPrefetch, prefetchRecordNow, scheduleRecordPrefetch } from './record-prefetch.ts'
import { AccessIcon, accessText, accessTone, ScopeIcon, scopeText, scopeTone } from './share-scope-label.tsx'
import { clearDockTip, setDockTip, useDockTip } from './browser-ui-store.ts'
import {
  normalizeRecordEmoji,
  recordPreviewEmoji,
} from './sidebar-preview.ts'

const RecordEmojiBoard = lazy(() => import('@biu/biu-ui/emoji-board').then((m) => ({ default: m.RecordEmojiBoard })))

const dockTipOwners = new Set<symbol>()
const activeDockTipOwnerStore = createExternalStore<symbol | null>(null)

function claimDockTipOwner(id: symbol) {
  dockTipOwners.add(id)
  if (activeDockTipOwnerStore.getSnapshot() === null) {
    activeDockTipOwnerStore.set(id)
  }
}

function releaseDockTipOwner(id: symbol) {
  dockTipOwners.delete(id)
  if (activeDockTipOwnerStore.getSnapshot() === id) {
    activeDockTipOwnerStore.set(dockTipOwners.values().next().value ?? null)
  }
}

export function DockHoverTip() {
  const [ownerId] = useState(() => Symbol('dock-hover-tip'))

  useEffect(() => {
    claimDockTipOwner(ownerId)
    return () => releaseDockTipOwner(ownerId)
  }, [ownerId])

  const isOwner = activeDockTipOwnerStore.useSnapshot((active) => active === ownerId)

  const tip = useDockTip()
  const tipRef = useRef<HTMLDivElement>(null)
  const pos = useFloatingPosition(isOwner && tip?.anchor.isConnected ? tip.anchor : null, tipRef, {
    placement: 'top',
    offset: 8,
    padding: 8,
  })

  useEffect(() => {
    if (!isOwner) {
      clearDockTip()
      return
    }
    const read = (node: EventTarget | null) => {
      if (!(node instanceof Element)) return null
      const el = node.closest('[data-dock-tip]')
      if (!(el instanceof HTMLElement) || !el.closest('.fsdb-page, .fsdb-col-menu')) return null
      if (el.getAttribute('aria-expanded') === 'true') return null
      const text = el.getAttribute('data-dock-tip')?.trim()
      if (!text) return null
      return { text, anchor: el }
    }
    const apply = (node: EventTarget | null) => {
      setDockTip(read(node))
    }
    const onOver = (event: PointerEvent) => apply(event.target)
    const onOut = (event: PointerEvent) => apply(event.relatedTarget)
    const onFocusIn = (event: FocusEvent) => apply(event.target)
    const onFocusOut = (event: FocusEvent) => apply(event.relatedTarget)
    const clear = () => clearDockTip()
    document.addEventListener('pointerover', onOver)
    document.addEventListener('pointerout', onOut)
    document.addEventListener('focusin', onFocusIn)
    document.addEventListener('focusout', onFocusOut)
    window.addEventListener('scroll', clear, { capture: true, passive: true })
    window.addEventListener('pointerdown', clear, true)
    window.addEventListener('click', clear, true)
    return () => {
      document.removeEventListener('pointerover', onOver)
      document.removeEventListener('pointerout', onOut)
      document.removeEventListener('focusin', onFocusIn)
      document.removeEventListener('focusout', onFocusOut)
      window.removeEventListener('scroll', clear, true)
      window.removeEventListener('pointerdown', clear, true)
      window.removeEventListener('click', clear, true)
    }
  }, [isOwner])

  useEffect(() => {
    if (!isOwner || !tip) return
    const { anchor } = tip
    const sync = () => {
      if (!anchor.isConnected || anchor.getAttribute('aria-expanded') === 'true') {
        clearDockTip()
        return
      }
      const next = anchor.getAttribute('data-dock-tip')?.trim()
      if (!next) clearDockTip()
      else if (next !== tip.text) setDockTip({ text: next, anchor })
    }
    const observer = new MutationObserver(sync)
    observer.observe(anchor, { attributes: true, attributeFilter: ['data-dock-tip', 'aria-expanded'] })
    return () => observer.disconnect()
  }, [isOwner, tip])

  if (!isOwner || !tip) return null
  return createPortal(
    <div
      ref={tipRef}
      className="fsdb-dock-tip"
      role="tooltip"
      style={{
        left: pos.left,
        top: pos.top,
        zIndex: overlayZ(TOOLTIP_OVERLAY_Z, tip.anchor),
      }}
    >
      {tip.text}
    </div>,
    overlayPortalRoot(tip.anchor) ?? document.body,
  )
}

export function TableRecordIcon({
  row,
  label,
  tableIcon,
  Icon,
  onWriteEmoji,
}: {
  row: DbRecord
  label: string
  tableIcon?: string
  Icon?: CollectionChrome['Icon']
  onWriteEmoji: (next: string) => void
}) {
  const t = useT(FS_NAMESPACE)
  const emoji = recordPreviewEmoji(row)
  const [open, setOpen] = useState(false)
  const [anchor, setAnchor] = useState<HTMLElement | null>(null)
  return (
    <span className="fsdb-table-record-icon">
      <button
        type="button"
        className="fsdb-table-emoji-btn"
        title={emoji ? t('browser.changeIcon') : t('browser.setIcon')}
        aria-label={emoji ? t('browser.changeIconOf', { label }) : t('browser.setIconOf', { label })}
        onClick={(event) => {
          event.stopPropagation()
          const btn = event.currentTarget
          setOpen((prev) => {
            if (prev) {
              setAnchor(null)
              return false
            }
            setAnchor(btn)
            return true
          })
        }}
        onPointerDown={(event) => event.stopPropagation()}
      >
        <RecordMark record={row} tableIcon={tableIcon} Icon={Icon} />
      </button>
      {open && anchor ? (
        <Suspense fallback={null}>
          <RecordEmojiBoard
            anchor={anchor}
            value={emoji}
            resourcePath={typeof row.tablePath === 'string' && row.tablePath ? `${row.tablePath}/${row.id}` : undefined}
            onPick={(next) => {
              onWriteEmoji(normalizeRecordEmoji(next))
              setOpen(false)
              setAnchor(null)
            }}
            onClear={() => {
              onWriteEmoji('')
              setOpen(false)
              setAnchor(null)
            }}
            onClose={() => {
              setOpen(false)
              setAnchor(null)
            }}
          />
        </Suspense>
      ) : null}
    </span>
  )
}

export function RecordOpenControls({
  row,
  kidCount = 0,
  toolsLive = true,
  pick,
  onOpenSplit,
  onOpenRow,
  onOpenMore,
}: {
  row: DbRecord
  kidCount?: number
  toolsLive?: boolean
  pick: object
  onOpenSplit: () => void
  onOpenRow: () => void
  onOpenMore?: (anchor: HTMLElement) => void
}) {
  const t = useT(FS_NAMESPACE)
  return (
    <span className="tasks-title-aside">
      {toolsLive ? (
        <button
          type="button"
          className="tasks-icon-btn tasks-title-open"
          data-testid="record-title-split"
          aria-label={t('browser.openInRightSplit')}
          title={t('browser.openInRightSplit')}
          onClick={(event) => {
            event.stopPropagation()
            onOpenSplit()
          }}
        >
          <ViewColumnsIcon aria-hidden className="size-[14px]" />
        </button>
      ) : null}
      <span className="tasks-title-zoom">
        {toolsLive ? (
          <button
            type="button"
            className="tasks-icon-btn tasks-title-open"
            data-testid="record-title-open"
            {...pick}
            data-biu-action="open"
            aria-label={t('browser.openInNewTab')}
            title={t('browser.openInNewTab')}
            onClick={(event) => {
              event.stopPropagation()
              onOpenRow()
            }}
          >
            <ArrowsPointingOutIcon aria-hidden className="size-[14px]" />
          </button>
        ) : null}
      </span>
      {toolsLive && onOpenMore ? (
        <button
          type="button"
          className="tasks-icon-btn tasks-title-open tasks-title-more"
          data-testid="record-title-more"
          aria-label={t('toolbar.moreActions')}
          title={t('toolbar.moreActions')}
          onPointerDown={(event) => event.stopPropagation()}
          onClick={(event) => {
            event.stopPropagation()
            onOpenMore(event.currentTarget)
          }}
        >
          <EllipsisHorizontalIcon aria-hidden className="size-[14px]" />
        </button>
      ) : null}
    </span>
  )
}

export function TitleScopeIcon({ scope, hasExternal = false }: { scope: unknown; hasExternal?: boolean }) {
  const t = useT(FS_NAMESPACE)
  const raw = typeof scope === 'string' ? scope.trim() : ''
  if (!raw) return null
  const text = scopeText(raw)
  const tone = scopeTone(raw)
  const tip = hasExternal ? t('browser.shareScopeExternalTip', { scope: text }) : t('browser.shareScopeTip', { scope: text })
  return (
    <span
      className={`fsdb-title-scope is-${tone}`}
      data-testid="fsdb-title-scope-icon"
      data-scope={tone}
      data-dock-tip={tip}
      aria-label={tip}
    >
      <ScopeIcon scope={text} />
    </span>
  )
}

export function TitleRoleIcon({ role }: { role: unknown }) {
  const t = useT(FS_NAMESPACE)
  const raw = typeof role === 'string' ? role.trim() : ''
  if (!raw) return null
  const text = accessText(raw)
  const tone = accessTone(text)
  const tip = t('browser.myAccessTip', { role: text })
  return (
    <span
      className={`fsdb-title-role is-${tone}`}
      data-testid="fsdb-title-role-icon"
      data-role={tone}
      data-dock-tip={tip}
      aria-label={tip}
    >
      <AccessIcon role={text} />
    </span>
  )
}

function agentRowRuntime(row: DbRecord): { isAcp: boolean; preset?: string; command?: string; label: string } | null {
  const isAgent =
    row.tablePath === AGENTS_COLLECTION_PATH ||
    Boolean(recordPreviewMascot(row)) ||
    row.runtime === 'acp' ||
    row.runtime === 'native'
  if (!isAgent) return null
  const runtime = typeof row.runtime === 'string' ? row.runtime.trim().toLowerCase() : ''
  const acpCommand = typeof row.acpCommand === 'string' ? row.acpCommand.trim() : ''
  const acpPreset = typeof row.acpPreset === 'string' ? row.acpPreset.trim() : ''
  if (runtime === 'acp' && (acpPreset || acpCommand)) {
    const key = resolveAcpCliIconKey(acpPreset, acpCommand)
    const label =
      key === 'gemini'
        ? 'Gemini'
        : key === 'claude-code'
          ? 'Claude Code'
          : key === 'codex'
            ? 'Codex'
            : key === 'cursor'
              ? 'Cursor'
              : key === 'agy'
                ? 'Antigravity'
                : key === 'opencode'
                  ? 'OpenCode'
                  : acpCommand.split(/\s+/)[0]?.split(/[\\/]/).pop() || 'ACP'
    return { isAcp: true, preset: acpPreset || undefined, command: acpCommand || undefined, label }
  }
  return { isAcp: false, label: 'BIU' }
}

export function TitleRuntimeIcon({ row }: { row: DbRecord }) {
  const info = agentRowRuntime(row)
  if (!info) return null
  return (
    <span
      className="fsdb-title-runtime"
      data-testid={info.isAcp ? 'fsdb-title-acp-icon' : 'fsdb-title-native-icon'}
      data-dock-tip={info.label}
      aria-label={info.label}
    >
      {info.isAcp ? (
        <AcpCliIcon preset={info.preset} command={info.command} size={14} />
      ) : (
        <BiuOfficialAvatar size={14} className="shrink-0" />
      )}
    </span>
  )
}

export function TitleMetaIcons({ row }: { row: DbRecord }) {
  const hasScope = typeof row.shareScope === 'string' && row.shareScope.trim().length > 0
  const hasRole = typeof row.shareRole === 'string' && row.shareRole.trim().length > 0
  const hasRuntime = agentRowRuntime(row) !== null
  if (!hasScope && !hasRole && !hasRuntime) return null
  return (
    <span className="fsdb-title-badges">
      <TitleScopeIcon scope={row.shareScope} hasExternal={Boolean((row as { hasExternal?: unknown }).hasExternal)} />
      <TitleRoleIcon role={row.shareRole} />
      <TitleRuntimeIcon row={row} />
    </span>
  )
}

export function isRecordActive(row: DbRecord): boolean {
  return (
    row.running === true ||
    row.running === 'true' ||
    row.enabled === true ||
    row.enabled === 'true'
  )
}

function prefetchPathForRow(row: DbRecord): string {
  const direct = typeof row.path === 'string' ? row.path.trim() : ''
  if (direct && direct.split('/').filter(Boolean).length >= 2) return direct
  const table = typeof row.tablePath === 'string' ? row.tablePath.trim() : ''
  const sourceId = typeof row.sourceId === 'string' ? row.sourceId.trim() : ''
  if (table && sourceId) return `${table}/${sourceId}`
  return ''
}

export function RecordTitle({
  row,
  label,
  Title,
  openDetail = true,
  depth = 0,
  hasKids = false,
  kidCount = 0,
  treeOn,
  collapsed,
  onToggleCollapsed,
  tableIcon,
  Icon,
  pick,
  onOpenSplit,
  onOpenRow,
  onOpenMore,
  onWriteEmoji,
  toolsArmed = false,
}: {
  row: DbRecord
  label: string
  Title?: CollectionChrome['Title']
  openDetail?: boolean
  depth?: number
  hasKids?: boolean
  kidCount?: number
  treeOn: boolean
  collapsed: boolean
  onToggleCollapsed: () => void
  tableIcon?: string
  Icon?: CollectionChrome['Icon']
  pick: object
  onOpenSplit: () => void
  onOpenRow: () => void
  onOpenMore?: (anchor: HTMLElement) => void
  onWriteEmoji: (next: string) => void
  toolsArmed?: boolean
}) {
  const t = useT(FS_NAMESPACE)
  const [toolsLive, setToolsLive] = useState(toolsArmed)
  const prefetchPath = prefetchPathForRow(row)
  const armTools = () => {
    if (!toolsLive) setToolsLive(true)
    if (prefetchPath) scheduleRecordPrefetch(prefetchPath)
  }
  const disarmPrefetch = () => {
    if (prefetchPath) cancelRecordPrefetch(prefetchPath)
  }
  const warmNow = () => {
    if (prefetchPath) prefetchRecordNow(prefetchPath)
  }
  const tree = openDetail && treeOn
  const typeIcon = typeof row.tableIcon === 'string' && row.tableIcon.trim() ? row.tableIcon : tableIcon
  const active = isRecordActive(row)
  if (!toolsLive && !tree) {
    const emoji = recordPreviewEmoji(row)
    const mascotRow = Boolean(recordPreviewMascot(row)) || row.tablePath === AGENTS_COLLECTION_PATH
    return (
      <span className="fsdb-title-host" data-record-active={active ? '' : undefined} onMouseEnter={armTools} onMouseLeave={disarmPrefetch} onPointerDown={warmNow}>
        {!mascotRow && emoji ? (
          <RecordIconView value={emoji} className="fsdb-record-emoji" />
        ) : (typeIcon && typeIcon !== tableIcon) || mascotRow ? (
          <RecordMark record={row} tableIcon={typeIcon} />
        ) : (
          <span className="fsdb-record-mark is-sm" data-icon={idleTableIconKind(tableIcon)} aria-hidden />
        )}
        <span className="fsdb-title-text">{label}</span>
        <TitleMetaIcons row={row} />
      </span>
    )
  }
  return (
    <>
      <span
        className={toolsLive ? 'fsdb-title-host has-row-tools' : 'fsdb-title-host'}
        data-record-active={active ? '' : undefined}
        style={tree ? { paddingLeft: depth * 16 } : undefined}
        onMouseEnter={armTools}
        onMouseLeave={disarmPrefetch}
        onPointerDown={warmNow}
      >
        {tree ? (
          hasKids ? (
            <button
              type="button"
              className="tasks-tree-toggle"
              aria-label={collapsed ? t('browser.expandChildren') : t('browser.collapseChildren')}
              aria-expanded={!collapsed}
              onPointerDown={(event) => event.stopPropagation()}
              onClick={(event) => {
                event.stopPropagation()
                onToggleCollapsed()
              }}
            >
              <ChevronRightIcon aria-hidden className={`size-[14px] sidebar-chevron${collapsed ? '' : ' is-open'}`} />
            </button>
          ) : (
            <span className="tasks-tree-toggle is-empty" aria-hidden>
              <ChevronRightIcon className="size-[14px]" />
            </span>
          )
        ) : null}
        {openDetail && toolsLive ? (
          <TableRecordIcon row={row} label={label} tableIcon={typeIcon} Icon={Icon} onWriteEmoji={onWriteEmoji} />
        ) : (
          <RecordMark record={row} tableIcon={typeIcon} />
        )}
        <span className="fsdb-title-text">{toolsLive && Title ? <Title record={row} label={label} /> : label}</span>
        <TitleMetaIcons row={row} />
      </span>
      {toolsLive ? (
        <span className="tasks-row-tools-slot">
          <RecordOpenControls
            row={row}
            toolsLive={toolsLive}
            pick={pick}
            onOpenSplit={onOpenSplit}
            onOpenRow={onOpenRow}
            onOpenMore={onOpenMore}
          />
        </span>
      ) : null}
    </>
  )
}

export function PluginSurface({
  plugin,
  label,
  children,
}: {
  plugin?: string
  label?: string
  children: ReactNode
}) {
  if (!plugin) return children
  return (
    <div
      className="fsdb-plugin-surface"
      data-biu-plugin={plugin}
      data-biu-kind="plugin"
      data-biu-id={plugin}
      data-biu-label={label || plugin}
    >
      {children}
    </div>
  )
}

export function askNewPresentation(opts: { path: string; title?: string }) {
  const path = opts.path.trim()
  const name = opts.title?.trim() || path
  const draft = `请为「${name}」添加一种新的呈现方式。先听我描述要看板、日历还是别的样子，再写无头插件：databaseUi.registerRowView("${path}", { id, label, plugin: 本插件id, Row }) 只换每一行；或 databaseUi.registerView("${path}", { id, label, plugin: 本插件id, View }) 整页自己画。plugin 必须能被 pick 抓到。不要改 packages/。用 sandbox + pack 安装。装好后会出现在查看模式菜单里。`
  void import('@biu/core-pick/web').then((mod) => {
    mod.getPick()?.attach(
      path
        ? [
            {
              kind: 'collection',
              id: `view:${path}`,
              action: 'view',
              path,
              label: fsT('browser.presentation'),
              title: name,
              route: typeof window === 'undefined' ? '' : window.location.pathname,
            },
          ]
        : [],
      { text: draft },
    )
  })
}

export function askNewPlugin(scope: 'personal' | 'workspace' | 'shared' | 'local' = 'personal') {
  const scopeName = scope === 'workspace' ? '空间' : scope === 'shared' ? '共享' : '私人'
  const draft = `请帮我写一个新插件。先听我描述它要做什么（窗口应用、页面块还是无头登记）。然后 db_action path=/plugins/<id> action=sandbox args={{name, scope:"${scope}"}} 建 .plugin-dev/<id>/（记录可以还不存在，归属${scopeName}），写完代码再 action=pack 打进 .plugin。不要 db_create /plugins，不要直写 .plugin，不要改 packages/ 或 cordis.plugins.json。有窗口写 shell 宽高；无头写 headless:true。`
  void import('@biu/core-pick/web').then((mod) => {
    mod.getPick()?.attach(
      [
        {
          kind: 'collection',
          id: 'plugins',
          action: 'plugin',
          path: PLUGINS_COLLECTION_PATH,
          label: fsT('browser.plugin'),
          title: fsT('browser.plugin'),
          route: typeof window === 'undefined' ? '' : window.location.pathname,
        },
      ],
      { text: draft },
    )
  })
}
