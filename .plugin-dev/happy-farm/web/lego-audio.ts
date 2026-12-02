/**
 * 零依赖 Web Audio API 乐高音效合成器：
 * - 完全基于原生 AudioContext 程序化合成，零外部音频资源依赖
 * - 浏览器/SSR/Node 安全（无 Web Audio 或用户首次交互前静默优雅降级）
 * - 支持 localStorage 持久化静音状态（isMuted / setMuted / toggleMute）
 * - 细腻克制的任天堂 × 乐高质感音效：ABS 积木咔嗒、轻柔悬停、派单双音、胜利琶音、水井泡泡、低压警报、火箭发射
 */

const STORAGE_KEY = 'biu.happy-farm.audio-muted'
const MASTER_GAIN = 0.45
const HOVER_THROTTLE_MS = 65
const CLICK_THROTTLE_MS = 28
const ALARM_THROTTLE_MS = 600

type AudioContextCtor = new () => AudioContext

function getAudioContextCtor(): AudioContextCtor | null {
  if (typeof window === 'undefined') return null
  const w = window as unknown as {
    AudioContext?: AudioContextCtor
    webkitAudioContext?: AudioContextCtor
  }
  return w.AudioContext ?? w.webkitAudioContext ?? null
}

function readPersistedMute(storageKey: string): boolean {
  if (typeof window === 'undefined') return false
  try {
    return window.localStorage.getItem(storageKey) === '1'
  } catch {
    return false
  }
}

function writePersistedMute(storageKey: string, muted: boolean): void {
  if (typeof window === 'undefined') return
  try {
    window.localStorage.setItem(storageKey, muted ? '1' : '0')
  } catch {
    // 隐私模式或禁用存储时静默忽略
  }
}

function hasUserActivation(): boolean {
  if (typeof navigator === 'undefined') return false
  const nav = navigator as unknown as { userActivation?: { hasBeenActive?: boolean } }
  if (!nav.userActivation) return true
  return Boolean(nav.userActivation.hasBeenActive)
}

function nowMs(): number {
  return typeof performance !== 'undefined' ? performance.now() : Date.now()
}

export class LegoAudio {
  private readonly storageKey: string
  private muted: boolean
  private ctx: AudioContext | null = null
  private masterGain: GainNode | null = null
  private noiseBuffer: AudioBuffer | null = null
  private lastHoverAt = 0
  private lastClickAt = 0
  private lastAlarmAt = 0

  constructor(storageKey = STORAGE_KEY) {
    this.storageKey = storageKey
    this.muted = readPersistedMute(storageKey)
  }

  isMuted(): boolean {
    return this.muted
  }

  setMuted(muted: boolean): void {
    this.muted = Boolean(muted)
    writePersistedMute(this.storageKey, this.muted)
    if (this.ctx && this.masterGain) {
      const t = this.ctx.currentTime
      this.masterGain.gain.cancelScheduledValues(t)
      this.masterGain.gain.setTargetAtTime(this.muted ? 0 : MASTER_GAIN, t, this.muted ? 0.012 : 0.003)
    }
  }

  toggleMute(): boolean {
    const next = !this.muted
    this.setMuted(next)
    if (!next) {
      this.unlock()
      this.playBrickClick()
    }
    return next
  }

  /** 可选：在用户点击/按键手势中显式解锁 AudioContext */
  unlock(): void {
    if (this.muted) return
    const ctx = this.ensureContext(true)
    if (ctx && ctx.state === 'suspended') {
      void ctx.resume().catch(() => {})
    }
  }

  dispose(): void {
    const ctx = this.ctx
    this.ctx = null
    this.masterGain = null
    this.noiseBuffer = null
    if (ctx && ctx.state !== 'closed') {
      void ctx.close().catch(() => {})
    }
  }

  private ensureContext(fromGesture: boolean): AudioContext | null {
    if (this.muted) return null
    const Ctor = getAudioContextCtor()
    if (!Ctor) return null

    if (!this.ctx) {
      if (!fromGesture && !hasUserActivation()) return null
      try {
        const ctx = new Ctor()
        const master = ctx.createGain()
        master.gain.setValueAtTime(MASTER_GAIN, ctx.currentTime)
        master.connect(ctx.destination)
        this.ctx = ctx
        this.masterGain = master
      } catch {
        return null
      }
    }

    if (this.ctx.state === 'suspended') {
      if (fromGesture) {
        void this.ctx.resume().catch(() => {})
      } else {
        return null
      }
    }
    if (this.ctx.state === 'closed') {
      this.ctx = null
      this.masterGain = null
      this.noiseBuffer = null
      return null
    }
    return this.ctx
  }

  private getNoiseBuffer(ctx: AudioContext): AudioBuffer {
    if (this.noiseBuffer && this.noiseBuffer.sampleRate === ctx.sampleRate) {
      return this.noiseBuffer
    }
    const length = Math.floor(ctx.sampleRate * 1.8)
    const buf = ctx.createBuffer(1, length, ctx.sampleRate)
    const data = buf.getChannelData(0)
    for (let i = 0; i < length; i++) {
      data[i] = Math.random() * 2 - 1
    }
    this.noiseBuffer = buf
    return buf
  }

