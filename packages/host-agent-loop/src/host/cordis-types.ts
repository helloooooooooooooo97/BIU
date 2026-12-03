import type { PreStepReq, PostStepReq } from '@biu/types/agent-loop'
import type { AgentLoopService } from './index.ts'

declare module 'cordis' {
  interface Context {
    agentLoop: AgentLoopService
  }

  interface Events {
    'agent/status'(payload: { sessionId: string; status: 'idle' | 'running'; step?: number }): void
    'agent/inbox'(payload: {
      sessionId: string
      inbox: Array<{ id: string; kind: 'wake' | 'inject'; text: string }>
    }): void
    'agent/pre-step'(req: PreStepReq, next: () => PreStepReq): PreStepReq
    'agent/post-step'(req: PostStepReq, next: () => PostStepReq): PostStepReq
  }
}
