import { fstatSync } from 'node:fs'
import { homedir } from 'node:os'

export interface CliWritable {
  write(chunk: string): unknown
}

/** Process boundary for every command, so tests can drive the CLI with in-memory streams. */
export interface CliIO {
  stdout: CliWritable
  stderr: CliWritable
  stdin: NodeJS.ReadableStream
  stdinIsTTY: boolean
  /** stdin is a pipe or a redirected file (so reading it will not block on an idle terminal). */
  stdinIsPiped: boolean
  stdoutIsTTY: boolean
  env: Record<string, string | undefined>
  homeDir: string
  /** Wire SIGINT handling; returns a disposer. Tests may stub this out. */
  onInterrupt?: (handler: () => void) => () => void
}

export function processIO(): CliIO {
  return {
    stdout: process.stdout,
    stderr: process.stderr,
    stdin: process.stdin,
    stdinIsTTY: Boolean(process.stdin.isTTY),
    stdinIsPiped: isPipedStdin(),
    stdoutIsTTY: Boolean(process.stdout.isTTY),
    env: process.env,
    homeDir: homedir(),
    onInterrupt(handler) {
      process.on('SIGINT', handler)
      return () => {
        process.off('SIGINT', handler)
      }
    },
  }
}

function isPipedStdin(): boolean {
  if (process.stdin.isTTY) return false
  try {
    const stat = fstatSync(0)
    return stat.isFIFO() || stat.isFile() || stat.isSocket()
  } catch {
    return false
  }
}

export async function readAll(stream: NodeJS.ReadableStream): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of stream as AsyncIterable<Buffer | string>) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk)
  }
  return Buffer.concat(chunks).toString('utf8')
}

export function writeLine(out: CliWritable, text = '') {
  out.write(`${text}\n`)
}

export interface Palette {
  dim(text: string): string
  bold(text: string): string
  red(text: string): string
  green(text: string): string
  yellow(text: string): string
  cyan(text: string): string
  magenta(text: string): string
}

export function palette(io: Pick<CliIO, 'stdoutIsTTY' | 'env'>): Palette {
  const enabled = io.stdoutIsTTY && !io.env.NO_COLOR && io.env.TERM !== 'dumb'
  const wrap = (open: number, close: number) => (text: string) => (enabled ? `\x1b[${open}m${text}\x1b[${close}m` : text)
  return {
    dim: wrap(2, 22),
    bold: wrap(1, 22),
    red: wrap(31, 39),
    green: wrap(32, 39),
    yellow: wrap(33, 39),
    cyan: wrap(36, 39),
    magenta: wrap(35, 39),
  }
}

export type TerminalThemeMode = 'light' | 'dark'

/** Detect whether the host terminal uses a light or dark background from standard env hints. */
export function detectTerminalTheme(env: Record<string, string | undefined> = process.env): TerminalThemeMode {
  const explicit = (env.BIU_THEME ?? '').trim().toLowerCase()
  if (explicit === 'light' || explicit === 'dark') return explicit
  const colorFgBg = (env.COLORFGBG ?? '').trim()
  if (colorFgBg) {
    const parts = colorFgBg.split(';').map((part) => Number.parseInt(part.trim(), 10)).filter((n) => Number.isFinite(n))
    const bg = parts[parts.length - 1]
    if (bg !== undefined) {
      // Standard ANSI COLORFGBG: 7 (white) or 9..15 (bright colors / bright white) indicate a light background.
      return bg === 7 || (bg >= 9 && bg <= 15) ? 'light' : 'dark'
    }
  }
  return 'dark'
}

/** Terminal width of stdout (falls back to 80 when not a TTY or unknown). */
export function stdoutColumns(io: Pick<CliIO, 'stdout'>): number {
  return (io.stdout as { columns?: number }).columns || 80
}
