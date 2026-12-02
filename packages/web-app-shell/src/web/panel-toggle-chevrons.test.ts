import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const shell = readFileSync(resolve(import.meta.dirname, './index.tsx'), 'utf8')
const inspector = readFileSync(resolve(import.meta.dirname, './session-inspector.tsx'), 'utf8')
const channelView = readFileSync(resolve(import.meta.dirname, '../../../core-chat/src/web/channel-view.tsx'), 'utf8')

describe('closable workbench (× next to ⋯) and chat collapse chevrons (»)', () => {
  it('places a close workbench × button right next to ⋯ in the workbench header', () => {
    expect(inspector).toMatch(/data-testid="workbench-close"[\s\S]*?<XMarkIcon/)
    expect(shell).toMatch(/onCloseWorkbench=\{closeWorkbench\}/)
    expect(shell).toMatch(/setInspectorOpen\(next\)/)
  })

  it('uses ChevronDoubleRightIcon (») to collapse chat and restores inspector-toggle when workbench is closed', () => {
    expect(shell).toMatch(/const canCollapseChat = inspectorVisible && !inspectorOverlay/)
    expect(shell).toMatch(/data-testid="chat-pane-collapse"[\s\S]*?<ChevronDoubleRightIcon/)
    expect(shell).toMatch(/data-testid="inspector-toggle"/)
    expect(shell).toMatch(/is-chat-collapsed/)
    expect(channelView).toMatch(/<ChevronDoubleRightIcon/)
    expect(inspector).not.toMatch(/data-testid="chat-pane-expand"/)
    expect(inspector).toMatch(/data-testid="inspector-sidebar-expand"/)
  })

  it('routes workbench URLs directly via SessionInspector props without auto-expanding collapsed chat', () => {
    expect(shell).toMatch(/locationPathname=\{location\.pathname\}/)
    expect(shell).toMatch(/onNavigate=\{navigate\}/)
    expect(shell).toMatch(/new WorkbenchService\(ctx\)/)
    expect(shell).toMatch(/if \(isWorkbenchAppPath\(location\.pathname\)\) return/)
    expect(shell).toMatch(/const sidebarExpandOnWorkbench = leftHidden && inspectorVisible && !inspectorOverlay && \(inspectorOnLeft \|\| chatHidden\)/)
    expect(shell).toMatch(/leftHidden=\{sidebarExpandOnWorkbench\}/)
    expect(shell).toMatch(/leftHidden=\{sidebarExpandOnChat\}/)
  })
})
