import type { CliWritable, Palette } from '../io.ts'
import { clipWidth, formatElapsed } from './card.ts'

const FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏']
const CLEAR_LINE = '\r\x1b[2K'

/** One-line animated status (`⠋ Thinking… (2.1s) preview`). Silent no-op unless `enabled` (TTY only). */
export class StatusSpinner {
  private readonly out: CliWritable
  private readonly pal: Palette
  private readonly enabled: boolean
  private timer: ReturnType<typeof setInterval> | null = null
  private label = ''
  private detail = ''
  private frame = 0
  private startedAt = 0
  private stoppedElapsed = 0
  private running = false
  private drawn = false

  constructor(out: CliWritable, pal: Palette, enabled: boolean) {
    this.out = out
    this.pal = pal
    this.enabled = enabled
  }

  get active(): boolean {
    return this.running
  }

  get elapsedMs(): number {
    return this.running ? Date.now() - this.startedAt : this.stoppedElapsed
  }

  start(label: string, detail = ''): void {
    if (this.running) this.clear()
    this.label = label
    this.detail = detail
    this.running = true
    this.startedAt = Date.now()
    this.stoppedElapsed = 0
    this.frame = 0
    if (!this.enabled) return
    this.draw()
    this.timer = setInterval(() => this.draw(), 80)
    this.timer.unref?.()
  }

  update(label: string, detail = ''): void {
    if (!this.running) {
      this.start(label, detail)
      return
    }
    this.label = label
    this.detail = detail
    if (this.enabled) this.draw()
  }

  stop(): void {
    if (!this.running) return
    this.stoppedElapsed = Date.now() - this.startedAt
    this.running = false
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
    this.clear()
  }

  private clear() {
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
    if (this.enabled && this.drawn) this.out.write(CLEAR_LINE)
    this.drawn = false
  }

  private draw() {
    const glyph = FRAMES[this.frame++ % FRAMES.length]
    const timing = `${this.label} (${formatElapsed(Date.now() - this.startedAt)})`
    const head = `${glyph} ${timing}`
    const rawColumns = Number((this.out as { columns?: number }).columns)
    const columns = Number.isFinite(rawColumns) && rawColumns > 0 ? Math.floor(rawColumns) : 100
    const room = Math.max(0, columns - head.length - 2)
    const detail = this.detail && room > 8 ? ` ${clipWidth(this.detail.replace(/\s+/g, ' ').trim(), room)}` : ''
    this.out.write(`${CLEAR_LINE}${this.pal.cyan(glyph)} ${this.pal.dim(`${timing}${detail}`)}`)
    this.drawn = true
  }
}
