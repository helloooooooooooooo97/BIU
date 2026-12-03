import { lazy, Suspense, useState, type MouseEvent } from 'react'
import { ArrowPathIcon, ChatBubbleBottomCenterTextIcon, ChatBubbleLeftRightIcon, SparklesIcon } from '@heroicons/react/16/solid'
import { HeadlessPopover } from '@biu/biu-ui'
import { BubbleMenu } from '@tiptap/react/menus'
import type { Editor } from '@tiptap/core'
import { NodeSelection } from '@tiptap/pm/state'
import type { FsContentProps } from '@biu/type-file-system/ui'
import { PageTableBar } from './editor-table-bar.tsx'
import {
  INK_TONES,
  WASH_TONES,
  lastColorSwatch,
  readLastEditorColor,
  writeLastEditorColor,
  type LastEditorColor,
} from './color-swatches.ts'

const PageHostView = lazy(() => import('./page-host-view.tsx').then((m) => ({ default: m.PageHostView })))

export function asMarkdown(value: unknown) {
  if (value == null) return ''
  if (typeof value === 'string') return value
  if (typeof value === 'object' && !Array.isArray(value) && typeof (value as { body?: unknown }).body === 'string') {
    return String((value as { body: string }).body)
  }
  return String(value)
}

export function recordTitle(record: { title?: unknown; name?: unknown; id?: unknown }) {
  return String(record.title ?? record.name ?? '').trim()
}

export function collectionOf(path?: string) {
  const raw = String(path ?? '').trim()
  if (!raw) return ''
  const rest = raw.replace(/^\/+/, '').replace(/\/+$/, '')
  const slash = rest.indexOf('/')
  const name = slash < 0 ? rest : rest.slice(0, slash)
  return name ? `/${name}` : ''
}

function holdSelection(event: MouseEvent) {
  event.preventDefault()
}

function ColorMenus({
  editor,
  open,
  onOpen,
}: {
  editor: Editor
  open: 'text' | 'mark' | null
  onOpen: (next: 'text' | 'mark' | null) => void
}) {
  const color = String(editor.getAttributes('textStyle').color ?? '')
  const highlight = String(editor.getAttributes('highlight').color ?? '')

  const applyColor = (next: LastEditorColor | null) => {
    if (!next) {
      editor.chain().focus().unsetColor().unsetHighlight().run()
      onOpen(null)
      return
    }
    writeLastEditorColor(next)
    if (next.kind === 'text') editor.chain().focus().setColor(next.value).run()
    else editor.chain().focus().setHighlight({ color: next.value }).run()
    onOpen(null)
  }

  const last = readLastEditorColor()
  const lastSwatch = lastColorSwatch(last)

  const flyout = () => (
    <div className="page-color-menu" role="menu" aria-label="颜色" onMouseDown={holdSelection}>
      <div className="page-color-recent-h">
        <span>上次使用颜色</span>
        <span className="page-color-kbd">⌘+Shift+H</span>
      </div>
      <div className="page-color-recent">
        {last ? (
          <button
            type="button"
            role="menuitem"
            aria-label="上次使用颜色"
            data-testid="page-color-last"
            className={last.kind === 'mark' ? 'page-color-wash' : undefined}
            style={{ background: lastSwatch }}
            onMouseDown={holdSelection}
            onClick={() => applyColor(last)}
          />
        ) : null}
      </div>
      <div className="page-color-menu-h">Text Colorful</div>
      <div className="page-color-grid">
        <button
          type="button"
          role="menuitemradio"
          className={!color ? 'page-color-none is-on' : 'page-color-none'}
          aria-checked={!color}
          aria-label="默认文字色"
          data-testid="page-color-none"
          onMouseDown={holdSelection}
          onClick={() => {
            editor.chain().focus().unsetColor().run()
            onOpen(null)
          }}
        />
        {INK_TONES.map((tone) => {
          const on = color === tone.value
          return (
            <button
              key={tone.id}
              type="button"
              role="menuitemradio"
              className={on ? 'is-on' : undefined}
              aria-checked={on}
              aria-label={tone.label}
              data-testid={`page-color-${tone.id}`}
              style={{ color: tone.value }}
              onMouseDown={holdSelection}
              onClick={() => applyColor({ kind: 'text', value: tone.value })}
            >
              A
            </button>
          )
        })}
      </div>
      <div className="page-color-menu-h">Background Colorful</div>
      <div className="page-color-grid">
        <button
          type="button"
          role="menuitemradio"
          className={!highlight ? 'page-color-none is-on' : 'page-color-none'}
          aria-checked={!highlight}
          aria-label="无背景色"
          data-testid="page-highlight-none"
          onMouseDown={holdSelection}
          onClick={() => {
            editor.chain().focus().unsetHighlight().run()
            onOpen(null)
          }}
        />
        {WASH_TONES.map((tone) => {
          const on = highlight === tone.value
          return (
            <button
              key={tone.id}
              type="button"
              role="menuitemradio"
              className={on ? 'page-color-wash is-on' : 'page-color-wash'}
              aria-checked={on}
              aria-label={tone.label}
              data-testid={`page-highlight-${tone.id}`}
              style={{ background: tone.swatch ?? tone.value }}
              onMouseDown={holdSelection}
              onClick={() => applyColor({ kind: 'mark', value: tone.value })}
            />
          )
        })}
      </div>
    </div>
  )

  return (
    <>
      <HeadlessPopover
        open={open === 'text'}
        onOpenChange={(next) => onOpen(next ? 'text' : null)}
        side="bottom"
        align="start"
        trigger={
          <button
            type="button"
            className={color || open === 'text' ? 'is-on' : undefined}
            title="文字颜色"
            aria-label="文字颜色"
            aria-haspopup="menu"
            aria-expanded={open === 'text'}
            onMouseDown={holdSelection}
          >
            <span className="page-bubble-letter" style={{ color: color || undefined }}>
              A
            </span>
          </button>
        }
      >
        {flyout()}
      </HeadlessPopover>
    </>
  )
}

