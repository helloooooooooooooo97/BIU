// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, render } from '@testing-library/react'
import { AcpCliIcon, resolveAcpCliIconKey } from './acp-cli-icon.tsx'

afterEach(() => cleanup())

describe('acp-cli-icon biu', () => {
  it('resolves BIU preset and command to the biu key', () => {
    expect(resolveAcpCliIconKey('biu')).toBe('biu')
    expect(resolveAcpCliIconKey('biu-cli')).toBe('biu')
    expect(resolveAcpCliIconKey(null, 'biu attach ag-1')).toBe('biu')
    expect(resolveAcpCliIconKey(null, '/usr/local/bin/biu')).toBe('biu')
    expect(resolveAcpCliIconKey('gemini')).toBe('gemini')
  })

  it('renders the BIU official brand mark tagged with data-acp-icon="biu"', () => {
    const { container } = render(<AcpCliIcon preset="biu" size={16} />)
    const wrapper = container.querySelector('[data-acp-icon="biu"]')
    expect(wrapper).not.toBeNull()
    expect(wrapper?.querySelector('[data-biu-official-avatar="brand-mark"]')).not.toBeNull()
  })
})
