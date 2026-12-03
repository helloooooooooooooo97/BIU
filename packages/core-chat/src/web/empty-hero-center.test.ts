/** @vitest-environment jsdom */
import { createElement } from 'react'
import { MemoryRouter } from 'react-router-dom'
import { cleanup, render, screen } from '@testing-library/react'
import { bindSessionView, type SessionViewService, type SessionViewState } from '@biu/web-session-view'
import { afterEach, describe, expect, it } from 'vitest'
import { ChatThread } from './thread.tsx'

afterEach(() => {
  cleanup()
})

function makeEmptySessionView(): SessionViewService {
  const state = {
    sessionId: 'empty-1',
    sessions: [],
    nodes: [],
    trajectory: [],
    inbox: [],
    pending: false,
    switchingSession: false,
    hasMoreOlder: false,
    loadingOlder: false,
    busySessions: {},
  } as unknown as SessionViewState
  return {
    subscribe: () => () => undefined,
    get: () => state,
  } as unknown as SessionViewService
}

describe('empty chat has no center mascot', () => {
  it('renders chat-empty placeholder without EmptyHero or Need a hand copy', () => {
    const sessionView = makeEmptySessionView()
    const view = render(
      createElement(
        MemoryRouter,
        null,
        createElement(ChatThread, {
          sessionView,
          useSessionView: bindSessionView(sessionView),
          renderSlot: () => null,
        }),
      ),
    )

    expect(screen.getByTestId('chat-empty')).toBeTruthy()
    expect(view.container.querySelector('.chat-empty-hero')).toBeNull()
    expect(view.container.textContent ?? '').not.toContain('Need a hand')
  })
})
