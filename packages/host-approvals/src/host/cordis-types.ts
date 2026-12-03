import type { ApprovalsService } from './index.ts'

declare module 'cordis' {
  interface Context {
    approvals: ApprovalsService
  }
}
