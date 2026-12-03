/** @vitest-environment jsdom */
import { transformFileSync } from '@babel/core'
import reactCompiler from 'babel-plugin-react-compiler'
import { createElement } from 'react'
import { act, cleanup, render, screen } from '@testing-library/react'
import { Context } from 'cordis'
import { resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import * as slots from './index.ts'
import * as appModules from './app-modules.ts'
import { useSlotEntries } from './use-slots.ts'

afterEach(() => {
  cleanup()
})

function compileWithReact19(relPath: string): string {
  const absPath = resolve(import.meta.dirname, relPath)
  const result = transformFileSync(absPath, {
    parserOpts: { plugins: ['typescript', 'jsx'] },
    plugins: [[reactCompiler, { target: '19' }]],
  })
  return result?.code ?? ''
}

describe('React 19 Compiler compatibility for external-store hooks', () => {
  it('includes the useSyncExternalStore version in useSlotEntries memo guard and re-renders on late fills', async () => {
    const code = compileWithReact19('./use-slots.ts')
    expect(code).toMatch(/useSyncExternalStore\(/)
    // Memo guard around slots.snapshot/list(name) MUST include `version` so late plugin slot fills are not frozen to []
    expect(code).toMatch(/\$\[\d+\]\s*!==\s*version[\s\S]*slots\.list\(name\)/)

    const ctx = new Context()
    await ctx.plugin(slots)
    ctx.slots.fill('root', () => null, { children: { 'demo-slot': { kind: 'list' } } })
    function SlotListProbe() {
      const entries = useSlotEntries(ctx.slots, 'demo-slot')
      return createElement('div', { 'data-testid': 'slot-ids' }, entries.map((e) => e.id).join(','))
    }
    render(createElement(SlotListProbe))
    expect(screen.getByTestId('slot-ids').textContent).toBe('')

    act(() => {
      ctx.slots.fill('demo-slot', () => null, { key: 'late-entry' })
    })
    expect(screen.getByTestId('slot-ids').textContent).toBe('late-entry')
  })

  it('tracks version in bindAppModules and bindAppModulesNavReady and updates live components', async () => {
    const code = compileWithReact19('./app-modules.ts')
    expect(code).toMatch(/version\s*>=\s*0\s*\?\s*source\.list\(\)\s*:\s*\[\]/)
    expect(code).toMatch(/version\s*>=\s*0\s*\?\s*source\.isNavReady\(\)\s*:\s*false/)

    const ctx = new Context()
    await ctx.plugin(appModules)
    const useModules = appModules.bindAppModules(ctx.appModules)
    const useNavReady = appModules.bindAppModulesNavReady(ctx.appModules)

    function AppModulesProbe() {
      const list = useModules()
      const ready = useNavReady()
      return createElement(
        'div',
        { 'data-testid': 'modules-probe', 'data-ready': String(ready) },
        list.map((m) => m.id).join(','),
      )
    }

    render(createElement(AppModulesProbe))
    expect(screen.getByTestId('modules-probe').textContent).toBe('agent')
    expect(screen.getByTestId('modules-probe').getAttribute('data-ready')).toBe('false')

    act(() => {
      ctx.appModules.register({
        id: 'mod-a',
        label: 'Mod A',
        path: '/mod-a',
      })
      ctx.appModules.markNavReady()
    })

    expect(screen.getByTestId('modules-probe').textContent).toBe('agent,mod-a')
    expect(screen.getByTestId('modules-probe').getAttribute('data-ready')).toBe('true')
  })
})
