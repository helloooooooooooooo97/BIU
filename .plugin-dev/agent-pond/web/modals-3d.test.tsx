// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { useState } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'

vi.mock('three', () => {
  class MockColor {
    constructor(_value?: unknown) {}
    clone() {
      return new MockColor()
    }
    copy() {
      return this
    }
    lerp() {
      return this
    }
    set() {
      return this
    }
  }
  class MockVector3 {
    x: number
    y: number
    z: number
    constructor(x = 0, y = 0, z = 0) {
      this.x = x
      this.y = y
      this.z = z
    }
    clone() {
      return new MockVector3(this.x, this.y, this.z)
    }
  }
  class MockWebGLRenderer {
    constructor() {
      throw new Error('WebGL not supported in jsdom')
    }
  }
  return {
    Color: MockColor,
    Vector3: MockVector3,
    WebGLRenderer: MockWebGLRenderer,
  }
})
import {
  createPondFromTemplate,
  type FishRecordView,
  type PondConfig,
  type PondRuntimeStats,
} from '../shared/types.ts'
import { PondModal } from './modals/PondModal.tsx'
import { DeepDiveModal } from './modals/DeepDiveModal.tsx'
import { IslandWorldMapModal } from './island-minimap.tsx'
import {
  Atoll3DView,
  computeNextAdaptiveDpr,
  createAdaptiveDprState,
} from './atoll3d-view.tsx'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

function makePond(id: string, name: string, templateKey: PondConfig['templateKey'] = 'requirement'): PondConfig {
  const pond = createPondFromTemplate(id, name, templateKey)
  pond.subject = {
    projectName: 'BIU Island',
    projectPath: '/tmp/biu',
    topic: `${name}主题`,
    targetUsers: '开发者',
  }
  return pond
}

function makeFish(pondId: string): FishRecordView {
  return {
    id: 'fish-1',
    path: '/pages/fish-1',
    collection: 'pages',
    recordId: 'fish-1',
    pondId,
    title: '支持快捷键关闭弹窗',
    summary: '为所有岛屿弹窗补齐无障碍键盘交互',
    content: '正文',
    species: '体验需求',
    rarity: 'rare',
    weight: 4.2,
    state: 'hooked',
    version: 1,
    corroborationCount: 2,
    sourceLabel: 'GitHub',
    hasUnreadUpdate: false,
    fedDownstreamCount: 0,
    exportedCount: 0,
    evidences: [],
    payload: {},
    caughtAt: Date.now(),
    updatedAt: Date.now(),
  }
}

function makeStats(
  pond: PondConfig,
  overrides: Partial<PondRuntimeStats> = {},
): PondRuntimeStats {
  return {
    pondId: pond.id,
    hookedCount: 2,
    divingCount: 0,
    keptCount: 1,
    releasedCount: 0,
    archivedCount: 0,
    maxPendingHooks: pond.maxPendingHooks,
    isFull: false,
    needsSetup: false,
    autoFishing: false,
    fertilityScore: 72,
    keepRate: 0.65,
    kingFishPath: null,
    kingFishWeight: 0,
    anglerState: 'idle',
    anglerBusy: false,
    nextCastAt: null,
    anglers: [],
    islandLevel: 1,
    ...overrides,
  }
}

