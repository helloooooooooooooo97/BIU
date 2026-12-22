import { apiFetch } from '@biu/web-client/api-client'
import { readStorageString, writeStorageString } from '@biu/web-client/client-storage'
import { primeCachedImageBlob } from './workbench-home/image-cache.ts'

export const HOME_BACKDROP_STORAGE_KEY = 'biu:home-backdrop:v1'

export type HomeBackdropMode = 'fade' | 'full'

export type HomeBackdropConfig = {
  presetId: string
  mode: HomeBackdropMode
  customUrl?: string
}

export type HomeBackdropPreset = {
  id: string
  kind: 'none' | 'mesh' | 'image'
  labelKey: string
  url?: string
  thumbUrl?: string
  fallbackBg: string
  positionY?: number
}

export const DEFAULT_HOME_BACKDROP: HomeBackdropConfig = {
  presetId: 'accent-glow',
  mode: 'fade',
}

/**
 * Curated Safari Start Page-inspired Home backdrops.
 * Every image preset includes a matching CSS gradient fallback so it renders
 * smoothly before image decode and in offline/isolated environments.
 */
export const HOME_BACKDROP_PRESETS: readonly HomeBackdropPreset[] = [
  {
    id: 'none',
    kind: 'none',
    labelKey: 'workbench.home.backdrop.presetNone',
    fallbackBg: 'var(--biu-color-bg)',
  },
  {
    id: 'accent-glow',
    kind: 'mesh',
    labelKey: 'workbench.home.backdrop.presetAccentGlow',
    fallbackBg:
      'radial-gradient(68% 92% at 50% -10%, color-mix(in srgb, var(--biu-color-emphasis) 24%, transparent) 0%, transparent 72%)',
  },
  {
    id: 'misty-peaks',
    kind: 'image',
    labelKey: 'workbench.home.backdrop.presetMistyPeaks',
    url: 'https://images.unsplash.com/photo-1506905925346-21bda4d32df4?auto=format&fit=crop&w=1800&q=82',
    thumbUrl: 'https://images.unsplash.com/photo-1506905925346-21bda4d32df4?auto=format&fit=crop&w=420&q=70',
    fallbackBg: 'linear-gradient(135deg, #27374d 0%, #526d82 52%, #9db2bf 100%)',
    positionY: 36,
  },
  {
    id: 'warm-dunes',
    kind: 'image',
    labelKey: 'workbench.home.backdrop.presetWarmDunes',
    url: 'https://images.unsplash.com/photo-1509316975850-ff9c5deb0cd9?auto=format&fit=crop&w=1800&q=82',
    thumbUrl: 'https://images.unsplash.com/photo-1509316975850-ff9c5deb0cd9?auto=format&fit=crop&w=420&q=70',
    fallbackBg: 'linear-gradient(135deg, #8c5a3c 0%, #c68b59 52%, #e6b89c 100%)',
    positionY: 54,
  },
  {
    id: 'forest-mist',
    kind: 'image',
    labelKey: 'workbench.home.backdrop.presetForestMist',
    url: 'https://images.unsplash.com/photo-1448375240586-882707db888b?auto=format&fit=crop&w=1800&q=82',
    thumbUrl: 'https://images.unsplash.com/photo-1448375240586-882707db888b?auto=format&fit=crop&w=420&q=70',
    fallbackBg: 'linear-gradient(135deg, #1b342b 0%, #2d5244 52%, #5c8374 100%)',
    positionY: 46,
  },
  {
    id: 'calm-ocean',
    kind: 'image',
    labelKey: 'workbench.home.backdrop.presetCalmOcean',
    url: 'https://images.unsplash.com/photo-1507525428034-b723cf961d3e?auto=format&fit=crop&w=1800&q=82',
    thumbUrl: 'https://images.unsplash.com/photo-1507525428034-b723cf961d3e?auto=format&fit=crop&w=420&q=70',
    fallbackBg: 'linear-gradient(135deg, #1f4e5f 0%, #3d7b8c 54%, #a8c7d4 100%)',
    positionY: 52,
  },
  {
    id: 'orbital-horizon',
    kind: 'image',
    labelKey: 'workbench.home.backdrop.presetOrbitalHorizon',
    url: 'https://images.unsplash.com/photo-1446776811953-b23d57bd21aa?auto=format&fit=crop&w=1800&q=82',
    thumbUrl: 'https://images.unsplash.com/photo-1446776811953-b23d57bd21aa?auto=format&fit=crop&w=420&q=70',
    fallbackBg: 'linear-gradient(135deg, #060b19 0%, #132c52 54%, #4f8bc9 100%)',
    positionY: 42,
  },
  {
    id: 'earth-night',
    kind: 'image',
    labelKey: 'workbench.home.backdrop.presetEarthNight',
    url: 'https://images.unsplash.com/photo-1451187580459-43490279c0fa?auto=format&fit=crop&w=1800&q=82',
    thumbUrl: 'https://images.unsplash.com/photo-1451187580459-43490279c0fa?auto=format&fit=crop&w=420&q=70',
    fallbackBg: 'linear-gradient(135deg, #050a14 0%, #11243f 56%, #d49449 100%)',
    positionY: 50,
  },
  {
    id: 'dawn-launch',
    kind: 'image',
    labelKey: 'workbench.home.backdrop.presetDawnLaunch',
    url: 'https://images.unsplash.com/photo-1541185933-ef5d8ed016c2?auto=format&fit=crop&w=1800&q=82',
    thumbUrl: 'https://images.unsplash.com/photo-1541185933-ef5d8ed016c2?auto=format&fit=crop&w=420&q=70',
    fallbackBg: 'linear-gradient(135deg, #1b2838 0%, #4d6780 54%, #e2a46f 100%)',
    positionY: 38,
  },
]

