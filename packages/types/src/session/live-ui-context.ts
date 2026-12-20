/** 发送回合时的界面快照。随本回合 user/message 投影给模型，不写进用户原文、不污染 system/prompt。 */
export type LiveUiContext = {
  agentId?: string
  sessionTitle?: string
  route?: string
  inspectorTab?: string
  inspectorTabLabel?: string
  focusPath?: string
  focusTitle?: string
  caretLine?: number
  caretInsert?: number
  /** 当前浏览器标签页实例 ID（用于 Host WS 精确路由工作台指令，不输出给模型） */
  clientId?: string
  /** 当前工作台模式（follow = 跟随当前代理，independent = 独立自定义工作台） */
  workbenchMode?: 'follow' | 'independent'
  /** 当前工作台 ID（independent 为工作台 id，follow 为 agent:<agentId> 或 agentId） */
  workbenchId?: string
  /** 右侧工作台面板当前是否处于展开状态 */
  workbenchOpen?: boolean
  /** 当前工作台分屏与激活窗口的极简文本摘要 */
  workbenchSummary?: string
}

function clip(value: unknown, max: number) {
  const text = String(value ?? '').trim()
  if (!text) return undefined
  return text.length > max ? text.slice(0, max) : text
}

export function sanitizeLiveUiContext(raw: unknown): LiveUiContext | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const src = raw as Record<string, unknown>
  const next: LiveUiContext = {}
  const agentId = clip(src.agentId, 80)
  const sessionTitle = clip(src.sessionTitle, 80)
  const route = clip(src.route, 240)
  const inspectorTab = clip(src.inspectorTab, 160)
  const inspectorTabLabel = clip(src.inspectorTabLabel, 80)
  const focusPath = clip(src.focusPath, 240)
  const focusTitle = clip(src.focusTitle, 80)
  const caretLine = Number(src.caretLine)
  const caretInsert = Number(src.caretInsert)
  const clientId = clip(src.clientId, 80)
  const workbenchMode = src.workbenchMode === 'follow' || src.workbenchMode === 'independent' ? src.workbenchMode : undefined
  const workbenchId = clip(src.workbenchId, 80)
  const workbenchOpen = typeof src.workbenchOpen === 'boolean' ? src.workbenchOpen : undefined
  const workbenchSummary = clip(src.workbenchSummary, 400)
  if (agentId) next.agentId = agentId
  if (sessionTitle) next.sessionTitle = sessionTitle
  if (route) next.route = route
  if (inspectorTab) next.inspectorTab = inspectorTab
  if (inspectorTabLabel) next.inspectorTabLabel = inspectorTabLabel
  if (focusPath) next.focusPath = focusPath
  if (focusTitle) next.focusTitle = focusTitle
  if (Number.isInteger(caretLine) && caretLine >= 1) next.caretLine = caretLine
  if (Number.isInteger(caretInsert) && caretInsert >= 0) next.caretInsert = caretInsert
  if (clientId) next.clientId = clientId
  if (workbenchMode) next.workbenchMode = workbenchMode
  if (workbenchId) next.workbenchId = workbenchId
  if (workbenchOpen !== undefined) next.workbenchOpen = workbenchOpen
  if (workbenchSummary) next.workbenchSummary = workbenchSummary
  return Object.keys(next).length ? next : undefined
}

function isEnglishLocale(locale?: string | null): boolean {
  if (typeof locale !== 'string') return false
  const cleaned = locale.trim().replace(/_/g, '-').toLowerCase()
  return cleaned === 'en' || cleaned.startsWith('en-')
}

/** 给模型看的短动态上下文。空则返回空串。 */
export function formatLiveUiContext(ctx: LiveUiContext | undefined, locale?: string | null): string {
  const live = sanitizeLiveUiContext(ctx)
  if (!live) return ''
  if (isEnglishLocale(locale)) {
    const lines: string[] = [
      'Current UI (live viewport snapshot when sent, not what the user explicitly picked; picked targets are in <pick>.)',
    ]
    if (live.agentId || live.sessionTitle) {
      const name = live.sessionTitle || '(untitled)'
      const id = live.agentId ? ` id=${live.agentId}` : ''
      lines.push(`- Primary agent: ${name}${id}`)
    }
    if (live.route) lines.push(`- Route: ${live.route}`)
    if (live.inspectorTabLabel || live.inspectorTab) {
      const tab = live.inspectorTabLabel || live.inspectorTab
      const id = live.inspectorTab && live.inspectorTabLabel ? ` (${live.inspectorTab})` : ''
      lines.push(`- Right panel: ${tab}${id}`)
    }
    if (live.focusTitle || live.focusPath) {
      const title = live.focusTitle || '(untitled)'
      const path = live.focusPath ? ` ${live.focusPath}` : ''
      lines.push(`- Focused record: ${title}${path}`)
    }
    if (live.caretLine != null) {
      const insert = live.caretInsert != null ? `, offset ${live.caretInsert}` : ''
      lines.push(`- Caret: line ${live.caretLine}${insert}`)
    }
    if (live.workbenchMode || live.workbenchId || live.workbenchOpen != null) {
      const parts: string[] = []
      if (live.workbenchMode) parts.push(live.workbenchMode)
      if (live.workbenchId) parts.push(`id=${live.workbenchId}`)
      if (live.workbenchOpen != null) parts.push(live.workbenchOpen ? 'open' : 'closed')
      lines.push(`- Workbench: ${parts.join(' ')}`)
    }
    if (live.workbenchSummary) {
      lines.push(`- Workbench layout: ${live.workbenchSummary}`)
    }
    return lines.length > 1 ? lines.join('\n') : ''
  }
  const lines: string[] = [
    '当前界面（发送时的动态画面，不是用户点名的对象。点名对象在 <pick> 里。）',
  ]
  if (live.agentId || live.sessionTitle) {
    const name = live.sessionTitle || '（未命名）'
    const id = live.agentId ? ` id=${live.agentId}` : ''
    lines.push(`- 主代理：${name}${id}`)
  }
  if (live.route) lines.push(`- 路由：${live.route}`)
  if (live.inspectorTabLabel || live.inspectorTab) {
    const tab = live.inspectorTabLabel || live.inspectorTab
    const id = live.inspectorTab && live.inspectorTabLabel ? ` (${live.inspectorTab})` : ''
    lines.push(`- 右侧栏：${tab}${id}`)
  }
  if (live.focusTitle || live.focusPath) {
    const title = live.focusTitle || '（无标题）'
    const path = live.focusPath ? ` ${live.focusPath}` : ''
    lines.push(`- 焦点记录：${title}${path}`)
  }
  if (live.caretLine != null) {
    const insert = live.caretInsert != null ? `，插入点 ${live.caretInsert}` : ''
    lines.push(`- 光标：第 ${live.caretLine} 行${insert}`)
  }
  if (live.workbenchMode || live.workbenchId || live.workbenchOpen != null) {
    const parts: string[] = []
    if (live.workbenchMode) parts.push(live.workbenchMode === 'follow' ? '跟随模式' : '独立模式')
    if (live.workbenchId) parts.push(`id=${live.workbenchId}`)
    if (live.workbenchOpen != null) parts.push(live.workbenchOpen ? '已展开' : '已收起')
    lines.push(`- 工作台：${parts.join(' ')}`)
  }
  if (live.workbenchSummary) {
    lines.push(`- 工作台布局：${live.workbenchSummary}`)
  }
  return lines.length > 1 ? lines.join('\n') : ''
}
