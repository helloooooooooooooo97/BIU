import { useSyncExternalStore } from 'react'
import type { SlotProps } from '@biu/web-slots'
import type { ProjectViewService, ProjectViewState } from '@biu/web-slots/project-view'
import { FolderGlyph } from '@biu/web-session-view/folder-glyph'
import { CloudFolderPickerDialog } from './cloud-folder-picker.tsx'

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
  const projectView = props.projectView as ProjectViewService
  const { sessionId, project, busy, pickerOpen, error } = useProjectViewState(projectView)

  if (!sessionId) {
    return (
      <div
        className="project-chip project-chip-icon-only project-chip-dashed project-chip-muted"
        aria-label="先打开一个 Session"
        data-dock-tip="先打开一个 Session"
      >
        <FolderGlyph />
      </div>
    )
  }

  const bound = Boolean(project)

  return (
    <div className="project-chip-wrap">
      <button
        type="button"
        className={`project-chip project-chip-icon-only${bound ? '' : ' project-chip-dashed'}${busy ? ' is-busy' : ''}`}
        disabled={busy}
        aria-label={bound ? `项目文件夹：${project!.name}` : '绑定项目文件夹'}
        data-dock-tip={bound ? `项目文件夹：${project!.name}` : '绑定项目文件夹'}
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
