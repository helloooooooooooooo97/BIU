import { apiFetch } from '@biu/web-client/api-client'
import { emitAppEvent, onAppEvent } from '@biu/web-client/app-events'
import { useT } from '@biu/public-i18n/react'
import { HeadlessPopover } from '@biu/biu-ui/headless-popover'
import { ensureStyleTag } from '@biu/biu-ui/style-tag'
import './locales/index.ts'
import {
  AcademicCapIcon,
  ArrowTopRightOnSquareIcon,
  LinkIcon,
  Squares2X2Icon,
} from '@heroicons/react/16/solid'
import { useCallback, useEffect, useState } from 'react'
import { useSessionViewValue, type BoundSessionViewHook } from '@biu/web-session-view'

interface AgentMcpCapability {
  id: string
  name: string
  status: string
  builtin: boolean
  toolCount: number
  totalToolCount: number
  error: string
  active: boolean
  autoInject: boolean
  reason: string
  sourceLabel: string
}

interface AgentSkillCapability {
  id: string
  name: string
  description: string
  source: string
  active: boolean
  autoInject: boolean
  reason: string
  sourceLabel: string
}

interface AgentCapabilitiesPayload {
  agentId: string
  isOwner: boolean
  canEdit: boolean
  canManageWorkspace: boolean
  mcps: AgentMcpCapability[]
  skills: AgentSkillCapability[]
}

const STYLE_ID = 'biu-agent-cap-popover-style'

const STYLE_CSS = `
.agent-cap-pop{width:320px;max-width:calc(100vw - 24px);padding:10px 10px 8px;border:var(--biu-stroke-width) solid var(--biu-color-border-popover,var(--biu-color-border));border-radius:var(--biu-radius-popover,12px);background:var(--biu-color-bg-popover,var(--biu-color-surface));box-shadow:var(--biu-shadow-popover);color:var(--biu-color-text);display:flex;flex-direction:column;gap:8px;font-size:13px}
.agent-cap-inline{width:100%;color:var(--biu-color-text);display:flex;flex-direction:column;gap:8px;font-size:13px}
.agent-cap-top{display:flex;align-items:center;justify-content:space-between;gap:8px;padding-bottom:8px;border-bottom:var(--biu-stroke-width) solid var(--biu-color-border)}
.agent-cap-tabs{display:inline-flex;align-items:center;gap:2px}
.agent-cap-tab{display:inline-flex;align-items:center;gap:5px;height:28px;padding:0 9px;border:0;border-radius:7px;background:transparent;color:var(--biu-color-text-muted);font:inherit;font-size:13px;font-weight:var(--biu-font-weight-medium,500);cursor:pointer;transition:background 120ms ease,color 120ms ease}
.agent-cap-tab:hover{background:color-mix(in srgb,var(--biu-color-bg-hover) 65%,transparent);color:var(--biu-color-text)}
.agent-cap-tab.is-active{background:var(--biu-color-bg-hover);color:var(--biu-color-text);font-weight:var(--biu-font-weight-semibold,600)}
.agent-cap-tab svg{width:13px;height:13px;flex:none;color:var(--biu-color-icon)}
.agent-cap-tab.is-active svg{color:var(--biu-color-icon-active,var(--biu-color-text))}
.agent-cap-count{font-size:11.5px;font-weight:400;color:var(--biu-color-text-subtle);font-variant-numeric:tabular-nums}
.agent-cap-jump{display:inline-flex;align-items:center;gap:3px;height:24px;padding:0 6px;border:0;border-radius:6px;background:transparent;color:var(--biu-color-text-subtle);font:inherit;font-size:12px;cursor:pointer;transition:background 120ms ease,color 120ms ease}
.agent-cap-jump:hover{background:var(--biu-color-bg-hover);color:var(--biu-color-text)}
.agent-cap-jump svg{width:12px;height:12px;flex:none}
.agent-cap-list{display:flex;flex-direction:column;gap:1px;max-height:min(60vh,380px);overflow-y:auto;overflow-x:hidden}
.agent-cap-row{display:flex;align-items:center;justify-content:space-between;gap:10px;min-height:34px;padding:5px 8px;border-radius:7px;background:transparent;transition:background 120ms ease}
.agent-cap-row:hover{background:var(--biu-color-bg-hover)}
.agent-cap-main{min-width:0;flex:1;display:flex;flex-direction:column;gap:2px}
.agent-cap-name-line{display:flex;align-items:center;gap:6px;min-width:0}
.agent-cap-ico{width:14px;height:14px;flex:none;color:var(--biu-color-icon)}
.agent-cap-ico.is-ready{color:var(--biu-color-ok)}
.agent-cap-ico.is-error{color:var(--biu-color-danger)}
.agent-cap-name{font-size:13px;font-weight:var(--biu-font-weight-medium,500);color:var(--biu-color-text);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.agent-cap-row.is-dim .agent-cap-name{color:var(--biu-color-text-muted);font-weight:400}
.agent-cap-meta{flex:none;font-size:11.5px;color:var(--biu-color-text-subtle);white-space:nowrap}
.agent-cap-sub{font-size:11.5px;line-height:1.35;color:var(--biu-color-text-subtle);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;padding-left:20px}
.agent-cap-sub.is-error{color:color-mix(in srgb,var(--biu-color-danger) 82%,var(--biu-color-text-subtle))}
.agent-cap-builtin{flex:none;padding:1px 6px;border-radius:999px;background:color-mix(in srgb,var(--biu-color-text) 7%,transparent);color:var(--biu-color-text-subtle);font-size:11px;font-weight:500;line-height:1.4}
.agent-cap-switch{position:relative;width:30px;height:18px;flex:none;padding:0;border:0;border-radius:999px;background:color-mix(in srgb,var(--biu-color-text-muted) 34%,transparent);cursor:pointer;transition:background .16s ease,opacity .12s ease}
.agent-cap-switch.is-on{background:var(--biu-color-emphasis)}
.agent-cap-switch:disabled{opacity:.45;cursor:default}
.agent-cap-switch::after{content:'';position:absolute;top:2px;left:2px;width:14px;height:14px;border-radius:999px;background:var(--biu-color-on-emphasis,#fff);box-shadow:0 1px 2px rgba(0,0,0,.25);transition:transform .16s ease}
.agent-cap-switch.is-on::after{transform:translateX(12px)}
.agent-cap-empty{margin:0;padding:12px 8px;font-size:12.5px;color:var(--biu-color-text-subtle);text-align:center}
.agent-cap-error{margin:0;padding:0 8px;font-size:11.5px;color:var(--biu-color-danger)}
`

