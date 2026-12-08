/**
 * BIU 环球钓场 · 零外部音频资源 Web Audio API 程序化声景与交互音效引擎
 * - 懒初始化 + Safari/Chrome 自动播放恢复 + Node/Vitest 环境完全安全降级
 * - 氛围水声底噪：双声道粉/棕噪低通 LFO 呼吸水浪（-24dB 柔和防疲劳）+ 随昼夜主题与中国六大钓场自适应演变（与交互音效独立可控）
 * - 渔船动态水花：随航速平滑响应的带通船艏水浪声（停靠静默、航行柔和）
 * - 11 种精致任天堂/治愈系垂钓交互音效（悬停轻点、木琴点击、甩竿挥风、落水啵声、咬钩双铃、收鱼大九和弦、鱼王星辉、放生泡泡、开凿新池欢庆、装饰摆放、钓手登岛）
 */
import type { FisheryKey, WorldMood } from './atoll-layout'

export type PondSfxKind =
  | 'ui_click'
  | 'hover'
  | 'cast'
  | 'plop'
  | 'bite'
  | 'keep'
  | 'release'
  | 'dig_pond'
  | 'kingfish'
  | 'decor_place'
  | 'angler_join'
  | 'dive_in'
  | 'surface_up'

export interface PondAudioEngine {
  isMuted: () => boolean
  setMuted: (muted: boolean) => void
  toggleMute: () => boolean
  isAmbientMuted: () => boolean
  setAmbientMuted: (muted: boolean) => void
  toggleAmbientMute: () => boolean
  unlock: () => void
  play: (kind: PondSfxKind) => void
  setBoatSpeed: (speed01: number) => void
  setMood: (mood: WorldMood) => void
  setFishery: (key: FisheryKey) => void
  setUnderwater: (active: boolean) => void
  dispose: () => void
}

const STORAGE_KEY = 'biu.agent-pond.audioMuted'
const AMBIENT_STORAGE_KEY = 'biu.agent-pond.ambientMuted'
const HOVER_DEBOUNCE_MS = 65
const UI_CLICK_COOLDOWN_MS = 50
const MUTE_RAMP_SEC = 0.08
const MOOD_RAMP_SEC = 1.15
const BOAT_RAMP_SEC = 0.12

type AudioContextCtor = typeof AudioContext

interface MoodProfile {
  surfCenterHz: number
  surfDepthHz: number
  surfRateHz: number
  surfQ: number
  surfGain: number
  foamGain: number
  shimmerMinMs: number
  shimmerMaxMs: number
}

const MOOD_PROFILES: Record<WorldMood, MoodProfile> = {
  // 明亮海风海浪：140Hz ↔ 520Hz (330 ± 190Hz)，周期约 7.8s，音量约 -24dB (0.063)
  atoll: {
    surfCenterHz: 330,
    surfDepthHz: 190,
    surfRateHz: 0.128,
    surfQ: 1.85,
    surfGain: 0.063,
    foamGain: 0.013,
    shimmerMinMs: 5600,
    shimmerMaxMs: 10200,
  },
  // 落日余晖：更温暖柔和的低通海浪
  sunset: {
    surfCenterHz: 265,
    surfDepthHz: 135,
    surfRateHz: 0.116,
    surfQ: 1.45,
    surfGain: 0.056,
    foamGain: 0.005,
    shimmerMinMs: 7800,
    shimmerMaxMs: 12800,
  },
  // 荧光夜海：深沉静谧潮汐 + 细碎荧光铃星点
  night: {
    surfCenterHz: 210,
    surfDepthHz: 95,
    surfRateHz: 0.111,
    surfQ: 1.2,
    surfGain: 0.048,
    foamGain: 0.002,
    shimmerMinMs: 3200,
    shimmerMaxMs: 6800,
  },
}

interface FisherySoundProfile {
  surfCenterScale: number
  surfDepthScale: number
  surfRateScale: number
  surfQScale: number
  surfGainScale: number
  foamGainScale: number
  foamHpHz: number
  foamLpHz: number
  shimmerIntervalScale: number
}

const FISHERY_SOUND_PROFILES: Record<FisheryKey, FisherySoundProfile> = {
  // 海南·西沙玻璃海：温暖热带海浪
  xisha: {
    surfCenterScale: 1.0,
    surfDepthScale: 1.0,
    surfRateScale: 1.0,
    surfQScale: 1.0,
    surfGainScale: 1.0,
    foamGainScale: 1.0,
    foamHpHz: 950,
    foamLpHz: 2500,
    shimmerIntervalScale: 1.0,
  },
  // 四川·九寨沟：清亮叠水溪流 + 空灵高音五声
  jiuzhaigou: {
    surfCenterScale: 1.48,
    surfDepthScale: 0.72,
    surfRateScale: 1.75,
    surfQScale: 1.15,
    surfGainScale: 0.92,
    foamGainScale: 1.9,
    foamHpHz: 1250,
    foamLpHz: 3800,
    shimmerIntervalScale: 0.88,
  },
  // 湖北·武汉长江：浑厚开阔江涛
  wuhan: {
    surfCenterScale: 0.74,
    surfDepthScale: 1.12,
    surfRateScale: 0.82,
    surfQScale: 0.88,
    surfGainScale: 1.18,
    foamGainScale: 0.72,
    foamHpHz: 680,
    foamLpHz: 1850,
    shimmerIntervalScale: 1.12,
  },
  // 杭州·断桥残雪：柔和静水 + 清脆宋风风铃
  duanqiao: {
    surfCenterScale: 0.82,
    surfDepthScale: 0.62,
    surfRateScale: 0.74,
    surfQScale: 0.92,
    surfGainScale: 0.72,
    foamGainScale: 0.48,
    foamHpHz: 1100,
    foamLpHz: 2200,
    shimmerIntervalScale: 0.92,
  },
  // 陕晋·黄河钓场：低沉奔腾瀑布水雾
  huanghe: {
    surfCenterScale: 0.66,
    surfDepthScale: 1.32,
    surfRateScale: 1.48,
    surfQScale: 0.82,
    surfGainScale: 1.34,
    foamGainScale: 2.35,
    foamHpHz: 620,
    foamLpHz: 2900,
    shimmerIntervalScale: 1.05,
  },
  // 新疆·赛里木湖：清透高原微风 + 冰晶高音泛音
  sailimu: {
    surfCenterScale: 1.24,
    surfDepthScale: 0.85,
    surfRateScale: 0.84,
    surfQScale: 1.28,
    surfGainScale: 0.82,
    foamGainScale: 1.45,
    foamHpHz: 1450,
    foamLpHz: 4200,
    shimmerIntervalScale: 0.9,
  },
}

function normalizeFisheryKey(key: FisheryKey): FisheryKey {
  if (
    key === 'jiuzhaigou' ||
    key === 'wuhan' ||
    key === 'duanqiao' ||
    key === 'huanghe' ||
    key === 'sailimu'
  ) {
    return key
  }
  return 'xisha'
}

const GESTURE_UNLOCK_SFX = new Set<PondSfxKind>([
  'ui_click',
  'cast',
  'keep',
  'release',
  'dig_pond',
  'decor_place',
  'angler_join',
  'dive_in',
  'surface_up',
])

function getAudioContextCtor(): AudioContextCtor | null {
  if (typeof window === 'undefined') return null
  const win = window as unknown as {
    AudioContext?: AudioContextCtor
    webkitAudioContext?: AudioContextCtor
  }
  return win.AudioContext ?? win.webkitAudioContext ?? null
}

export function readStoredAudioMuted(): boolean {
  if (typeof localStorage === 'undefined') return false
  try {
    return localStorage.getItem(STORAGE_KEY) === 'true'
  } catch {
    return false
  }
}

export function readStoredAmbientMuted(): boolean {
  if (typeof localStorage === 'undefined') return true
  try {
    const raw = localStorage.getItem(AMBIENT_STORAGE_KEY)
    if (raw === null) return true
    return raw === 'true'
  } catch {
    return true
  }
}

function writeStoredMuted(muted: boolean): void {
  if (typeof localStorage === 'undefined') return
  try {
    localStorage.setItem(STORAGE_KEY, muted ? 'true' : 'false')
  } catch {
    // 隐私模式或受限环境静默忽略
  }
}

function writeStoredAmbientMuted(muted: boolean): void {
  if (typeof localStorage === 'undefined') return
  try {
    localStorage.setItem(AMBIENT_STORAGE_KEY, muted ? 'true' : 'false')
  } catch {
    // 隐私模式或受限环境静默忽略
  }
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0
  if (value <= 0) return 0
  if (value >= 1) return 1
  return value
}

function nowMs(): number {
  if (typeof performance !== 'undefined' && typeof performance.now === 'function') {
    return performance.now()
  }
  return Date.now()
}

/** 线性交叉淡入淡出缓冲区首尾，确保无缝循环零爆音 */
function crossfadeLoop(data: Float32Array, fadeSamples: number): void {
  const len = data.length
  const count = Math.min(fadeSamples, Math.floor(len / 4))
  if (count <= 1) return
  for (let i = 0; i < count; i += 1) {
    const t = i / count
    const fadeIn = Math.sin(t * Math.PI * 0.5)
    const fadeOut = Math.cos(t * Math.PI * 0.5)
    const head = data[i]
    const tail = data[len - count + i]
    data[i] = head * fadeIn + tail * fadeOut
  }
}

