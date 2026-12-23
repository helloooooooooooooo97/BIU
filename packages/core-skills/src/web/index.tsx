import { apiFetch } from '@biu/web-client/api-client'
import { emitAppEvent } from '@biu/web-client/app-events'
import { runWithFinally } from '@biu/web-client/async-utils'
import { ActivationScopeCell } from '@biu/biu-ui/activation-scope-cell'
import { actionTone } from '@biu/biu-ui/tag-chip'
import { useT } from '@biu/public-i18n/react'
import { useRef, useState, type ChangeEvent } from 'react'
import type { Context } from 'cordis'
import type { CollectionChrome, DatabaseUi, FsActionProps, FsCellProps, FsViewProps } from '@biu/type-file-system/ui'
import { AttachmentList } from '@biu/biu-ui'
import { SKILLS_I18N_NS, tSkills } from './locales/index.ts'

export const name = 'core-skills-ui'
export const inject = ['databaseUi']

function fileHref(recordId: string, path: string) {
  return `/api/skills/file?id=${encodeURIComponent(recordId)}&path=${encodeURIComponent(path)}`
}

/**
 * 技能目录里的文件：每行一个可下载附件。
 * 技能文件没有现成 URL，所以走 /api/skills/file 这个只读端点。
 */
export function SkillFilesCell({ value, record }: FsCellProps) {
  const files = String(value ?? '')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
  if (!files.length) return null
  const id = String(record?.id ?? '')
  return (
    <AttachmentList
      items={files.map((file) => ({
        name: file.split('/').pop() ?? file,
        path: file.includes('/') ? file : undefined,
        href: fileHref(id, file),
      }))}
    />
  )
}

export function SkillActivationCell({ value, record }: FsCellProps) {
  return (
    <ActivationScopeCell
      kind="skill"
      resourceId={String(record?.id ?? '')}
      summary={String(value ?? '')}
      builtin={record?.builtin === true || record?.builtin === 'true'}
    />
  )
}

export function SkillActivationAction({ action, record, busy, renderDefault }: FsActionProps) {
  if (action.id === 'enable' || action.id === 'disable') {
    const isBuiltin = record?.builtin === true || record?.builtin === 'true'
    if (isBuiltin) return null
    return (
      <span className="fsdb-action-split">
        {renderDefault?.()}
        <ActivationScopeCell
          kind="skill"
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

export const skillsChrome: CollectionChrome = {
  Action: SkillActivationAction,
  cells: {
    activationScope: SkillActivationCell,
    fileList: SkillFilesCell,
  },
}

async function importSkillDirectoryFiles(
  selected: File[],
): Promise<{ ok: true; id?: string } | { ok: false; error: string }> {
  try {
    const files = await Promise.all(
      selected.map(async (file) => ({
        path: file.webkitRelativePath || file.name,
        content: await file.text(),
      })),
    )
    const response = await apiFetch('/api/skills/import', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ files }),
    })
    const body = (await response.json()) as { ok?: boolean; id?: string; error?: string }
    if (!response.ok || !body.ok) return { ok: false, error: body.error || `HTTP ${response.status}` }
    return { ok: true, id: body.id }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}

function SkillLibraryView({ rows, onOpen }: FsViewProps) {
  const t = useT(SKILLS_I18N_NS)
  const inputRef = useRef<HTMLInputElement>(null)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')

  const chooseDirectory = () => {
    const input = inputRef.current
    if (!input) return
    input.setAttribute('webkitdirectory', '')
    input.click()
  }

  const importDirectory = async (event: ChangeEvent<HTMLInputElement>) => {
    const selected = Array.from(event.currentTarget.files ?? [])
    event.currentTarget.value = ''
    if (!selected.length) return
    setBusy(true)
    setMessage('')
    await runWithFinally(
      async () => {
        const result = await importSkillDirectoryFiles(selected)
        if (!result.ok) {
          setMessage(result.error)
          return
        }
        setMessage(t('import.success', { name: result.id || 'Skill' }))
        emitAppEvent('fsdb:change')
      },
      () => setBusy(false),
    )
  }

  return (
    <div>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, padding: '12px 16px 0' }}>
        <span style={{ color: 'var(--biu-color-text-muted)', fontSize: 13 }}>
          {t('import.hint')}
        </span>
        <button type="button" disabled={busy} onClick={chooseDirectory}>
          {busy ? t('import.importing') : t('import.button')}
        </button>
        <input ref={inputRef} type="file" multiple hidden onChange={importDirectory} />
      </div>
      {message ? <div style={{ padding: '8px 16px 0', color: 'var(--biu-color-text-muted)', fontSize: 13 }}>{message}</div> : null}
      {!rows.length ? (
        <div style={{ padding: 40, textAlign: 'center', color: 'var(--biu-color-text-subtle)' }}>
          {t('empty.hint')}
        </div>
      ) : (
        <div
          data-testid="skills-library"
          style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fill, minmax(240px, 1fr))',
            gap: 12,
            padding: 16,
          }}
        >
          {rows.map((row) => {
            const files = String(row.fileList ?? '').split('\n').filter(Boolean).length
            const tags = Array.isArray(row.tags) ? row.tags.map(String).filter(Boolean) : []
            return (
              <button
                key={row.id}
                type="button"
                onClick={() => onOpen(row)}
                style={{
                  minHeight: 144,
                  padding: 16,
                  border: 'var(--biu-stroke-width) solid var(--biu-color-border)',
                  borderRadius: 12,
                  background: 'var(--biu-color-bg)',
                  color: 'var(--biu-color-text)',
                  textAlign: 'left',
                  cursor: 'pointer',
                }}
              >
                <span style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
                  <strong style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis' }}>
                    {String(row.emoji ?? '') ? `${String(row.emoji)} ` : ''}
                    {String(row.title ?? row.id)}
                  </strong>
                  <span style={{ color: row.enabled ? 'var(--biu-color-emphasis)' : 'var(--biu-color-text-subtle)', fontSize: 12 }}>
                    {row.enabled ? t('status.enabled') : t('status.disabled')}
                  </span>
                </span>
                <span
                  style={{
                    display: '-webkit-box',
                    minHeight: 40,
                    marginTop: 10,
                    overflow: 'hidden',
                    color: 'var(--biu-color-text-muted)',
                    fontSize: 13,
                    lineHeight: 1.55,
                    WebkitBoxOrient: 'vertical',
                    WebkitLineClamp: 2,
                  }}
                >
                  {String(row.description ?? '') || t('card.noDescription')}
                </span>
                {files > 0 || tags.length > 0 ? (
                  <span style={{ display: 'flex', alignItems: 'center', gap: 6, marginTop: 12, color: 'var(--biu-color-text-subtle)', fontSize: 12 }}>
                    {files > 0 ? <span>{t('card.extraFiles', { count: files })}</span> : null}
                    {tags.slice(0, 2).map((tag) => (
                      <span key={tag} style={{ padding: '2px 6px', borderRadius: 999, background: 'var(--biu-color-bg-hover)' }}>
                        {tag}
                      </span>
                    ))}
                  </span>
                ) : null}
              </button>
            )
          })}
        </div>
      )}
    </div>
  )
}

export function apply(ctx: Context) {
  const ui = ctx.get('databaseUi') as DatabaseUi
  ctx.effect(() => {
    const chrome = ui.decorate('/skills', skillsChrome)
    const view = ui.registerView('/skills', {
      id: 'skill-library',
      get label() {
        return tSkills('view.library')
      },
      plugin: 'skills',
      View: SkillLibraryView,
    })
    return () => {
      chrome.dispose()
      view.dispose()
    }
  })
}
