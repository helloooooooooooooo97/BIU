import { useCallback, useEffect, useMemo, useState } from 'react'
import { ClockIcon } from '@heroicons/react/16/solid'
import { useT } from '@biu/public-i18n/react'
import { apiFetch } from '@biu/web-client/api-client'
import type { AutomationRuleView, CollectionSchema } from '@biu/type-file-system'
import type { CollectionChrome, FsDetailTabProps, FsPropertiesProps } from '@biu/type-file-system/ui'
import { emptyFilterGroup } from '../../query-logic.ts'
import { resolveFieldType } from '../fields.ts'
import { FS_NAMESPACE, fsT } from '../locales/index.ts'
import type { QueryField } from '../query-menus.tsx'
import {
  deleteAutomation,
  fetchAutomations,
  FSDB_AUTOMATIONS_CHANGE_EVENT,
  rotateAutomationWebhook,
  testAutomation,
  updateAutomation,
  type SaveAutomationPayload,
} from './api.ts'
import { RuleEditor } from './rule-editor.tsx'
import { RunHistory } from './run-history.tsx'
import './automation-drawer.css'

function EmptyAutomationContent() {
  return null
}

function useAutomationRuleView(recordId: string, fallbackCollectionPath: string) {
  const [rule, setRule] = useState<AutomationRuleView | null>(null)
  const [canCreateWorkspaceRule, setCanCreateWorkspaceRule] = useState(false)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')

  const reload = useCallback(async () => {
    if (!recordId) return
    setLoading(true)
    setError('')
    try {
      const data = await fetchAutomations(fallbackCollectionPath || '')
      const found = data.automations.find((item) => item.id === recordId) ?? null
      if (found) {
        setRule(found)
        setCanCreateWorkspaceRule(data.canCreateWorkspaceRule)
      } else if (fallbackCollectionPath) {
        const all = await fetchAutomations('')
        setRule(all.automations.find((item) => item.id === recordId) ?? null)
        setCanCreateWorkspaceRule(all.canCreateWorkspaceRule)
      } else {
        setRule(null)
        setCanCreateWorkspaceRule(data.canCreateWorkspaceRule)
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setLoading(false)
    }
  }, [recordId, fallbackCollectionPath])

  useEffect(() => {
    void reload()
  }, [reload])

  useEffect(() => {
    if (typeof window === 'undefined') return
    const onChange = () => void reload()
    window.addEventListener(FSDB_AUTOMATIONS_CHANGE_EVENT, onChange)
    return () => window.removeEventListener(FSDB_AUTOMATIONS_CHANGE_EVENT, onChange)
  }, [reload])

  return { rule, setRule, canCreateWorkspaceRule, loading, error, reload }
}

function useCollectionQueryFields(collectionPath: string): QueryField[] {
  const [schema, setSchema] = useState<CollectionSchema | null>(null)

  useEffect(() => {
    if (!collectionPath) {
      setSchema(null)
      return
    }
    let cancelled = false
    void apiFetch(`/api/db/stat?path=${encodeURIComponent(collectionPath)}`)
      .then((res) => (res.ok ? res.json() : null))
      .then((data: { schema?: CollectionSchema } | null) => {
        if (!cancelled) setSchema(data?.schema ?? null)
      })
      .catch(() => {
        if (!cancelled) setSchema(null)
      })
    return () => {
      cancelled = true
    }
  }, [collectionPath])

  return useMemo<QueryField[]>(() => {
    if (!schema?.fields) return []
    const out: QueryField[] = []
    for (const [key, field] of Object.entries(schema.fields)) {
      if (!field) continue
      out.push({ key, kind: resolveFieldType(field), field })
    }
    return out
  }, [schema])
}

function filterValueOptionsForField(field: QueryField): Array<{ value: string; label: string }> {
  if (Array.isArray(field.field.enum) && field.field.enum.length > 0) {
    return field.field.enum.map((v) => ({ value: String(v), label: String(v) }))
  }
  if (field.kind === 'boolean') {
    return [
      { value: 'true', label: 'true' },
      { value: 'false', label: 'false' },
    ]
  }
  return []
}

function AutomationDetailProperties({ record }: FsPropertiesProps) {
  const t = useT(FS_NAMESPACE)
  const recordId = String(record.id ?? '').trim()
  const fallbackCol = String(record.collectionPath ?? '').trim()
  const { rule, setRule, canCreateWorkspaceRule, loading, error, reload } = useAutomationRuleView(
    recordId,
    fallbackCol,
  )
  const targetCollection = rule?.collectionPath || fallbackCol || '/pages'
  const filterFields = useCollectionQueryFields(targetCollection)
  const [toggling, setToggling] = useState(false)
  const [deleted, setDeleted] = useState(false)

  const handleToggleStatus = async () => {
    if (!rule || !rule.canManage || toggling) return
    const nextStatus = rule.status === 'enabled' ? 'disabled' : 'enabled'
    setToggling(true)
    try {
      const updated = await updateAutomation(rule.id, { status: nextStatus }, rule.collectionPath)
      setRule(updated)
    } finally {
      setToggling(false)
    }
  }

  const handleSave = async (payload: SaveAutomationPayload, existingId?: string) => {
    const saved = await updateAutomation(existingId ?? recordId, payload, payload.collectionPath)
    setRule(saved)
    return saved
  }

  const handleDelete = async (id: string) => {
    await deleteAutomation(id, rule?.collectionPath)
    setDeleted(true)
  }

  if (deleted) {
    return (
      <div className="fsdb-auto-detail-host">
        <p className="fsdb-auto-detail-empty">{t('automation.detail.deleted')}</p>
      </div>
    )
  }

  if (loading && !rule) {
    return (
      <div className="fsdb-auto-detail-host">
        <p className="fsdb-auto-detail-empty">{t('automation.drawer.loading')}</p>
      </div>
    )
  }

  if (error && !rule) {
    return (
      <div className="fsdb-auto-detail-host">
        <div className="fsdb-auto-error">{error}</div>
      </div>
    )
  }

  if (!rule) {
    return (
      <div className="fsdb-auto-detail-host">
        <p className="fsdb-auto-detail-empty">{t('automation.drawer.empty')}</p>
      </div>
    )
  }

  const isEnabled = rule.status === 'enabled'

  return (
    <div className="fsdb-auto-detail-host">
      <div className="fsdb-auto-detail-meta">
        <span className="fsdb-auto-detail-chip is-mono" title={rule.collectionPath}>
          {rule.collectionPath}
        </span>
        <span className="fsdb-auto-detail-chip">
          {rule.scope === 'workspace' ? t('automation.scope.workspace') : t('automation.scope.personal')}
        </span>
        <button
          type="button"
          className={`fsdb-auto-detail-toggle${isEnabled ? ' is-on' : ''}`}
          disabled={!rule.canManage || toggling}
          onClick={() => void handleToggleStatus()}
        >
          <span className="fsdb-auto-detail-dot" aria-hidden />
          {isEnabled ? t('automation.status.enabled') : t('automation.status.disabled')}
        </button>
      </div>
      <RuleEditor
        key={`${rule.id}:${rule.revision}`}
        collectionPath={targetCollection}
        initialRule={rule}
        currentViewFilterTree={emptyFilterGroup()}
        filterFields={filterFields}
        filterValueOptions={filterValueOptionsForField}
        canCreateWorkspaceRule={canCreateWorkspaceRule}
        localData={false}
        onSave={handleSave}
        onDelete={rule.canManage ? handleDelete : undefined}
        onTest={rule.canManage ? (id, opts) => testAutomation(id, opts) : undefined}
        onRotateWebhook={
          rule.canManage
            ? async (id) => {
                const rotated = await rotateAutomationWebhook(id)
                setRule(rotated)
                void reload()
                return rotated
              }
            : undefined
        }
      />
    </div>
  )
}

function AutomationRunsTabPanel({ record, active }: FsDetailTabProps) {
  const t = useT(FS_NAMESPACE)
  const recordId = String(record.id ?? '').trim()
  const fallbackCol = String(record.collectionPath ?? '').trim()
  const { rule, loading } = useAutomationRuleView(active ? recordId : '', fallbackCol)
  if (!active) return null
  if (loading && !rule) {
    return (
      <div className="fsdb-auto-detail-host">
        <p className="fsdb-auto-detail-empty">{t('automation.drawer.loading')}</p>
      </div>
    )
  }
  if (!rule) return null
  return (
    <div className="fsdb-auto-detail-host">
      <RunHistory rule={rule} />
    </div>
  )
}

export const automationsChrome: CollectionChrome = {
  Properties: AutomationDetailProperties,
  Content: EmptyAutomationContent,
  detailTabs: [
    {
      id: 'runs',
      label: () => fsT('automation.runs.title'),
      Icon: ClockIcon,
      kind: 'custom',
      Panel: AutomationRunsTabPanel,
    },
  ],
}
