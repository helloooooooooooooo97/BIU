import { lazy, Suspense, useCallback, useEffect, useState } from 'react'
import './shell-settings-panes.css'
import { copyTextToClipboard } from '@biu/biu-ui/clipboard'
import { apiFetch } from '@biu/web-client/api-client'
import { ArrowPathIcon, CheckIcon, ClipboardDocumentIcon, EyeIcon, EyeSlashIcon } from '@heroicons/react/16/solid'
import { ConfirmDialog } from '@biu/biu-ui/confirm-dialog'
import { chromeIcon } from './chrome-icon.ts'
import { accountFetch, readAccountToken } from './shell-account-api.ts'

const LazyAppearanceStudioSection = lazy(() =>
  import('./appearance-studio.tsx').then((m) => ({ default: m.AppearanceStudioSection })),
)

export function ShellSettingsAppearance() {
  return (
    <Suspense fallback={null}>
      <LazyAppearanceStudioSection />
    </Suspense>
  )
}

const KBD_LABEL: Record<string, string> = {
  cmd: '⌘',
  shift: '⇧',
  up: '↑',
  down: '↓',
  left: '←',
  right: '→',
  enter: 'Enter',
  tab: 'Tab',
  esc: 'Esc',
  delete: 'Delete',
  home: 'Home',
  end: 'End',
  backslash: '\\',
}

const KBD_PATH: Record<string, string> = {
  cmd: 'M6 6H4.25A1.75 1.75 0 1 1 6 4.25V6zm0 0h4m0 0h1.75A1.75 1.75 0 1 0 10 4.25V6m0 0v4m0 0h1.75A1.75 1.75 0 1 1 10 11.75V10m0 0H6m0 0H4.25A1.75 1.75 0 1 0 6 11.75V10m0 0V6',
  shift: 'M8 3.2 13.4 9H10.5v3.8H5.5V9H2.6z',
  up: 'M4 9.5 8 5.5l4 4',
  down: 'M4 6.5 8 10.5l4-4',
  left: 'M9.5 4 5.5 8l4 4',
  right: 'M6.5 4 10.5 8l-4 4',
  enter: 'M11.2 3.4v5.4H4.4m0 0 2.3-2.3M4.4 8.8l2.3 2.3',
  tab: 'M2.6 8h7.2m0 0-2.1-2.1M9.8 8 7.7 10.1M13.4 4.2v7.6',
  delete: 'M6.1 4.2h7.2v7.6H6.1L3.2 8zM8 6.5l3 3m0-3-3 3',
}

function SettingsKbdIcon({ name }: { name: string }) {
  const d = KBD_PATH[name]
  if (!d) return <>{KBD_LABEL[name] ?? name}</>
  return (
    <svg viewBox="0 0 16 16" aria-hidden>
      <path
        d={d}
        fill={name === 'shift' ? 'currentColor' : 'none'}
        stroke="currentColor"
        strokeWidth={name === 'shift' ? 0 : 1.5}
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  )
}

function SettingsKbd({ keys }: { keys: string[] }) {
  return (
    <span className="settings-kbd">
      {keys.map((key, index) =>
        key === '/' ? (
          <span key={`${key}-${index}`} className="settings-kbd-or">
            /
          </span>
        ) : (
          <kbd key={`${key}-${index}`} data-kbd={key} title={KBD_LABEL[key] ?? key}>
            <SettingsKbdIcon name={key} />
          </kbd>
        ),
      )}
    </span>
  )
}