const PRESET_IDS = new Set(HOME_BACKDROP_PRESETS.map((preset) => preset.id))

export function isSafeBackdropUrl(raw: string): boolean {
  const url = raw.trim()
  if (!url) return false
  if (url.startsWith('/api/')) return true
  if (url.startsWith('data:image/')) return true
  try {
    const parsed = new URL(url)
    return parsed.protocol === 'https:' || parsed.protocol === 'http:'
  } catch {
    return false
  }
}

export function normalizeHomeBackdropConfig(raw: unknown): HomeBackdropConfig {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ...DEFAULT_HOME_BACKDROP }
  }
  const rec = raw as Record<string, unknown>
  const mode: HomeBackdropMode = rec.mode === 'full' ? 'full' : 'fade'
  const rawCustomUrl = typeof rec.customUrl === 'string' && isSafeBackdropUrl(rec.customUrl)
    ? rec.customUrl.trim()
    : undefined
  const rawPresetId = typeof rec.presetId === 'string' ? rec.presetId.trim() : ''

  if (rawPresetId === 'custom' && rawCustomUrl) {
    return { presetId: 'custom', mode, customUrl: rawCustomUrl }
  }
  if (PRESET_IDS.has(rawPresetId)) {
    return {
      presetId: rawPresetId,
      mode,
      ...(rawCustomUrl ? { customUrl: rawCustomUrl } : {}),
    }
  }
  return {
    ...DEFAULT_HOME_BACKDROP,
    mode,
    ...(rawCustomUrl ? { customUrl: rawCustomUrl } : {}),
  }
}

export function loadHomeBackdrop(): HomeBackdropConfig {
  try {
    const raw = readStorageString(HOME_BACKDROP_STORAGE_KEY, { area: 'local', scope: 'workspace' })
    if (!raw) return { ...DEFAULT_HOME_BACKDROP }
    return normalizeHomeBackdropConfig(JSON.parse(raw))
  } catch {
    return { ...DEFAULT_HOME_BACKDROP }
  }
}

export function saveHomeBackdrop(config: HomeBackdropConfig): void {
  try {
    const clean = normalizeHomeBackdropConfig(config)
    writeStorageString(HOME_BACKDROP_STORAGE_KEY, JSON.stringify(clean), {
      area: 'local',
      scope: 'workspace',
    })
  } catch {
    // Ignore storage quota or privacy-mode failures
  }
}

