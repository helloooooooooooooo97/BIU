import { WrenchScrewdriverIcon } from '@heroicons/react/16/solid'
import { apiFetch } from '@biu/web-client/api-client'
import { emitAppEvent } from '@biu/web-client/app-events'
import { ActivationScopeCell } from '@biu/biu-ui/activation-scope-cell'
import { actionTone } from '@biu/biu-ui/tag-chip'
import { CellMulti } from '@biu/biu-ui/db-ui'
import { useT } from '@biu/public-i18n/react'
import type { DbRecord } from '@biu/type-file-system'
import type { CollectionChrome, FsActionProps, FsCellProps, FsDetailTabProps } from '@biu/type-file-system/ui'
import { MCP_I18N_NS, tMcp } from './locales/index.ts'

export type McpCatalogItem = {
  name: string
  description?: string
  allowed: boolean
}

export function catalogOf(record: DbRecord): McpCatalogItem[] {
  const raw = record.catalog
  if (!Array.isArray(raw)) return []
  return raw
    .map((item): McpCatalogItem | null => {
      if (!item || typeof item !== 'object') return null
      const row = item as Record<string, unknown>
      const name = String(row.name ?? '').trim()
      if (!name) return null
      return {
        name,
        description: typeof row.description === 'string' ? row.description : '',
        allowed: row.allowed !== false,
      }
    })
    .filter((item): item is McpCatalogItem => Boolean(item))
}

export function namesOf(record: DbRecord): string[] {
  return catalogOf(record).map((item) => item.name)
}

export function asNameList(value: unknown): string[] {
  return (Array.isArray(value) ? value : []).map((item) => String(item).trim()).filter(Boolean)
}

async function patchMcp(id: string, content: Record<string, unknown>) {
  const res = await apiFetch('/api/db/update', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ path: `/mcp/${id}`, content }),
  })
  const body = (await res.json()) as { error?: string }
  if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`)
  emitAppEvent('fsdb:change')
}

function FilterCell({ field, value, record }: FsCellProps) {
  const t = useT(MCP_I18N_NS)
  const names = namesOf(record)
  const selected = asNameList(value)
  const locked = record.builtin === true || record.builtin === 'true'
  if (!names.length && !selected.length) {
    return <span className="fsdb-muted">{locked ? '—' : t('filter.connectHint')}</span>
  }
  if (locked) {
    return <span>{selected.length ? selected.join(', ') : t('filter.unlimited')}</span>
  }
  return (
    <CellMulti
      values={selected}
      options={names.map((item) => ({ value: item, label: item }))}
      allowCreate={false}
      multiple
      onChange={(next) => {
        void patchMcp(String(record.id), { [field]: next })
      }}
    />
  )
}

function toggleToolName(list: string[], name: string, on: boolean) {
  if (on) return list.includes(name) ? list : [...list, name]
  return list.filter((item) => item !== name)
}

function ToolsPane({ record }: FsDetailTabProps) {
  const t = useT(MCP_I18N_NS)
  const tools = catalogOf(record)
  const allow = asNameList(record.allow)
  const deny = asNameList(record.deny)
  const locked = record.builtin === true || record.builtin === 'true'
  if (!tools.length) {
    return (
      <div className="mcp-tools-panel" data-testid="mcp-tools-panel">
        <p className="mcp-tools-empty">{t('tools.empty')}</p>
      </div>
    )
  }

  return (
    <div className="mcp-tools-panel" data-testid="mcp-tools-panel">
      <ul className="mcp-tools" data-testid="mcp-tools">
        {tools.map((tool) => {
          const excluded = deny.includes(tool.name)
          const allowOn = allow.includes(tool.name)
          return (
            <li key={tool.name} className={`mcp-tool${tool.allowed ? '' : ' is-blocked'}`}>
              <div className="mcp-tool-copy">
                <div className="mcp-tool-head">
                  <code className="mcp-tool-name">{tool.name}</code>
                  {tool.allowed ? (
                    <span className="mcp-tool-dot" title={t('tools.available')} aria-label={t('tools.available')} />
                  ) : null}
                </div>
                {tool.description ? <span className="mcp-tool-desc">{tool.description}</span> : null}
              </div>
              {locked ? null : (
                <div className="mcp-tool-actions">
                  <button
                    type="button"
                    className={`mcp-tool-toggle${allowOn ? ' is-on' : ''}`}
                    aria-pressed={allowOn}
                    onClick={() => void patchMcp(String(record.id), { allow: toggleToolName(allow, tool.name, !allowOn) })}
                  >
                    {t('tools.allowOnly')}
                  </button>
                  <button
                    type="button"
                    className={`mcp-tool-toggle is-deny${excluded ? ' is-on' : ''}`}
                    aria-pressed={excluded}
                    onClick={() => void patchMcp(String(record.id), { deny: toggleToolName(deny, tool.name, !excluded) })}
                  >
                    {t('tools.deny')}
                  </button>
                </div>
              )}
            </li>
          )
        })}
      </ul>
    </div>
  )
}

function McpActivationCell({ value, record }: FsCellProps) {
  const id = String(record?.id ?? '')
  return (
    <ActivationScopeCell
      kind="mcp"
      resourceId={id}
      summary={String(value ?? '')}
      builtin={record?.builtin === true || record?.builtin === 'true'}
    />
  )
}

function McpActivationAction({ action, record, busy, renderDefault }: FsActionProps) {
  if (action.id === 'enable' || action.id === 'disable') {
    const isBuiltin = record?.builtin === true || record?.builtin === 'true'
    if (isBuiltin) return null
    return (
      <span className="fsdb-action-split">
        {renderDefault?.()}
        <ActivationScopeCell
          kind="mcp"
          resourceId={String(record?.id ?? '')}
          summary={String(record?.activationScope ?? '')}
          builtin={false}
          disabled={busy}
          variant="shield"
          tone={actionTone(action.id, action.tone)}
          align="start"
        />
      </span>
    )
  }
  return renderDefault?.() ?? null
}

export const mcpChrome: CollectionChrome = {
  Action: McpActivationAction,
  cells: {
    activationScope: McpActivationCell,
    allow: FilterCell,
    deny: FilterCell,
  },
  detailTabs: [
    {
      id: 'tools',
      label: () => tMcp('panes.tools'),
      Icon: WrenchScrewdriverIcon,
      badge: (record) => catalogOf(record).length || undefined,
      kind: 'custom',
      Panel: ToolsPane,
    },
  ],
}
