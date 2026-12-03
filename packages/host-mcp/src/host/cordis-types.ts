import type { McpService } from './index.ts'

declare module 'cordis' {
  interface Context {
    mcp: McpService
  }
}
