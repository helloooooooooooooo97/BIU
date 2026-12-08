// @vitest-environment jsdom
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import React from 'react'
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { createDefaultPondPluginConfig, type FishRecordView, type PondStatePayload } from '../shared/types.ts'
import {
  createPondAudioEngine,
  readStoredAmbientMuted,
  readStoredAudioMuted,
  type PondSfxKind,
} from './pond-audio.ts'

const mockTriggerSplash = vi.fn()
const mockFlyToPond = vi.fn()
const mockFlyToOverview = vi.fn()

vi.mock('./atoll3d-view.tsx', () => ({
  Atoll3DView: React.forwardRef((_props: unknown, ref: React.ForwardedRef<unknown>) => {
    React.useImperativeHandle(ref, () => ({
      flyToPond: mockFlyToPond,
      flyToOverview: mockFlyToOverview,
      triggerSplash: mockTriggerSplash,
    }))
    return React.createElement('div', { 'data-testid': 'mock-atoll-3d' })
  }),
}))

const mockFetchPondState = vi.fn()
const mockActOnFishApi = vi.fn()

vi.mock('./api.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./api.ts')>()
  return {
    ...actual,
    fetchPondState: (...args: unknown[]) => mockFetchPondState(...args),
    actOnFishApi: (...args: unknown[]) => mockActOnFishApi(...args),
  }
})

import { AgentPondPanel, WORLD3D_STYLES } from './panel.tsx'

function createFakeAudioParam(initial = 0) {
  return {
    value: initial,
    cancelScheduledValues: vi.fn(),
    setValueAtTime: vi.fn(function (this: { value: number }, v: number) {
      this.value = v
    }),
    linearRampToValueAtTime: vi.fn(function (this: { value: number }, v: number) {
      this.value = v
    }),
    exponentialRampToValueAtTime: vi.fn(function (this: { value: number }, v: number) {
      this.value = v
    }),
  }
}

function createMockAudioContextClass() {
  const instances: Array<{
    oscillatorCount: number
    close: ReturnType<typeof vi.fn>
    resume: ReturnType<typeof vi.fn>
  }> = []

  class MockAudioContext {
    sampleRate = 8000
    currentTime = 1
    state: AudioContextState = 'running'
    destination = { connect: vi.fn(), disconnect: vi.fn() }
    oscillatorCount = 0
    resume = vi.fn(async () => {
      this.state = 'running'
    })
    close = vi.fn(async () => {
      this.state = 'closed'
    })

    constructor() {
      instances.push(this)
    }

    createGain() {
      return {
        gain: createFakeAudioParam(1),
        connect: vi.fn(),
        disconnect: vi.fn(),
      }
    }

    createDynamicsCompressor() {
      return {
        threshold: createFakeAudioParam(-8),
        knee: createFakeAudioParam(18),
        ratio: createFakeAudioParam(4),
        attack: createFakeAudioParam(0.005),
        release: createFakeAudioParam(0.15),
        connect: vi.fn(),
        disconnect: vi.fn(),
      }
    }

    createBiquadFilter() {
      return {
        type: 'lowpass' as BiquadFilterType,
        frequency: createFakeAudioParam(350),
        Q: createFakeAudioParam(1),
        connect: vi.fn(),
        disconnect: vi.fn(),
      }
    }

    createBuffer(channels: number, length: number, sampleRate: number) {
      const channelData = Array.from({ length: channels }, () => new Float32Array(length))
      return {
        duration: length / sampleRate,
        getChannelData: (ch: number) => channelData[ch],
      }
    }

    createBufferSource() {
      return {
        buffer: null as unknown,
        loop: false,
        connect: vi.fn(),
        disconnect: vi.fn(),
        start: vi.fn(),
        stop: vi.fn(),
        onended: null as null | (() => void),
      }
    }

    createOscillator() {
      this.oscillatorCount += 1
      return {
        type: 'sine' as OscillatorType,
        frequency: createFakeAudioParam(440),
        detune: createFakeAudioParam(0),
        connect: vi.fn(),
        disconnect: vi.fn(),
        start: vi.fn(),
        stop: vi.fn(),
        onended: null as null | (() => void),
      }
    }

    createStereoPanner() {
      return {
        pan: createFakeAudioParam(0),
        connect: vi.fn(),
        disconnect: vi.fn(),
      }
    }
  }

  return { MockAudioContext, instances }
}