export function ShellSettingsShortcuts() {
  return (
    <section className="settings-account" data-testid="settings-shortcuts">
      <header className="settings-account-head">
        <h3 className="settings-account-title">快捷键</h3>
        <p className="settings-muted settings-account-lead">Windows 与 Linux 上 ⌘ 用 Ctrl。编辑器内 ⌘F 为正文查找，⌘⇧F 仍打开全局搜索。</p>
      </header>
      <h4 className="settings-pane-subtitle">全局</h4>
      <ul className="settings-shortcut-list">
        <li>
          <span>搜索</span>
          <SettingsKbd keys={['cmd', 'F', '/', 'cmd', 'shift', 'F']} />
        </li>
        <li>
          <span>快速选取</span>
          <SettingsKbd keys={['cmd', '2']} />
        </li>
        <li>
          <span>编辑器内送到会话</span>
          <SettingsKbd keys={['cmd', 'L']} />
        </li>
        <li>
          <span>左右栏切换</span>
          <SettingsKbd keys={['cmd', 'backslash']} />
        </li>
      </ul>
      <h4 className="settings-pane-subtitle">表格</h4>
      <p className="settings-muted settings-pane-lead">先点选一个单元格，再按键。</p>
      <ul className="settings-shortcut-list">
        <li>
          <span>移动格子</span>
          <SettingsKbd keys={['up', 'down', 'left', 'right']} />
        </li>
        <li>
          <span>展开 / 收起子记录</span>
          <SettingsKbd keys={['shift', 'right', '/', 'shift', 'left']} />
        </li>
        <li>
          <span>下一格 / 上一格</span>
          <SettingsKbd keys={['tab', '/', 'shift', 'tab']} />
        </li>
        <li>
          <span>行首 / 行末</span>
          <SettingsKbd keys={['home', '/', 'end']} />
        </li>
        <li>
          <span>编辑</span>
          <SettingsKbd keys={['enter']} />
        </li>
        <li>
          <span>新建</span>
          <SettingsKbd keys={['shift', 'enter']} />
        </li>
        <li>
          <span>面包屑上一级</span>
          <SettingsKbd keys={['cmd', 'left']} />
        </li>
        <li>
          <span>标题在当前页打开</span>
          <SettingsKbd keys={['cmd', 'enter']} />
        </li>
        <li>
          <span>标题在右侧打开</span>
          <SettingsKbd keys={['cmd', 'shift', 'enter']} />
        </li>
        <li>
          <span>文字 / 数字直接编辑</span>
          <span className="settings-kbd">字母或数字</span>
        </li>
        <li>
          <span>清空单元格</span>
          <SettingsKbd keys={['delete']} />
        </li>
        <li>
          <span>动作列进入</span>
          <SettingsKbd keys={['up', 'down', 'left', 'right']} />
        </li>
        <li>
          <span>动作列执行</span>
          <SettingsKbd keys={['enter']} />
        </li>
        <li>
          <span>退出编辑</span>
          <SettingsKbd keys={['esc']} />
        </li>
      </ul>
    </section>
  )
}

type McpHostInfo = {
  url: string
  localUrl?: string
  bind?: string
  token: string
  tools?: string[]
  clients?: Record<string, unknown>
  note?: string
  online?: boolean
  workspaceId?: string
  credentialId?: string
}

function mcpSnippet(info: McpHostInfo) {
  const headers: Record<string, string> = { Authorization: `Bearer ${info.token}` }
  if (!info.online && info.workspaceId) headers['x-biu-workspace-id'] = info.workspaceId
  return JSON.stringify({ mcpServers: { biu: { url: info.url, headers } } }, null, 2)
}

async function rotateMcpHostToken(
  info: McpHostInfo,
  allowedTools: string[],
): Promise<{ ok: true; nextInfo: McpHostInfo; online: boolean } | { ok: false; error: string }> {
  try {
    if (info.online) {
      const token = readAccountToken()
      if (info.credentialId) {
        const q = info.workspaceId ? `?workspaceId=${encodeURIComponent(info.workspaceId)}` : ''
        await accountFetch(token, `/api/account/mcp/credentials/${encodeURIComponent(info.credentialId)}${q}`, { method: 'DELETE' })
      }
      const created = await accountFetch(token, '/api/account/mcp/credentials', {
        method: 'POST',
        body: JSON.stringify({ workspaceId: info.workspaceId, expiresInHours: 24 * 90, allowedTools }),
      })
      return {
        ok: true,
        online: true,
        nextInfo: {
          ...info,
          token: String(created.token ?? ''),
          credentialId: String(created.id ?? ''),
        },
      }
    }
    const res = await apiFetch('/api/mcp/rotate', {
      method: 'POST',
      headers: { Authorization: `Bearer ${info.token}` },
    })
    const data = (await res.json()) as McpHostInfo & { error?: string }
    if (!res.ok) return { ok: false, error: data.error || '无法轮换 token' }
    return {
      ok: true,
      online: false,
      nextInfo: {
        url: data.url,
        localUrl: data.localUrl ?? info.localUrl,
        bind: data.bind,
        token: data.token,
        tools: info.tools,
        clients: data.clients,
        note: info.note,
        workspaceId: data.workspaceId ?? info.workspaceId,
      },
    }
  } catch (err) {
    return { ok: false, error: String(err instanceof Error ? err.message : err) }
  }
}

