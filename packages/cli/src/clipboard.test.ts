import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { extractInlineImagePaths, readImageFile } from './clipboard.ts'
import {
  USER_BAND_DARK,
  USER_BAND_LIGHT,
  detectTerminalTheme,
  palette,
  parseOsc11Theme,
  rethemeUserBandLine,
  type CliWritable,
} from './io.ts'
import { TurnRenderer } from './session.ts'

function sink() {
  let buf = ''
  const out: CliWritable & { text(): string } = {
    write(chunk: string) {
      buf += chunk
      return true
    },
    text() {
      return buf
    },
  }
  return out
}

const tempDirs: string[] = []
function makeTempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'biu-cli-img-test-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('CLI light/dark theme detection and high-contrast user bands', () => {
  it('detects light and dark terminal themes from BIU_THEME and COLORFGBG', () => {
    expect(detectTerminalTheme({ BIU_THEME: 'light' })).toBe('light')
    expect(detectTerminalTheme({ BIU_THEME: 'dark' })).toBe('dark')
    expect(detectTerminalTheme({ COLORFGBG: '0;15' })).toBe('light')
    expect(detectTerminalTheme({ COLORFGBG: '0;7' })).toBe('light')
    expect(detectTerminalTheme({ COLORFGBG: '15;0' })).toBe('dark')
    expect(detectTerminalTheme({ COLORFGBG: '15;8' })).toBe('dark')
    expect(detectTerminalTheme({})).toBe('dark')
  })

  it('uses a soft light background with dark foreground in light mode instead of a black bar', () => {
    const out = sink()
    const ansiPal = palette({ stdoutIsTTY: true, env: {} })
    const renderer = new TurnRenderer(out, ansiPal, { tty: true, width: 32, theme: 'light' })
    renderer.renderUser('hello light', 'cli')
    const text = out.text()
    expect(text).toContain('\x1b[48;5;254;38;5;235m ❯ hello light')
    expect(text).not.toContain('48;5;236')
  })

  it('sets explicit light foreground on dark band so text is never black-on-black', () => {
    const out = sink()
    const ansiPal = palette({ stdoutIsTTY: true, env: {} })
    const renderer = new TurnRenderer(out, ansiPal, { tty: true, width: 32, theme: 'dark' })
    renderer.renderUser('hello dark', 'cli')
    expect(out.text()).toContain('\x1b[48;5;236;38;5;252m ❯ hello dark')
  })

  it('switches user band styling dynamically via setTheme and rethemeUserBandLine', () => {
    const out = sink()
    const ansiPal = palette({ stdoutIsTTY: true, env: {} })
    const renderer = new TurnRenderer(out, ansiPal, { tty: true, width: 32, theme: 'dark' })
    renderer.renderUser('before toggle', 'cli')
    renderer.setTheme('light')
    renderer.renderUser('after toggle', 'cli')
    const text = out.text()
    expect(text).toContain(`${USER_BAND_DARK} ❯ before toggle`)
    expect(text).toContain(`${USER_BAND_LIGHT} ❯ after toggle`)

    expect(rethemeUserBandLine(`${USER_BAND_DARK} ❯ hi\x1b[0m`, 'light')).toBe(`${USER_BAND_LIGHT} ❯ hi\x1b[0m`)
    expect(rethemeUserBandLine('\x1b[48;5;236m ❯ legacy\x1b[0m', 'light')).toBe(`${USER_BAND_LIGHT} ❯ legacy\x1b[0m`)
    expect(rethemeUserBandLine(`${USER_BAND_LIGHT} ❯ hi\x1b[0m`, 'dark')).toBe(`${USER_BAND_DARK} ❯ hi\x1b[0m`)
  })

  it('classifies OSC 11 background color reports into light or dark polarity', () => {
    expect(parseOsc11Theme('11;rgb:ffff/ffff/ffff')).toBe('light')
    expect(parseOsc11Theme('11;rgb:f5f5/f4f4/f0f0')).toBe('light')
    expect(parseOsc11Theme('11;rgb:1919/1919/1919')).toBe('dark')
    expect(parseOsc11Theme('11;rgb:00/00/00')).toBe('dark')
    expect(parseOsc11Theme('10;rgb:ffff/ffff/ffff')).toBeNull()
  })
})

describe('CLI image path attachment extraction', () => {
  const TINY_PNG = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=',
    'base64',
  )

  it('reads valid local image files and rejects missing or unsupported files', () => {
    const dir = makeTempDir()
    const pngFile = join(dir, 'shot.png')
    const txtFile = join(dir, 'note.txt')
    writeFileSync(pngFile, TINY_PNG)
    writeFileSync(txtFile, 'hello')

    const img = readImageFile(pngFile)
    expect(img).not.toBeNull()
    expect(img?.name).toBe('shot.png')
    expect(img?.mime).toBe('image/png')
    expect(img?.url.startsWith('data:image/png;base64,')).toBe(true)

    expect(readImageFile(txtFile)).toBeNull()
    expect(readImageFile(join(dir, 'missing.png'))).toBeNull()
  })

  it('extracts bare, quoted, and backslash-escaped local image paths while keeping prompt text', () => {
    const dir = makeTempDir()
    const img1 = join(dir, 'screen.png')
    const img2 = join(dir, 'my photo.webp')
    writeFileSync(img1, TINY_PNG)
    writeFileSync(img2, TINY_PNG)

    const escaped = img2.replace(/ /g, '\\ ')
    const extracted = extractInlineImagePaths(`看看这两张图 ${img1} ${escaped} '/nonexistent/foo.png'`)
    expect(extracted.images).toHaveLength(2)
    expect(extracted.images.map((i) => i.name)).toEqual(['screen.png', 'my photo.webp'])
    expect(extracted.text).toBe("看看这两张图 '/nonexistent/foo.png'")
  })
})