function makeFixtureState(opts?: { full?: boolean }): PondStatePayload {
  const cfg = createDefaultPondPluginConfig()
  cfg.ponds[0].maxPendingHooks = 2
  cfg.ponds[0].subject = {
    projectName: 'BIU',
    projectPath: '/workspace/biu',
    topic: '异步收菜体验',
    targetUsers: '开发者',
  }

  const fish1: FishRecordView = {
    id: 'fish-1',
    path: '/pages/fish-1',
    collection: '/pages',
    recordId: 'fish-1',
    pondId: cfg.ponds[0].id,
    title: '高价值需求鱼',
    summary: '这是一条用于验证禁用态与成功音效顺序的测试鱼获。',
    content: '',
    species: '痛点鱼',
    rarity: 'rare',
    weight: 3.2,
    state: 'hooked',
    version: 1,
    corroborationCount: 2,
    sourceLabel: 'GitHub',
    hasUnreadUpdate: false,
    fedDownstreamCount: 0,
    exportedCount: 0,
    evidences: [],
    payload: {},
    caughtAt: 1000,
    updatedAt: 1000,
  }
  const fish2: FishRecordView = {
    ...fish1,
    id: 'fish-2',
    path: '/pages/fish-2',
    recordId: 'fish-2',
    title: '第二条满标测试鱼',
  }
  const fish = opts?.full ? [fish1, fish2] : [fish1]
  const hookedCount = fish.length

  const makeStats = (pondId: string, maxPendingHooks: number, hooked: number, needsSetup: boolean) => ({
    pondId,
    hookedCount: hooked,
    divingCount: 0,
    keptCount: 0,
    releasedCount: 0,
    archivedCount: 0,
    maxPendingHooks,
    isFull: hooked >= maxPendingHooks,
    needsSetup,
    autoFishing: false,
    fertilityScore: needsSetup ? 50 : 72,
    keepRate: 0,
    kingFishPath: null,
    kingFishWeight: 0,
    anglerState: 'idle' as const,
    anglerBusy: false,
    nextCastAt: null,
    anglers: [],
    islandLevel: 1 as const,
  })

  return {
    config: cfg,
    islandTagId: 'tag-island',
    fishTagId: 'tag-fish',
    fish,
    agents: [],
    logs: [],
    now: 1000,
    pondStats: {
      [cfg.ponds[0].id]: makeStats(cfg.ponds[0].id, cfg.ponds[0].maxPendingHooks, hookedCount, false),
      [cfg.ponds[1].id]: makeStats(cfg.ponds[1].id, cfg.ponds[1].maxPendingHooks, 0, true),
      [cfg.ponds[2].id]: makeStats(cfg.ponds[2].id, cfg.ponds[2].maxPendingHooks, 0, true),
    },
    progression: {
      totalKept: 0,
      totalLegendary: 0,
      unlockedItemIds: [],
    },
  }
}

beforeEach(() => {
  localStorage.clear()
  mockTriggerSplash.mockReset()
  mockFlyToPond.mockReset()
  mockFlyToOverview.mockReset()
  mockFetchPondState.mockReset()
  mockActOnFishApi.mockReset()
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  Reflect.deleteProperty(window, 'AudioContext')
  Reflect.deleteProperty(window, 'webkitAudioContext')
})

