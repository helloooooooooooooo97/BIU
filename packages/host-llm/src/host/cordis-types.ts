import type { LlmService } from './index.ts'

declare module 'cordis' {
  interface Context {
    llm: LlmService
  }
}
