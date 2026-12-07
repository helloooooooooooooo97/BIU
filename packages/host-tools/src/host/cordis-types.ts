import type { ToolsService, ToolRequest } from './index.ts'
import type { ApprovalsService } from './approvals/index.ts'

declare module 'cordis' {
  interface Context {
    tools: ToolsService
    approvals: ApprovalsService
  }

  interface Events {
    'tools/pre-execute'(req: ToolRequest, next: () => ToolRequest): ToolRequest
    'tools/post-execute'(payload: { name: string; ok: boolean; detail: string }): void
  }
}