describe('BIU Island modal accessibility (useModalA11y)', () => {
  it('PondModal renders dialog ARIA attributes, ignores IME Escape, closes on Escape, traps Tab, and restores focus', () => {
    const pond = makePond('pond-1', '需求灵池')
    const onCloseSpy = vi.fn()

    function Harness() {
      const [open, setOpen] = useState(false)
      return (
        <div>
          <button type="button" onClick={() => setOpen(true)}>
            打开池塘设置
          </button>
          {open && (
            <PondModal
              initialPond={pond}
              allPonds={[pond]}
              agents={[]}
              saving={false}
              onClose={() => {
                onCloseSpy()
                setOpen(false)
              }}
              onSave={async () => undefined}
            />
          )}
        </div>
      )
    }

    render(<Harness />)
    const trigger = screen.getByRole('button', { name: '打开池塘设置' })
    trigger.focus()
    expect(document.activeElement).toBe(trigger)

    fireEvent.click(trigger)
    const dialog = screen.getByRole('dialog')
    expect(dialog.getAttribute('aria-modal')).toBe('true')
    const labelledBy = dialog.getAttribute('aria-labelledby')
    expect(labelledBy).toBeTruthy()
    const heading = labelledBy ? document.getElementById(labelledBy) : null
    expect(heading).not.toBeNull()
    expect(heading?.textContent).toContain('需求灵池')
    expect(dialog.contains(document.activeElement)).toBe(true)

    // Focus trapping: Shift+Tab from first focusable wraps to last, Tab from last wraps to first
    const closeBtn = screen.getByRole('button', { name: '关闭' })
    const submitBtn = screen.getByRole('button', { name: '保存设置' })
    closeBtn.focus()
    fireEvent.keyDown(window, { key: 'Tab', shiftKey: true })
    expect(document.activeElement).toBe(submitBtn)
    fireEvent.keyDown(window, { key: 'Tab' })
    expect(document.activeElement).toBe(closeBtn)

    // IME composing Escape must not close the modal
    fireEvent.keyDown(window, { key: 'Escape', isComposing: true })
    expect(onCloseSpy).not.toHaveBeenCalled()
    expect(screen.queryByRole('dialog')).not.toBeNull()

    // Normal Escape closes modal and restores focus to trigger
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(onCloseSpy).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(document.activeElement).toBe(trigger)
  })

  it('DeepDiveModal renders dialog ARIA attributes, closes on Escape, and restores focus', () => {
    const pondA = makePond('pond-a', '需求灵池', 'requirement')
    const pondB = makePond('pond-b', '方案灵池', 'solution')
    const fish = makeFish(pondA.id)
    const onCloseSpy = vi.fn()

    function Harness() {
      const [open, setOpen] = useState(false)
      return (
        <div>
          <button type="button" onClick={() => setOpen(true)}>
            打开深挖弹窗
          </button>
          {open && (
            <DeepDiveModal
              mode="dig_deeper"
              fish={fish}
              ponds={[pondA, pondB]}
              defaultTargetPondId={pondB.id}
              busy={false}
              onClose={() => {
                onCloseSpy()
                setOpen(false)
              }}
              onConfirm={async () => undefined}
            />
          )}
        </div>
      )
    }

    render(<Harness />)
    const trigger = screen.getByRole('button', { name: '打开深挖弹窗' })
    trigger.focus()
    fireEvent.click(trigger)

    const dialog = screen.getByRole('dialog')
    expect(dialog.getAttribute('aria-modal')).toBe('true')
    const labelledBy = dialog.getAttribute('aria-labelledby')
    expect(labelledBy).toBeTruthy()
    const heading = labelledBy ? document.getElementById(labelledBy) : null
    expect(heading?.textContent).toContain('放回深挖')

    fireEvent.keyDown(window, { key: 'Escape' })
    expect(onCloseSpy).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(document.activeElement).toBe(trigger)
  })

  it('IslandWorldMapModal keeps dialog ARIA attributes, closes on Escape via useModalA11y, and restores focus', () => {
    const onCloseSpy = vi.fn()
    const onTravelSpy = vi.fn()

    function Harness() {
      const [open, setOpen] = useState(false)
      return (
        <div>
          <button type="button" onClick={() => setOpen(true)}>
            打开世界地图
          </button>
          <IslandWorldMapModal
            open={open}
            activeScene={{ kind: 'fishing' }}
            stats={{ pondCount: 2, totalHooked: 3, totalKept: 5, totalAnglers: 4 }}
            mood="atoll"
            onClose={() => {
              onCloseSpy()
              setOpen(false)
            }}
            onTravel={onTravelSpy}
          />
        </div>
      )
    }

    render(<Harness />)
    const trigger = screen.getByRole('button', { name: '打开世界地图' })
    trigger.focus()
    fireEvent.click(trigger)

    const dialog = screen.getByRole('dialog', { name: 'BIU 环球钓场世界地图' })
    expect(dialog.getAttribute('aria-modal')).toBe('true')
    expect(dialog.getAttribute('aria-label')).toBe('BIU 环球钓场世界地图')
    expect(dialog.contains(document.activeElement)).toBe(true)

    // 默认「🇨🇳 聚焦中国」高亮，仅西沙玻璃海已开业，其余 5 处中国钓场锁定预览且点击不触发启航
    const chinaBtn = screen.getByRole('button', { name: '🇨🇳 聚焦中国' })
    const worldBtn = screen.getByRole('button', { name: '🌍 全球航图' })
    expect(chinaBtn.getAttribute('aria-pressed')).toBe('true')
    expect(worldBtn.getAttribute('aria-pressed')).toBe('false')
    expect(dialog.textContent).toContain('西沙玻璃海')
    expect(dialog.textContent).toContain('九寨彩池')
    expect(dialog.textContent).toContain('武汉长江')
    expect(dialog.textContent).toContain('断桥残雪')
    expect(dialog.textContent).toContain('黄河壶口')
    expect(dialog.textContent).toContain('赛里木湖')
    expect(dialog.textContent).toContain('热带木质快艇')
    expect(dialog.textContent).toContain('旅游伴手礼')

    // 点击已锁定的武汉长江：仅展示未解锁预告明信片与禁用按钮，不触发 onTravel
    const wuhanBtn = screen.getByRole('button', { name: /武汉长江.*未解锁/ })
    fireEvent.click(wuhanBtn)
    expect(onTravelSpy).not.toHaveBeenCalled()
    const lockedGoBtn = screen.getByRole('button', { name: '🔒 暂未解锁' })
    expect((lockedGoBtn as HTMLButtonElement).disabled).toBe(true)

    // 切换至「🌍 全球航图」，展示中国 6 站主锚点与 7 处海外远航迷雾
    fireEvent.click(worldBtn)
    expect(worldBtn.getAttribute('aria-pressed')).toBe('true')
    expect(dialog.textContent).toContain('西沙玻璃海（中国6站）')
    const fogBtn = screen.getByRole('button', { name: /濑户内海.*远航迷雾/ })
    fireEvent.click(fogBtn)
    expect(dialog.textContent).toContain('探索解锁条件')
    expect(dialog.textContent).toContain('海上朱红大鸟居')

    // 点击底部返回按钮一键切回「🇨🇳 聚焦中国」
    fireEvent.click(screen.getByRole('button', { name: '🇨🇳 返回聚焦中国' }))
    expect(screen.getByRole('button', { name: '🇨🇳 聚焦中国' }).getAttribute('aria-pressed')).toBe('true')

    fireEvent.keyDown(window, { key: 'Escape' })
    expect(onCloseSpy).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(document.activeElement).toBe(trigger)
  })

  it("centralizes 'Escape' handling in use-modal-a11y.ts and wires visibility/reduced-motion in atoll3d-view.tsx", () => {
    const webDir = resolve(import.meta.dirname)
    const hookSrc = readFileSync(resolve(webDir, 'hooks/use-modal-a11y.ts'), 'utf8')
    const pondModalSrc = readFileSync(resolve(webDir, 'modals/PondModal.tsx'), 'utf8')
    const deepDiveSrc = readFileSync(resolve(webDir, 'modals/DeepDiveModal.tsx'), 'utf8')
    const minimapSrc = readFileSync(resolve(webDir, 'island-minimap.tsx'), 'utf8')
    const atoll3dSrc = readFileSync(resolve(webDir, 'atoll3d-view.tsx'), 'utf8')

    expect(hookSrc).toContain("'Escape'")
    expect(pondModalSrc).not.toContain("'Escape'")
    expect(pondModalSrc).not.toContain('"Escape"')
    expect(deepDiveSrc).not.toContain("'Escape'")
    expect(deepDiveSrc).not.toContain('"Escape"')
    expect(minimapSrc).not.toContain("'Escape'")
    expect(minimapSrc).not.toContain('"Escape"')

    expect(pondModalSrc).toContain('useModalA11y')
    expect(deepDiveSrc).toContain('useModalA11y')
    expect(minimapSrc).toContain('useModalA11y')

    expect(atoll3dSrc).toContain('IntersectionObserver')
    expect(atoll3dSrc).toContain('prefers-reduced-motion: reduce')
    expect(atoll3dSrc).toContain('computeNextAdaptiveDpr')
  })

  it('defers Xisha underwater world creation & rendering until diving and guards against duplicate mount rebuilds', () => {
    const webDir = resolve(import.meta.dirname)
    const atoll3dSrc = readFileSync(resolve(webDir, 'atoll3d-view.tsx'), 'utf8')

    // Underwater world must be lazily created via ensureUnderwaterWorldReady rather than eagerly on surface mount
    expect(atoll3dSrc).toContain('ensureUnderwaterWorldReady')
    expect(atoll3dSrc).toContain('if (initFisheryKey === \'xisha\' && diveActiveRef.current)')
    expect(atoll3dSrc).toContain('if (activeFisheryKey === \'xisha\' && diveActiveRef.current)')
    expect(atoll3dSrc).toContain('engine.underwaterWorld.group.visible = false')

    // Layout & sync effects must skip redundant duplicate execution on initial mount
    expect(atoll3dSrc).toContain('if (eng.appliedLayoutSignature === layoutSignature) return')
    expect(atoll3dSrc).toContain('if (!eng.initialSyncConsumed)')
  })
})

