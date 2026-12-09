import { useSyncExternalStore } from 'react'
import type { SlotProps } from '@biu/web-slots'
import type { ProjectViewService, ProjectViewState } from '@biu/web-slots/project-view'
import { FolderGlyph } from '@biu/web-session-view/folder-glyph'
import { useT } from '@biu/public-i18n/react'
import { CloudFolderPickerDialog } from './cloud-folder-picker.tsx'
import { CHAT_I18N_NS } from './locales/index.ts'

const EMPTY_PROJECT_VIEW_STATE: ProjectViewState = {
  sessionId: null,
  busy: false,
  pickerOpen: false,
}

const NOOP_SUBSCRIBE = () => () => {}

function useProjectViewState(projectView: ProjectViewService | undefined): ProjectViewState {
  const subscribe = projectView?.subscribe ?? NOOP_SUBSCRIBE
  const getSnapshot = () => (projectView ? projectView.get() : EMPTY_PROJECT_VIEW_STATE)
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}

/** 紧凑项目绑定：始终仅文件夹图标；未绑定虚线框，绑定后实线，无文字/高亮。 */
export function SessionProjectPanel(props: SlotProps) {
  const t = useT(CHAT_I18N_NS)
  const projectView = props.projectView as ProjectViewService
  const { sessionId, project, busy, pickerOpen, error } = useProjectViewState(projectView)

  if (!sessionId) {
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
        onClick={() => void projectView.openFolderForSession(sessionId).catch(() => undefined)}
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
          sessionId={sessionId}
          currentProjectPath={project?.path}
          busy={busy}
          projectView={projectView}
          onClose={() => projectView.closeCloudPicker()}
        />
      ) : null}
    </div>
  )
}