  private playFilteredNoise(
    ctx: AudioContext,
    start: number,
    duration: number,
    filterType: BiquadFilterType,
    freqStart: number,
    freqEnd: number,
    q: number,
    peakGain: number,
    attack = 0.002,
  ): void {
    const dest = this.masterGain
    if (!dest) return

    const src = ctx.createBufferSource()
    src.buffer = this.getNoiseBuffer(ctx)

    const filter = ctx.createBiquadFilter()
    filter.type = filterType
    filter.Q.setValueAtTime(q, start)
    filter.frequency.setValueAtTime(Math.max(20, freqStart), start)
    if (freqEnd !== freqStart) {
      filter.frequency.exponentialRampToValueAtTime(Math.max(20, freqEnd), start + duration)
    }

    const gain = ctx.createGain()
    const atkEnd = Math.min(start + attack, start + duration * 0.45)
    gain.gain.setValueAtTime(0.0001, start)
    gain.gain.linearRampToValueAtTime(peakGain, atkEnd)
    gain.gain.exponentialRampToValueAtTime(0.0001, start + duration)

    src.connect(filter)
    filter.connect(gain)
    gain.connect(dest)

    src.start(start)
    src.stop(start + duration + 0.015)
  }

  private playTone(
    ctx: AudioContext,
    start: number,
    duration: number,
    type: OscillatorType,
    freqStart: number,
    freqEnd: number,
    peakGain: number,
    attack = 0.004,
    lowpassHz?: number,
  ): void {
    const dest = this.masterGain
    if (!dest) return

    const osc = ctx.createOscillator()
    osc.type = type
    osc.frequency.setValueAtTime(Math.max(20, freqStart), start)
    if (freqEnd !== freqStart) {
      osc.frequency.exponentialRampToValueAtTime(Math.max(20, freqEnd), start + duration)
    }

    const gain = ctx.createGain()
    const atkEnd = Math.min(start + attack, start + duration * 0.4)
    gain.gain.setValueAtTime(0.0001, start)
    gain.gain.linearRampToValueAtTime(peakGain, atkEnd)
    gain.gain.exponentialRampToValueAtTime(0.0001, start + duration)

    if (lowpassHz) {
      const lp = ctx.createBiquadFilter()
      lp.type = 'lowpass'
      lp.frequency.setValueAtTime(lowpassHz, start)
      lp.Q.setValueAtTime(1.2, start)
      osc.connect(lp)
      lp.connect(gain)
    } else {
      osc.connect(gain)
    }
    gain.connect(dest)

    osc.start(start)
    osc.stop(start + duration + 0.015)
  }

  /** 清脆 ABS 塑料乐高积木拼合咔嗒声（短带通噪声 + 塑料高频瞬态 + 轻微二次扣合） */
  playBrickClick(): void {
    const now = nowMs()
    if (now - this.lastClickAt < CLICK_THROTTLE_MS) return
    this.lastClickAt = now

    const ctx = this.ensureContext(true)
    if (!ctx) return
    const t = ctx.currentTime

    // 1. 瞬态塑料撞击（click）
    this.playFilteredNoise(ctx, t, 0.02, 'bandpass', 2700, 1900, 2.5, 0.28, 0.001)
    this.playTone(ctx, t, 0.024, 'triangle', 1420, 540, 0.18, 0.001)

    // 2. 乐高凸点入位二次扣合（clack）
    const t2 = t + 0.026
    this.playFilteredNoise(ctx, t2, 0.015, 'bandpass', 3600, 2600, 3.2, 0.15, 0.001)
    this.playTone(ctx, t2, 0.018, 'sine', 1950, 1120, 0.09, 0.001)
  }

  /** 极轻柔的木质/塑料悬停微嗒（内置节流，快速扫过地块不刷屏） */
  playHover(): void {
    const now = nowMs()
    if (now - this.lastHoverAt < HOVER_THROTTLE_MS) return
    this.lastHoverAt = now

    const ctx = this.ensureContext(false)
    if (!ctx) return
    const t = ctx.currentTime

    this.playFilteredNoise(ctx, t, 0.012, 'bandpass', 1850, 1400, 3.4, 0.055, 0.001)
    this.playTone(ctx, t, 0.014, 'triangle', 960, 680, 0.045, 0.001)
  }

  /** 任天堂风利落双音派单确认音效 */
  playDispatch(): void {
    const ctx = this.ensureContext(true)
    if (!ctx) return
    const t = ctx.currentTime

    // 第一声短促上扬确认音（E5 -> G#5）
    this.playTone(ctx, t, 0.072, 'triangle', 659.25, 830.61, 0.17, 0.004, 4200)
    // 第二声清亮收尾音（B5 + 柔泛音）
    const t2 = t + 0.072
    this.playTone(ctx, t2, 0.115, 'triangle', 987.77, 1046.5, 0.19, 0.004, 4800)
    this.playTone(ctx, t2, 0.085, 'sine', 1975.53, 2093.0, 0.045, 0.004)
  }

