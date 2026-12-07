/** @vitest-environment jsdom */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, waitFor } from '@testing-library/react'
import { AI_AVATAR_THEMES } from '@biu/biu-ui/ai-avatar'
import { GROK_COLORS, GROK_SHAPES, type GrokCharacterLike } from './grok-bot-types.ts'
import { GrokBotAvatar } from './grok-bot-avatar.tsx'
import { MASCOT_AVATAR_THEME_ID, buildMascotMesh, mascotAvatarTheme, mascotSwatch } from './mascot-palette.ts'
import { StaticMascotMark, mascotFacialStroke, mascotFill, mascotShapePath } from './static-mascot-mark.tsx'

afterEach(() => {
  cleanup()
})

describe('mascot avatar gradient alignment', () => {
  it('maps every GrokColor to a valid AI_AVATAR_THEMES palette and swatch', () => {
    const themeIds = new Set(AI_AVATAR_THEMES.map((theme) => theme.id))
    for (const color of GROK_COLORS) {
      const themeId = MASCOT_AVATAR_THEME_ID[color]
      expect(themeIds.has(themeId)).toBe(true)
      const theme = mascotAvatarTheme(color)
      expect(theme.id).toBe(themeId)
      expect(mascotFill(color)).toBe(theme.swatch)
      expect(mascotSwatch(color)).toBe(theme.swatch)
    }
  })

  it('builds a deterministic 4-orb mesh matching the aligned AI avatar palette', () => {
    const meshA = buildMascotMesh('orange', 'blob')
    const meshB = buildMascotMesh('orange', 'blob')
    expect(meshA).toEqual(meshB)

    const theme = mascotAvatarTheme('orange')
    expect(meshA.themeId).toBe(theme.id)
    expect(meshA.baseA).toBe(theme.palette[0])
    expect(meshA.baseB).toBe(theme.palette[1])
    expect(meshA.orbs.map((orb) => orb.color)).toEqual(theme.palette.slice(2, 6))
    for (const orb of meshA.orbs) {
      expect(orb.cx).toBeGreaterThanOrEqual(10)
      expect(orb.cx).toBeLessThanOrEqual(90)
      expect(orb.cy).toBeGreaterThanOrEqual(10)
      expect(orb.cy).toBeLessThanOrEqual(90)
      expect(orb.r).toBeGreaterThan(30)
      expect(orb.opacity).toBeGreaterThan(0.5)
    }

    // Different shapes get subtle organic orb variation while keeping the same palette.
    const otherShape = buildMascotMesh('orange', GROK_SHAPES[5]!)
    expect(otherShape.themeId).toBe(meshA.themeId)
    expect(otherShape.orbs.map((o) => o.color)).toEqual(meshA.orbs.map((o) => o.color))
  })

  it('renders StaticMascotMark with clipped mesh gradients, pearl specular glow, and crisp white eyes', () => {
    const html = renderToStaticMarkup(
      <StaticMascotMark identity={{ shape: 'blob', color: 'red', eye: 0 }} size={28} title="Agent" />,
    )
    expect(html).toContain('data-mascot-theme="crimson"')
    expect(html).toContain('<clipPath id="sm-clip-')
    expect(html).toContain('<linearGradient id="sm-base-')
    expect(html).toContain('stop-color="#3b0712"')
    expect(html).toContain('stop-color="#881337"')
    expect(html).toContain('<radialGradient id="sm-orb-0-')
    expect(html).toContain('<radialGradient id="sm-orb-3-')
    expect(html).toContain('<radialGradient id="sm-glow-')
    expect(html).toContain('fill="#ffffff"')
    expect(html).toContain('stroke-opacity="0.16"')
  })

  it('wires the same mesh gradient support into GrokBotAvatar and character.js', async () => {
    const constructed: Array<Record<string, unknown>> = []
    const setMeshGradient = vi.fn()
    const setShape = vi.fn()
    const setColor = vi.fn()
    const setPaused = vi.fn()
    const destroy = vi.fn()

    class FakeGrokCharacter implements GrokCharacterLike {
      paused = true
      last = 0
      _raf = 0
      constructor(_svg: SVGSVGElement, opts: Record<string, unknown>) {
        constructed.push(opts)
      }
      _tick() {}
      setState() {}
      setMode() {}
      setShape(shape: string) { setShape(shape) }
      setColor(color: string, scheme?: string) { setColor(color, scheme) }
      setPaused(p: boolean) { this.paused = p; setPaused(p) }
      setMeshGradient(mesh: unknown) { setMeshGradient(mesh) }
      destroy() { destroy() }
    }

    const prevGeo = window.GROK_GEO
    const prevChar = window.GrokCharacter
    window.GROK_GEO = {} as typeof window.GROK_GEO
    window.GrokCharacter = FakeGrokCharacter as unknown as typeof window.GrokCharacter

    try {
      const view = render(<GrokBotAvatar shape="blob" color="red" size={36} />)
      await waitFor(() => {
        expect(constructed.length).toBe(1)
      })
      expect(constructed[0]?.meshGradient).toEqual(buildMascotMesh('red', 'blob'))

      view.rerender(<GrokBotAvatar shape="gem" color="blue" size={36} />)
      await waitFor(() => {
        expect(setMeshGradient).toHaveBeenCalledWith(buildMascotMesh('blue', 'gem'))
      })
      expect(setShape).toHaveBeenCalledWith('gem')
      expect(setColor).toHaveBeenCalledWith('blue', 'light')
    } finally {
      window.GROK_GEO = prevGeo
      window.GrokCharacter = prevChar
    }

    const charSrc = readFileSync(resolve(import.meta.dirname, '../../../../public/grok-bot/src/character.js'), 'utf8')
    expect(charSrc).toContain('setMeshGradient(mesh)')
    expect(charSrc).toContain('_syncMeshGradient()')
    expect(charSrc).toContain('data-mascot-theme')
  })
})