describe('pond-audio mute persistence, ambient separation, and ui_click cooldown', () => {
  test('persists master mute and ambient mute independently in localStorage', () => {
    expect(readStoredAudioMuted()).toBe(false)
    expect(readStoredAmbientMuted()).toBe(true)

    const engine1 = createPondAudioEngine()
    expect(engine1.isMuted()).toBe(false)
    expect(engine1.isAmbientMuted()).toBe(true)

    expect(engine1.toggleAmbientMute()).toBe(false)
    expect(readStoredAmbientMuted()).toBe(false)
    expect(engine1.isMuted()).toBe(false)

    expect(engine1.toggleMute()).toBe(true)
    expect(readStoredAudioMuted()).toBe(true)
    expect(readStoredAmbientMuted()).toBe(false)
    engine1.dispose()

    const engine2 = createPondAudioEngine()
    expect(engine2.isMuted()).toBe(true)
    expect(engine2.isAmbientMuted()).toBe(false)
    engine2.setMuted(false)
    engine2.setAmbientMuted(true)
    expect(readStoredAudioMuted()).toBe(false)
    expect(readStoredAmbientMuted()).toBe(true)
    engine2.dispose()
  })

  test('dedupes rapid ui_click calls within ~50ms cooldown so oscillators do not stack', () => {
    const { MockAudioContext, instances } = createMockAudioContextClass()
    Object.defineProperty(window, 'AudioContext', {
      value: MockAudioContext,
      configurable: true,
      writable: true,
    })

    let fakeNow = 100
    vi.spyOn(performance, 'now').mockImplementation(() => fakeNow)

    const engine = createPondAudioEngine()
    engine.unlock()
    expect(instances).toHaveLength(1)
    const ctx = instances[0]

    const baselineOsc = ctx.oscillatorCount

    engine.play('ui_click')
    expect(ctx.oscillatorCount).toBe(baselineOsc + 2)

    fakeNow = 120
    engine.play('ui_click')
    fakeNow = 149
    engine.play('ui_click')
    expect(ctx.oscillatorCount).toBe(baselineOsc + 2)

    fakeNow = 150
    engine.play('ui_click')
    expect(ctx.oscillatorCount).toBe(baselineOsc + 4)

    const allKinds: PondSfxKind[] = [
      'ui_click',
      'hover',
      'cast',
      'plop',
      'bite',
      'keep',
      'release',
      'dig_pond',
      'kingfish',
      'decor_place',
      'angler_join',
    ]
    fakeNow = 500
    for (const kind of allKinds) {
      engine.play(kind)
      fakeNow += 100
    }
    engine.dispose()
  })

  test('pond-audio header comment accurately reflects 11 SFX kinds', async () => {
    const audioSrc = await readFile(resolve(import.meta.dirname, 'pond-audio.ts'), 'utf8')
    expect(audioSrc).toContain('11 种')
    expect(audioSrc).not.toContain('9 种')
  })
})

describe('WORLD3D_STYLES reduced motion, viewport height, toast wrapping, and buoy full warning', () => {
  test('includes prefers-reduced-motion disabling infinite animations while keeping elements visible', () => {
    expect(WORLD3D_STYLES).toContain('@media (prefers-reduced-motion: reduce)')
    const reducedBlock = WORLD3D_STYLES.slice(
      WORLD3D_STYLES.indexOf('@media (prefers-reduced-motion: reduce)'),
    )
    expect(reducedBlock).toContain('animation: none')
    expect(reducedBlock).toContain('.ap3-wmap-here-avatar')
    expect(reducedBlock).toContain('.ap3-minimap-pulse')
    expect(reducedBlock).toContain('.ap3-minimap-avatar')
    expect(reducedBlock).not.toContain('display: none')
    expect(reducedBlock).not.toContain('opacity: 0')
  })

  test('uses height: 100vh with height: 100dvh upgrade and responsive max-width: 860px rules', () => {
    expect(WORLD3D_STYLES).toContain('height: 100vh;')
    expect(WORLD3D_STYLES).toContain('height: 100dvh;')
    expect(WORLD3D_STYLES).toContain('@media (max-width: 860px)')
    const narrowBlock = WORLD3D_STYLES.slice(WORLD3D_STYLES.indexOf('@media (max-width: 860px)'))
    expect(narrowBlock).toContain('.ap3-hud-top')
    expect(narrowBlock).toContain('.ap3-hud-bottom')
    expect(narrowBlock).toContain('.ap3-toast')
  })

  test('configures .ap3-toast wrapping, max-width, border-radius, and .is-error style', () => {
    const toastMatch = WORLD3D_STYLES.match(/\.ap3-toast\s*\{[^}]+\}/)
    assert.ok(toastMatch, 'expected .ap3-toast rule in WORLD3D_STYLES')
    const toastRule = toastMatch[0]
    expect(toastRule).toContain('max-width: min(560px, calc(100vw - 32px))')
    expect(toastRule).toContain('overflow-wrap: anywhere')
    expect(toastRule).toContain('white-space: normal')
    expect(toastRule).toContain('line-height: 1.4')
    expect(toastRule).toContain('border-radius: 18px')
    expect(WORLD3D_STYLES).toContain('.ap3-toast.is-error')
  })

  test('defines .is-full warning styles for buoy metric, switcher badge, and inline banner', () => {
    expect(WORLD3D_STYLES).toContain('.ap3-mini-num.is-full')
    expect(WORLD3D_STYLES).toContain('.ap3-metric-buoy.is-full')
    expect(WORLD3D_STYLES).toContain('.ap3-full-banner')
  })
})