  /** 温暖任天堂风金币/胜利上行琶音（C5 - E5 - G5 - C6） */
  playSuccess(): void {
    const ctx = this.ensureContext(true)
    if (!ctx) return
    const t = ctx.currentTime

    const notes = [523.25, 659.25, 783.99, 1046.5] // C5, E5, G5, C6
    const step = 0.072
    for (let i = 0; i < notes.length; i++) {
      const freq = notes[i]!
      const start = t + i * step
      const isLast = i === notes.length - 1
      const dur = isLast ? 0.28 : 0.11
      this.playTone(ctx, start, dur, 'triangle', freq, freq, isLast ? 0.19 : 0.15, 0.005, 4400)
      this.playTone(ctx, start, dur * 0.85, 'sine', freq * 2, freq * 2, isLast ? 0.045 : 0.025, 0.006)
    }
  }

  /** 气泡上浮过滤噪声水花声（性能水井灌溉/实测） */
  playWater(): void {
    const ctx = this.ensureContext(true)
    if (!ctx) return
    const t = ctx.currentTime

    // 柔和带通滤波水花声
    this.playFilteredNoise(ctx, t, 0.24, 'bandpass', 620, 2100, 2.4, 0.16, 0.022)
    this.playFilteredNoise(ctx, t + 0.08, 0.2, 'bandpass', 1800, 900, 2.0, 0.1, 0.02)

    // 三颗清脆上升水泡声
    const bubbles: Array<[number, number, number]> = [
      [0.015, 420, 880],
      [0.075, 560, 1220],
      [0.14, 700, 1520],
    ]
    for (const [offset, f0, f1] of bubbles) {
      this.playTone(ctx, t + offset, 0.055, 'sine', f0, f1, 0.09, 0.004)
    }
  }

  /** 克制低频双脉冲告警嗡鸣（熔断 / 性能超阈值） */
  playAlarm(): void {
    const now = nowMs()
    if (now - this.lastAlarmAt < ALARM_THROTTLE_MS) return
    this.lastAlarmAt = now

    const ctx = this.ensureContext(false)
    if (!ctx) return
    const t = ctx.currentTime

    // 双脉冲低压暖警报（不刺耳）
    this.playTone(ctx, t, 0.145, 'sawtooth', 196.0, 185.0, 0.14, 0.014, 520)
    this.playTone(ctx, t, 0.145, 'triangle', 98.0, 92.5, 0.09, 0.014, 360)

    const t2 = t + 0.195
    this.playTone(ctx, t2, 0.175, 'sawtooth', 164.81, 155.56, 0.15, 0.014, 500)
    this.playTone(ctx, t2, 0.175, 'triangle', 82.41, 77.78, 0.09, 0.014, 340)
  }

  /** 火箭点火升空音效：低频推进轰鸣 + 升空呼啸 + 轨道星光琶音 */
  playRocketLaunch(): void {
    const ctx = this.ensureContext(true)
    if (!ctx) return
    const t = ctx.currentTime

    // 1. 低通推进器轰鸣
    this.playFilteredNoise(ctx, t, 1.55, 'lowpass', 150, 440, 1.5, 0.25, 0.18)
    this.playTone(ctx, t, 1.35, 'sine', 58, 96, 0.14, 0.16)

    // 2. 上升气流呼啸（whoosh）
    this.playFilteredNoise(ctx, t + 0.12, 1.5, 'bandpass', 320, 2900, 2.2, 0.15, 0.28)

    // 3. 太空轨道星光上行微光（shimmer）
    const shimmer = [523.25, 783.99, 1046.5, 1318.51, 1567.98]
    for (let i = 0; i < shimmer.length; i++) {
      const freq = shimmer[i]!
      this.playTone(ctx, t + 0.36 + i * 0.14, 0.42, 'sine', freq, freq * 1.015, 0.065, 0.025)
    }
  }

  // 静态快捷代理方法：同时兼容 legoAudio.playXxx() 与 LegoAudio.playXxx() 调用方式
  static isMuted(): boolean {
    return legoAudio.isMuted()
  }
  static setMuted(muted: boolean): void {
    legoAudio.setMuted(muted)
  }
  static toggleMute(): boolean {
    return legoAudio.toggleMute()
  }
  static unlock(): void {
    legoAudio.unlock()
  }
  static dispose(): void {
    legoAudio.dispose()
  }
  static playBrickClick(): void {
    legoAudio.playBrickClick()
  }
  static playHover(): void {
    legoAudio.playHover()
  }
  static playDispatch(): void {
    legoAudio.playDispatch()
  }
  static playSuccess(): void {
    legoAudio.playSuccess()
  }
  static playWater(): void {
    legoAudio.playWater()
  }
  static playAlarm(): void {
    legoAudio.playAlarm()
  }
  static playRocketLaunch(): void {
    legoAudio.playRocketLaunch()
  }
}

export const legoAudio = new LegoAudio()
export default legoAudio