/** 节点选中（sandbox 等 pageBlock）或多格 CellSelection 不是文字选区，不要出加粗/斜体条；表格单元格内选中文字正常弹出。 */
export function pageTextBubbleOpen(editor: Editor, from: number, to: number, colorOpen = false) {
  if (editor.isActive('editorBlock')) return false
  if (editor.state.selection instanceof NodeSelection) return false
  const sel = editor.state.selection as unknown as { $anchorCell?: unknown; $headCell?: unknown }
  if (sel && sel.$anchorCell && sel.$headCell) return false
  if (colorOpen) return true
  return from !== to
}

export function Bubble({
  editor,
  onSendChat,
  onAddComment,
  onInlineEdit,
  hidden = false,
}: {
  editor: Editor
  onSendChat: () => void
  onAddComment?: () => void
  onInlineEdit?: () => void
  hidden?: boolean
}) {
  const [colorOpen, setColorOpen] = useState<'text' | 'mark' | null>(null)
  const inTable = editor.isActive('table')
  const btn = (label: string, on: boolean, run: () => void) => (
    <button
      type="button"
      className={on ? 'is-on' : undefined}
      onMouseDown={(event: MouseEvent) => {
        event.preventDefault()
        run()
      }}
    >
      {label}
    </button>
  )

  return (
    <BubbleMenu
      editor={editor}
      className={hidden ? 'page-bubble is-hidden' : 'page-bubble'}
      aria-label="文字样式"
      shouldShow={({ editor: current, from, to }) => !hidden && pageTextBubbleOpen(current, from, to, Boolean(colorOpen))}
    >
      {btn('B', editor.isActive('bold'), () => editor.chain().focus().toggleBold().run())}
      {btn('I', editor.isActive('italic'), () => editor.chain().focus().toggleItalic().run())}
      {btn('S', editor.isActive('strike'), () => editor.chain().focus().toggleStrike().run())}
      {btn('</>', editor.isActive('code'), () => editor.chain().focus().toggleCode().run())}
      {!inTable ? btn('H1', editor.isActive('heading', { level: 1 }), () => editor.chain().focus().toggleHeading({ level: 1 }).run()) : null}
      {!inTable ? btn('H2', editor.isActive('heading', { level: 2 }), () => editor.chain().focus().toggleHeading({ level: 2 }).run()) : null}
      <ColorMenus editor={editor} open={colorOpen} onOpen={setColorOpen} />
      {onAddComment ? (
        <button
          type="button"
          className="page-bubble-chat"
          title="添加批注 (⌘M)"
          aria-label="添加批注"
          onMouseDown={(event: MouseEvent) => {
            event.preventDefault()
            onAddComment()
          }}
        >
          <ChatBubbleBottomCenterTextIcon className="page-bubble-chat-icon" aria-hidden />
          批注
        </button>
      ) : null}
      {onInlineEdit ? (
        <button
          type="button"
          className="page-bubble-chat"
          title="原地修改 (⌘K)"
          aria-label="原地修改"
          onMouseDown={(event: MouseEvent) => {
            event.preventDefault()
            onInlineEdit()
          }}
        >
          <SparklesIcon className="page-bubble-chat-icon" aria-hidden />
          ⌘K
        </button>
      ) : null}
      <button
        type="button"
        className="page-bubble-chat"
        title="送到会话"
        aria-label="送到会话"
        onMouseDown={(event: MouseEvent) => {
          event.preventDefault()
          onSendChat()
        }}
      >
        <ChatBubbleLeftRightIcon className="page-bubble-chat-icon" aria-hidden />
        ⌘L
      </button>
    </BubbleMenu>
  )
}

export function TableBar({ editor }: { editor: Editor }) {
  return <PageTableBar editor={editor} />
}

export function RecordEditorLoading() {
  return (
    <div className="page-editor page-editor-loading" data-testid="page-editor-loading" aria-busy="true" aria-live="polite">
      <ArrowPathIcon className="page-editor-loading-icon" width={22} height={22} aria-hidden />
      <span className="sr-only">正在加载正文</span>
    </div>
  )
}

export function RecordEditorFailed({ onRetry }: { onRetry?: () => void }) {
  return (
    <div className="page-editor page-editor-failed" data-testid="page-editor-failed" role="alert">
      <p>正文加载失败</p>
      {onRetry ? (
        <button type="button" className="page-editor-retry" onClick={onRetry}>
          重试
        </button>
      ) : null}
    </div>
  )
}

export function PageHostShell({
  record,
  value,
  writable,
  path,
  viewId,
  schema,
}: FsContentProps & { viewId: string }) {
  return (
    <div
      className="page-editor is-host"
      data-testid="page-editor-host"
      data-page-record={record.id}
      data-page-path={path || ''}
      tabIndex={-1}
    >
      <Suspense fallback={null}>
        <PageHostView
          record={record}
          viewId={viewId}
          markdown={asMarkdown(value)}
          schema={schema}
          writable={writable !== false}
          collectionPath={collectionOf(path)}
        />
      </Suspense>
    </div>
  )
}
