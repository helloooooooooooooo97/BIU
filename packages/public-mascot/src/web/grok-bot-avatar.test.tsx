// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest'
import { act, cleanup, render, waitFor } from '@testing-library/react'
import type { GrokCharacterLike } from './grok-bot-types.ts'
import { GrokBotAvatar, eyeColorForScheme } from './grok-bot-avatar.tsx'

type MockBotRecord = {
  opts: Record<string, unknown>
  setShape: Mock<(shape: string) => void>
  setColor: Mock<(color: string, scheme?: string) => void>
  setEyeColor: Mock<(color: string | null) => void>
  setMeshGradient: Mock<(mesh: unknown) => void>
  setPaused: Mock<(v: boolean) => void>
  destroy: Mock<() => void>
}

describe('GrokBotAvatar dark mode awareness', () => {
  let prevGeo: typeof window.GROK_GEO
  let prevChar: typeof window.GrokCharacter
  let instances: MockBotRecord[]

  beforeEach(() => {
    document.documentElement.classList.remove('dark')
    instances = []
    prevGeo = window.GROK_GEO
    prevChar = window.GrokCharacter

    class FakeGrokCharacter implements GrokCharacterLike {
      paused = true
      last = 0
      _raf = 0
      private readonly rec: MockBotRecord

      constructor(_svg: SVGSVGElement, opts: Record<string, unknown> = {}) {
        this.rec = {
          opts,
          setShape: vi.fn<(shape: string) => void>(),
          setColor: vi.fn<(color: string, scheme?: string) => void>(),
          setEyeColor: vi.fn<(color: string | null) => void>(),
          setMeshGradient: vi.fn<(mesh: unknown) => void>(),
          setPaused: vi.fn<(v: boolean) => void>(),
          destroy: vi.fn<() => void>(),
        }
        instances.push(this.rec)
      }

      _tick() {}
      setState() {}
      setMode() {}
      setShape(shape: string) {
        this.rec.setShape(shape)
      }
      setColor(color: string, scheme?: string) {
        this.rec.setColor(color, scheme)
      }
      setEyeColor(color: string | null) {
        this.rec.setEyeColor(color)
      }
      setMeshGradient(mesh: unknown) {
        this.rec.setMeshGradient(mesh)
      }
      setPaused(v: boolean) {
        this.paused = v
        this.rec.setPaused(v)
      }
      destroy() {
        this.rec.destroy()
      }
    }

    window.GROK_GEO = {} as typeof window.GROK_GEO
    window.GrokCharacter = FakeGrokCharacter as unknown as typeof window.GrokCharacter
  })

  afterEach(() => {
    cleanup()
    document.documentElement.classList.remove('dark')
    window.GROK_GEO = prevGeo
    window.GrokCharacter = prevChar
  })

  it('uses light scheme and light eye color when html does not have the dark class', async () => {
    const { container } = render(<GrokBotAvatar shape="blob" color="blue" size={40} />)

    await waitFor(() => {
      expect(instances.length).toBe(1)
    })

    const bot = instances[0]!
    expect(bot.opts.scheme).toBe('light')
    expect(bot.opts.eyeColor).toBe(eyeColorForScheme('light'))
    expect(bot.setColor).toHaveBeenCalledWith('blue', 'light')
    expect(bot.setEyeColor).toHaveBeenCalledWith(eyeColorForScheme('light'))

    const svg = container.querySelector('svg')
    expect(svg?.style.colorScheme).toBe('light')
  })

  it('detects dark mode on initial mount when html.dark is present', async () => {
    document.documentElement.classList.add('dark')
    const { container } = render(<GrokBotAvatar shape="hex" color="black" size={40} />)

    await waitFor(() => {
      expect(instances.length).toBe(1)
    })

    const bot = instances[0]!
    expect(bot.opts.scheme).toBe('dark')
    expect(bot.opts.eyeColor).toBe(eyeColorForScheme('dark'))
    expect(bot.opts.eyeColor).not.toBe('#ffffff')
    expect(bot.setColor).toHaveBeenCalledWith('black', 'dark')
    expect(bot.setEyeColor).toHaveBeenCalledWith(eyeColorForScheme('dark'))

    const svg = container.querySelector('svg')
    expect(svg?.style.colorScheme).toBe('dark')
  })

  it('reacts dynamically to html.dark class toggling via MutationObserver without recreating the bot', async () => {
    const { container, unmount } = render(<GrokBotAvatar shape="gem" color="violet" size={44} />)

    await waitFor(() => {
      expect(instances.length).toBe(1)
    })

    const bot = instances[0]!
    const svg = container.querySelector('svg')
    expect(bot.opts.scheme).toBe('light')
    expect(svg?.style.colorScheme).toBe('light')

    bot.setColor.mockClear()
    bot.setEyeColor.mockClear()

    act(() => {
      document.documentElement.classList.add('dark')
    })

    await waitFor(() => {
      expect(bot.setColor).toHaveBeenCalledWith('violet', 'dark')
    })
    expect(bot.setEyeColor).toHaveBeenCalledWith(eyeColorForScheme('dark'))
    expect(svg?.style.colorScheme).toBe('dark')
    expect(instances.length).toBe(1)

    bot.setColor.mockClear()
    bot.setEyeColor.mockClear()

    act(() => {
      document.documentElement.classList.remove('dark')
    })

    await waitFor(() => {
      expect(bot.setColor).toHaveBeenCalledWith('violet', 'light')
    })
    expect(bot.setEyeColor).toHaveBeenCalledWith(eyeColorForScheme('light'))
    expect(svg?.style.colorScheme).toBe('light')
    expect(instances.length).toBe(1)

    unmount()
    expect(bot.destroy).toHaveBeenCalledTimes(1)
  })
})