describe('computeNextAdaptiveDpr', () => {
  it('caps initial DPR at 1.5 and ignores brief dips or tab-switch spikes', () => {
    let state = createAdaptiveDprState(2)
    expect(state.currentDpr).toBe(1.5)

    // Brief 1s dip at 25fps (40ms * 25 = 1000ms < 1500ms) should not downscale
    for (let i = 0; i < 25; i += 1) {
      const res = computeNextAdaptiveDpr(state, 40)
      state = res.state
      expect(res.changed).toBe(false)
      expect(res.nextDpr).toBe(1.5)
    }

    // Huge tab-switch pause (2500ms) must be ignored
    const spikeRes = computeNextAdaptiveDpr(state, 2500)
    expect(spikeRes.changed).toBe(false)
    expect(spikeRes.nextDpr).toBe(1.5)
  })

  it('steps DPR down progressively (1.5 -> 1.0 -> 0.75) under sustained <35fps and recovers on >52fps', () => {
    let state = createAdaptiveDprState(2)
    const transitions: Array<{ dir: string; dpr: number }> = []

    // Sustained ~25fps (40ms/frame) for 2s -> should step 1.5 -> 1.0
    for (let i = 0; i < 50; i += 1) {
      const res = computeNextAdaptiveDpr(state, 40)
      state = res.state
      if (res.changed) transitions.push({ dir: res.direction, dpr: res.nextDpr })
    }
    expect(state.currentDpr).toBe(1.0)
    expect(transitions).toEqual([{ dir: 'down', dpr: 1.0 }])

    // Another sustained ~25fps (40ms/frame) for 2s -> should step 1.0 -> 0.75
    for (let i = 0; i < 50; i += 1) {
      const res = computeNextAdaptiveDpr(state, 40)
      state = res.state
      if (res.changed) transitions.push({ dir: res.direction, dpr: res.nextDpr })
    }
    expect(state.currentDpr).toBe(0.75)
    expect(transitions).toEqual([
      { dir: 'down', dpr: 1.0 },
      { dir: 'down', dpr: 0.75 },
    ])

    // Further low FPS stays clamped at 0.75
    for (let i = 0; i < 60; i += 1) {
      const res = computeNextAdaptiveDpr(state, 45)
      state = res.state
      expect(res.changed).toBe(false)
    }
    expect(state.currentDpr).toBe(0.75)

    // Smooth ~60fps (16.6ms/frame) for ~3.5s -> recovers 0.75 -> 1.0
    for (let i = 0; i < 210; i += 1) {
      const res = computeNextAdaptiveDpr(state, 16.6)
      state = res.state
      if (res.changed) transitions.push({ dir: res.direction, dpr: res.nextDpr })
    }
    expect(state.currentDpr).toBe(1.0)

    // Continued smooth ~60fps -> recovers 1.0 -> 1.5
    for (let i = 0; i < 210; i += 1) {
      const res = computeNextAdaptiveDpr(state, 16.6)
      state = res.state
      if (res.changed) transitions.push({ dir: res.direction, dpr: res.nextDpr })
    }
    expect(state.currentDpr).toBe(1.5)
    expect(transitions).toEqual([
      { dir: 'down', dpr: 1.0 },
      { dir: 'down', dpr: 0.75 },
      { dir: 'up', dpr: 1.0 },
      { dir: 'up', dpr: 1.5 },
    ])
  })
})