/** 生成 6 秒双声道柔和粉红/棕色混合噪声，用于温暖热带海浪 */
function createSurfNoiseBuffer(ctx: AudioContext): AudioBuffer {
  const durationSec = 6
  const length = Math.max(1, Math.floor(ctx.sampleRate * durationSec))
  const buffer = ctx.createBuffer(2, length, ctx.sampleRate)
  const fadeSamples = Math.floor(ctx.sampleRate * 0.25)

  for (let ch = 0; ch < 2; ch += 1) {
    const data = buffer.getChannelData(ch)
    let b0 = 0
    let b1 = 0
    let b2 = 0
    let b3 = 0
    let b4 = 0
    let b5 = 0
    let b6 = 0
    let brown = 0
    let peak = 0.001

    for (let i = 0; i < length; i += 1) {
      const white = Math.random() * 2 - 1
      b0 = 0.99886 * b0 + white * 0.0555179
      b1 = 0.99332 * b1 + white * 0.0750759
      b2 = 0.96900 * b2 + white * 0.1538520
      b3 = 0.86650 * b3 + white * 0.3104856
      b4 = 0.55000 * b4 + white * 0.5329522
      b5 = -0.7616 * b5 - white * 0.0168980
      const pink = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + white * 0.5362) * 0.11
      b6 = white * 0.115926

      brown = (brown + 0.024 * white) / 1.024
      const sample = pink * 0.65 + brown * 1.15 * 0.35
      data[i] = sample
      const abs = Math.abs(sample)
      if (abs > peak) peak = abs
    }

    const norm = 0.78 / peak
    for (let i = 0; i < length; i += 1) {
      data[i] *= norm
    }
    crossfadeLoop(data, fadeSamples)
  }

  return buffer
}

/** 生成 2 秒清脆浅粉白噪声，用于水花、甩竿风声与船艏尾迹 */
function createCrispNoiseBuffer(ctx: AudioContext): AudioBuffer {
  const durationSec = 2
  const length = Math.max(1, Math.floor(ctx.sampleRate * durationSec))
  const buffer = ctx.createBuffer(1, length, ctx.sampleRate)
  const data = buffer.getChannelData(0)
  let prev = 0
  for (let i = 0; i < length; i += 1) {
    const white = Math.random() * 2 - 1
    const sample = white * 0.72 + prev * 0.28
    prev = sample
    data[i] = sample * 0.82
  }
  crossfadeLoop(data, Math.floor(ctx.sampleRate * 0.15))
  return buffer
}

function rampParam(param: AudioParam, target: number, now: number, durationSec: number): void {
  param.cancelScheduledValues(now)
  param.setValueAtTime(param.value, now)
  param.linearRampToValueAtTime(target, now + durationSec)
}

function connectWithPan(
  ctx: AudioContext,
  source: AudioNode,
  dest: AudioNode,
  pan: number,
): AudioNode {
  if (typeof ctx.createStereoPanner === 'function' && Math.abs(pan) > 0.01) {
    const panner = ctx.createStereoPanner()
    panner.pan.setValueAtTime(Math.max(-1, Math.min(1, pan)), ctx.currentTime)
    source.connect(panner)
    panner.connect(dest)
    return panner
  }
  source.connect(dest)
  return source
}

