/**
 * 粘性用户消息不得压过底部输入栏 / dock 悬浮控件。
 * sticky 的 z-index 写在 thread 组件 Tailwind 上（z-1）；
 * .chat-composer-dock 用更高的 z-index 保证输入栏最顶。
 */
/** @vitest-environment jsdom */
import { createElement } from 'react'
import { MemoryRouter } from 'react-router-dom'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { bindSessionView, type ChatNode, type SessionViewService, type SessionViewState } from '@biu/web-session-view'
import { PickChip, canonicalPickKind, filePickFromPath, pickKindTone } from '@biu/core-pick/web'
import { tagTone } from '@biu/biu-ui/tag-chip'
import { getOverlayThread, setChatOverlay, setOverlayThread, toggleOverlayThread } from '../../../web-app-shell/src/web/chat-overlay.ts'
import { OverlayChatWindow } from '../../../web-app-shell/src/web/overlay-window.tsx'
import { ChatNodeList } from './thread.tsx'
import { UsageInline } from './usage-inline.tsx'
import { ApprovalsRail } from './approvals.tsx'
import { composerDocExtensions } from './composer-kit.ts'
import { COMPOSER_PASTE_PICK_CHARS, composerEditorReady, editorWrapsInCompactRow } from './composer-tiptap.ts'
import { collectDroppedFilePaths } from './drop-file-paths.ts'

afterEach(() => {
  cleanup()
  setChatOverlay(false)
  setOverlayThread(false)
  vi.restoreAllMocks()
})

const root = resolve(import.meta.dirname, '../../../..')
const cssBundle = () =>
  readFileSync(resolve(root, 'web/style.css'), 'utf8') +
  readFileSync(resolve(root, 'web/sidebar.css'), 'utf8') +
  readFileSync(resolve(import.meta.dirname, './composer.css'), 'utf8') +
  readFileSync(resolve(import.meta.dirname, './chat-thread.css'), 'utf8') +
  readFileSync(resolve(import.meta.dirname, './trajectory.css'), 'utf8') +
  readFileSync(resolve(import.meta.dirname, './chat-dock.css'), 'utf8') +
  readFileSync(resolve(root, 'packages/core-pick/src/web/pick-overlay.css'), 'utf8') +
  readFileSync(resolve(root, 'packages/public-mascot/src/web/brand-corner.css'), 'utf8') +
  readFileSync(resolve(root, 'packages/web-app-shell/src/web/overlay-chat.css'), 'utf8')

function makeSessionView(overrides: Partial<SessionViewState> = {}): SessionViewService {
  const state = {
    agentId: 's-1',
    sessions: [{ id: 's-1', title: 'Test Agent', updatedAt: Date.now() }],
    nodes: [],
    trajectory: [],
    inbox: [],
    approvals: [],
    approvalMode: 'auto',
    pending: false,
    switchingSession: false,
    hasMoreOlder: false,
    loadingOlder: false,
    busyAgents: {},
    ...overrides,
  } as unknown as SessionViewState
  return {
    subscribe: () => () => undefined,
    get: () => state,
    load: async () => undefined,
    setApprovalMode: async () => undefined,
    decideApproval: async () => undefined,
  } as unknown as SessionViewService
}