describe('StaticMascotMark 18-shape fallback geometry', () => {
  it('produces 18 pairwise-distinct, valid closed SVG paths for every GrokShape', () => {
    expect(GROK_SHAPES).toHaveLength(18)
    const seen = new Map<string, string>()
    for (const shape of GROK_SHAPES) {
      const d = mascotShapePath(shape)
      expect(d).toMatch(/^M[\d.\s-]+.*Z$/)
      expect(d).not.toContain('NaN')
      expect(d).not.toContain('Infinity')
      expect(seen.has(d), `shape "${shape}" duplicated path of "${seen.get(d)}"`).toBe(false)
      seen.set(d, shape)
    }
    expect(seen.size).toBe(GROK_SHAPES.length)
  })

  it('renders distinct <path d="..."> silhouettes when GROK_GEO has not loaded', () => {
    const prevGeo = window.GROK_GEO
    window.GROK_GEO = undefined
    try {
      const renderedPaths = new Set<string>()
      for (const shape of GROK_SHAPES) {
        const html = renderToStaticMarkup(
          <StaticMascotMark identity={{ shape, color: 'cyan', eye: 0 }} size={28} title={shape} />,
        )
        const match = html.match(/<clipPath[^>]*><path d="([^"]+)"/)
        expect(match?.[1], `missing clipPath d for shape "${shape}"`).toBeTruthy()
        expect(match?.[1]).toBe(mascotShapePath(shape))
        renderedPaths.add(match![1]!)
      }
      expect(renderedPaths.size).toBe(GROK_SHAPES.length)
    } finally {
      window.GROK_GEO = prevGeo
    }
  })
})