describe('panel.tsx source & live render checks', () => {
  test('panel.tsx source enforces aria-live, sync mute init, scoped unlock, disabled buttons, and post-await SFX', async () => {
    const panelSrc = await readFile(resolve(import.meta.dirname, 'panel.tsx'), 'utf8')

    expect(panelSrc).toContain("role={toast.tone === 'error' ? 'alert' : 'status'}")
    expect(panelSrc).toContain("aria-live={toast.tone === 'error' ? 'assertive' : 'polite'}")
    expect(panelSrc).toContain('useState<boolean>(readStoredAudioMuted)')
    expect(panelSrc).toContain('useState<boolean>(readStoredAmbientMuted)')
    expect(panelSrc).toContain("rootEl?.addEventListener('pointerdown', unlockOnce")
    expect(panelSrc).toContain("rootEl?.addEventListener('keydown', unlockOnce")
    expect(panelSrc).not.toContain("window.addEventListener('pointerdown', unlockOnce")
    expect(panelSrc).not.toContain("window.addEventListener('keydown', unlockOnce")

    expect(panelSrc).toContain("isKeeping ? '入篓中…' : '留进鱼篓'")
    expect(panelSrc).toContain("isReleasing ? '放生中…' : '放生'")
    expect(panelSrc).toContain("isExporting ? '导出中…' : 'MD'")
    expect(panelSrc).toContain('disabled={busyKey !== null}')

    const extractFn = (name: string) => {
      const start = panelSrc.indexOf(`const ${name} = async`)
      assert.ok(start >= 0, `missing handler ${name}`)
      const nextHandler = panelSrc.indexOf('\n  const handle', start + 1)
      return panelSrc.slice(start, nextHandler > start ? nextHandler : start + 1200)
    }

    for (const fnName of ['handleQuickKeep', 'handleQuickRelease', 'handleConfirmModalAction']) {
      const body = extractFn(fnName)
      const awaitIdx = body.indexOf('await actOnFishApi(')
      const audioIdx = body.indexOf('audioRef.current?.play(')
      const splashIdx = body.indexOf('worldRef.current?.triggerSplash(')
      const catchIdx = body.indexOf('catch (err)')
      assert.ok(awaitIdx > 0, `${fnName} must await actOnFishApi`)
      assert.ok(audioIdx > awaitIdx, `${fnName} must play SFX AFTER await actOnFishApi`)
      assert.ok(splashIdx > awaitIdx, `${fnName} must trigger splash AFTER await actOnFishApi`)
      assert.ok(catchIdx > audioIdx && catchIdx > splashIdx, `${fnName} must not play SFX/splash in catch`)
      const catchBlock = body.slice(catchIdx)
      expect(catchBlock).toContain("'error'")
      expect(catchBlock).not.toContain('audioRef.current?.play(')
      expect(catchBlock).not.toContain('triggerSplash(')
    }
  })

  test('disables fish action buttons while busy, shows error alert toast without splash on failure, and shows buoy-full warning', async () => {
    localStorage.setItem('biu.agent-pond.audioMuted', 'true')
    const fixture = makeFixtureState({ full: true })
    mockFetchPondState.mockResolvedValue(fixture)

    let rejectKeep: ((err: Error) => void) | null = null
    mockActOnFishApi.mockImplementation(
      () =>
        new Promise((_resolve, reject) => {
          rejectKeep = reject
        }),
    )

    const view = render(React.createElement(AgentPondPanel))

    // Sync mute initialization: button immediately shows muted state before any user interaction
    const muteBtn = view.getByRole('button', { name: '取消静音' })
    expect(muteBtn.textContent).toBe('🔇')

    // Wait for initial state & open drawer
    await waitFor(() => {
      expect(view.container.querySelector('.ap3-mini-num.is-full')).not.toBeNull()
    })

    const drawerBtn = view.getByTitle('打开鱼获面板')
    fireEvent.click(drawerBtn)

    // Buoy full warning styling on metric & inline actionable banner
    await waitFor(() => {
      expect(view.container.querySelector('.ap3-metric-buoy.is-full')).not.toBeNull()
      expect(view.container.querySelector('.ap3-full-banner.is-full')).not.toBeNull()
    })

    // Click "留进鱼篓" rapidly twice: button disables & shows loading text; no splash yet
    const keepButtons = view.getAllByRole('button', { name: '留进鱼篓' })
    fireEvent.click(keepButtons[0])

    await waitFor(() => {
      const busyBtn = view.getByRole('button', { name: '入篓中…' }) as HTMLButtonElement
      expect(busyBtn.disabled).toBe(true)
    })

    // Second click while disabled does not trigger duplicate request
    const busyKeepBtn = view.getByRole('button', { name: '入篓中…' })
    fireEvent.click(busyKeepBtn)
    expect(mockActOnFishApi).toHaveBeenCalledTimes(1)
    expect(mockTriggerSplash).not.toHaveBeenCalled()

    // Reject API -> error toast with role="alert", aria-live="assertive", .is-error, and still zero splash
    rejectKeep!(new Error('网络异常'))
    await waitFor(() => {
      const alertToast = view.getByRole('alert')
      expect(alertToast.getAttribute('aria-live')).toBe('assertive')
      expect(alertToast.className).toContain('is-error')
      expect(alertToast.textContent).toContain('网络异常')
    })
    expect(mockTriggerSplash).not.toHaveBeenCalled()

    // Now succeed on keep -> splash triggers AFTER await resolves and status toast has aria-live="polite"
    mockActOnFishApi.mockResolvedValueOnce({
      message: '已收入鱼篓',
      state: makeFixtureState({ full: false }),
    })
    const keepAgain = view.getAllByRole('button', { name: '留进鱼篓' })[0]
    fireEvent.click(keepAgain)
    await waitFor(() => {
      expect(mockTriggerSplash).toHaveBeenCalledTimes(1)
      const statusToast = view.container.querySelector('.ap3-toast[role="status"]')
      assert.ok(statusToast, 'expected polite status toast on success')
      expect(statusToast.getAttribute('aria-live')).toBe('polite')
      expect(statusToast.className).not.toContain('is-error')
    })
  })

  test('supports Xisha underwater diving HUD toggle and underwater audio filter/SFX', async () => {
    const { MockAudioContext, instances } = createMockAudioContextClass()
    ;(window as unknown as { AudioContext?: unknown }).AudioContext = MockAudioContext

    // 1. Verify underwater filter & dive_in / surface_up SFX directly on audio engine
    const engine = createPondAudioEngine()
    engine.unlock()
    expect(instances.length).toBe(1)
    engine.setUnderwater(true)
    engine.play('dive_in')
    engine.setUnderwater(false)
    engine.play('surface_up')
    engine.dispose()

    // 2. Verify Xisha "跳海潜水" button shows dive mask + depth HUD and cleanly surfaces
    mockFetchPondState.mockResolvedValue(makeFixtureState({ full: false }))
    const view = render(React.createElement(AgentPondPanel))

    await waitFor(() => {
      expect(view.container.querySelector('.ap3-dive-toggle')).not.toBeNull()
    })
    // Bottom-left minimap card must never be rendered
    expect(view.container.querySelector('.ap3-minimap-card')).toBeNull()

    const diveBtn = view.container.querySelector('.ap3-dive-toggle') as HTMLButtonElement
    expect(diveBtn.getAttribute('aria-pressed')).toBe('false')
    expect(view.container.querySelector('.ap3-dive-hud')).toBeNull()

    fireEvent.click(diveBtn)
    await waitFor(() => {
      expect(diveBtn.getAttribute('aria-pressed')).toBe('true')
      expect(view.container.querySelector('.ap3-dive-mask')).not.toBeNull()
      const diveHud = view.container.querySelector('.ap3-dive-hud')
      assert.ok(diveHud, 'expected dive depth HUD while diving in Xisha')
      expect(diveHud.textContent).toContain('水深')
    })

    // Click surface button in dive HUD to return to surface
    const surfaceBtn = view.container.querySelector('.ap3-dive-hud .is-surface') as HTMLButtonElement
    fireEvent.click(surfaceBtn)
    await waitFor(() => {
      expect(diveBtn.getAttribute('aria-pressed')).toBe('false')
      expect(view.container.querySelector('.ap3-dive-hud')).toBeNull()
      expect(view.container.querySelector('.ap3-dive-mask')).toBeNull()
    })
  })
})
