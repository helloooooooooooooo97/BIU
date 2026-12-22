import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react'
import type { SlotProps } from '@biu/web-slots'
import type { ProjectViewService, ProjectViewState, SessionProjectMeta } from '@biu/web-slots/project-view'
import { FolderGlyph } from '@biu/web-session-view/folder-glyph'
import { apiFetch, translateApiError } from '@biu/web-client/api-client'
import { getWorkspaceEndpoint } from '@biu/web-client/workspace-transport'
import { t as tGlobal } from '@biu/public-i18n'
import { useT } from '@biu/public-i18n/react'
import { CloudFolderPickerDialog, type ProjectFolderBinder } from './cloud-folder-picker.tsx'
import { CHAT_I18N_NS } from './locales/index.ts'

export type SessionProjectPanelProps = SlotProps & {
  /** 详情页等内嵌场景显式绑定到指定代理，完全隔离主栏全局 ProjectViewService。 */
  targetAgentId?: string | null
  targetProject?: Omit<SessionProjectMeta, 'path'> & { path?: string }
  onTargetProjectChange?: (project: SessionProjectMeta | undefined) => void
}

const EMPTY_PROJECT_VIEW_STATE: ProjectViewState = {
  agentId: null,
  busy: false,
  pickerOpen: false,
}

const NOOP_SUBSCRIBE = () => () => {}

function useProjectViewState(projectView: ProjectViewService | undefined): ProjectViewState {
  const subscribe = projectView?.subscribe ?? NOOP_SUBSCRIBE
  const getSnapshot = () => (projectView ? projectView.get() : EMPTY_PROJECT_VIEW_STATE)
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}

function normalizeProjectMeta(
  project?: Omit<SessionProjectMeta, 'path'> & { path?: string },
): SessionProjectMeta | undefined {
  if (!project?.path) return undefined
  return {
    name: project.name,
    path: project.path,
    boundAt: project.boundAt,
    ...(project.repoRoot ? { repoRoot: project.repoRoot } : {}),
    ...(project.isWorktree !== undefined ? { isWorktree: project.isWorktree } : {}),
    ...(project.worktreeName ? { worktreeName: project.worktreeName } : {}),
    ...(project.branch ? { branch: project.branch } : {}),
  }
}

function ProjectChipView({
  agentId,
  project,
  busy,
  pickerOpen,
  error,
  onOpenFolder,
  onClosePicker,
  pickerBinder,
}: {
  agentId: string | null
  project?: SessionProjectMeta
  busy: boolean
  pickerOpen: boolean
  error?: string
  onOpenFolder: () => void
  onClosePicker: () => void
  pickerBinder: ProjectFolderBinder
}) {
  const t = useT(CHAT_I18N_NS)

  if (!agentId) {
    const openFirstLabel = t('project.openSessionFirst')
    return (
      <div
        className="project-chip project-chip-icon-only project-chip-dashed project-chip-muted"
        aria-label={openFirstLabel}
        data-dock-tip={openFirstLabel}
      >
        <FolderGlyph />
      </div>
    )
  }

  const bound = Boolean(project)
  const folderTip = bound ? t('project.folderWithName', { name: project!.name }) : t('project.bindFolder')

  return (
    <div className="project-chip-wrap">
      <button
        type="button"
        className={`project-chip project-chip-icon-only${bound ? '' : ' project-chip-dashed'}${busy ? ' is-busy' : ''}`}
        disabled={busy}
        aria-label={folderTip}
        data-dock-tip={folderTip}
        onClick={onOpenFolder}
      >
        <FolderGlyph />
      </button>
      {error ? (
        <span className="project-chip-error" title={error}>
          !
        </span>
      ) : null}
      {pickerOpen ? (
        <CloudFolderPickerDialog
          agentId={agentId}
          currentProjectPath={project?.path}
          busy={busy}
          projectView={pickerBinder}
          onClose={onClosePicker}
        />
      ) : null}
    </div>
  )
}

