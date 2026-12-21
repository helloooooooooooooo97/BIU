import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, readFileSync, statSync, unlinkSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, extname, join, resolve } from 'node:path'

export interface CliImageAttachment {
  name: string
  mime: string
  url: string
}

export const MAX_CLI_IMAGE_BYTES = 15 * 1024 * 1024

const EXT_TO_MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
}

function unescapeShellPath(raw: string): string {
  const trimmed = raw.trim()
  if ((trimmed.startsWith("'") && trimmed.endsWith("'")) || (trimmed.startsWith('"') && trimmed.endsWith('"'))) {
    return trimmed.slice(1, -1)
  }
  return trimmed.replace(/\\([ \\'"()[\]&;$`])/g, '$1')
}

function expandHome(filePath: string): string {
  if (filePath === '~') return homedir()
  if (filePath.startsWith('~/')) return join(homedir(), filePath.slice(2))
  return filePath
}

/** Read a local image file (png/jpg/jpeg/gif/webp, <=15MB) into a base64 data URL attachment. */
export function readImageFile(rawPath: string): CliImageAttachment | null {
  const cleaned = unescapeShellPath(rawPath)
  if (!cleaned) return null
  const resolved = resolve(expandHome(cleaned))
  const ext = extname(resolved).toLowerCase()
  const mime = EXT_TO_MIME[ext]
  if (!mime) return null
  try {
    if (!existsSync(resolved)) return null
    const st = statSync(resolved)
    if (!st.isFile() || st.size <= 0 || st.size > MAX_CLI_IMAGE_BYTES) return null
    const bytes = readFileSync(resolved)
    return {
      name: basename(resolved),
      mime,
      url: `data:${mime};base64,${bytes.toString('base64')}`,
    }
  } catch {
    return null
  }
}

const INLINE_PATH_PATTERN =
  /(?:'([^'\n]+?\.(?:png|jpe?g|gif|webp))'|"([^"\n]+?\.(?:png|jpe?g|gif|webp))"|((?:~\/|\/|\.\.?\/)(?:\\ |[^\s'"\n])+?\.(?:png|jpe?g|gif|webp)))/gi

/**
 * Scan user input for pasted or dragged local image paths (e.g. `/var/.../paste.png`, `'~/Desktop/a b.png'`,
 * `/tmp/my\ shot.png`), load existing ones as attachments, and strip the raw path tokens from the message text.
 */
export function extractInlineImagePaths(input: string): { text: string; images: CliImageAttachment[] } {
  const images: CliImageAttachment[] = []
  const seen = new Set<string>()
  const stripped = input.replace(INLINE_PATH_PATTERN, (full, singleQ: string | undefined, doubleQ: string | undefined, bare: string | undefined) => {
    const candidate = singleQ ?? doubleQ ?? bare ?? ''
    const resolved = resolve(expandHome(unescapeShellPath(candidate)))
    if (seen.has(resolved)) return ''
    const img = readImageFile(candidate)
    if (!img) return full
    seen.add(resolved)
    images.push(img)
    return ''
  })
  return {
    text: stripped.replace(/[ \t]{2,}/g, ' ').trim(),
    images,
  }
}

function encodePngBytes(bytes: Buffer): CliImageAttachment | null {
  if (!bytes.length || bytes.length > MAX_CLI_IMAGE_BYTES) return null
  return {
    name: `clipboard-${Date.now()}.png`,
    mime: 'image/png',
    url: `data:image/png;base64,${bytes.toString('base64')}`,
  }
}

function readClipboardImageDarwin(): CliImageAttachment | null {
  const id = `${Date.now()}-${randomBytes(4).toString('hex')}`
  const pngPath = join(tmpdir(), `biu-clip-${id}.png`)
  const tiffPath = join(tmpdir(), `biu-clip-${id}.tiff`)
  const cleanup = () => {
    for (const file of [pngPath, tiffPath]) {
      try {
        if (existsSync(file)) unlinkSync(file)
      } catch {
        /* ignore */
      }
    }
  }
  try {
    // 1. Direct PNG data on clipboard (screenshots, Chrome/browser Copy Image, Preview, etc.)
    const pngScript = [
      `set outFile to POSIX file "${pngPath}"`,
      'set imgData to the clipboard as «class PNGf»',
      'set fRef to open for access outFile with write permission',
      'set eof fRef to 0',
      'write imgData to fRef',
      'close access fRef',
    ]
    const pngRes = spawnSync('osascript', pngScript.flatMap((line) => ['-e', line]), {
      stdio: 'ignore',
      timeout: 5000,
    })
    if (pngRes.status === 0 && existsSync(pngPath)) {
      return encodePngBytes(readFileSync(pngPath))
    }

    // 2. Fallback: TIFF clipboard image -> convert to PNG via built-in `sips`
    const tiffScript = [
      `set outFile to POSIX file "${tiffPath}"`,
      'set imgData to the clipboard as TIFF picture',
      'set fRef to open for access outFile with write permission',
      'set eof fRef to 0',
      'write imgData to fRef',
      'close access fRef',
    ]
    const tiffRes = spawnSync('osascript', tiffScript.flatMap((line) => ['-e', line]), {
      stdio: 'ignore',
      timeout: 5000,
    })
    if (tiffRes.status === 0 && existsSync(tiffPath)) {
      const conv = spawnSync('sips', ['-s', 'format', 'png', tiffPath, '--out', pngPath], {
        stdio: 'ignore',
        timeout: 5000,
      })
      if (conv.status === 0 && existsSync(pngPath)) {
        return encodePngBytes(readFileSync(pngPath))
      }
    }

    // 3. Fallback: Finder file URL copied to clipboard (e.g. Cmd+C on an image file)
    const fileRes = spawnSync('osascript', ['-e', 'POSIX path of (the clipboard as «class furl»)'], {
      encoding: 'utf8',
      timeout: 5000,
    })
    if (fileRes.status === 0 && fileRes.stdout) {
      const candidate = fileRes.stdout.trim()
      if (candidate) return readImageFile(candidate)
    }
    return null
  } catch {
    return null
  } finally {
    cleanup()
  }
}

function readClipboardImageLinux(): CliImageAttachment | null {
  for (const [cmd, args] of [
    ['wl-paste', ['--no-newline', '--type', 'image/png']],
    ['xclip', ['-selection', 'clipboard', '-t', 'image/png', '-o']],
  ] as const) {
    try {
      const res = spawnSync(cmd, [...args], { maxBuffer: MAX_CLI_IMAGE_BYTES + 1024, timeout: 5000 })
      if (res.status === 0 && Buffer.isBuffer(res.stdout) && res.stdout.length > 0) {
        return encodePngBytes(res.stdout)
      }
    } catch {
      /* try next tool */
    }
  }
  return null
}

function readClipboardImageWin32(): CliImageAttachment | null {
  const pngPath = join(tmpdir(), `biu-clip-${Date.now()}-${randomBytes(4).toString('hex')}.png`)
  try {
    const script = [
      'Add-Type -AssemblyName System.Windows.Forms',
      '$img = [System.Windows.Forms.Clipboard]::GetImage()',
      'if ($null -eq $img) { exit 1 }',
      `$img.Save('${pngPath.replace(/'/g, "''")}', [System.Drawing.Imaging.ImageFormat]::Png)`,
    ].join('; ')
    const res = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      stdio: 'ignore',
      timeout: 5000,
    })
    if (res.status === 0 && existsSync(pngPath)) {
      return encodePngBytes(readFileSync(pngPath))
    }
    return null
  } catch {
    return null
  } finally {
    try {
      if (existsSync(pngPath)) unlinkSync(pngPath)
    } catch {
      /* ignore */
    }
  }
}

/** Read an image from the OS clipboard (macOS / Linux / Windows). Returns null when no image is available. */
export function readClipboardImage(platform: NodeJS.Platform = process.platform): CliImageAttachment | null {
  if (platform === 'darwin') return readClipboardImageDarwin()
  if (platform === 'linux') return readClipboardImageLinux()
  if (platform === 'win32') return readClipboardImageWin32()
  return null
}