describe('StaticMascotMark contrast-aware facial strokes', () => {
  it('uses a light translucent stroke for dark-bodied themes and a dark stroke for light-bodied themes', () => {
    // Dark mascot bodies (black -> carbon, violet, plus dark slate / midnight custom meshes)
    const darkMeshes = [
      buildMascotMesh('black', 'blob'),
      buildMascotMesh('violet', 'hex'),
      {
        baseA: '#020617',
        baseB: '#0f172a',
        orbs: [
          { cx: 30, cy: 30, r: 50, color: '#1e293b', opacity: 0.9 },
          { cx: 70, cy: 70, r: 50, color: '#334155', opacity: 0.8 },
        ],
      },
      {
        baseA: '#050507',
        baseB: '#111116',
        orbs: [
          { cx: 30, cy: 30, r: 50, color: '#1e3a8a', opacity: 0.85 },
          { cx: 70, cy: 70, r: 50, color: '#172554', opacity: 0.8 },
        ],
      },
    ]

    for (const mesh of darkMeshes) {
      const stroke = mascotFacialStroke(mesh)
      expect(stroke).toMatch(/^rgba\(255,\s*255,\s*255,/)
      expect(stroke).not.toContain('15, 23, 42')
    }

    // Light / vibrant mascot bodies keep a dark translucent stroke for white-eye separation
    for (const color of ['yellow', 'green', 'cyan', 'orange', 'gray'] as const) {
      const stroke = mascotFacialStroke(buildMascotMesh(color, 'blob'))
      expect(stroke).toMatch(/^rgba\(15,\s*23,\s*42,/)
    }
  })

  it('applies contrasting facial strokes on both fallback ellipses and loaded geo eye paths', () => {
    const prevGeo = window.GROK_GEO

    // 1. Fallback ellipses (no GROK_GEO)
    window.GROK_GEO = undefined
    try {
      const darkFallbackHtml = renderToStaticMarkup(
        <StaticMascotMark identity={{ shape: 'shield', color: 'black', eye: 0 }} size={28} title="Dark" />,
      )
      expect(darkFallbackHtml).toContain('stroke="rgba(255, 255, 255, 0.32)"')
      expect(darkFallbackHtml).not.toContain('stroke="rgba(15, 23, 42, 0.22)"')

      const lightFallbackHtml = renderToStaticMarkup(
        <StaticMascotMark identity={{ shape: 'shield', color: 'yellow', eye: 0 }} size={28} title="Light" />,
      )
      expect(lightFallbackHtml).toContain('stroke="rgba(15, 23, 42, 0.22)"')
      expect(lightFallbackHtml).not.toContain('stroke="rgba(255, 255, 255, 0.32)"')

      // 2. Loaded GROK_GEO eye paths
      window.GROK_GEO = {
        Re: 114.27,
        viewBox: { minX: -15, minY: -15, width: 259, height: 259 },
        shapes: {
          blob: { path: mascotShapePath('blob') },
        },
        palette: {
          black: { light: '#000000', dark: '#ffffff' },
          yellow: { light: '#ffaf38', dark: '#ffa31c' },
        },
        eyes: [
          [
            [
              [80, 105],
              [100, 105],
              [100, 130],
              [80, 130],
            ],
            [
              [140, 105],
              [160, 105],
              [160, 130],
              [140, 130],
            ],
          ],
        ],
      }

      const darkGeoHtml = renderToStaticMarkup(
        <StaticMascotMark identity={{ shape: 'blob', color: 'black', eye: 0 }} size={28} title="DarkGeo" />,
      )
      expect(darkGeoHtml).toContain('stroke="rgba(255, 255, 255, 0.32)"')
      expect(darkGeoHtml).not.toContain('stroke="rgba(15, 23, 42, 0.22)"')

      const lightGeoHtml = renderToStaticMarkup(
        <StaticMascotMark identity={{ shape: 'blob', color: 'yellow', eye: 0 }} size={28} title="LightGeo" />,
      )
      expect(lightGeoHtml).toContain('stroke="rgba(15, 23, 42, 0.22)"')
    } finally {
      window.GROK_GEO = prevGeo
    }
  })
})