export function createPondAudioEngine(): PondAudioEngine {
  let muted = readStoredAudioMuted()
  let ambientMuted = readStoredAmbientMuted()
  let currentMood: WorldMood = 'atoll'
  let currentFishery: FisheryKey = 'xisha'
  let boatSpeed = 0
  let isUnderwater = false
  let disposed = false
  let lastHoverAt = Number.NEGATIVE_INFINITY
  let lastUiClickAt = Number.NEGATIVE_INFINITY

  let ctx: AudioContext | null = null
  let masterGain: GainNode | null = null
  let compressor: DynamicsCompressorNode | null = null
  let ambientBus: GainNode | null = null
  let underwaterFilter: BiquadFilterNode | null = null
  let sfxBus: GainNode | null = null

  let surfNoiseBuffer: AudioBuffer | null = null
  let crispNoiseBuffer: AudioBuffer | null = null

  // 海洋氛围节点
  let surfSource: AudioBufferSourceNode | null = null
  let surfFilter: BiquadFilterNode | null = null
  let surfWaveGain: GainNode | null = null
  let surfBaseGain: GainNode | null = null
  let surfLfo: OscillatorNode | null = null
  let surfLfoGain: GainNode | null = null
  let surfSwellLfo: OscillatorNode | null = null
  let surfSwellLfoGain: GainNode | null = null

  let foamSource: AudioBufferSourceNode | null = null
  let foamHpFilter: BiquadFilterNode | null = null
  let foamLpFilter: BiquadFilterNode | null = null
  let foamGain: GainNode | null = null

  // 渔船水花节点
  let boatSource: AudioBufferSourceNode | null = null
  let boatFilter: BiquadFilterNode | null = null
  let boatBodyFilter: BiquadFilterNode | null = null
  let boatGain: GainNode | null = null
  let boatLfo: OscillatorNode | null = null
  let boatLfoGain: GainNode | null = null

  // 主题氛围点缀定时器（日光海风泛音 / 夜海荧光铃声）
  let shimmerTimer: ReturnType<typeof setTimeout> | null = null

  function clearShimmerTimer(): void {
    if (shimmerTimer !== null) {
      clearTimeout(shimmerTimer)
      shimmerTimer = null
    }
  }

  function applyMasterMuteRamp(immediate = false): void {
    if (!ctx || !masterGain) return
    const now = ctx.currentTime
    const target = muted ? 0 : 1
    if (immediate) {
      masterGain.gain.cancelScheduledValues(now)
      masterGain.gain.setValueAtTime(target, now)
    } else {
      rampParam(masterGain.gain, target, now, MUTE_RAMP_SEC)
    }
  }

  function applyAmbientMuteRamp(immediate = false): void {
    if (!ctx || !ambientBus) return
    const now = ctx.currentTime
    const target = ambientMuted ? 0 : 1
    if (immediate) {
      ambientBus.gain.cancelScheduledValues(now)
      ambientBus.gain.setValueAtTime(target, now)
    } else {
      rampParam(ambientBus.gain, target, now, MUTE_RAMP_SEC)
    }
  }

  function applyMoodNodes(immediate = false): void {
    if (!ctx || !surfFilter || !surfLfo || !surfLfoGain || !surfBaseGain || !foamGain) return
    const profile = MOOD_PROFILES[currentMood]
    const fishery = FISHERY_SOUND_PROFILES[currentFishery]
    const now = ctx.currentTime
    const dur = immediate ? 0.02 : MOOD_RAMP_SEC

    const targetCenterHz = Math.max(95, profile.surfCenterHz * fishery.surfCenterScale)
    const targetDepthHz = Math.max(
      24,
      Math.min(targetCenterHz * 0.72, profile.surfDepthHz * fishery.surfDepthScale),
    )
    const targetRateHz = Math.max(0.06, profile.surfRateHz * fishery.surfRateScale)
    const targetQ = Math.max(0.6, Math.min(4.0, profile.surfQ * fishery.surfQScale))
    const targetSurfGain = Math.min(0.11, profile.surfGain * fishery.surfGainScale)
    const targetFoamGain = Math.min(
      0.042,
      Math.max(profile.foamGain, currentFishery === 'huanghe' ? 0.008 : 0) * fishery.foamGainScale,
    )

    rampParam(surfFilter.frequency, targetCenterHz, now, dur)
    rampParam(surfFilter.Q, targetQ, now, dur)
    rampParam(surfLfo.frequency, targetRateHz, now, dur)
    rampParam(surfLfoGain.gain, targetDepthHz, now, dur)
    rampParam(surfBaseGain.gain, targetSurfGain, now, dur)
    rampParam(foamGain.gain, targetFoamGain, now, dur)
    if (foamHpFilter) rampParam(foamHpFilter.frequency, fishery.foamHpHz, now, dur)
    if (foamLpFilter) rampParam(foamLpFilter.frequency, fishery.foamLpHz, now, dur)
  }

  function applyBoatNodes(immediate = false): void {
    if (!ctx || !boatFilter || !boatGain || !boatLfoGain) return
    const now = ctx.currentTime
    const dur = immediate ? 0.02 : BOAT_RAMP_SEC
    const s = boatSpeed
    const freq = 320 + s * (850 - 320)
    const targetGain = s < 0.02 ? 0 : Math.pow(s, 1.25) * 0.088
    const chopDepth = s < 0.02 ? 0 : s * 72

    rampParam(boatFilter.frequency, freq, now, dur)
    rampParam(boatGain.gain, targetGain, now, dur)
    rampParam(boatLfoGain.gain, chopDepth, now, dur)
  }

  function applyUnderwaterFilter(immediate = false): void {
    if (!ctx || !underwaterFilter) return
    const now = ctx.currentTime
    const dur = immediate ? 0.02 : 0.42
    const targetFreq = isUnderwater ? 440 : 18000
    const targetQ = isUnderwater ? 1.65 : 0.707
    if (immediate) {
      underwaterFilter.frequency.cancelScheduledValues(now)
      underwaterFilter.frequency.setValueAtTime(targetFreq, now)
      underwaterFilter.Q.cancelScheduledValues(now)
      underwaterFilter.Q.setValueAtTime(targetQ, now)
    } else {
      rampParam(underwaterFilter.frequency, targetFreq, now, dur)
      rampParam(underwaterFilter.Q, targetQ, now, dur)
    }
  }

  function playMoodAmbientAccent(): void {
    if (disposed || muted || ambientMuted || !ctx || !ambientBus || ctx.state !== 'running') return
    const now = ctx.currentTime

    // 潜水状态：水下柔和上升气泡串，营造宁静深海呼吸感
    if (isUnderwater) {
      const bubbleCount = 3 + Math.floor(Math.random() * 3)
      for (let i = 0; i < bubbleCount; i += 1) {
        const start = now + i * (0.095 + Math.random() * 0.09)
        const baseFreq = 250 + Math.random() * 210
        const pan = (Math.random() - 0.5) * 0.9
        const osc = ctx.createOscillator()
        const gain = ctx.createGain()
        osc.type = 'sine'
        osc.frequency.setValueAtTime(baseFreq, start)
        osc.frequency.exponentialRampToValueAtTime(baseFreq * 1.85, start + 0.085)
        gain.gain.setValueAtTime(0.0001, start)
        gain.gain.linearRampToValueAtTime(0.022 + Math.random() * 0.012, start + 0.012)
        gain.gain.exponentialRampToValueAtTime(0.0001, start + 0.12)
        const panOut = connectWithPan(ctx, gain, ambientBus, pan)
        osc.connect(gain)
        osc.start(start)
        osc.stop(start + 0.14)
        osc.onended = () => {
          osc.disconnect()
          gain.disconnect()
          if (panOut !== gain) panOut.disconnect()
        }
      }
      return
    }

    // 地域特色点缀音色（非西沙时按中国名胜地貌奏响专属氛围泛音/风铃/五声音阶）
    if (currentFishery === 'jiuzhaigou') {
      // 九寨沟：空灵高音五声清泉泛音（C6–D6–E6–G6–A6–C7）
      const notes = [1046.5, 1174.66, 1318.51, 1567.98, 1760.0, 2093.0]
      const count = Math.random() < 0.55 ? 2 : 1
      for (let i = 0; i < count; i += 1) {
        const start = now + i * (0.24 + Math.random() * 0.2)
        const freq = notes[Math.floor(Math.random() * notes.length)]
        const pan = (Math.random() - 0.5) * 1.1
        const peak = 0.011 + Math.random() * 0.005

        const osc = ctx.createOscillator()
        const harm = ctx.createOscillator()
        const gain = ctx.createGain()
        const harmGain = ctx.createGain()

        osc.type = 'sine'
        osc.frequency.setValueAtTime(freq, start)
        harm.type = 'sine'
        harm.frequency.setValueAtTime(freq * 2, start)

        gain.gain.setValueAtTime(0.0001, start)
        gain.gain.linearRampToValueAtTime(peak, start + 0.03)
        gain.gain.exponentialRampToValueAtTime(0.0001, start + 1.85)

        harmGain.gain.setValueAtTime(0.0001, start)
        harmGain.gain.linearRampToValueAtTime(peak * 0.2, start + 0.02)
        harmGain.gain.exponentialRampToValueAtTime(0.0001, start + 0.65)

        const panOut = connectWithPan(ctx, gain, ambientBus, pan)
        osc.connect(gain)
        harm.connect(harmGain)
        harmGain.connect(gain)

        osc.start(start)
        harm.start(start)
        osc.stop(start + 1.92)
        harm.stop(start + 0.72)
        osc.onended = () => {
          osc.disconnect()
          harm.disconnect()
          harmGain.disconnect()
          gain.disconnect()
          if (panOut !== gain) panOut.disconnect()
        }
      }
      return
    }

    if (currentFishery === 'duanqiao') {
      // 杭州断桥：清脆宋风风铃（柔和金属泛音，D/G 羽五声高音）
      const notes = [783.99, 880.0, 1046.5, 1174.66, 1318.51, 1567.98]
      const count = Math.random() < 0.45 ? 2 : 1
      for (let i = 0; i < count; i += 1) {
        const start = now + i * (0.16 + Math.random() * 0.18)
        const freq = notes[Math.floor(Math.random() * notes.length)]
        const pan = (Math.random() - 0.5) * 0.95
        const peak = 0.012 + Math.random() * 0.006

        const osc = ctx.createOscillator()
        const bellOver = ctx.createOscillator()
        const gain = ctx.createGain()
        const overGain = ctx.createGain()

        osc.type = 'sine'
        osc.frequency.setValueAtTime(freq, start)
        bellOver.type = 'sine'
        bellOver.frequency.setValueAtTime(freq * 2.756, start)

        gain.gain.setValueAtTime(0.0001, start)
        gain.gain.linearRampToValueAtTime(peak, start + 0.01)
        gain.gain.exponentialRampToValueAtTime(0.0001, start + 1.55)

        overGain.gain.setValueAtTime(0.0001, start)
        overGain.gain.linearRampToValueAtTime(peak * 0.28, start + 0.008)
        overGain.gain.exponentialRampToValueAtTime(0.0001, start + 0.52)

        const panOut = connectWithPan(ctx, gain, ambientBus, pan)
        osc.connect(gain)
        bellOver.connect(overGain)
        overGain.connect(gain)

        osc.start(start)
        bellOver.start(start)
        osc.stop(start + 1.62)
        bellOver.stop(start + 0.58)
        osc.onended = () => {
          osc.disconnect()
          bellOver.disconnect()
          overGain.disconnect()
          gain.disconnect()
          if (panOut !== gain) panOut.disconnect()
        }
      }
      return
    }

    if (currentFishery === 'sailimu') {
      // 新疆赛里木湖：清透高原冰晶高音泛音（失谐晶体双正弦微光）
      const notes = [1318.51, 1479.98, 1760.0, 1975.53, 2349.32, 2637.02]
      const freq = notes[Math.floor(Math.random() * notes.length)]
      const pan = (Math.random() - 0.5) * 1.15

      const mix = ctx.createGain()
      mix.gain.setValueAtTime(0.0001, now)
      mix.gain.linearRampToValueAtTime(0.01, now + 0.45)
      mix.gain.exponentialRampToValueAtTime(0.0001, now + 2.75)

      const panOut = connectWithPan(ctx, mix, ambientBus, pan)
      const o1 = ctx.createOscillator()
      const o2 = ctx.createOscillator()
      o1.type = 'sine'
      o2.type = 'sine'
      o1.frequency.setValueAtTime(freq, now)
      o2.frequency.setValueAtTime(freq * 1.5, now)
      o2.detune.setValueAtTime(6, now)

      o1.connect(mix)
      o2.connect(mix)
      o1.start(now)
      o2.start(now)
      o1.stop(now + 2.85)
      o2.stop(now + 2.85)
      o1.onended = () => {
        o1.disconnect()
        o2.disconnect()
        mix.disconnect()
        if (panOut !== mix) panOut.disconnect()
      }
      return
    }

    if (currentFishery === 'wuhan') {
      // 湖北·武汉长江：轮替播放「远景长江轮渡/绿皮火车柔和双音汽笛」「江汉关悠扬钟声泛音」与「开阔大江低频共鸣」
      const roll = Math.random()
      const pan = (Math.random() - 0.5) * 0.78
      if (roll < 0.36) {
        // 远景长江轮渡 / 绿皮小火车低沉双音汽笛（经低通滤波柔和消散在江面）
        const hornChords: Array<[number, number]> = [
          [185.0, 233.08], // F#3 + Bb3 浑厚江船汽笛
          [220.0, 277.18], // A3 + C#4 复古火车鸣笛
          [196.0, 246.94], // G3 + B3 悠远江城汽笛
        ]
        const [f1, f2] = hornChords[Math.floor(Math.random() * hornChords.length)]
        const lp = ctx.createBiquadFilter()
        lp.type = 'lowpass'
        lp.frequency.setValueAtTime(520, now)
        const mix = ctx.createGain()
        mix.gain.setValueAtTime(0.0001, now)
        mix.gain.linearRampToValueAtTime(0.011, now + 0.32)
        mix.gain.setValueAtTime(0.0095, now + 1.15)
        mix.gain.exponentialRampToValueAtTime(0.0001, now + 2.55)

        lp.connect(mix)
        const panOut = connectWithPan(ctx, mix, ambientBus, pan)
        const o1 = ctx.createOscillator()
        const o2 = ctx.createOscillator()
        o1.type = 'triangle'
        o2.type = 'sine'
        o1.frequency.setValueAtTime(f1, now)
        o2.frequency.setValueAtTime(f2, now)
        o1.connect(lp)
        o2.connect(lp)
        o1.start(now)
        o2.start(now)
        o1.stop(now + 2.65)
        o2.stop(now + 2.65)
        o1.onended = () => {
          o1.disconnect()
          o2.disconnect()
          lp.disconnect()
          mix.disconnect()
          if (panOut !== mix) panOut.disconnect()
        }
        return
      }
      if (roll < 0.64) {
        // 远景江汉关百年钟楼悠扬钟声泛音（2 响西敏寺风格清越钟韵）
        const chimeNotes = [523.25, 659.25, 587.33, 440.0]
        const baseFreq = chimeNotes[Math.floor(Math.random() * chimeNotes.length)]
        for (let i = 0; i < 2; i += 1) {
          const start = now + i * 0.62
          const f = i === 0 ? baseFreq : baseFreq * 0.75
          const mix = ctx.createGain()
          mix.gain.setValueAtTime(0.0001, start)
          mix.gain.linearRampToValueAtTime(0.0095, start + 0.03)
          mix.gain.exponentialRampToValueAtTime(0.0001, start + 2.4)
          const panOut = connectWithPan(ctx, mix, ambientBus, pan * 0.8)
          const o1 = ctx.createOscillator()
          const o2 = ctx.createOscillator()
          o1.type = 'sine'
          o2.type = 'sine'
          o1.frequency.setValueAtTime(f, start)
          o2.frequency.setValueAtTime(f * 2.0, start)
          const g2 = ctx.createGain()
          g2.gain.setValueAtTime(0.26, start)
          o1.connect(mix)
          o2.connect(g2)
          g2.connect(mix)
          o1.start(start)
          o2.start(start)
          o1.stop(start + 2.5)
          o2.stop(start + 2.5)
          o1.onended = () => {
            o1.disconnect()
            o2.disconnect()
            g2.disconnect()
            mix.disconnect()
            if (panOut !== mix) panOut.disconnect()
          }
        }
        return
      }
      // 其余概率走浑厚开阔长江低中频纯五度泛音共鸣
      const wuhanChords: Array<[number, number]> = [
        [246.94, 369.99], // B3 + F#4
        [261.63, 392.0], // C4 + G4
        [293.66, 440.0], // D4 + A4
      ]
      const [f1, f2] = wuhanChords[Math.floor(Math.random() * wuhanChords.length)]
      const mix = ctx.createGain()
      mix.gain.setValueAtTime(0.0001, now)
      mix.gain.linearRampToValueAtTime(0.011, now + 1.15)
      mix.gain.exponentialRampToValueAtTime(0.0001, now + 3.6)
      const panOut = connectWithPan(ctx, mix, ambientBus, pan)
      const o1 = ctx.createOscillator()
      const o2 = ctx.createOscillator()
      o1.type = 'sine'
      o2.type = 'sine'
      o1.frequency.setValueAtTime(f1, now)
      o2.frequency.setValueAtTime(f2, now)
      o1.connect(mix)
      o2.connect(mix)
      o1.start(now)
      o2.start(now)
      o1.stop(now + 3.7)
      o2.stop(now + 3.7)
      o1.onended = () => {
        o1.disconnect()
        o2.disconnect()
        mix.disconnect()
        if (panOut !== mix) panOut.disconnect()
      }
      return
    }

    if (currentFishery === 'huanghe') {
      // 陕晋黄河：浑厚开阔大江大河低中频纯五度泛音共鸣
      const chords: Array<[number, number]> = [
        [196.0, 293.66], // G3 + D4
        [220.0, 329.63], // A3 + E4
        [261.63, 392.0], // C4 + G4
      ]
      const [f1, f2] = chords[Math.floor(Math.random() * chords.length)]
      const pan = (Math.random() - 0.5) * 0.7
      const mix = ctx.createGain()
      mix.gain.setValueAtTime(0.0001, now)
      mix.gain.linearRampToValueAtTime(0.011, now + 1.15)
      mix.gain.exponentialRampToValueAtTime(0.0001, now + 3.6)

      const panOut = connectWithPan(ctx, mix, ambientBus, pan)
      const o1 = ctx.createOscillator()
      const o2 = ctx.createOscillator()
      o1.type = 'sine'
      o2.type = 'sine'
      o1.frequency.setValueAtTime(f1, now)
      o2.frequency.setValueAtTime(f2, now)

      o1.connect(mix)
      o2.connect(mix)
      o1.start(now)
      o2.start(now)
      o1.stop(now + 3.7)
      o2.stop(now + 3.7)
      o1.onended = () => {
        o1.disconnect()
        o2.disconnect()
        mix.disconnect()
        if (panOut !== mix) panOut.disconnect()
      }
      return
    }

    if (currentMood === 'night') {
      // 荧光夜海：清透细碎的生物荧光铃星点（D 大调五声音阶高音区）
      const notes = [880, 987.77, 1174.66, 1318.51, 1479.98, 1760, 1975.53]
      const count = Math.random() < 0.45 ? 2 : 1
      for (let i = 0; i < count; i += 1) {
        const start = now + i * (0.18 + Math.random() * 0.22)
        const freq = notes[Math.floor(Math.random() * notes.length)]
        const pan = (Math.random() - 0.5) * 1.15
        const peak = 0.013 + Math.random() * 0.008

        const osc = ctx.createOscillator()
        const overtone = ctx.createOscillator()
        const gain = ctx.createGain()
        const overGain = ctx.createGain()

        osc.type = 'sine'
        osc.frequency.setValueAtTime(freq, start)

        overtone.type = 'sine'
        overtone.frequency.setValueAtTime(freq * 2.756, start)

        gain.gain.setValueAtTime(0.0001, start)
        gain.gain.linearRampToValueAtTime(peak, start + 0.015)
        gain.gain.exponentialRampToValueAtTime(0.0001, start + 1.45)

        overGain.gain.setValueAtTime(0.0001, start)
        overGain.gain.linearRampToValueAtTime(peak * 0.22, start + 0.01)
        overGain.gain.exponentialRampToValueAtTime(0.0001, start + 0.42)

        const panOut = connectWithPan(ctx, gain, ambientBus, pan)
        osc.connect(gain)
        overtone.connect(overGain)
        overGain.connect(gain)

        osc.start(start)
        overtone.start(start)
        osc.stop(start + 1.52)
        overtone.stop(start + 0.48)
        osc.onended = () => {
          osc.disconnect()
          overtone.disconnect()
          overGain.disconnect()
          gain.disconnect()
          if (panOut !== gain) panOut.disconnect()
        }
      }
      return
    }

    if (currentMood === 'atoll') {
      // 阳光环礁：极轻柔的远方热带海风泛音微光
      const chords: Array<[number, number]> = [
        [659.25, 987.77], // E5 + B5
        [587.33, 880.0], // D5 + A5
        [523.25, 783.99], // C5 + G5
        [783.99, 1174.66], // G5 + D6
      ]
      const [f1, f2] = chords[Math.floor(Math.random() * chords.length)]
      const pan = (Math.random() - 0.5) * 0.9
      const mix = ctx.createGain()
      mix.gain.setValueAtTime(0.0001, now)
      mix.gain.linearRampToValueAtTime(0.014, now + 0.95)
      mix.gain.exponentialRampToValueAtTime(0.0001, now + 3.2)

      const panOut = connectWithPan(ctx, mix, ambientBus, pan)
      const o1 = ctx.createOscillator()
      const o2 = ctx.createOscillator()
      o1.type = 'sine'
      o2.type = 'sine'
      o1.frequency.setValueAtTime(f1, now)
      o2.frequency.setValueAtTime(f2, now)
      o2.detune.setValueAtTime(4, now)

      o1.connect(mix)
      o2.connect(mix)
      o1.start(now)
      o2.start(now)
      o1.stop(now + 3.3)
      o2.stop(now + 3.3)
      o1.onended = () => {
        o1.disconnect()
        o2.disconnect()
        mix.disconnect()
        if (panOut !== mix) panOut.disconnect()
      }
      return
    }

    // 落日余晖：温暖低频余晖轻叹
    const notes = [293.66, 329.63, 392.0, 440.0]
    const freq = notes[Math.floor(Math.random() * notes.length)]
    const osc = ctx.createOscillator()
    const gain = ctx.createGain()
    osc.type = 'sine'
    osc.frequency.setValueAtTime(freq, now)

    gain.gain.setValueAtTime(0.0001, now)
    gain.gain.linearRampToValueAtTime(0.011, now + 1.1)
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 3.4)

    osc.connect(gain)
    gain.connect(ambientBus)
    osc.start(now)
    osc.stop(now + 3.5)
    osc.onended = () => {
      osc.disconnect()
      gain.disconnect()
    }
  }

  function scheduleNextShimmer(): void {
    clearShimmerTimer()
    if (disposed || !ctx) return
    const profile = MOOD_PROFILES[currentMood]
    const fishery = FISHERY_SOUND_PROFILES[currentFishery]
    const baseDelay = isUnderwater
      ? 2200 + Math.random() * 2400
      : profile.shimmerMinMs + Math.random() * (profile.shimmerMaxMs - profile.shimmerMinMs)
    const delay = Math.max(1800, baseDelay * (isUnderwater ? 1 : fishery.shimmerIntervalScale))
    shimmerTimer = setTimeout(() => {
      shimmerTimer = null
      if (disposed) return
      playMoodAmbientAccent()
      scheduleNextShimmer()
    }, delay)
  }

  function initGraph(): boolean {
    if (disposed) return false
    if (ctx) return true
    const Ctor = getAudioContextCtor()
    if (!Ctor) return false

    try {
      ctx = new Ctor()
    } catch {
      return false
    }

    // 安全母线：限幅压缩 -> 总音量推子（确保静音为绝对 0 无尾音）-> 输出
    compressor = ctx.createDynamicsCompressor()
    compressor.threshold.setValueAtTime(-8, ctx.currentTime)
    compressor.knee.setValueAtTime(18, ctx.currentTime)
    compressor.ratio.setValueAtTime(4, ctx.currentTime)
    compressor.attack.setValueAtTime(0.005, ctx.currentTime)
    compressor.release.setValueAtTime(0.15, ctx.currentTime)

    masterGain = ctx.createGain()
    masterGain.gain.setValueAtTime(0, ctx.currentTime)

    ambientBus = ctx.createGain()
    ambientBus.gain.setValueAtTime(ambientMuted ? 0 : 1, ctx.currentTime)

    // 潜水低通滤波器：水面以上 18kHz 全通，潜入西沙海底平滑降至 440Hz 营造深海隔音质感
    underwaterFilter = ctx.createBiquadFilter()
    underwaterFilter.type = 'lowpass'
    underwaterFilter.frequency.setValueAtTime(isUnderwater ? 440 : 18000, ctx.currentTime)
    underwaterFilter.Q.setValueAtTime(isUnderwater ? 1.65 : 0.707, ctx.currentTime)

    sfxBus = ctx.createGain()
    sfxBus.gain.setValueAtTime(0.88, ctx.currentTime)

    ambientBus.connect(underwaterFilter)
    underwaterFilter.connect(compressor)
    sfxBus.connect(compressor)
    compressor.connect(masterGain)
    masterGain.connect(ctx.destination)

    // 预生成程序化噪声缓冲
    surfNoiseBuffer = createSurfNoiseBuffer(ctx)
    crispNoiseBuffer = createCrispNoiseBuffer(ctx)

    // 1) 主海洋呼吸浪床
    surfSource = ctx.createBufferSource()
    surfSource.buffer = surfNoiseBuffer
    surfSource.loop = true

    surfFilter = ctx.createBiquadFilter()
    surfFilter.type = 'lowpass'

    // 浪潮起伏音量呼吸（随海浪滤镜轻柔起伏）
    surfWaveGain = ctx.createGain()
    surfWaveGain.gain.setValueAtTime(1, ctx.currentTime)

    surfBaseGain = ctx.createGain()

    surfLfo = ctx.createOscillator()
    surfLfo.type = 'sine'
    surfLfoGain = ctx.createGain()
    surfLfo.connect(surfLfoGain)
    surfLfoGain.connect(surfFilter.frequency)

    surfSwellLfo = ctx.createOscillator()
    surfSwellLfo.type = 'sine'
    surfSwellLfo.frequency.setValueAtTime(0.112, ctx.currentTime)
    surfSwellLfoGain = ctx.createGain()
    surfSwellLfoGain.gain.setValueAtTime(0.18, ctx.currentTime)
    surfSwellLfo.connect(surfSwellLfoGain)
    surfSwellLfoGain.connect(surfWaveGain.gain)

    surfSource.connect(surfFilter)
    surfFilter.connect(surfBaseGain)
    surfBaseGain.connect(surfWaveGain)
    surfWaveGain.connect(ambientBus)

    // 浅滩细浪白沫 / 溪流叠水 / 瀑布水雾层（随主浪一起起伏呼吸，并随钓场自适应滤波）
    foamSource = ctx.createBufferSource()
    foamSource.buffer = crispNoiseBuffer
    foamSource.loop = true
    foamHpFilter = ctx.createBiquadFilter()
    foamHpFilter.type = 'highpass'
    foamHpFilter.frequency.setValueAtTime(950, ctx.currentTime)
    foamLpFilter = ctx.createBiquadFilter()
    foamLpFilter.type = 'lowpass'
    foamLpFilter.frequency.setValueAtTime(2500, ctx.currentTime)
    foamGain = ctx.createGain()
    foamSource.connect(foamHpFilter)
    foamHpFilter.connect(foamLpFilter)
    foamLpFilter.connect(foamGain)
    foamGain.connect(surfWaveGain)

    // 2) 渔船水花尾迹层
    boatSource = ctx.createBufferSource()
    boatSource.buffer = crispNoiseBuffer
    boatSource.loop = true

    boatFilter = ctx.createBiquadFilter()
    boatFilter.type = 'bandpass'
    boatFilter.Q.setValueAtTime(1.55, ctx.currentTime)

    boatBodyFilter = ctx.createBiquadFilter()
    boatBodyFilter.type = 'lowpass'
    boatBodyFilter.frequency.setValueAtTime(260, ctx.currentTime)

    const boatBodyMix = ctx.createGain()
    boatBodyMix.gain.setValueAtTime(0.32, ctx.currentTime)

    boatGain = ctx.createGain()
    boatGain.gain.setValueAtTime(0, ctx.currentTime)

    // 船艏破浪轻柔节律起伏
    boatLfo = ctx.createOscillator()
    boatLfo.type = 'sine'
    boatLfo.frequency.setValueAtTime(2.35, ctx.currentTime)
    boatLfoGain = ctx.createGain()
    boatLfoGain.gain.setValueAtTime(0, ctx.currentTime)
    boatLfo.connect(boatLfoGain)
    boatLfoGain.connect(boatFilter.frequency)

    boatSource.connect(boatFilter)
    boatFilter.connect(boatGain)
    boatSource.connect(boatBodyFilter)
    boatBodyFilter.connect(boatBodyMix)
    boatBodyMix.connect(boatGain)
    boatGain.connect(ambientBus)

    applyMoodNodes(true)
    applyBoatNodes(true)

    const startTime = ctx.currentTime
    surfSource.start(startTime)
    surfLfo.start(startTime)
    surfSwellLfo.start(startTime)
    foamSource.start(startTime)
    boatSource.start(startTime)
    boatLfo.start(startTime)

    scheduleNextShimmer()
    return true
  }

  /** Safari iOS 兼容：播放 1 采样静音脉冲确保硬件音频通道激活 */
  function playSilentUnlockPulse(audioCtx: AudioContext): void {
    try {
      const silent = audioCtx.createBuffer(1, 1, audioCtx.sampleRate)
      const src = audioCtx.createBufferSource()
      src.buffer = silent
      src.connect(audioCtx.destination)
      src.start(0)
      src.onended = () => src.disconnect()
    } catch {
      // 忽略异常
    }
  }

  function unlock(): void {
    if (disposed) return
    if (!initGraph() || !ctx) return

    playSilentUnlockPulse(ctx)

    if (ctx.state === 'suspended') {
      void ctx
        .resume()
        .then(() => {
          if (!disposed) applyMasterMuteRamp(false)
        })
        .catch(() => {
          // 浏览器策略阻止自动恢复时保持静默等待下次手势
        })
    } else {
      applyMasterMuteRamp(false)
    }
  }

  // ---- 声学合成原语 ----

  /** 温暖木琴/卡林巴弹拨音色 */
  function triggerWoodenPluck(
    audioCtx: AudioContext,
    dest: AudioNode,
    freq: number,
    startTime: number,
    durationSec: number,
    peakGain: number,
    pan = 0,
  ): void {
    const body = audioCtx.createOscillator()
    const harmonic = audioCtx.createOscillator()
    const attackClick = audioCtx.createOscillator()

    const bodyGain = audioCtx.createGain()
    const harmGain = audioCtx.createGain()
    const clickGain = audioCtx.createGain()
    const woodFilter = audioCtx.createBiquadFilter()

    body.type = 'sine'
    body.frequency.setValueAtTime(freq, startTime)

    harmonic.type = 'triangle'
    harmonic.frequency.setValueAtTime(freq * 2, startTime)

    attackClick.type = 'sine'
    attackClick.frequency.setValueAtTime(freq * 4, startTime)

    woodFilter.type = 'lowpass'
    woodFilter.frequency.setValueAtTime(Math.min(4800, freq * 4.5), startTime)
    woodFilter.frequency.exponentialRampToValueAtTime(
      Math.max(900, freq * 1.8),
      startTime + durationSec * 0.6,
    )

    bodyGain.gain.setValueAtTime(0.0001, startTime)
    bodyGain.gain.linearRampToValueAtTime(peakGain, startTime + 0.006)
    bodyGain.gain.exponentialRampToValueAtTime(0.0001, startTime + durationSec)

    harmGain.gain.setValueAtTime(0.0001, startTime)
    harmGain.gain.linearRampToValueAtTime(peakGain * 0.28, startTime + 0.004)
    harmGain.gain.exponentialRampToValueAtTime(0.0001, startTime + durationSec * 0.42)

    clickGain.gain.setValueAtTime(0.0001, startTime)
    clickGain.gain.linearRampToValueAtTime(peakGain * 0.16, startTime + 0.002)
    clickGain.gain.exponentialRampToValueAtTime(0.0001, startTime + 0.022)

    body.connect(bodyGain)
    harmonic.connect(harmGain)
    harmGain.connect(woodFilter)
    attackClick.connect(clickGain)
    clickGain.connect(woodFilter)

    const outMix = audioCtx.createGain()
    outMix.gain.setValueAtTime(1, startTime)
    bodyGain.connect(outMix)
    woodFilter.connect(outMix)
    const panOut = connectWithPan(audioCtx, outMix, dest, pan)

    body.start(startTime)
    harmonic.start(startTime)
    attackClick.start(startTime)
    body.stop(startTime + durationSec + 0.03)
    harmonic.stop(startTime + durationSec * 0.48 + 0.02)
    attackClick.stop(startTime + 0.03)

    body.onended = () => {
      body.disconnect()
      harmonic.disconnect()
      attackClick.disconnect()
      bodyGain.disconnect()
      harmGain.disconnect()
      clickGain.disconnect()
      woodFilter.disconnect()
      outMix.disconnect()
      if (panOut !== outMix) panOut.disconnect()
    }
  }

  /** 带通噪声突发（水花、挥竿风声、海浪轻溅） */
  function triggerNoiseSweep(
    audioCtx: AudioContext,
    dest: AudioNode,
    opts: {
      startTime: number
      durationSec: number
      startFreq: number
      midFreq?: number
      midRatio?: number
      endFreq: number
      q: number
      peakGain: number
      attackSec?: number
      filterType?: BiquadFilterType
      pan?: number
    },
  ): void {
    if (!crispNoiseBuffer) return
    const {
      startTime,
      durationSec,
      startFreq,
      midFreq,
      midRatio = 0.45,
      endFreq,
      q,
      peakGain,
      attackSec = 0.012,
      filterType = 'bandpass',
      pan = 0,
    } = opts

    const src = audioCtx.createBufferSource()
    src.buffer = crispNoiseBuffer
    src.loop = true

    const filter = audioCtx.createBiquadFilter()
    filter.type = filterType
    filter.Q.setValueAtTime(q, startTime)
    filter.frequency.setValueAtTime(Math.max(40, startFreq), startTime)
    if (midFreq !== undefined) {
      filter.frequency.exponentialRampToValueAtTime(
        Math.max(40, midFreq),
        startTime + durationSec * midRatio,
      )
    }
    filter.frequency.exponentialRampToValueAtTime(Math.max(40, endFreq), startTime + durationSec)

    const gain = audioCtx.createGain()
    gain.gain.setValueAtTime(0.0001, startTime)
    gain.gain.linearRampToValueAtTime(peakGain, startTime + attackSec)
    gain.gain.exponentialRampToValueAtTime(0.0001, startTime + durationSec)

    src.connect(filter)
    filter.connect(gain)
    const panOut = connectWithPan(audioCtx, gain, dest, pan)

    const offset = Math.random() * Math.max(0.1, crispNoiseBuffer.duration - 0.5)
    src.start(startTime, offset)
    src.stop(startTime + durationSec + 0.03)
    src.onended = () => {
      src.disconnect()
      filter.disconnect()
      gain.disconnect()
      if (panOut !== gain) panOut.disconnect()
    }
  }

  /** 清脆水滴泡泡啵声（可预约精确起始时间，供 cast 自动接 plop 使用） */
  function triggerPlopAt(audioCtx: AudioContext, dest: AudioNode, startTime: number): void {
    // 主水滴气泡：280Hz → 640Hz 快速上扬弯音
    const drop = audioCtx.createOscillator()
    const dropGain = audioCtx.createGain()
    drop.type = 'sine'
    drop.frequency.setValueAtTime(280, startTime)
    drop.frequency.exponentialRampToValueAtTime(640, startTime + 0.095)

    dropGain.gain.setValueAtTime(0.0001, startTime)
    dropGain.gain.linearRampToValueAtTime(0.24, startTime + 0.006)
    dropGain.gain.exponentialRampToValueAtTime(0.0001, startTime + 0.135)

    drop.connect(dropGain)
    dropGain.connect(dest)
    drop.start(startTime)
    drop.stop(startTime + 0.15)
    drop.onended = () => {
      drop.disconnect()
      dropGain.disconnect()
    }

    // 次级回弹小水泡（增添灵动水感）
    const bubbleStart = startTime + 0.068
    const bubble = audioCtx.createOscillator()
    const bubbleGain = audioCtx.createGain()
    bubble.type = 'sine'
    bubble.frequency.setValueAtTime(460, bubbleStart)
    bubble.frequency.exponentialRampToValueAtTime(780, bubbleStart + 0.055)

    bubbleGain.gain.setValueAtTime(0.0001, bubbleStart)
    bubbleGain.gain.linearRampToValueAtTime(0.075, bubbleStart + 0.005)
    bubbleGain.gain.exponentialRampToValueAtTime(0.0001, bubbleStart + 0.075)

    bubble.connect(bubbleGain)
    bubbleGain.connect(dest)
    bubble.start(bubbleStart)
    bubble.stop(bubbleStart + 0.09)
    bubble.onended = () => {
      bubble.disconnect()
      bubbleGain.disconnect()
    }

    // 短促水花飞溅过滤噪声
    triggerNoiseSweep(audioCtx, dest, {
      startTime,
      durationSec: 0.115,
      startFreq: 1180,
      endFreq: 560,
      q: 1.4,
      peakGain: 0.115,
      attackSec: 0.006,
    })
  }

  /** 清亮小铃铛音色（咬钩提示 / 鱼王星辉） */
  function triggerBellChime(
    audioCtx: AudioContext,
    dest: AudioNode,
    freq: number,
    startTime: number,
    durationSec: number,
    peakGain: number,
    pan = 0,
  ): void {
    const fundamental = audioCtx.createOscillator()
    const octave = audioCtx.createOscillator()
    const shimmer = audioCtx.createOscillator()

    const fundGain = audioCtx.createGain()
    const octGain = audioCtx.createGain()
    const shimGain = audioCtx.createGain()
    const mix = audioCtx.createGain()

    fundamental.type = 'sine'
    fundamental.frequency.setValueAtTime(freq, startTime)

    octave.type = 'triangle'
    octave.frequency.setValueAtTime(freq * 2, startTime)

    shimmer.type = 'sine'
    shimmer.frequency.setValueAtTime(freq * 3, startTime)

    fundGain.gain.setValueAtTime(0.0001, startTime)
    fundGain.gain.linearRampToValueAtTime(peakGain, startTime + 0.004)
    fundGain.gain.exponentialRampToValueAtTime(0.0001, startTime + durationSec)

    octGain.gain.setValueAtTime(0.0001, startTime)
    octGain.gain.linearRampToValueAtTime(peakGain * 0.25, startTime + 0.003)
    octGain.gain.exponentialRampToValueAtTime(0.0001, startTime + durationSec * 0.55)

    shimGain.gain.setValueAtTime(0.0001, startTime)
    shimGain.gain.linearRampToValueAtTime(peakGain * 0.09, startTime + 0.002)
    shimGain.gain.exponentialRampToValueAtTime(0.0001, startTime + durationSec * 0.3)

    fundamental.connect(fundGain)
    octave.connect(octGain)
    shimmer.connect(shimGain)
    fundGain.connect(mix)
    octGain.connect(mix)
    shimGain.connect(mix)

    const panOut = connectWithPan(audioCtx, mix, dest, pan)

    fundamental.start(startTime)
    octave.start(startTime)
    shimmer.start(startTime)
    fundamental.stop(startTime + durationSec + 0.03)
    octave.stop(startTime + durationSec * 0.6 + 0.02)
    shimmer.stop(startTime + durationSec * 0.35 + 0.02)

    fundamental.onended = () => {
      fundamental.disconnect()
      octave.disconnect()
      shimmer.disconnect()
      fundGain.disconnect()
      octGain.disconnect()
      shimGain.disconnect()
      mix.disconnect()
      if (panOut !== mix) panOut.disconnect()
    }
  }

  function playSfxNow(kind: PondSfxKind): void {
    if (!ctx || !sfxBus) return
    const now = ctx.currentTime

    switch (kind) {
      case 'hover': {
        const ts = nowMs()
        if (ts - lastHoverAt < HOVER_DEBOUNCE_MS) return
        lastHoverAt = ts

        const osc = ctx.createOscillator()
        const gain = ctx.createGain()
        osc.type = 'sine'
        osc.frequency.setValueAtTime(720, now)
        osc.frequency.exponentialRampToValueAtTime(540, now + 0.028)

        gain.gain.setValueAtTime(0.0001, now)
        gain.gain.linearRampToValueAtTime(0.042, now + 0.003)
        gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.034)

        osc.connect(gain)
        gain.connect(sfxBus)
        osc.start(now)
        osc.stop(now + 0.04)
        osc.onended = () => {
          osc.disconnect()
          gain.disconnect()
        }
        return
      }

      case 'ui_click': {
        const ts = nowMs()
        if (ts - lastUiClickAt < UI_CLICK_COOLDOWN_MS) return
        lastUiClickAt = ts

        // 温暖清脆的竹木/马林巴按键声（正弦+三角波短促音高包络）
        const body = ctx.createOscillator()
        const harm = ctx.createOscillator()
        const filter = ctx.createBiquadFilter()
        const bodyGain = ctx.createGain()
        const harmGain = ctx.createGain()

        body.type = 'sine'
        body.frequency.setValueAtTime(520, now)
        body.frequency.exponentialRampToValueAtTime(760, now + 0.012)
        body.frequency.exponentialRampToValueAtTime(610, now + 0.062)

        harm.type = 'triangle'
        harm.frequency.setValueAtTime(1040, now)
        harm.frequency.exponentialRampToValueAtTime(820, now + 0.045)

        filter.type = 'lowpass'
        filter.frequency.setValueAtTime(1900, now)

        bodyGain.gain.setValueAtTime(0.0001, now)
        bodyGain.gain.linearRampToValueAtTime(0.155, now + 0.003)
        bodyGain.gain.exponentialRampToValueAtTime(0.0001, now + 0.068)

        harmGain.gain.setValueAtTime(0.0001, now)
        harmGain.gain.linearRampToValueAtTime(0.058, now + 0.002)
        harmGain.gain.exponentialRampToValueAtTime(0.0001, now + 0.046)

        body.connect(bodyGain)
        bodyGain.connect(sfxBus)
        harm.connect(filter)
        filter.connect(harmGain)
        harmGain.connect(sfxBus)

        body.start(now)
        harm.start(now)
        body.stop(now + 0.075)
        harm.stop(now + 0.055)
        body.onended = () => {
          body.disconnect()
          harm.disconnect()
          filter.disconnect()
          bodyGain.disconnect()
          harmGain.disconnect()
        }
        return
      }

      case 'cast': {
        // 轻盈甩竿挥风（带通噪声先升后降）
        triggerNoiseSweep(ctx, sfxBus, {
          startTime: now,
          durationSec: 0.24,
          startFreq: 420,
          midFreq: 1920,
          midRatio: 0.44,
          endFreq: 620,
          q: 2.35,
          peakGain: 0.165,
          attackSec: 0.028,
        })

        // 鱼竿微颤弹性轻哨
        const whip = ctx.createOscillator()
        const whipGain = ctx.createGain()
        whip.type = 'sine'
        whip.frequency.setValueAtTime(210, now)
        whip.frequency.exponentialRampToValueAtTime(560, now + 0.105)
        whipGain.gain.setValueAtTime(0.0001, now)
        whipGain.gain.linearRampToValueAtTime(0.048, now + 0.025)
        whipGain.gain.exponentialRampToValueAtTime(0.0001, now + 0.12)
        whip.connect(whipGain)
        whipGain.connect(sfxBus)
        whip.start(now)
        whip.stop(now + 0.13)
        whip.onended = () => {
          whip.disconnect()
          whipGain.disconnect()
        }

        // 约 280ms 后自动衔接清脆鱼漂落水啵声
        triggerPlopAt(ctx, sfxBus, now + 0.28)
        return
      }

      case 'plop': {
        triggerPlopAt(ctx, sfxBus, now)
        return
      }

      case 'bite': {
        // 鱼儿咬钩拉漂水花涟漪
        triggerNoiseSweep(ctx, sfxBus, {
          startTime: now,
          durationSec: 0.13,
          startFreq: 920,
          endFreq: 480,
          q: 1.5,
          peakGain: 0.125,
          attackSec: 0.006,
        })
        triggerNoiseSweep(ctx, sfxBus, {
          startTime: now + 0.095,
          durationSec: 0.15,
          startFreq: 1320,
          endFreq: 620,
          q: 1.6,
          peakGain: 0.095,
          attackSec: 0.008,
        })

        // 水面拉扯轻咚
        const tug = ctx.createOscillator()
        const tugGain = ctx.createGain()
        tug.type = 'sine'
        tug.frequency.setValueAtTime(195, now)
        tug.frequency.exponentialRampToValueAtTime(92, now + 0.085)
        tugGain.gain.setValueAtTime(0.0001, now)
        tugGain.gain.linearRampToValueAtTime(0.14, now + 0.005)
        tugGain.gain.exponentialRampToValueAtTime(0.0001, now + 0.095)
        tug.connect(tugGain)
        tugGain.connect(sfxBus)
        tug.start(now)
        tug.stop(now + 0.11)
        tug.onended = () => {
          tug.disconnect()
          tugGain.disconnect()
        }

        // 欢快双铃提示音（G5 → C6 明亮四度）
        triggerBellChime(ctx, sfxBus, 783.99, now + 0.025, 0.34, 0.165, -0.15)
        triggerBellChime(ctx, sfxBus, 1046.5, now + 0.135, 0.48, 0.185, 0.15)
        return
      }

      case 'keep': {
        // 温暖治愈大九和弦木竖琴/卡林巴琶音：C5–E5–G5–B5–D6
        const notes = [523.25, 659.25, 783.99, 987.77, 1174.66]
        // 底部轻托一枚温暖 C4 根音
        triggerWoodenPluck(ctx, sfxBus, 261.63, now, 0.56, 0.095, 0)
        notes.forEach((freq, idx) => {
          const start = now + idx * 0.062
          const isLast = idx === notes.length - 1
          const pan = -0.28 + idx * 0.14
          triggerWoodenPluck(
            ctx!,
            sfxBus!,
            freq,
            start,
            isLast ? 0.68 : 0.42,
            isLast ? 0.155 : 0.135,
            pan,
          )
        })
        return
      }

      case 'kingfish': {
        // 奇迹鱼王：闪耀金色大九+高八度星辉竖琴琶音
        const basePadNotes = [261.63, 392.0] // C4 + G4 温暖金色底盘
        for (const freq of basePadNotes) {
          const pad = ctx.createOscillator()
          const padGain = ctx.createGain()
          pad.type = 'sine'
          pad.frequency.setValueAtTime(freq, now)
          padGain.gain.setValueAtTime(0.0001, now)
          padGain.gain.linearRampToValueAtTime(0.075, now + 0.08)
          padGain.gain.exponentialRampToValueAtTime(0.0001, now + 1.25)
          pad.connect(padGain)
          padGain.connect(sfxBus)
          pad.start(now)
          pad.stop(now + 1.32)
          pad.onended = () => {
            pad.disconnect()
            padGain.disconnect()
          }
        }

        const arp = [523.25, 659.25, 783.99, 987.77, 1174.66, 1318.51, 1567.98, 2093.0]
        arp.forEach((freq, idx) => {
          const start = now + idx * 0.055
          const pan = ((idx % 2 === 0 ? -1 : 1) * (0.15 + idx * 0.06))
          triggerWoodenPluck(ctx!, sfxBus!, freq, start, 0.55 + idx * 0.04, 0.125, pan)
        })

        // 高八度星辰铃光点缀
        const sparkles: Array<{ freq: number; delay: number; pan: number }> = [
          { freq: 1567.98, delay: 0.34, pan: -0.45 },
          { freq: 1975.53, delay: 0.43, pan: 0.45 },
          { freq: 2093.0, delay: 0.52, pan: -0.25 },
          { freq: 2349.32, delay: 0.62, pan: 0.3 },
        ]
        for (const sp of sparkles) {
          triggerBellChime(ctx, sfxBus, sp.freq, now + sp.delay, 0.72, 0.09, sp.pan)
        }
        return
      }

      case 'release': {
        // 俏皮放生：下行水花飞溅 + 双音泡泡释放（520Hz → 340Hz）
        triggerNoiseSweep(ctx, sfxBus, {
          startTime: now,
          durationSec: 0.24,
          startFreq: 1480,
          endFreq: 420,
          q: 1.45,
          peakGain: 0.125,
          attackSec: 0.01,
        })

        // 第一音：520Hz 轻快泡泡
        const b1 = ctx.createOscillator()
        const b1Gain = ctx.createGain()
        b1.type = 'sine'
        b1.frequency.setValueAtTime(520, now)
        b1.frequency.exponentialRampToValueAtTime(565, now + 0.075)
        b1Gain.gain.setValueAtTime(0.0001, now)
        b1Gain.gain.linearRampToValueAtTime(0.155, now + 0.006)
        b1Gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.105)
        b1.connect(b1Gain)
        b1Gain.connect(sfxBus)
        b1.start(now)
        b1.stop(now + 0.12)
        b1.onended = () => {
          b1.disconnect()
          b1Gain.disconnect()
        }

        // 第二音：340Hz 下行俏皮泡泡（略带水泡上卷尾韵）
        const t2 = now + 0.095
        const b2 = ctx.createOscillator()
        const b2Gain = ctx.createGain()
        b2.type = 'sine'
        b2.frequency.setValueAtTime(340, t2)
        b2.frequency.exponentialRampToValueAtTime(415, t2 + 0.095)
        b2Gain.gain.setValueAtTime(0.0001, t2)
        b2Gain.gain.linearRampToValueAtTime(0.155, t2 + 0.006)
        b2Gain.gain.exponentialRampToValueAtTime(0.0001, t2 + 0.135)
        b2.connect(b2Gain)
        b2Gain.connect(sfxBus)
        b2.start(t2)
        b2.stop(t2 + 0.15)
        b2.onended = () => {
          b2.disconnect()
          b2Gain.disconnect()
        }

        // 尾随一颗小鱼游走细泡
        const t3 = now + 0.21
        const b3 = ctx.createOscillator()
        const b3Gain = ctx.createGain()
        b3.type = 'sine'
        b3.frequency.setValueAtTime(390, t3)
        b3.frequency.exponentialRampToValueAtTime(610, t3 + 0.05)
        b3Gain.gain.setValueAtTime(0.0001, t3)
        b3Gain.gain.linearRampToValueAtTime(0.055, t3 + 0.004)
        b3Gain.gain.exponentialRampToValueAtTime(0.0001, t3 + 0.068)
        b3.connect(b3Gain)
        b3Gain.connect(sfxBus)
        b3.start(t3)
        b3.stop(t3 + 0.08)
        b3.onended = () => {
          b3.disconnect()
          b3Gain.disconnect()
        }
        return
      }

      case 'dig_pond': {
        // 欢庆开凿新岛灵池：温暖沙土重击 + 上行五声热带马林巴和弦 + 碧水涌入浪花
        const thump = ctx.createOscillator()
        const thumpGain = ctx.createGain()
        thump.type = 'sine'
        thump.frequency.setValueAtTime(138, now)
        thump.frequency.exponentialRampToValueAtTime(48, now + 0.145)
        thumpGain.gain.setValueAtTime(0.0001, now)
        thumpGain.gain.linearRampToValueAtTime(0.25, now + 0.008)
        thumpGain.gain.exponentialRampToValueAtTime(0.0001, now + 0.17)
        thump.connect(thumpGain)
        thumpGain.connect(sfxBus)
        thump.start(now)
        thump.stop(now + 0.19)
        thump.onended = () => {
          thump.disconnect()
          thumpGain.disconnect()
        }

        // 细沙翻涌质感
        triggerNoiseSweep(ctx, sfxBus, {
          startTime: now,
          durationSec: 0.13,
          startFreq: 680,
          endFreq: 260,
          q: 0.9,
          peakGain: 0.14,
          attackSec: 0.008,
          filterType: 'lowpass',
        })

        // 上行热带五声马林巴欢庆旋律（C5–D5–E5–G5–A5–C6）
        const marimbaRun = [523.25, 587.33, 659.25, 783.99, 880.0, 1046.5]
        marimbaRun.forEach((freq, idx) => {
          const start = now + 0.075 + idx * 0.052
          const pan = -0.35 + idx * 0.14
          triggerWoodenPluck(ctx!, sfxBus!, freq, start, 0.36 + idx * 0.03, 0.14, pan)
        })

        // 收尾齐奏明亮大三和弦绽放
        const bloomTime = now + 0.39
        triggerWoodenPluck(ctx, sfxBus, 523.25, bloomTime, 0.62, 0.11, -0.3)
        triggerWoodenPluck(ctx, sfxBus, 659.25, bloomTime, 0.62, 0.11, 0)
        triggerWoodenPluck(ctx, sfxBus, 783.99, bloomTime, 0.65, 0.115, 0.2)
        triggerBellChime(ctx, sfxBus, 1046.5, bloomTime + 0.015, 0.68, 0.105, 0.32)

        // 碧绿泻湖海水涌入
        triggerNoiseSweep(ctx, sfxBus, {
          startTime: now + 0.16,
          durationSec: 0.44,
          startFreq: 420,
          midFreq: 1320,
          midRatio: 0.42,
          endFreq: 480,
          q: 1.35,
          peakGain: 0.135,
          attackSec: 0.04,
        })
        triggerPlopAt(ctx, sfxBus, now + 0.24)
        return
      }

      case 'decor_place': {
        // 温暖弹跳木琴落地音效（双音跃升 + 清脆铃尾）
        triggerWoodenPluck(ctx, sfxBus, 392.0, now, 0.22, 0.16, -0.1)
        triggerWoodenPluck(ctx, sfxBus, 587.33, now + 0.055, 0.28, 0.15, 0.1)
        triggerBellChime(ctx, sfxBus, 880.0, now + 0.11, 0.34, 0.09, 0.15)
        return
      }

      case 'angler_join': {
        // 钓手登岛欢快三音和弦
        triggerWoodenPluck(ctx, sfxBus, 523.25, now, 0.24, 0.14, -0.18)
        triggerWoodenPluck(ctx, sfxBus, 659.25, now + 0.065, 0.26, 0.14, 0)
        triggerBellChime(ctx, sfxBus, 783.99, now + 0.13, 0.38, 0.11, 0.18)
        return
      }

      case 'dive_in': {
        // 跳海入水：清澈大型水花飞溅 + 低频水压闷沉入水 + 一串灵动上升潜水气泡
        triggerNoiseSweep(ctx, sfxBus, {
          startTime: now,
          durationSec: 0.46,
          startFreq: 2150,
          midFreq: 860,
          midRatio: 0.32,
          endFreq: 220,
          q: 1.15,
          peakGain: 0.22,
          attackSec: 0.012,
        })

        // 入水瞬间低频水压闷响
        const sub = ctx.createOscillator()
        const subGain = ctx.createGain()
        sub.type = 'sine'
        sub.frequency.setValueAtTime(132, now)
        sub.frequency.exponentialRampToValueAtTime(44, now + 0.28)
        subGain.gain.setValueAtTime(0.0001, now)
        subGain.gain.linearRampToValueAtTime(0.24, now + 0.014)
        subGain.gain.exponentialRampToValueAtTime(0.0001, now + 0.34)
        sub.connect(subGain)
        subGain.connect(sfxBus)
        sub.start(now)
        sub.stop(now + 0.36)
        sub.onended = () => {
          sub.disconnect()
          subGain.disconnect()
        }

        // 入水后上升的一串晶莹气泡
        const bubbleFreqs = [290, 360, 440, 530, 640]
        bubbleFreqs.forEach((bf, idx) => {
          const bt = now + 0.12 + idx * 0.072
          const bo = ctx!.createOscillator()
          const bg = ctx!.createGain()
          bo.type = 'sine'
          bo.frequency.setValueAtTime(bf, bt)
          bo.frequency.exponentialRampToValueAtTime(bf * 1.72, bt + 0.068)
          bg.gain.setValueAtTime(0.0001, bt)
          bg.gain.linearRampToValueAtTime(0.095 - idx * 0.01, bt + 0.008)
          bg.gain.exponentialRampToValueAtTime(0.0001, bt + 0.09)
          const panOut = connectWithPan(ctx!, bg, sfxBus!, (idx - 2) * 0.24)
          bo.connect(bg)
          bo.start(bt)
          bo.stop(bt + 0.11)
          bo.onended = () => {
            bo.disconnect()
            bg.disconnect()
            if (panOut !== bg) panOut.disconnect()
          }
        })
        return
      }

      case 'surface_up': {
        // 破水而出：上扬清透水花 + 轻快水滴啵声
        triggerNoiseSweep(ctx, sfxBus, {
          startTime: now,
          durationSec: 0.34,
          startFreq: 420,
          midFreq: 2250,
          midRatio: 0.45,
          endFreq: 980,
          q: 1.25,
          peakGain: 0.17,
          attackSec: 0.02,
        })
        triggerPlopAt(ctx, sfxBus, now + 0.06)
        return
      }
    }
  }

  function play(kind: PondSfxKind): void {
    if (disposed || muted) return
    if (!ctx) {
      if (!GESTURE_UNLOCK_SFX.has(kind)) return
      unlock()
      if (!ctx) return
    }
    if (ctx.state === 'suspended') {
      void ctx
        .resume()
        .then(() => {
          if (!disposed && !muted) {
            applyMasterMuteRamp(false)
            playSfxNow(kind)
          }
        })
        .catch(() => {
          // 忽略浏览器自动播放限制
        })
      return
    }
    playSfxNow(kind)
  }

  function setMuted(nextMuted: boolean): void {
    const normalized = Boolean(nextMuted)
    if (muted === normalized) return
    muted = normalized
    writeStoredMuted(muted)
    if (disposed) return
    if (!muted && ctx && ctx.state === 'suspended') {
      void ctx
        .resume()
        .then(() => {
          if (!disposed) applyMasterMuteRamp(false)
        })
        .catch(() => {})
      return
    }
    applyMasterMuteRamp(false)
  }

  function toggleMute(): boolean {
    setMuted(!muted)
    return muted
  }

  function isMuted(): boolean {
    return muted
  }

  function setAmbientMuted(nextMuted: boolean): void {
    const normalized = Boolean(nextMuted)
    if (ambientMuted === normalized) return
    ambientMuted = normalized
    writeStoredAmbientMuted(ambientMuted)
    if (disposed) return
    if (!ambientMuted && !muted && ctx && ctx.state === 'suspended') {
      void ctx
        .resume()
        .then(() => {
          if (!disposed) applyAmbientMuteRamp(false)
        })
        .catch(() => {})
      return
    }
    applyAmbientMuteRamp(false)
  }

  function toggleAmbientMute(): boolean {
    setAmbientMuted(!ambientMuted)
    return ambientMuted
  }

  function isAmbientMuted(): boolean {
    return ambientMuted
  }

  function setBoatSpeed(speed01: number): void {
    boatSpeed = clamp01(speed01)
    if (disposed || !ctx) return
    applyBoatNodes(false)
  }

  function setMood(mood: WorldMood): void {
    if (currentMood === mood) return
    currentMood = mood
    if (disposed || !ctx) return
    applyMoodNodes(false)
    scheduleNextShimmer()
  }

  function setFishery(key: FisheryKey): void {
    const normalized = normalizeFisheryKey(key)
    if (currentFishery === normalized) return
    currentFishery = normalized
    if (disposed || !ctx) return
    applyMoodNodes(false)
    scheduleNextShimmer()
  }

  function setUnderwater(active: boolean): void {
    const next = Boolean(active)
    if (isUnderwater === next) return
    isUnderwater = next
    if (disposed || !ctx) return
    applyUnderwaterFilter(false)
    scheduleNextShimmer()
  }

  function safeStop(node: { stop: () => void; disconnect: () => void } | null): void {
    if (!node) return
    try {
      node.stop()
    } catch {
      // 已停止或未启动忽略
    }
    try {
      node.disconnect()
    } catch {
      // 忽略
    }
  }

  function dispose(): void {
    if (disposed) return
    disposed = true
    clearShimmerTimer()

    safeStop(surfSource)
    safeStop(surfLfo)
    safeStop(surfSwellLfo)
    safeStop(foamSource)
    safeStop(boatSource)
    safeStop(boatLfo)

    for (const node of [
      foamHpFilter,
      foamLpFilter,
      underwaterFilter,
      ambientBus,
      sfxBus,
      compressor,
      masterGain,
    ]) {
      try {
        node?.disconnect()
      } catch {
        // 忽略
      }
    }

    surfSource = null
    surfLfo = null
    surfSwellLfo = null
    foamSource = null
    boatSource = null
    boatLfo = null

    surfFilter = null
    surfWaveGain = null
    surfBaseGain = null
    surfLfoGain = null
    surfSwellLfoGain = null
    foamHpFilter = null
    foamLpFilter = null
    foamGain = null
    boatFilter = null
    boatBodyFilter = null
    boatGain = null
    boatLfoGain = null
    underwaterFilter = null
    ambientBus = null
    sfxBus = null
    compressor = null
    masterGain = null
    surfNoiseBuffer = null
    crispNoiseBuffer = null

    if (ctx) {
      const closingCtx = ctx
      ctx = null
      try {
        if (closingCtx.state !== 'closed') {
          void closingCtx.close().catch(() => {})
        }
      } catch {
        // 忽略关闭异常
      }
    }
  }

  return {
    isMuted,
    setMuted,
    toggleMute,
    isAmbientMuted,
    setAmbientMuted,
    toggleAmbientMute,
    unlock,
    play,
    setBoatSpeed,
    setMood,
    setFishery,
    setUnderwater,
    dispose,
  }
}