function ensureStyle() {
  ensureStyleTag(STYLE_ID, STYLE_CSS)
}

async function fetchAgentCapabilities(
  sessionId: string,
): Promise<{ ok: true; data: AgentCapabilitiesPayload } | { ok: false; error: string }> {
  try {
    const res = await apiFetch(`/api/activations/agent/${encodeURIComponent(sessionId)}`)
    const body = (await res.json().catch(() => ({}))) as AgentCapabilitiesPayload & { error?: string }
    if (!res.ok) return { ok: false, error: body.error || `HTTP ${res.status}` }
    return { ok: true, data: body }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}

async function postAgentCapabilityToggle(payload: {
  resourceKind: 'mcp' | 'skill'
  resourceId: string
  agentId: string
  enabled: boolean
}): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    const res = await apiFetch('/api/activations/set', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        resourceKind: payload.resourceKind,
        resourceId: payload.resourceId,
        scopeKind: 'agent',
        agentId: payload.agentId,
        enabled: payload.enabled,
      }),
    })
    const body = (await res.json().catch(() => ({}))) as { error?: string }
    if (!res.ok) return { ok: false, error: body.error || `HTTP ${res.status}` }
    return { ok: true }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}

export function AgentCapabilitiesPanel({
  sessionId,
  active = true,
  variant = 'inline',
  onNavigateAway,
}: {
  sessionId: string | null
  active?: boolean
  variant?: 'inline' | 'popover'
  onNavigateAway?: () => void
}) {
  ensureStyle()
  const t = useT('shell')
  const [tab, setTab] = useState<'mcp' | 'skill'>('mcp')
  const [loading, setLoading] = useState(false)
  const [busyKey, setBusyKey] = useState('')
  const [error, setError] = useState('')
  const [data, setData] = useState<AgentCapabilitiesPayload | null>(null)

  const load = useCallback(async () => {
    if (!sessionId) return
    setLoading(true)
    setError('')
    const result = await fetchAgentCapabilities(sessionId)
    if (result.ok) setData(result.data)
    else setError(result.error)
    setLoading(false)
  }, [sessionId])

  useEffect(() => {
    if (active && sessionId) void load()
  }, [active, sessionId, load])

  useEffect(() => {
    if (!active) return
    return onAppEvent('fsdb:change', () => void load())
  }, [active, load])

  if (!sessionId) return null

  const toggleCapability = async (
    resourceKind: 'mcp' | 'skill',
    resourceId: string,
    enabled: boolean,
  ) => {
    const key = `${resourceKind}:${resourceId}`
    setBusyKey(key)
    setError('')
    const result = await postAgentCapabilityToggle({
      resourceKind,
      resourceId,
      agentId: sessionId,
      enabled,
    })
    if (result.ok) {
      await load()
      emitAppEvent('fsdb:change')
    } else {
      setError(result.error)
    }
    setBusyKey('')
  }

  const activeMcpCount = (data?.mcps ?? []).filter((m) => m.active).length
  const totalMcpCount = (data?.mcps ?? []).length
  const activeSkillCount = (data?.skills ?? []).filter((s) => s.active).length
  const totalSkillCount = (data?.skills ?? []).length

  return (
    <div
      className={variant === 'popover' ? 'agent-cap-pop' : 'agent-cap-inline'}
      data-testid={variant === 'popover' ? 'agent-capabilities-popover' : 'agent-capabilities-section'}
    >
      <div className="agent-cap-top">
        <div className="agent-cap-tabs" role="tablist" aria-label={t('agentCap.tabsAria')}>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'mcp'}
            className={`agent-cap-tab${tab === 'mcp' ? ' is-active' : ''}`}
            data-testid="agent-cap-tab-mcp"
            onClick={() => setTab('mcp')}
          >
            <LinkIcon aria-hidden />
            <span>MCP</span>
            {data ? (
              <span className="agent-cap-count">
                {activeMcpCount}/{totalMcpCount}
              </span>
            ) : null}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'skill'}
            className={`agent-cap-tab${tab === 'skill' ? ' is-active' : ''}`}
            data-testid="agent-cap-tab-skill"
            onClick={() => setTab('skill')}
          >
            <AcademicCapIcon aria-hidden />
            <span>{t('agentCap.skills')}</span>
            {data ? (
              <span className="agent-cap-count">
                {activeSkillCount}/{totalSkillCount}
              </span>
            ) : null}
          </button>
        </div>
        <button
          type="button"
          className="agent-cap-jump"
          title={tab === 'mcp' ? t('agentCap.manageMcp') : t('agentCap.manageSkills')}
          onClick={() => {
            onNavigateAway?.()
            emitAppEvent('biu:inspector-reveal', { collection: tab === 'mcp' ? '/mcp' : '/skills', unique: true })
          }}
        >
          <span>{t('agentCap.manage')}</span>
          <ArrowTopRightOnSquareIcon aria-hidden />
        </button>
      </div>

      {loading && !data ? <p className="agent-cap-empty">{t('agentCap.loading')}</p> : null}
      {error ? <p className="agent-cap-error">{error}</p> : null}

      {data && tab === 'mcp' ? (
        data.mcps.length === 0 ? (
          <p className="agent-cap-empty">{t('agentCap.emptyMcp')}</p>
        ) : (
          <div className="agent-cap-list">
            {data.mcps.map((item) => {
              const busy = busyKey === `mcp:${item.id}`
              return (
                <div
                  key={item.id}
                  className={`agent-cap-row${item.active ? '' : ' is-dim'}`}
                  data-testid={`agent-cap-mcp-${item.id}`}
                >
                  <div className="agent-cap-main">
                    <div className="agent-cap-name-line">
                      <LinkIcon
                        aria-hidden
                        className={`agent-cap-ico${item.status === 'ready' ? ' is-ready' : item.status === 'error' ? ' is-error' : ''}`}
                      />
                      <span className="agent-cap-name">{item.name}</span>
                      <span className="agent-cap-meta">{t('agentCap.toolsCount', { count: item.toolCount })}</span>
                    </div>
                    {item.error ? (
                      <span className="agent-cap-sub is-error" title={item.error}>
                        {item.error}
                      </span>
                    ) : null}
                  </div>
                  {item.builtin ? (
                    <span className="agent-cap-builtin">{t('agentCap.builtin')}</span>
                  ) : (
                    <button
                      type="button"
                      role="switch"
                      aria-checked={item.active}
                      aria-label={t('agentCap.toggleAria', { name: item.name })}
                      className={`agent-cap-switch${item.active ? ' is-on' : ''}`}
                      disabled={!data.canEdit || busy}
                      data-testid={`agent-cap-mcp-toggle-${item.id}`}
                      title={item.active ? t('agentCap.disableForAgent') : t('agentCap.enableForAgent')}
                      onClick={() => void toggleCapability('mcp', item.id, !item.active)}
                    />
                  )}
                </div>
              )
            })}
          </div>
        )
      ) : null}

      {data && tab === 'skill' ? (
        data.skills.length === 0 ? (
          <p className="agent-cap-empty">{t('agentCap.emptySkills')}</p>
        ) : (
          <div className="agent-cap-list">
            {data.skills.map((item) => {
              const busy = busyKey === `skill:${item.id}`
              return (
                <div
                  key={item.id}
                  className={`agent-cap-row${item.active ? '' : ' is-dim'}`}
                  data-testid={`agent-cap-skill-${item.id}`}
                >
                  <div className="agent-cap-main">
                    <div className="agent-cap-name-line">
                      <AcademicCapIcon aria-hidden className="agent-cap-ico" />
                      <span className="agent-cap-name">{item.name}</span>
                    </div>
                    {item.description ? (
                      <span className="agent-cap-sub" title={item.description}>
                        {item.description}
                      </span>
                    ) : null}
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={item.active}
                    aria-label={t('agentCap.toggleAria', { name: item.name })}
                    className={`agent-cap-switch${item.active ? ' is-on' : ''}`}
                    disabled={!data.canEdit || busy}
                    data-testid={`agent-cap-skill-toggle-${item.id}`}
                    title={item.active ? t('agentCap.disableForAgent') : t('agentCap.enableForAgent')}
                    onClick={() => void toggleCapability('skill', item.id, !item.active)}
                  />
                </div>
              )
            })}
          </div>
        )
      ) : null}
    </div>
  )
}

export function AgentCapabilitiesPopover({
  useSessionView,
}: {
  useSessionView: <S>(sel: (state: { sessionId: string | null }) => S) => S
}) {
  ensureStyle()
  const t = useT('shell')
  const sessionId = useSessionViewValue(useSessionView as BoundSessionViewHook, (state) => state.sessionId)
  const [open, setOpen] = useState(false)

  if (!sessionId) return null

  return (
    <HeadlessPopover
      open={open}
      onOpenChange={setOpen}
      side="bottom"
      align="end"
      sideOffset={6}
      trigger={
        <button
          type="button"
          className={`chat-view-header-expand${open ? ' is-active' : ''}`}
          title={t('agentCap.buttonTitle')}
          aria-label={t('agentCap.buttonAria')}
          aria-expanded={open}
          data-testid="agent-capabilities-toggle"
        >
          <Squares2X2Icon className="size-[15px]" aria-hidden />
        </button>
      }
    >
      <AgentCapabilitiesPanel
        sessionId={sessionId}
        active={open}
        variant="popover"
        onNavigateAway={() => setOpen(false)}
      />
    </HeadlessPopover>
  )
}