function ScopedSessionProjectPanel({
  targetAgentId,
  targetProject,
  onTargetProjectChange,
}: {
  targetAgentId: string | null
  targetProject?: Omit<SessionProjectMeta, 'path'> & { path?: string }
  onTargetProjectChange?: (project: SessionProjectMeta | undefined) => void
}) {
  const [project, setProject] = useState<SessionProjectMeta | undefined>(() => normalizeProjectMeta(targetProject))
  const [busy, setBusy] = useState(false)
  const [pickerOpen, setPickerOpen] = useState(false)
  const [error, setError] = useState<string | undefined>(undefined)

  useEffect(() => {
    setProject(normalizeProjectMeta(targetProject))
  }, [targetAgentId, targetProject?.name, targetProject?.path, targetProject?.boundAt, targetProject?.repoRoot, targetProject?.isWorktree, targetProject?.worktreeName, targetProject?.branch])

  useEffect(() => {
    setBusy(false)
    setPickerOpen(false)
    setError(undefined)
  }, [targetAgentId])

  const openFolder = useCallback(async () => {
    if (!targetAgentId) return
    if (getWorkspaceEndpoint().mode === 'cloud') {
      setPickerOpen(true)
      setError(undefined)
      return
    }
    setBusy(true)
    setError(undefined)
    try {
      const res = await apiFetch(`/api/agents/${encodeURIComponent(targetAgentId)}/project/pick`, {
        method: 'POST',
      })
      const body = (await res.json().catch(() => ({}))) as {
        ok?: boolean
        cancelled?: boolean
        code?: string
        project?: SessionProjectMeta
        error?: string
      }
      if (body.code === 'CLOUD_FOLDER_PICKER_REQUIRED') {
        setBusy(false)
        setPickerOpen(true)
        setError(undefined)
        return
      }
      if (body.cancelled) {
        setBusy(false)
        setError(undefined)
        return
      }
      if (!res.ok || !body.project) {
        const msg = body.code
          ? translateApiError({ status: res.status, body })
          : body.error || tGlobal('slots:projectView.openFolderFailed', { status: res.status })
        throw new Error(msg)
      }
      setProject(body.project)
      setBusy(false)
      setPickerOpen(false)
      setError(undefined)
      onTargetProjectChange?.(body.project)
    } catch (err) {
      setBusy(false)
      setError(String(err))
    }
  }, [onTargetProjectChange, targetAgentId])

  const bindFolderForSession = useCallback(
    async (agentId: string, path: string, opts?: { create?: boolean }) => {
      const resolvedId = targetAgentId || agentId
      setBusy(true)
      setError(undefined)
      try {
        const res = await apiFetch(`/api/agents/${encodeURIComponent(resolvedId)}/project`, {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ path, ...(opts?.create ? { create: true } : {}) }),
        })
        const body = (await res.json().catch(() => ({}))) as {
          ok?: boolean
          code?: string
          project?: SessionProjectMeta
          error?: string
        }
        if (!res.ok || !body.project) {
          const msg = body.code
            ? translateApiError({ status: res.status, body })
            : body.error || tGlobal('slots:projectView.bindFolderFailed', { status: res.status })
          throw new Error(msg)
        }
        setProject(body.project)
        setBusy(false)
        setPickerOpen(false)
        setError(undefined)
        onTargetProjectChange?.(body.project)
        return body.project
      } catch (err) {
        setBusy(false)
        setError(String(err))
        throw err
      }
    },
    [onTargetProjectChange, targetAgentId],
  )

  const unbindFolder = useCallback(async () => {
    if (!targetAgentId) return
    setBusy(true)
    setError(undefined)
    try {
      const res = await apiFetch(`/api/agents/${encodeURIComponent(targetAgentId)}/project`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ path: null }),
      })
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { error?: string; code?: string }
        const msg = body.code
          ? translateApiError({ status: res.status, body })
          : body.error || tGlobal('slots:projectView.unbindFolderFailed', { status: res.status })
        throw new Error(msg)
      }
      setProject(undefined)
      setBusy(false)
      setPickerOpen(false)
      setError(undefined)
      onTargetProjectChange?.(undefined)
    } catch (err) {
      setBusy(false)
      setError(String(err))
    }
  }, [onTargetProjectChange, targetAgentId])

  const pickerBinder = useMemo<ProjectFolderBinder>(
    () => ({ bindFolderForSession, unbindFolder }),
    [bindFolderForSession, unbindFolder],
  )

  return (
    <ProjectChipView
      agentId={targetAgentId}
      project={project}
      busy={busy}
      pickerOpen={pickerOpen}
      error={error}
      onOpenFolder={() => void openFolder()}
      onClosePicker={() => setPickerOpen(false)}
      pickerBinder={pickerBinder}
    />
  )
}

function GlobalSessionProjectPanel(props: SlotProps) {
  const projectView = props.projectView as ProjectViewService
  const { agentId, project, busy, pickerOpen, error } = useProjectViewState(projectView)

  return (
    <ProjectChipView
      agentId={agentId}
      project={project}
      busy={busy}
      pickerOpen={pickerOpen}
      error={error}
      onOpenFolder={() => {
        if (agentId) void projectView.openFolderForSession(agentId).catch(() => undefined)
      }}
      onClosePicker={() => projectView.closeCloudPicker()}
      pickerBinder={projectView}
    />
  )
}

/** 紧凑项目绑定：始终仅文件夹图标；未绑定虚线框，绑定后实线，无文字/高亮。 */
export function SessionProjectPanel(props: SessionProjectPanelProps) {
  if (props.targetAgentId !== undefined) {
    return (
      <ScopedSessionProjectPanel
        targetAgentId={props.targetAgentId}
        targetProject={props.targetProject}
        onTargetProjectChange={props.onTargetProjectChange}
      />
    )
  }
  return <GlobalSessionProjectPanel {...props} />
}
