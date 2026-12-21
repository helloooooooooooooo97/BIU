import { apiFetch, translateApiError } from '@biu/web-client/api-client'
import { createExternalStore } from '@biu/web-client/external-store'
import { getWorkspaceEndpoint } from '@biu/web-client/workspace-transport'
import { t } from '@biu/public-i18n'
import { Service, type Context } from 'cordis'
import './locales/index.ts'

export interface SessionProjectMeta {
  name: string
  path: string
  boundAt: number
  repoRoot?: string
  isWorktree?: boolean
  worktreeName?: string
  branch?: string
}

export interface ProjectViewState {
  agentId: string | null
  project?: SessionProjectMeta
  busy: boolean
  pickerOpen: boolean
  error?: string
}

const empty: ProjectViewState = {
  agentId: null,
  busy: false,
  pickerOpen: false,
}

function projectMetaEqual(
  a?: Omit<SessionProjectMeta, 'path'> & { path?: string },
  b?: Omit<SessionProjectMeta, 'path'> & { path?: string },
) {
  if (a === b) return true
  if (!a || !b) return !a && !b
  return (
    a.name === b.name &&
    a.path === b.path &&
    a.boundAt === b.boundAt &&
    a.repoRoot === b.repoRoot &&
    Boolean(a.isWorktree) === Boolean(b.isWorktree) &&
    a.worktreeName === b.worktreeName &&
    a.branch === b.branch
  )
}

export class ProjectViewService extends Service {
  private store = createExternalStore<ProjectViewState>(empty)

  constructor(ctx: Context) {
    super(ctx, 'projectView')
  }

  subscribe = (listener: () => void) => this.store.subscribe(listener)

  get = () => this.store.getSnapshot()

  useSnapshot = <T,>(selector: (state: ProjectViewState) => T): T => this.store.useSnapshot(selector)

  /** 跟随当前 chat agent。 */
  async attachSession(agentId: string | null, project?: Omit<SessionProjectMeta, 'path'> & { path?: string }) {
    const current = this.get()
    const bound: SessionProjectMeta | undefined =
      project?.path
        ? {
            name: project.name,
            path: project.path,
            boundAt: project.boundAt,
            ...(project.repoRoot ? { repoRoot: project.repoRoot } : {}),
            ...(project.isWorktree !== undefined ? { isWorktree: project.isWorktree } : {}),
            ...(project.worktreeName ? { worktreeName: project.worktreeName } : {}),
            ...(project.branch ? { branch: project.branch } : {}),
          }
        : undefined
    const sameSession = current.agentId === agentId
    if (
      sameSession &&
      projectMetaEqual(current.project, bound) &&
      current.busy === false &&
      current.error === undefined
    ) {
      return
    }
    this.replace({
      agentId,
      project: bound,
      busy: false,
      pickerOpen: sameSession ? current.pickerOpen : false,
      error: undefined,
    })
  }

  openCloudPicker(agentId: string) {
    this.replace({ agentId, pickerOpen: true, busy: false, error: undefined })
  }

  closeCloudPicker() {
    if (!this.get().pickerOpen) return
    this.replace({ pickerOpen: false })
  }

  /**
   * 绑定项目文件夹：
   * - 云端空间打开个人云端文件夹选择/新建弹窗；
   * - 桌面端调用 host 弹出系统目录选择框，若服务端返回 CLOUD_FOLDER_PICKER_REQUIRED（浏览器直连云端）则自动切换云端弹窗。
   */
  async openFolderForSession(agentId: string) {
    if (getWorkspaceEndpoint().mode === 'cloud') {
      this.openCloudPicker(agentId)
      return undefined
    }
    this.replace({ busy: true, error: undefined })
    try {
      const res = await apiFetch(`/api/agents/${agentId}/project/pick`, { method: 'POST' })
      const body = (await res.json().catch(() => ({}))) as {
        ok?: boolean
        cancelled?: boolean
        code?: string
        project?: SessionProjectMeta
        error?: string
      }
      if (body.code === 'CLOUD_FOLDER_PICKER_REQUIRED') {
        this.replace({ agentId, busy: false, pickerOpen: true, error: undefined })
        return undefined
      }
      if (body.cancelled) {
        this.replace({ busy: false, error: undefined })
        return undefined
      }
      if (!res.ok || !body.project) {
        const msg = body.code
          ? translateApiError({ status: res.status, body })
          : body.error || t('slots:projectView.openFolderFailed', { status: res.status })
        throw new Error(msg)
      }
      this.replace({
        agentId,
        project: body.project,
        busy: false,
        pickerOpen: false,
        error: undefined,
      })
      return this.get().project
    } catch (error) {
      this.replace({ busy: false, error: String(error) })
      throw error
    }
  }

  /** 直接绑定指定路径（云端个人目录或本机路径）。 */
  async bindFolderForSession(agentId: string, path: string, opts?: { create?: boolean }) {
    this.replace({ busy: true, error: undefined })
    try {
      const res = await apiFetch(`/api/agents/${agentId}/project`, {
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
          : body.error || t('slots:projectView.bindFolderFailed', { status: res.status })
        throw new Error(msg)
      }
      this.replace({
        agentId,
        project: body.project,
        busy: false,
        pickerOpen: false,
        error: undefined,
      })
      return this.get().project
    } catch (error) {
      this.replace({ busy: false, error: String(error) })
      throw error
    }
  }

  async unbindFolder() {
    const agentId = this.get().agentId
    if (!agentId) return
    this.replace({ busy: true, error: undefined })
    try {
      const res = await apiFetch(`/api/agents/${agentId}/project`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ path: null }),
      })
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { error?: string; code?: string }
        const msg = body.code
          ? translateApiError({ status: res.status, body })
          : body.error || t('slots:projectView.unbindFolderFailed', { status: res.status })
        throw new Error(msg)
      }
      this.replace({ agentId, project: undefined, busy: false, pickerOpen: false, error: undefined })
    } catch (error) {
      this.replace({ busy: false, error: String(error) })
    }
  }

  private replace(patch: Partial<ProjectViewState>) {
    this.store.set((prev) => ({ ...prev, ...patch }))
  }
}

export function bindProjectView(service: ProjectViewService) {
  return function useProjectView<T>(selector: (state: ProjectViewState) => T): T {
    return service.useSnapshot(selector)
  }
}

export const name = 'project-view'
export const inject = []

export function apply(ctx: Context) {
  new ProjectViewService(ctx)
}
