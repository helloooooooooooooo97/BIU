import { Component, type ErrorInfo, type ReactNode } from 'react'
import { getLocale, subscribeStore, t } from '@biu/public-i18n'

const BIU_UI_NS = 'biuUi'

function boundaryText(
  key: 'unknownSource' | 'fallbackLabel' | 'chunkError' | 'renderFailed' | 'reloadPage' | 'retry',
  params?: Record<string, string | number>,
): string {
  const isEn = getLocale() === 'en-US'
  const fallback =
    key === 'unknownSource'
      ? isEn
        ? 'Unknown source'
        : '未知来源'
      : key === 'fallbackLabel'
        ? isEn
          ? 'This section'
          : '这块内容'
        : key === 'chunkError'
          ? isEn
            ? 'Page assets were updated or failed to load. Please refresh the page'
            : '页面资源已更新或加载失败，请刷新页面'
          : key === 'renderFailed'
            ? isEn
              ? 'Render failed: {message}'
              : '渲染失败：{message}'
            : key === 'reloadPage'
              ? isEn
                ? 'Refresh page'
                : '刷新页面'
              : isEn
                ? 'Retry'
                : '重试'
  return t(`${BIU_UI_NS}:renderBoundary.${key}`, params, { fallback })
}

const CHUNK_RELOAD_STORAGE_KEY = 'biu.chunkReloadAt'
const CHUNK_RELOAD_COOLDOWN_MS = 15_000

const CHUNK_LOAD_ERROR_PATTERNS = [
  /Failed to fetch dynamically imported module/i,
  /Importing a module script failed/i,
  /error loading dynamically imported module/i,
  /Loading (?:CSS )?chunk [\w-]+ failed/i,
  /Unable to preload CSS/i,
]

/** 判断错误是否来自前端发版/重建后的旧哈希分包（dynamic import / CSS preload）失效。 */
export function isChunkLoadError(error: unknown): boolean {
  const message =
    error instanceof Error
      ? error.message
      : typeof error === 'string'
        ? error
        : typeof (error as { message?: unknown } | null)?.message === 'string'
          ? String((error as { message: string }).message)
          : ''
  if (!message) return false
  return CHUNK_LOAD_ERROR_PATTERNS.some((pattern) => pattern.test(message))
}

/**
 * 检测到旧哈希分包 404 时自动整页刷新一次以拉取最新 index.html 与新分包；
 * 通过 sessionStorage 冷却窗口避免离线/网络故障时无限循环刷新。
 */
export function reloadForChunkError(opts?: {
  storage?: Pick<Storage, 'getItem' | 'setItem'> | null
  reload?: () => void
  now?: number
  cooldownMs?: number
}): boolean {
  if (typeof window === 'undefined' && !opts?.reload) return false
  const now = opts?.now ?? Date.now()
  const cooldownMs = opts?.cooldownMs ?? CHUNK_RELOAD_COOLDOWN_MS
  const storage =
    opts?.storage !== undefined
      ? opts.storage
      : (() => {
          try {
            return window.sessionStorage
          } catch {
            return null
          }
        })()
  try {
    const raw = storage?.getItem(CHUNK_RELOAD_STORAGE_KEY)
    const last = raw ? Number(raw) : 0
    if (Number.isFinite(last) && last > 0 && now - last < cooldownMs) {
      return false
    }
    storage?.setItem(CHUNK_RELOAD_STORAGE_KEY, String(now))
  } catch {
    /* ignore storage failures */
  }
  const doReload = opts?.reload ?? (() => window.location.reload())
  try {
    doReload()
    return true
  } catch {
    return false
  }
}

export interface RenderBoundaryErrorReportInfo {
  source: string
  error: Error
  componentStack?: string
}

export type RenderBoundaryErrorReporter = (info: RenderBoundaryErrorReportInfo) => void

let renderBoundaryErrorReporter: RenderBoundaryErrorReporter | null = null

/** 注册渲染错误边界上报回调（解耦具体客户端日志实现，避免包循环依赖）。 */
export function setRenderBoundaryErrorReporter(fn: RenderBoundaryErrorReporter | null): void {
  renderBoundaryErrorReporter = fn
}

