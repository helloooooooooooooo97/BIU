import type { LspService } from './index.ts'

declare module 'cordis' {
  interface Context {
    lsp: LspService
  }
}
