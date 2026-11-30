import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const shell = readFileSync(resolve(import.meta.dirname, './index.tsx'), 'utf8')
const inspector = readFileSync(resolve(import.meta.dirname, './session-inspector.tsx'), 'utf8')

describe('panel collapse chevrons follow panel state and shell layout', () => {
  it('flips inspector toggle and overlay close chevrons when layout is inspector-left', () => {
    expect(shell).toMatch(/const inspectorOnLeft = readLayout\(\) === 'inspector-left'/)
    expect(shell).toMatch(
      /\(inspectorOnLeft \? !inspectorOpen : inspectorOpen\) \?\s*\(\s*<ChevronDoubleRightIcon[\s\S]*:\s*\(\s*<ChevronDoubleLeftIcon/,
    )
    expect(inspector).toMatch(/const inspectorOnLeft = readLayout\(\) === 'inspector-left'/)
    expect(inspector).toMatch(
      /inspectorOnLeft \?\s*\(\s*<ChevronDoubleLeftIcon[\s\S]*:\s*\(\s*<ChevronDoubleRightIcon/,
    )
  })

  it('allows collapsing and expanding the right chat pane when layout is inspector-left', () => {
    expect(shell).toMatch(/const canCollapseChat = inspectorOnLeft && inspectorVisible && !inspectorOverlay/)
    expect(shell).toMatch(/data-testid="chat-pane-collapse"/)
    expect(shell).toMatch(/is-chat-collapsed/)
    expect(inspector).toMatch(/data-testid="chat-pane-expand"/)
    expect(inspector).toMatch(/data-testid="inspector-sidebar-expand"/)
  })

  it('opens the inspector rail even when no tab is selected yet', () => {
    expect(shell).toMatch(/const inspectorVisible = inspectorOpen/)
    expect(shell).not.toMatch(/inspectorVisible = inspectorOpen && inspectorTabCount/)
    expect(shell).not.toMatch(/inspectorTabCount > 0/)
  })

  it('declares inspector persist helpers once (no duplicate onOpen)', () => {
    const persistBlock = shell.match(
      /const persist = \(next: boolean\) => applyInspector\(next\)[\s\S]*?window\.addEventListener\('biu:inspector-toggle', onToggle\)/,
    )
    expect(persistBlock?.[0]).toBeTruthy()
    expect(persistBlock?.[0].match(/const onOpen =/g)?.length).toBe(1)
    expect(persistBlock?.[0]).toContain('const persist = (next: boolean)')
    expect(persistBlock?.[0]).toContain('const onClose = () => persist(false)')
    expect(persistBlock?.[0]).toContain('inspectorOpenRef.current')
  })
})