type RenderBoundaryProps = {
  /** 出错时显示的来源，通常是插件 id 或缝名，方便一眼看出是谁崩的。 */
  label?: string
  /** 自定义降级内容。不传就用内置的一行提示加重试按钮。 */
  fallback?: (error: Error, retry: () => void) => ReactNode
  /** 仅用于测试覆盖整页刷新行为。 */
  onChunkReload?: () => void
  children: ReactNode
}

type RenderBoundaryState = { error: Error | null }

/**
 * 把一段子树的渲染错误就地圈住。
 *
 * React 的规则是组件在 render 阶段抛错且无人接住，就卸载整棵树。没有这层保护时，
 * 任意一个插件读到 undefined.foo 或把变量顺序写反（`useEffect` 的依赖数组是渲染时
 * 同步求值的，很容易踩到 TDZ），整个应用就是一片空白，只能翻 console 猜是谁。
 *
 * 注意只拦得住渲染同步路径。事件处理器、effect 回调体、异步代码里的错误不会走到
 * 这里，那些本来也不会导致卸载。
 */
export class RenderBoundary extends Component<RenderBoundaryProps, RenderBoundaryState> {
  state: RenderBoundaryState = { error: null }
  private unsubscribeI18n: (() => void) | null = null

  static getDerivedStateFromError(error: Error): RenderBoundaryState {
    return { error }
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error(
      `[render-boundary] ${this.props.label ?? boundaryText('unknownSource')} 渲染失败`,
      error,
      info.componentStack,
    )
    if (renderBoundaryErrorReporter) {
      try {
        renderBoundaryErrorReporter({
          source: this.props.label ?? 'unknown',
          error,
          componentStack: info.componentStack ?? undefined,
        })
      } catch {
        // reporter failures must never disrupt error boundary fallback rendering
      }
    }
    if (!this.unsubscribeI18n) {
      this.unsubscribeI18n = subscribeStore(() => {
        if (this.state.error) this.forceUpdate()
      })
    }
    if (isChunkLoadError(error)) {
      reloadForChunkError({ reload: this.props.onChunkReload })
    }
  }

  componentWillUnmount() {
    this.unsubscribeI18n?.()
    this.unsubscribeI18n = null
  }

  private retry = () => {
    if (this.state.error && isChunkLoadError(this.state.error)) {
      const doReload = this.props.onChunkReload ?? (() => window.location.reload())
      try {
        doReload()
      } catch {
        this.setState({ error: null })
      }
      return
    }
    this.setState({ error: null })
  }

  render() {
    const { error } = this.state
    if (!error) return this.props.children
    if (this.props.fallback) return this.props.fallback(error, this.retry)
    const chunkError = isChunkLoadError(error)
    return (
      <div
        role="alert"
        data-testid="render-boundary-fallback"
        data-render-boundary-label={this.props.label || undefined}
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 8,
          flexWrap: 'wrap',
          boxSizing: 'border-box',
          width: '100%',
          padding: '10px 12px',
          border: 'var(--biu-stroke-width) solid var(--biu-color-border)',
          borderRadius: 8,
          background: 'var(--biu-color-danger-muted)',
          color: 'var(--biu-color-text)',
          font: 'inherit',
          fontSize: 13,
        }}
      >
        <span style={{ fontWeight: 'var(--biu-font-weight-semibold)' }}>
          {this.props.label || boundaryText('fallbackLabel')}
        </span>
        <span style={{ color: 'var(--biu-color-text-muted)', minWidth: 0, overflowWrap: 'anywhere' }}>
          {chunkError
            ? boundaryText('chunkError')
            : boundaryText('renderFailed', { message: error.message || String(error) })}
        </span>
        <button
          type="button"
          onClick={this.retry}
          style={{
            marginLeft: 'auto',
            flex: 'none',
            border: 'var(--biu-stroke-width) solid var(--biu-color-border)',
            borderRadius: 6,
            padding: '2px 8px',
            background: 'transparent',
            color: 'var(--biu-color-text)',
            font: 'inherit',
            fontSize: 12,
            fontWeight: 'var(--biu-font-weight-semibold)',
            cursor: 'pointer',
          }}
        >
          {chunkError ? boundaryText('reloadPage') : boundaryText('retry')}
        </button>
      </div>
    )
  }
}
