// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, render } from '@testing-library/react'
import { AcpCliIcon, resolveAcpCliIconKey } from './acp-cli-icon.tsx'
import { AiAvatar, buildAiAvatarDataUrl } from './ai-avatar.tsx'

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

  it('renders Antigravity (agy) icon with pure radial gradients and zero SVG blur filters or masks', () => {
    const { container } = render(<AcpCliIcon preset="agy" size={14} />)
    const svg = container.querySelector('svg[data-acp-icon="agy"]')
    expect(svg).not.toBeNull()
    expect(svg?.querySelectorAll('filter').length).toBe(0)
    expect(svg?.querySelectorAll('feGaussianBlur').length).toBe(0)
    expect(svg?.querySelectorAll('mask').length).toBe(0)
    expect(svg?.querySelectorAll('radialGradient').length).toBeGreaterThanOrEqual(4)
  })

  it('renders AiAvatar and its data URL with pure radial mesh gradients and zero feGaussianBlur filters', () => {
    const { container } = render(<AiAvatar seed="perf-test" size={26} />)
    const svg = container.querySelector('svg[data-ai-avatar="mesh"]')
    expect(svg).not.toBeNull()
    expect(svg?.querySelectorAll('filter').length).toBe(0)
    expect(svg?.querySelectorAll('feGaussianBlur').length).toBe(0)
    expect(svg?.querySelectorAll('radialGradient').length).toBeGreaterThanOrEqual(4)

    const dataUrl = decodeURIComponent(buildAiAvatarDataUrl('obsidian', 'perf-test'))
    expect(dataUrl).toContain('data-biu-theme="obsidian"')
    expect(dataUrl).not.toContain('feGaussianBlur')
    expect(dataUrl).not.toContain('<filter')
  })
})
