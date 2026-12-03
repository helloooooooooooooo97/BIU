import type { LlmService } from './index.ts'

declare module 'cordis' {
  interface Context {
    llm: LlmService
  }

  interface Events {
    'llm/request'(payload: { model: string; provider?: string }): void
    'llm/stream'(payload: { text: string }): void
  }
}
