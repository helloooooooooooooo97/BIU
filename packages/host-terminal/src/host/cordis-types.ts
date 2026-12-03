import type { TerminalService } from './index.ts'

declare module 'cordis' {
  interface Context {
    terminals: TerminalService
  }
}