describe('Atoll3DView interactive 2D WebGL fallback', () => {
  it('renders an interactive 2D pond grid when WebGL fails and selects ponds on click', () => {
    // Silence expected WebGL creation console error in jsdom
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)

    const pondReq = makePond('pond-req', '需求灵池', 'requirement')
    const pondSol = makePond('pond-sol', '方案灵池', 'solution')
    const onSelectPond = vi.fn()
    const onClickBuildPlot = vi.fn()

    render(
      <Atoll3DView
        activeScene={{ kind: 'fishing' }}
        ponds={[pondReq, pondSol]}
        fish={[makeFish(pondReq.id)]}
        pondStats={{
          [pondReq.id]: makeStats(pondReq, { hookedCount: 2, autoFishing: true }),
          [pondSol.id]: makeStats(pondSol, { hookedCount: 5, isFull: true }),
        }}
        activePondId={pondReq.id}
        mood="atoll"
        onSelectPond={onSelectPond}
        onClickBuildPlot={onClickBuildPlot}
      />,
    )

    const fallback = screen.getByTestId('atoll-2d-fallback')
    expect(fallback).not.toBeNull()
    expect(screen.getByRole('status').textContent).toContain('2D')

    const reqCard = screen.getByRole('button', { name: /需求灵池/ })
    const solCard = screen.getByRole('button', { name: /方案灵池/ })

    expect(reqCard.textContent).toContain('2/5')
    expect(reqCard.textContent).toContain('垂钓中')
    expect(reqCard.getAttribute('aria-pressed')).toBe('true')

    expect(solCard.textContent).toContain('5/5')
    expect(solCard.textContent).toContain('已满标')
    expect(solCard.getAttribute('aria-pressed')).toBe('false')

    fireEvent.click(solCard)
    expect(onSelectPond).toHaveBeenCalledTimes(1)
    expect(onSelectPond).toHaveBeenCalledWith('pond-sol')
  })
})
