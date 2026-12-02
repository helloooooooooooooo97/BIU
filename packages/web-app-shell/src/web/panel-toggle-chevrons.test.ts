import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const shell = readFileSync(resolve(import.meta.dirname, './index.tsx'), 'utf8')
const inspector = readFileSync(resolve(import.meta.dirname, './session-inspector.tsx'), 'utf8')
const channelView = readFileSync(resolve(import.meta.dirname, '../../../core-chat/src/web/channel-view.tsx'), 'utf8')

describe('always-open workbench and chat close X button', () => {
  it('keeps workbench always open without close-workbench toggle buttons', () => {
    expect(shell).toMatch(/const inspectorOpen = true/)
    expect(shell).not.toMatch(/data-testid="inspector-toggle"/)
    expect(inspector).not.toMatch(/data-testid="inspector-overlay-close"/)
  })

  it('uses XMarkIcon (×) to close the chat pane in both agent and channel headers', () => {
    expect(shell).toMatch(/const canCollapseChat = inspectorVisible && !inspectorOverlay/)
    expect(shell).toMatch(/data-testid="chat-pane-collapse"[\s\S]*?<XMarkIcon/)
    expect(shell).toMatch(/is-chat-collapsed/)
    expect(channelView).toMatch(/data-testid="chat-pane-collapse"[\s\S]*?<XMarkIcon/)
    expect(inspector).toMatch(/data-testid="chat-pane-expand"/)
    expect(inspector).toMatch(/data-testid="inspector-sidebar-expand"/)
  })

  it('routes workbench URLs directly via SessionInspector props', () => {
    expect(shell).toMatch(/locationPathname=\{location\.pathname\}/)
    expect(shell).toMatch(/onNavigate=\{navigate\}/)
    expect(shell).toMatch(/new WorkbenchService\(ctx\)/)
  })
})