describe('composer dock stacking above sticky user', () => {
  it('isolates chat-stage and keeps composer-dock above sticky user z-index', () => {
    const css = cssBundle()
    expect(css).toMatch(/--biu-chat-font-size:\s*var\(--biu-font-size-4\)/)
    expect(css).toMatch(/--biu-chat-composer-font-size:\s*var\(--biu-font-size-4\)/)
    expect(css).toMatch(/--font-sans:\s*ui-sans-serif/)
    expect(css).toMatch(/@theme inline \{/)
    expect(css).not.toMatch(/@theme \{/)
    expect(css).toMatch(/\.chat-stage\s*\{[^}]*font-family:\s*var\(--font-sans\)/s)
    expect(css).toMatch(/\.composer-tiptap\.is-readonly\s*\{[^}]*font-size:\s*var\(--biu-chat-font-size\)/s)
    expect(css).toMatch(/\.chat-stage\s*\{[^}]*isolation:\s*isolate/s)
    expect(css).toMatch(/\.chat-select-bubble\s*\{[^}]*position:\s*fixed/s)
    expect(css).toMatch(/\.chat-composer-dock\s*\{[^}]*z-index:\s*20/s)
    expect(css).toMatch(/\.chat-pane \.chat-stage \.chat-turn\.is-live\s*>\s*\[data-chat-kind='user'\]\s*\{[^}]*position:\s*sticky/s)
    expect(css).toMatch(/\.chat-pane \.chat-stage \.chat-turn\.is-live\s*>\s*\[data-chat-kind='user'\]\s*\{[^}]*background:\s*transparent/s)
    expect(css).not.toMatch(/\.chat-turn\.is-live > \[data-chat-kind='user'\][^{]*\{[^}]*background:\s*var\(--biu-color-bg\)/s)
    expect(css).not.toMatch(/\.chat-turn>\[data-chat-kind='user'\]\s*\{[^}]*padding-bottom:\s*var\(--biu-chat-gap\)/)
    expect(css).not.toMatch(/\.chat-turn\.is-live\s*\{[^}]*justify-content:\s*space-between/)
    expect(css).not.toMatch(/\.chat-turn\.is-live > \[data-chat-kind='reply'\]/)
    expect(css).toMatch(/\.composer-send\s*\{[^}]*color:\s*var\(--biu-color-icon\)/s)

    const nodes: ChatNode[] = [
      { id: 'u-old', kind: 'user', text: 'first' },
      { id: 'r-old', kind: 'reply', parts: [{ id: 'a-old', kind: 'assistant', text: 'resp1' }], copyText: 'resp1' },
      { id: 'u-live', kind: 'user', text: 'second' },
      { id: 'r-live', kind: 'reply', parts: [{ id: 'a-live', kind: 'assistant', text: 'resp2' }], copyText: 'resp2' },
    ]
    const view = render(
      createElement(ChatNodeList, { nodes, onInspect: () => undefined, onFork: () => undefined }),
    )
    const turns = view.container.querySelectorAll('.chat-turn')
    expect(turns.length).toBe(2)
    expect(turns[0]?.classList.contains('is-live')).toBe(false)
    expect(turns[1]?.classList.contains('is-live')).toBe(true)
    const userWrap = turns[1]?.querySelector<HTMLElement>('[data-chat-kind="user"]')
    expect(userWrap?.className).toContain('sticky top-0 z-1 bg-transparent')
    const turnBar = turns[1]?.querySelector<HTMLElement>('.user-turn-bar')
    expect(turnBar?.className).toContain('bg-(--biu-color-bg-subtle)')
    expect(view.container.textContent).not.toContain('Running')
  })

  it('compose-only overlay hides the reply thread until the expand control', () => {
    const css = cssBundle()
    expect(css).toMatch(/\.chat-overlay-panel \{/)
    expect(css).toMatch(/\.chat-overlay-panel\.is-compose-only \.chat-overlay-thread\s*\{[^}]*display:\s*none/s)
    expect(css).toMatch(/\.chat-overlay-panel\.is-compose-only \.chat-overlay-head\s*\{[^}]*display:\s*none/s)
    expect(css).toMatch(/\.chat-overlay-panel\.is-compose-only\s*\{[^}]*background:\s*transparent/s)
    expect(css).toMatch(/\.chat-overlay-panel\.is-compose-only\s*\{[^}]*border:\s*0/s)
    expect(css).not.toMatch(/chat-overlay-peek/)

    setChatOverlay(true)
    setOverlayThread(false)
    const view = render(
      createElement(OverlayChatWindow, {
        header: createElement('div', { 'data-testid': 'overlay-head-inner' }, 'Header'),
        thread: createElement('div', { 'data-testid': 'overlay-thread-inner' }, 'Thread'),
        dock: createElement('div', { className: 'chat-composer-dock' }, 'Dock'),
      }),
    )
    const panel = screen.getByTestId('chat-overlay-panel')
    expect(panel.classList.contains('is-compose-only')).toBe(true)
    expect(view.container.querySelector('.chat-overlay-head')).toBeNull()
    expect(screen.queryByTestId('chat-overlay-resize-n')).toBeNull()

    act(() => {
      toggleOverlayThread()
    })
    expect(getOverlayThread()).toBe(true)
    expect(panel.classList.contains('is-compose-only')).toBe(false)
    const overlayHead = view.container.querySelector('.chat-overlay-head')
    expect(overlayHead).toBeTruthy()
    expect(overlayHead?.hasAttribute('data-biu-ignore')).toBe(true)
    expect(screen.getByTestId('chat-overlay-resize-n')).toBeTruthy()
    expect(screen.getByTestId('chat-overlay-resize-w')).toBeTruthy()
    expect(screen.getByTestId('chat-overlay-resize-nw')).toBeTruthy()
    expect(screen.queryByTestId('chat-overlay-resize-s')).toBeNull()
    expect(screen.queryByTestId('chat-overlay-resize-e')).toBeNull()
    expect(screen.queryByTestId('chat-overlay-resize-se')).toBeNull()
    expect(screen.queryByTestId('chat-overlay-resize-sw')).toBeNull()
    expect(screen.queryByTestId('chat-overlay-resize-ne')).toBeNull()
  })

  it('drops local files as path picks instead of file bytes', () => {
    const file = new File(['hello'], 'notes.txt', { type: 'text/plain' })
    Object.defineProperty(file, 'path', { value: '/tmp/notes.txt' })
    const paths = collectDroppedFilePaths([file])
    expect(paths).toEqual(['/tmp/notes.txt'])
    const ref = filePickFromPath('/tmp/notes.txt')
    expect(ref).not.toBeNull()
    expect(ref?.kind).toBe('file')
    expect(ref?.path).toBe('/tmp/notes.txt')
  })

  it('keeps Goal bar and queued inbox CSS contracts intact', () => {
    const css = cssBundle()
    expect(css).toMatch(/\.composer-goal-btn\s*\{[^}]*width:\s*28px/s)
    expect(css).toMatch(/\.composer-goal\s*\{[^}]*border:\s*var\(--biu-stroke-width\) solid var\(--biu-color-border\)/s)
    expect(css).not.toMatch(/\.composer-goal\.is-pursuing/)
    expect(css).toMatch(/\.composer-inbox-btn\s*\{[^}]*width:\s*24px/s)
    expect(css).toMatch(/\.composer-inbox\s*\{[^}]*background:\s*var\(--biu-color-bg-subtle\)/s)
    expect(css).toMatch(/\.composer-inbox\s*\{[^}]*color:\s*var\(--biu-color-text-muted\)/s)
    expect(css).toMatch(/\.composer-inbox-head\s*\{[^}]*color:\s*var\(--biu-color-text\)/s)
    expect(css).toMatch(/\.composer-inbox-text\s*\{[^}]*color:\s*var\(--biu-color-text-muted\)/s)
    expect(css).not.toMatch(/\.composer-inbox\s*\{[^}]*backdrop-filter/s)
  })

  it('keeps overlay chat window styling and approval dock toolbar structure', () => {
    const css = cssBundle()
    expect(css).not.toMatch(/\.chat-dock-toolbar \.brand-corner-cluster/)
    expect(css).toMatch(/\.chat-overlay-panel \{/)
    expect(css).toMatch(/\.chat-overlay-panel\s*\{[^}]*justify-content:\s*flex-end/s)
    expect(css).toMatch(/\.chat-overlay-panel\s*\{[^}]*overflow:\s*hidden/s)
    expect(css).toMatch(/\.chat-overlay-panel\s*\{[^}]*background:\s*transparent/s)
    expect(css).toMatch(/\.chat-overlay-panel \.chat-pane\s*\{[^}]*background:\s*var\(--biu-color-bg-subtle\)/s)
    expect(css).toMatch(/\.chat-overlay-panel \.chat-pane\s*\{[^}]*border:\s*var\(--biu-stroke-width\) solid var\(--biu-color-border\)/s)
    expect(css).toMatch(/\.chat-overlay-panel \.chat-pane\s*\{[^}]*border-radius:\s*8px/s)
    expect(css).toMatch(/\.chat-overlay-panel \.chat-pane\s*\{[^}]*padding-inline:\s*10px/s)
    expect(css).not.toMatch(/\.chat-overlay-panel \.chat-pane\s*\{[^}]*backdrop-filter:\s*blur/s)
    expect(css).not.toMatch(/\.chat-overlay-panel \.chat-pane\s*\{[^}]*background:\s*var\(--biu-color-bg\)/s)
    expect(css).not.toMatch(/\.chat-overlay-panel \.chat-pane\s*\{[^}]*background:\s*rgba\(255,\s*255,\s*255,\s*0\.1\)/s)
    expect(css).toMatch(/\.chat-overlay-head\s*\{[^}]*z-index:\s*30/s)
    expect(css).toMatch(/\.chat-overlay-panel \[data-testid\^="chat-overlay-resize-"\]\s*\{[^}]*z-index:\s*40/s)
    expect(css).toMatch(/\.chat-overlay-panel \.chat-overlay-thread,\s*\n\.chat-overlay-panel \.chat-pane \.chat-overlay-thread\s*\{[^}]*padding-block:\s*0/s)
    expect(css).toMatch(/\.chat-overlay-panel \.chat-overlay-thread,\s*\n\.chat-overlay-panel \.chat-pane \.chat-overlay-thread\s*\{[^}]*overflow:\s*hidden/s)
    expect(css).toMatch(/\.chat-overlay-panel \.chat-overlay-thread,\s*\n\.chat-overlay-panel \.chat-pane \.chat-overlay-thread\s*\{[^}]*flex:\s*1 1 0/s)
    expect(css).not.toMatch(/\.chat-overlay-panel \.chat-overlay-thread\s*\{[^}]*padding-bottom:\s*5\.5rem/s)
    expect(css).toMatch(/\.chat-overlay-panel \.chat-pane \.chat-stage,\s*\n\.chat-overlay-panel \.chat-stage\s*\{[^}]*padding-top:\s*0/s)
    expect(css).toMatch(/\.chat-overlay-panel \.chat-pane \.chat-stage,\s*\n\.chat-overlay-panel \.chat-stage\s*\{[^}]*height:\s*0/s)
    expect(css).toMatch(/\.chat-overlay-panel \.chat-pane \.chat-stage,\s*\n\.chat-overlay-panel \.chat-stage\s*\{[^}]*flex:\s*1 1 0/s)
    expect(css).not.toMatch(/\.chat-overlay-panel \.chat-stage\s*\{[^}]*padding-bottom:\s*18rem/s)
    expect(css).toMatch(/\.chat-overlay-panel \.chat-composer-dock\s*\{[^}]*position:\s*relative/s)
    expect(css).not.toMatch(/\.chat-overlay-panel \.chat-pane \.chat-composer-dock\s*\{[^}]*bottom:\s*20px/s)
    expect(css).toMatch(/\.chat-overlay-panel \.chat-composer-dock\s*\{[^}]*height:\s*auto/s)
    expect(css).toMatch(/\.chat-overlay-panel \.chat-composer-dock\s*\{[^}]*flex:\s*none/s)
    expect(css).toMatch(/\.chat-overlay-panel \.chat-composer-dock\s*\{[^}]*margin-top:\s*auto/s)
    expect(css).toMatch(/\.chat-overlay-panel \.chat-pane\s*\{[^}]*flex:\s*1 1 0/s)
    expect(css).toMatch(/\.chat-overlay-panel \.chat-pane\s*\{[^}]*min-height:\s*0/s)
    expect(css).toMatch(/\.chat-overlay-panel \.composer-editor\s*\{[^}]*max-height:\s*min\(calc\(8 \* 28px\), 35dvh\)/s)
    expect(css).toMatch(/\.composer-editor\s*\{[^}]*min-height:\s*0/s)
    expect(css).toMatch(/\.composer-editor\s*\{[^}]*max-height:\s*min\(calc\(8 \* 28px\), 35vh\)/s)
    expect(css).toMatch(/\.composer-editor\s*\{[^}]*max-height:\s*min\(calc\(8 \* 28px\), 35dvh\)/s)
    expect(css).toMatch(/\.composer-editor\s*\{[^}]*overflow-x:\s*hidden/s)
    expect(css).toMatch(/\.composer-editor\s*\{[^}]*overflow-y:\s*auto/s)
    expect(css).toMatch(/\.composer-editor\s*\{[^}]*overscroll-behavior:\s*contain/s)
    expect(css).toMatch(/\.composer-pill\.is-expanded \.composer-pill-row,\s*\n\.composer-pill\.has-chips \.composer-pill-row\s*\{[^}]*grid-template-rows:\s*minmax\(0, auto\) auto/s)
    expect(css).toMatch(/\.composer-inbox-list\s*\{[^}]*max-height:\s*min\(160px, 24dvh\)/s)
    expect(css).toMatch(/\.composer-inbox-list\s*\{[^}]*overflow-y:\s*auto/s)
    expect(css).toMatch(/\.chat-overlay-panel \.chat-composer-dock\s*\{[^}]*padding:\s*0/s)
    expect(css).toMatch(/\.chat-overlay-panel \.chat-composer-dock\s*\{[^}]*background:\s*transparent/s)
    expect(css).toMatch(/\.composer-pill\s*\{[^}]*border:\s*var\(--biu-stroke-width\) solid var\(--biu-color-border\)/s)
    expect(css).toMatch(/\.composer-pill\s*\{[^}]*box-shadow:\s*none/s)
    expect(css).toMatch(/\.chat-overlay-panel \.composer-pill\s*\{[^}]*border:\s*var\(--biu-stroke-width\) solid var\(--biu-color-border\)/s)
    expect(css).toMatch(/\.chat-overlay-panel\.is-compose-only \.chat-pane \.chat-composer-dock\s*\{[^}]*background:\s*transparent/s)
    expect(css).toMatch(/\.chat-pane \.chat-composer-dock\s*\{[^}]*z-index:\s*10/s)
    expect(css).toMatch(/\.chat-pane-embed\s*\{[^}]*background:\s*var\(--biu-color-bg\)/s)
    expect(css).not.toMatch(/\.chat-overlay-panel\.is-autohide/)
    expect(css).toMatch(/\.composer-pill/)
    expect(css).toMatch(/\.composer-pill\s*\{[^}]*background:\s*var\(--biu-color-bg-subtle\)/s)
    expect(css).not.toMatch(/\.composer-pill\s*\{[^}]*backdrop-filter:\s*blur/s)
    expect(css).not.toMatch(/\.composer-pill\s*\{[^}]*background:\s*rgba\(255,\s*255,\s*255,\s*0\.1\)/s)
    expect(css).toMatch(/\.composer-pill\.has-chips[\s\S]*border-radius:\s*var\(--biu-radius-lg\)/)
  })

  it('uses tag tones for pick chips and renders approval card + overlay thread toggle in ApprovalsRail', () => {
    const css = cssBundle()
    expect(css).not.toMatch(/project-chip-clear-ctx/)
    expect(css).not.toMatch(/\.project-chip-hist-bar/)
    expect(css).toMatch(/\.composer-plus\s*\{[^}]*background:\s*var\(--biu-color-bg-muted\)/s)
    expect(css).toMatch(/\.composer-plus\s*\{[^}]*color:\s*var\(--biu-color-icon-active\)/s)
    expect(css).toMatch(/\.composer-model-trigger\s*\{[^}]*color:\s*var\(--biu-color-text\)/s)
    expect(css).toMatch(/\.composer-model-trigger svg\s*\{[^}]*color:\s*var\(--biu-color-icon\)/s)
    expect(css).toMatch(/\.project-chip\s*\{[^}]*color:\s*var\(--biu-color-icon-active\)/s)
    expect(css).toMatch(/\.project-chip\s*\{[^}]*background:\s*var\(--biu-color-bg-muted\)/s)
    expect(css).toMatch(/\.dock-icon-btn\s*\{[^}]*color:\s*var\(--biu-color-icon-active\)/s)
    expect(css).toMatch(/\.dock-icon-btn\s*\{[^}]*background:\s*var\(--biu-color-bg-muted\)/s)
    expect(css).toMatch(/\.dock-icon-btn\.is-active\s*\{[^}]*background:\s*var\(--biu-color-emphasis-muted\)/s)
    expect(css).toMatch(/\.project-chip\s*\{[^}]*border:\s*var\(--biu-stroke-width\) solid var\(--biu-color-border\)/s)
    expect(css).not.toMatch(/\.project-chip\.project-chip-clear-ctx\s*\{[^}]*border:\s*var\(--biu-stroke-width\) solid #d9730d/s)
    expect(css).not.toMatch(/\.project-chip\.project-chip-pick-toggle\s*\{[^}]*border:\s*var\(--biu-stroke-width\) solid var\(--biu-color-emphasis\)/s)
    expect(css).toMatch(
      /\.project-chip\.project-chip-follow-toggle\.is-active:hover:not\(:disabled\)\s*\{[^}]*border-color:\s*var\(--biu-color-border\)/s,
    )
    expect(css).toMatch(/\.project-chip\.project-chip-pick-toggle:hover:not\(:disabled\)/)
    expect(css).toMatch(/\.project-chip\.project-chip-pick-toggle\.is-active[\s\S]*?color:\s*var\(--biu-color-emphasis\)/)
    expect(css).toMatch(/\.project-chip\.project-chip-follow-toggle:hover:not\(:disabled\)/)
    expect(css).toMatch(/\.project-chip\.project-chip-follow-toggle\.is-active[\s\S]*?color:\s*var\(--biu-color-emphasis\)/)
    expect(css).toMatch(/\[data-dock-tip-at='ne'\]::after/)
    expect(css).toMatch(/\.dock-approval-card\s*\{[^}]*min-height:\s*148px/s)
    expect(css).toMatch(/\.dock-approval-card-actions\s*\{[^}]*position:\s*absolute/s)
    expect(css).toMatch(/\.dock-approval-card-actions\s*\{[^}]*right:\s*12px/s)
    expect(css).toMatch(/\.dock-approval-card-actions\s*\{[^}]*bottom:\s*8px/s)
    expect(css).toMatch(/\.composer-tool-chip\.is-pick,\s*\n\.user-pick-chip\s*\{[^}]*--biu-tag/s)

    // PickChip uses tagTone(canonicalPickKind(kind)) and exposes removable .biu-tag-x
    expect(pickKindTone('file')).toBe(tagTone(canonicalPickKind('file')))
    const onRemove = vi.fn()
    const demoPick = filePickFromPath('/tmp/demo.txt')
    expect(demoPick).not.toBeNull()
    const chipView = render(
      createElement(PickChip, {
        pick: demoPick!,
        onRemove,
      }),
    )
    const removeBtn = chipView.container.querySelector<HTMLButtonElement>('.biu-tag-x')
    expect(removeBtn).toBeTruthy()
    fireEvent.click(removeBtn!)
    expect(onRemove).toHaveBeenCalledTimes(1)
    cleanup()

    // ApprovalsRail renders approval card with mark/head/actions and overlay thread toggle (without dock mascot)
    setChatOverlay(true)
    const sessionView = makeSessionView({
      approvals: [{ id: 'ap-1', name: 'bash', args: { command: 'ls' } }],
    })
    const prevFetch = globalThis.fetch
    globalThis.fetch = (async () => new Response(JSON.stringify({ agentMode: 'standard' }), { status: 200 })) as typeof fetch
    try {
      const railView = render(
        createElement(
          MemoryRouter,
          null,
          createElement(ApprovalsRail, {
            sessionView,
            useSessionView: bindSessionView(sessionView),
            renderSlot: (name: string) =>
              name === 'header-tools' ? createElement('span', { 'data-testid': 'hdr-tool' }, 'H') : null,
          }),
        ),
      )
      expect(railView.container.querySelector('.dock-approval-mark[data-dock-tip="待确认"][data-dock-tip-at="ne"]')).toBeTruthy()
      expect(railView.container.querySelector('.dock-approval-card-head')).toBeTruthy()
      expect(railView.container.querySelector('.dock-approval-card-actions')).toBeTruthy()
      expect(railView.container.textContent).not.toContain('待确认工具 · 先处理后再发')
      expect(railView.container.querySelector('.project-chip-clear-ctx')).toBeNull()
      expect(railView.container.querySelector('.project-chip-hist-bar')).toBeNull()
      expect(screen.queryByTestId('brand-corner-mascot')).toBeNull()
      const toggleBtn = screen.getByTestId('chat-overlay-thread-toggle')
      expect(getOverlayThread()).toBe(false)
      fireEvent.click(toggleBtn)
      expect(getOverlayThread()).toBe(true)
    } finally {
      globalThis.fetch = prevFetch
    }
  })

  it('defines the chrome palette tokens and derives the pick highlight from them', () => {
    const css = cssBundle()
    expect(css).toMatch(/--biu-color-bg:\s*[^;]+;/)
    expect(css).toMatch(/--biu-color-text-placeholder:\s*[^;]+;/)
    expect(css).toMatch(/::placeholder\s*\{[^}]*color:\s*var\(--biu-color-text-placeholder\)/)
    expect(css).toMatch(/--biu-color-bg-subtle:\s*[^;]+;/)
    expect(css).toMatch(/--biu-color-bg-hover:\s*[^;]+;/)
    expect(css).toMatch(/--biu-color-text-muted:\s*[^;]+;/)
    expect(css).toMatch(/--biu-color-text:\s*[^;]+;/)
    expect(css).toMatch(/--biu-color-emphasis:\s*[^;]+;/)
    expect(css).toMatch(/--biu-color-emphasis-muted:\s*color-mix\(in srgb,[^;]+\d+%, transparent\);/)
    expect(css).toMatch(/--biu-color-emphasis-border:\s*color-mix\(in srgb,[^;]+\d+%, transparent\);/)
    expect(css).toMatch(/\.pick-overlay-box[\s\S]*background:\s*var\(--biu-color-emphasis-muted\)/)
    expect(css).toMatch(/\.pick-overlay-marquee[\s\S]*background:\s*var\(--biu-color-emphasis-muted\)/)
  })

  it('keeps tool status colors independent and renders UsageInline rings with CSS token tracks', () => {
    const css = cssBundle()
    expect(css).not.toMatch(/\.project-chip-hist-bar/)
    expect(css).toMatch(/\.chat-pane\s*\{[^}]*--biu-color-ok:\s*var\(--biu-color-ink-green\)/s)
    expect(css).toMatch(/\.chat-pane\s*\{[^}]*--biu-color-danger:\s*var\(--biu-color-ink-red\)/s)
    expect(css).toMatch(/\.tool-call-status\.is-ok\s*\{[^}]*color:\s*var\(--biu-color-ink-green\)/s)
    expect(css).not.toMatch(/\.tool-call-status\.is-ok\s*\{[^}]*color-mix\(in srgb, var\(--biu-color-ink-green\) 22%, transparent\)/s)
    expect(css).toMatch(/\.tool-call-status\.is-fail\s*\{[^}]*color:\s*var\(--biu-color-ink-red\)/s)
    expect(css).not.toMatch(/\.tool-call-status\.is-fail\s*\{[^}]*color-mix\(in srgb, var\(--biu-color-ink-red\) 22%, transparent\)/s)
    expect(css).toMatch(/\.tool-call-chevron\.is-ok\s*\{[^}]*color:\s*var\(--biu-color-ink-green\)/s)
    expect(css).toMatch(/\.tool-call-chevron\.is-fail\s*\{[^}]*color:\s*var\(--biu-color-ink-red\)/s)
    expect(css).not.toMatch(/\.tool-call-head\.is-open\.is-ok::before/)
    expect(css).not.toMatch(/\.tool-call-head\.is-open\.is-fail::before/)
    expect(css).toMatch(/\.tool-call-tools\s*\{[^}]*width:\s*0/s)
    expect(css).toMatch(/\.tool-call-head:hover \.tool-call-tools[\s\S]*width:\s*auto/)
    expect(css).toMatch(/\.tool-call-inspect\s*\{[^}]*color:\s*var\(--biu-color-icon-muted\)/s)
    expect(css).toMatch(/\.tool-call-head:hover \.tool-call-chars[\s\S]*display:\s*none/)
    expect(css).toMatch(/\.traj-usage-ring\.is-cache\s*\{[^}]*color:\s*var\(--biu-color-ink-green\)/s)
    expect(css).toMatch(/\.traj-usage-ring\.is-hist\s*\{[^}]*color:\s*var\(--biu-color-warning\)/s)
    expect(css).toMatch(/\.traj-usage-ring\.is-ctx\s*\{[^}]*color:\s*var\(--biu-color-danger\)/s)
    expect(css).toMatch(/:root \{[^}]*--biu-color-usage-cache: color-mix\(in srgb, var\(--biu-color-ink-green\) 22%, transparent\)/)
    expect(css).toMatch(/:root \{[^}]*--biu-color-usage-hist: color-mix\(in srgb, var\(--biu-color-ink-orange\) 22%, transparent\)/)
    expect(css).toMatch(/\.chat-assistant-action\s*\{[^}]*color:\s*var\(--biu-color-icon\)/s)
    expect(css).toMatch(/\.chat-reply-meta-icon\s*\{[^}]*color:\s*var\(--biu-color-icon\)/s)
    expect(css).toMatch(/html\.dark \.chat-pane\s*\{[^}]*--biu-color-icon:\s*var\(--biu-color-icon\)/s)
    expect(css).toMatch(/html\.dark \.chat-pane\s*\{[^}]*--biu-color-ok:\s*#1fac60/s)
    expect(css).toMatch(/html\.dark \.chat-overlay-panel\s*\{[^}]*--biu-color-icon:\s*var\(--biu-color-icon\)/s)
    expect(css).toMatch(/html\.dark \.chat-overlay-panel\s*\{[^}]*--biu-color-ok:\s*#1fac60/s)
    expect(css).toMatch(/html\.dark \.traj-usage-ring\.is-cache[\s\S]*color:\s*var\(--biu-color-ok\)/)
    expect(css).toMatch(/html\.dark \.traj-usage-ring\.is-hist\s*\{[^}]*color:\s*var\(--biu-color-warning\)/s)
    expect(css).toMatch(/html\.dark \.tool-call-status\.is-fail[\s\S]*color:\s*var\(--biu-color-danger\)/)
    expect(css).toMatch(/\.chat-dock-toolbar-mid\s*\{[^}]*left:\s*50%/s)
    expect(css).toMatch(/\.chat-dock-toolbar-mid\s*\{[^}]*transform:\s*translate\(-50%, -50%\)/s)
    expect(css).not.toMatch(/\.chat-dock-toolbar-mid\s*\{[^}]*flex:\s*1 1 0/s)
    expect(css).toMatch(/\.chat-dock-toolbar-start,\s*\n\.chat-dock-toolbar-end\s*\{[^}]*flex:\s*1 1 0/s)
    expect(css).toMatch(/\.chat-dock-toolbar\s*\{[^}]*container-type:\s*inline-size/s)
    expect(css).toMatch(/@container chat-dock \(max-width: 560px\)/)
    expect(css).toMatch(/\[data-stat\]:not\(\[data-stat='usage'\]\)/)
    expect(css).not.toMatch(/@media \(max-width: 720px\) \{\s*\n\s*\.chat-dock-toolbar-mid \[data-stat='step'\]/)
    expect(css).toMatch(
      /\.app-shell-agent\.is-inspector-open \[data-testid="agent-center"\] \.chat-composer-dock\s*\{[^}]*padding-right:\s*var\(--biu-pad-page\)/s,
    )
    expect(css).toMatch(
      /\.app-shell-agent\.is-inspector-open \[data-testid="agent-center"\] \.composer-pill\s*\{[^}]*min-width:\s*0/s,
    )
    expect(css).toMatch(/\.composer-pill\s*\{[^}]*min-width:\s*420px/s)
    expect(css).toMatch(/\.chat-overlay-panel \.composer-pill\s*\{[^}]*min-width:\s*420px/s)
    expect(css).toMatch(/\.chat-overlay-panel\s*\{[^}]*min-width:\s*420px/s)
    expect(css).toMatch(/\.chat-overlay-panel\.is-compose-only\s*\{[^}]*min-width:\s*420px/s)

    const prevFetch = globalThis.fetch
    globalThis.fetch = (async () => new Response(JSON.stringify({ contextWindow: '200k' }), { status: 200 })) as typeof fetch
    try {
      const usageView = render(
        createElement(UsageInline, {
          usage: { inputTokens: 10000, outputTokens: 500, cacheReadTokens: 4000, histPct: 0.5 },
        }),
      )
      const ctxRing = usageView.container.querySelector('.traj-usage-ring.is-ctx')
      const histRing = usageView.container.querySelector('.traj-usage-ring.is-hist')
      const cacheRing = usageView.container.querySelector('.traj-usage-ring.is-cache')
      expect(ctxRing?.querySelector('circle[stroke="var(--biu-color-usage-ctx)"]')).toBeTruthy()
      expect(histRing?.querySelector('circle[stroke="var(--biu-color-usage-hist)"]')).toBeTruthy()
      expect(cacheRing?.querySelector('circle[stroke="var(--biu-color-usage-cache)"]')).toBeTruthy()
      expect(ctxRing?.querySelector('circle[stroke="currentColor"]')).toBeTruthy()
      expect(usageView.container.querySelector('[style*="color"]')).toBeNull()
    } finally {
      globalThis.fetch = prevFetch
    }
  })

  it('paints inspector trajectory and usage on the same sidebar token as the left rail', () => {
    const css = cssBundle()
    expect(css).toMatch(/\.traj-root\s*\{[^}]*background:\s*var\(--biu-color-bg-subtle\)/s)
    expect(css).toMatch(/\[data-testid='session-inspector'\] \.usage-panel\s*\{[^}]*background:\s*var\(--biu-color-bg\)/s)
    expect(css).toMatch(/\.session-inspector\s*\{[^}]*background:\s*var\(--biu-color-bg\)/s)
    expect(css).toMatch(/\.session-inspector \.app-side-bar-head\s*\{[^}]*background:\s*var\(--biu-color-bg\)/s)
    expect(css).toMatch(/\[data-testid='session-inspector'\] \.traj-root[\s\S]*background:\s*var\(--biu-color-bg-subtle\)/)
  })

  it('keeps pick chips from inheriting the composer line-height', () => {
    const css = cssBundle()
    expect(css).toMatch(/\.composer-inline-chip\s*\{[^}]*align-items:\s*center/s)
    expect(css).toMatch(/\.composer-inline-chip\s*\{[^}]*vertical-align:\s*middle/s)
    expect(css).toMatch(/\.composer-inline-chip\s*\{[^}]*line-height:\s*1/s)
    expect(css).toMatch(/\.composer-tool-chip\.is-pick,\s*\n\.user-pick-chip\s*\{[^}]*line-height:\s*var\(--biu-space-5\)/s)
    expect(css).toMatch(/\.composer-tool-chip\.is-pick\s*>\s*span\.pick-chip-lines,\s*\n\.user-pick-chip\s*>\s*span\.pick-chip-lines\s*\{[^}]*flex:\s*none/s)
    expect(css).toMatch(/\.composer-tool-chip\.is-pick\s*>\s*span\.pick-chip-lines,\s*\n\.user-pick-chip\s*>\s*span\.pick-chip-lines\s*\{[^}]*min-width:\s*max-content/s)
    expect(css).toMatch(/\.pick-kind-icon\s*\{[^}]*display:\s*block/s)
    expect(css).toMatch(
      /\.composer-pill\.has-chips \.composer-tiptap p,\s*\n\.composer-tiptap\.is-readonly p \{\s*line-height:\s*1\.45/,
    )
  })

  it('configures Tiptap composer extensions with inline pickChip and mention nodes', () => {
    const exts = composerDocExtensions()
    const names = exts.map((ext) => ext.name)
    expect(names).toContain('pickChip')
    expect(names).toContain('mention')
    expect(COMPOSER_PASTE_PICK_CHARS).toBeGreaterThanOrEqual(100)
    expect(composerEditorReady(null)).toBe(false)
    expect(composerEditorReady(undefined)).toBe(false)
  })

  it('reserves symmetric horizontal safe gutter in agent-center so the left outline tick rail never overlaps messages or composer', () => {
    const css = cssBundle()
    expect(css).toMatch(
      /@container agent-center \(max-width: 960px\)\s*\{\s*\.chat-stage,\s*\.chat-composer-dock,\s*\[data-testid="agent-stage-usage"\]\s*\{[^}]*--biu-pad-page:\s*clamp\(32px,\s*calc\(\(100cqi - 640px\) \/ 2\),\s*80px\)/s,
    )
  })

  it('reserves symmetric horizontal safe gutter in channel stage so the floating avatar rail never covers messages', () => {
    const css = cssBundle()
    expect(css).toMatch(
      /\[data-testid="channel-stage"\] \[data-testid="agent-center"\]\[data-has-floating-rail="true"\] \.chat-stage,\s*\n\[data-testid="channel-stage"\] \[data-testid="agent-center"\]\[data-has-floating-rail="true"\] \.chat-composer-dock\s*\{[^}]*padding-left:\s*62px;[^}]*padding-right:\s*62px/s,
    )
    expect(css).toMatch(
      /\[data-testid="channel-stage"\] \[data-testid="agent-center"\]\[data-has-floating-rail="true"\] \.composer-pill\s*\{[^}]*min-width:\s*0/s,
    )
  })

  it('switches composer-pill to 2-row rounded card inside narrow split panes so it never turns circular or overflows', () => {
    const css = cssBundle()
    expect(css).toMatch(/\.composer-stack\s*\{[^}]*container-type:\s*inline-size;[^}]*container-name:\s*composer/s)
    expect(css).toMatch(/@container composer \(max-width: 440px\)\s*\{[\s\S]*\.composer-pill,\s*\n\s*\.chat-overlay-panel \.composer-pill\s*\{[^}]*min-width:\s*0;[^}]*max-width:\s*100%;/s)
    expect(css).toMatch(/@container composer \(max-width: 360px\)\s*\{[\s\S]*border-radius:\s*16px/)
    expect(css).toMatch(/@container composer \(max-width: 360px\)[\s\S]*"editor editor editor"[\s\S]*"plus \. right"/)
    expect(css).toMatch(/@container composer \(max-width: 360px\)[\s\S]*\.composer-pill-right\s*\{[^}]*min-width:\s*0/s)
    // Narrow composer must NOT clip .composer-model-pop with overflow: hidden on .composer-pill-right
    const narrowBlock = css.match(/@container composer \(max-width: 360px\)\s*\{[\s\S]*?\n\}/)?.[0] ?? ''
    const narrowRight = narrowBlock.match(/\.composer-pill-right\s*\{[^}]*\}/)?.[0] ?? ''
    expect(narrowRight).toMatch(/overflow:\s*visible/)
    expect(narrowRight).not.toMatch(/overflow:\s*hidden/)
    expect(narrowBlock).toMatch(/\.composer-model-trigger\s*\{[^}]*overflow:\s*hidden/s)
    expect(css).toMatch(/\.composer-tiptap p\.is-empty::before,[\s\S]*white-space:\s*nowrap/)

    // Behavioral check on editorWrapsInCompactRow
    const form = document.createElement('form')
    const editorDom = document.createElement('div')
    Object.defineProperty(form, 'clientWidth', { value: 0, configurable: true })
    expect(editorWrapsInCompactRow(form, editorDom)).toBe(false)

    // Narrow form where remaining editor width < 80px wraps into 2 rows
    Object.defineProperty(form, 'clientWidth', { value: 180, configurable: true })
    expect(editorWrapsInCompactRow(form, editorDom)).toBe(true)

    // Wide single-line form stays compact
    Object.defineProperty(form, 'clientWidth', { value: 420, configurable: true })
    Object.defineProperty(editorDom, 'scrollHeight', { value: 28, configurable: true })
    expect(editorWrapsInCompactRow(form, editorDom)).toBe(false)
  })

  it('aligns embedded detail-page composer level and transparent dock style with primary chat composer', () => {
    const css = cssBundle()
    expect(css).toMatch(/\.chat-pane-embed-composer\s*\{[^}]*padding:\s*0 0 calc\(1rem \+ 5px\);/s)
    expect(css).toMatch(/\.chat-pane-embed-composer\s*\{[^}]*background:\s*transparent;/s)
    expect(css).toMatch(/\.chat-pane-embed-composer\s*\{[^}]*pointer-events:\s*none;/s)
    expect(css).toMatch(/\.chat-pane-embed-composer\s*\{[^}]*font-size:\s*var\(--biu-chat-ui-font-size\);/s)
    expect(css).not.toMatch(/\.chat-pane-embed-composer\s*\{[^}]*linear-gradient/s)
    expect(css).toMatch(
      /\.session-inspector \.chat-pane-embed-composer\s*\{[^}]*padding-bottom:\s*max\(0px,\s*calc\(1rem \+ 5px - var\(--brand-corner-clearance,\s*1\.25rem\)\)\);/s,
    )
    expect(css).toMatch(
      /\.session-inspector:has\(> \.brand-corner-cluster\) \.chat-pane-embed-composer\s*\{[^}]*padding-right:\s*max\(0px,\s*calc\(64px - max\(var\(--biu-pad-page\),\s*var\(--fsdb-side-min,\s*52px\)\)\)\);/s,
    )
  })
})