export type ResolvedHomeBackdrop = {
  presetId: string
  kind: 'none' | 'mesh' | 'image'
  mode: HomeBackdropMode
  imageUrl?: string
  fallbackBg?: string
  positionY: number
  isActive: boolean
  isImage: boolean
}

export function resolveHomeBackdrop(config: HomeBackdropConfig): ResolvedHomeBackdrop {
  const normalized = normalizeHomeBackdropConfig(config)
  if (normalized.presetId === 'custom' && normalized.customUrl) {
    return {
      presetId: 'custom',
      kind: 'image',
      mode: normalized.mode,
      imageUrl: normalized.customUrl,
      fallbackBg: 'linear-gradient(135deg, #1f2937 0%, #374151 100%)',
      positionY: 50,
      isActive: true,
      isImage: true,
    }
  }
  const preset =
    HOME_BACKDROP_PRESETS.find((item) => item.id === normalized.presetId) ??
    HOME_BACKDROP_PRESETS[1]
  if (!preset || preset.kind === 'none') {
    return {
      presetId: 'none',
      kind: 'none',
      mode: normalized.mode,
      positionY: 50,
      isActive: false,
      isImage: false,
    }
  }
  if (preset.kind === 'mesh') {
    return {
      presetId: preset.id,
      kind: 'mesh',
      mode: normalized.mode,
      fallbackBg: preset.fallbackBg,
      positionY: 50,
      isActive: true,
      isImage: false,
    }
  }
  return {
    presetId: preset.id,
    kind: 'image',
    mode: normalized.mode,
    imageUrl: preset.url,
    fallbackBg: preset.fallbackBg,
    positionY: preset.positionY ?? 50,
    isActive: true,
    isImage: true,
  }
}

function fileToDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onerror = () => reject(new Error('Failed to read image file'))
    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : ''
      if (result.startsWith('data:image/')) resolve(result)
      else reject(new Error('Unsupported image data'))
    }
    reader.readAsDataURL(file)
  })
}

async function compressBackdropDataUrl(file: File, maxWidth = 1600): Promise<string> {
  const raw = await fileToDataUrl(file)
  if (typeof document === 'undefined' || typeof Image === 'undefined') return raw
  return new Promise((resolve) => {
    const img = new Image()
    img.onload = () => {
      const width = img.naturalWidth || img.width
      const height = img.naturalHeight || img.height
      if (!width || !height) {
        resolve(raw)
        return
      }
      const scale = width > maxWidth ? maxWidth / width : 1
      const targetW = Math.max(1, Math.round(width * scale))
      const targetH = Math.max(1, Math.round(height * scale))
      const canvas = document.createElement('canvas')
      canvas.width = targetW
      canvas.height = targetH
      const ctx = canvas.getContext('2d')
      if (!ctx) {
        resolve(raw)
        return
      }
      ctx.drawImage(img, 0, 0, targetW, targetH)
      const webp = canvas.toDataURL('image/webp', 0.84)
      if (webp.startsWith('data:image/webp')) {
        resolve(webp)
        return
      }
      resolve(canvas.toDataURL('image/jpeg', 0.86))
    }
    img.onerror = () => resolve(raw)
    img.src = raw
  })
}

export async function uploadHomeBackdropImage(file: File): Promise<string> {
  try {
    const name = file.name || `home-backdrop-${Date.now()}.png`
    const uploadUrl = `/api/db/file/hash/${encodeURIComponent(name)}?path=${encodeURIComponent('/pages')}`
    const res = await apiFetch(uploadUrl, {
      method: 'PUT',
      headers: { 'content-type': file.type || 'application/octet-stream' },
      body: file,
    })
    if (res.ok) {
      const data = (await res.json()) as { url?: unknown }
      if (typeof data.url === 'string' && isSafeBackdropUrl(data.url)) {
        const uploadedUrl = data.url.trim()
        void primeCachedImageBlob(uploadedUrl, file)
        return uploadedUrl
      }
    }
  } catch {
    // Fall back to compressed local data URL when offline or in isolated tests
  }
  return compressBackdropDataUrl(file)
}