export function ShellSettingsMcp(_props?: { onLeave?: () => void }) {
  const [info, setInfo] = useState<McpHostInfo | null>(null)
  const [error, setError] = useState('')
  const [reveal, setReveal] = useState(false)
  const [copied, setCopied] = useState('')
  const [rotating, setRotating] = useState(false)
  const [confirmRotate, setConfirmRotate] = useState(false)
  const [allowedTools, setAllowedTools] = useState<string[]>([])
  const [credentials, setCredentials] = useState<Array<Record<string, unknown>>>([])
  const [auditEvents, setAuditEvents] = useState<Array<Record<string, unknown>>>([])

  const loadCredentialData = useCallback((workspaceId: string) => {
    const token = readAccountToken()
    void Promise.all([
      accountFetch(token, `/api/account/mcp/credentials?workspaceId=${encodeURIComponent(workspaceId)}`),
      accountFetch(token, `/api/account/mcp/audit?workspaceId=${encodeURIComponent(workspaceId)}`).catch(() => ({ events: [] })),
    ]).then(([credentialsBody, auditBody]) => {
      setCredentials((credentialsBody.credentials as Array<Record<string, unknown>>) ?? [])
      setAuditEvents((auditBody.events as Array<Record<string, unknown>>) ?? [])
    })
  }, [])

  const load = useCallback(() => {
    void apiFetch('/api/mcp/info')
      .then(async (res) => {
        const data = (await res.json()) as McpHostInfo & { error?: string }
        if (!res.ok) throw new Error(data.error || '无法读取 MCP 连接信息')
        setInfo({
          url: data.url,
          localUrl: data.localUrl,
          bind: data.bind,
          token: data.token,
          tools: data.tools,
          clients: data.clients,
          note: data.note,
          online: data.online,
          workspaceId: data.workspaceId,
        })
        if (data.online) {
          setAllowedTools(data.tools ?? [])
        }
        if (data.online && data.workspaceId) loadCredentialData(data.workspaceId)
        setError('')
      })
      .catch((err) => setError(String(err instanceof Error ? err.message : err)))
  }, [loadCredentialData])

  useEffect(() => {
    load()
  }, [load])

  async function copy(key: string, text: string) {
    setError('')
    const ok = await copyTextToClipboard(text)
    if (ok) {
      setCopied(key)
      window.setTimeout(() => setCopied((prev) => (prev === key ? '' : prev)), 1600)
    } else {
      setError('无法复制，请重试')
    }
  }

  async function rotate() {
    if (!info || rotating) return
    setConfirmRotate(false)
    setRotating(true)
    const result = await rotateMcpHostToken(info, allowedTools)
    if (result.ok) {
      setInfo(result.nextInfo)
      if (result.online) {
        setReveal(true)
        loadCredentialData(String(info.workspaceId ?? ''))
      }
      setError('')
    } else {
      setError(result.error)
    }
    setRotating(false)
  }

  const tokenShown = info ? (reveal ? info.token : '•'.repeat(Math.min(28, info.token.length))) : ''

  return (
    <section className="settings-account settings-mcp" data-testid="settings-mcp">
      <header className="settings-account-head">
        <h3 className="settings-account-title">BIU MCP</h3>
        <p className="settings-muted settings-account-lead">
          {info?.online
            ? '当前为云端空间，MCP 地址指向远程主机；请先为当前空间生成专属 token（支持工具白名单、撤销与调用审计）。'
            : '当前为本机空间，MCP 听在分享口（默认 0.0.0.0），局域网其它电脑用下面的地址 + token 即可调用，配置已锁定到当前本机空间。'}
        </p>
      </header>
      {error ? (
        <p className="settings-muted settings-mcp-error" role="alert">
          {error}
        </p>
      ) : null}
      <div className="settings-mcp-subtitle-row">
        <h4 className="settings-pane-subtitle">连接</h4>
        <button
          type="button"
          className="settings-mcp-copy-config"
          disabled={!info?.token}
          data-testid="settings-mcp-copy-config"
          onClick={() => info && void copy('config', mcpSnippet(info))}
        >
          {copied === 'config' ? <CheckIcon className="size-3.5" /> : <ClipboardDocumentIcon className="size-3.5" />}
          <span>{copied === 'config' ? '已复制' : '复制配置'}</span>
        </button>
      </div>
      <div className="settings-mcp-fields">
        <label className="settings-mcp-field">
          <span>{info?.online ? '云端地址' : '局域网地址'}</span>
          <div className="settings-mcp-field-row">
            <input readOnly value={info?.url ?? ''} data-testid="settings-mcp-url" className="settings-mcp-input" />
            <button
              type="button"
              className="settings-mcp-icon-btn"
              disabled={!info?.token}
              data-testid="settings-mcp-copy-url"
              title={copied === 'url' ? '已复制' : '复制地址'}
              aria-label={copied === 'url' ? '已复制' : '复制地址'}
              onClick={() => info && void copy('url', info.url)}
            >
              {copied === 'url' ? <CheckIcon className="size-4" /> : <ClipboardDocumentIcon className="size-4" />}
            </button>
          </div>
        </label>
        {info?.localUrl && info.localUrl !== info.url ? (
          <label className="settings-mcp-field">
            <span>本机地址</span>
            <div className="settings-mcp-field-row">
              <input readOnly value={info.localUrl} data-testid="settings-mcp-local-url" className="settings-mcp-input" />
            </div>
          </label>
        ) : null}
        <label className="settings-mcp-field">
          <span>Token</span>
          <div className="settings-mcp-field-row">
            <input
              readOnly
              value={tokenShown}
              data-testid="settings-mcp-token"
              className="settings-mcp-input"
              spellCheck={false}
            />
            <button
              type="button"
              className="settings-mcp-icon-btn"
              disabled={!info?.token}
              data-testid="settings-mcp-reveal"
              title={reveal ? '隐藏 token' : '显示 token'}
              aria-label={reveal ? '隐藏 token' : '显示 token'}
              onClick={() => setReveal((on) => !on)}
            >
              {reveal ? <EyeSlashIcon className="size-4" /> : <EyeIcon className="size-4" />}
            </button>
            <button
              type="button"
              className="settings-mcp-icon-btn"
              disabled={!info}
              data-testid="settings-mcp-copy-token"
              title={copied === 'token' ? '已复制' : '复制 token'}
              aria-label={copied === 'token' ? '已复制' : '复制 token'}
              onClick={() => info && void copy('token', info.token)}
            >
              {copied === 'token' ? <CheckIcon className="size-4" /> : <ClipboardDocumentIcon className="size-4" />}
            </button>
          </div>
        </label>
        <div className="settings-mcp-actions">
          <button
            type="button"
            className="settings-mcp-rotate"
            disabled={!info || rotating}
            data-testid="settings-mcp-rotate"
            onClick={() => setConfirmRotate(true)}
          >
            {rotating ? '正在生成…' : info?.token ? '重新生成 token' : '生成空间 token'}
          </button>
        </div>
      </div>
      {info?.online ? (
        <>
          <h4 className="settings-pane-subtitle">允许的工具</h4>
          <div className="settings-mcp-grid" data-testid="settings-mcp-allowed-tools">
            {(info.tools ?? []).map((tool) => (
              <label key={tool} className="settings-mcp-card settings-mcp-tool-card">
                <input
                  type="checkbox"
                  checked={allowedTools.includes(tool)}
                  onChange={(event) =>
                    setAllowedTools((current) =>
                      event.target.checked ? [...new Set([...current, tool])] : current.filter((name) => name !== tool),
                    )
                  }
                />
                <code>{tool}</code>
              </label>
            ))}
          </div>
          <h4 className="settings-pane-subtitle">空间凭证</h4>
          <div className="settings-mcp-fields" data-testid="settings-mcp-credentials">
            {credentials.map((credential) => (
              <div className="settings-mcp-field-row" key={String(credential.id)}>
                <code>{String(credential.id)}</code>
                <span className="settings-muted">
                  {credential.revoked_at ? '已撤销' : `到期：${new Date(Number(credential.expires_at)).toLocaleString()}`}
                </span>
                {!credential.revoked_at ? (
                  <button
                    type="button"
                    className="settings-mcp-rotate"
                    onClick={() => {
                      const q = info.workspaceId ? `?workspaceId=${encodeURIComponent(info.workspaceId)}` : ''
                      void accountFetch(readAccountToken(), `/api/account/mcp/credentials/${encodeURIComponent(String(credential.id))}${q}`, { method: 'DELETE' })
                        .then(() => loadCredentialData(String(info.workspaceId ?? '')))
                    }}
                  >
                    撤销
                  </button>
                ) : null}
              </div>
            ))}
          </div>
          <h4 className="settings-pane-subtitle">最近调用</h4>
          <div className="settings-mcp-fields" data-testid="settings-mcp-audit">
            {auditEvents.map((event) => (
              <div className="settings-mcp-field-row" key={String(event.id)}>
                <code>{String(event.tool_name)}</code>
                <span className="settings-muted">{event.success ? '成功' : '失败'}</span>
                <span className="settings-muted">{new Date(Number(event.created_at)).toLocaleString()}</span>
              </div>
            ))}
          </div>
        </>
      ) : null}
      {confirmRotate ? (
        <ConfirmDialog
          title={info?.token ? '重新生成 MCP token' : '生成空间 MCP token'}
          message={info?.token ? '重新生成后，当前 token 会立即失效，需要重新复制并更新客户端配置。' : '这个 token 只允许访问当前空间，并会在 90 天后过期。'}
          confirmLabel={info?.token ? '重新生成' : '生成'}
          danger
          testId="settings-mcp-rotate-dialog"
          onCancel={() => setConfirmRotate(false)}
          onConfirm={() => void rotate()}
        />
      ) : null}
    </section>
  )
}
