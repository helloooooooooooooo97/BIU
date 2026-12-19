import type { SessionEvent } from '@biu/types/session'
import type { PreStepReq, PostStepReq } from '@biu/types/agent-loop'
import type { SessionsService } from './index.ts'
import type { SessionStoreService } from './store/index.ts'
import type { AgentLoopService } from './loop/index.ts'
import type { AgentsService } from './agents/index.ts'
import type { SystemPromptService } from './agents/system-prompt.ts'
import type { SubagentsService } from './agents/subagents.ts'

declare module 'cordis' {
  interface Context {
    sessions: SessionsService
    sessionStore: SessionStoreService
    agentLoop: AgentLoopService
    agents: AgentsService
    systemPrompt: SystemPromptService
    subagents: SubagentsService
  }

  interface Events {
    'agent/event'(payload: { agentId: string; event: SessionEvent }): void
    'agent/status'(payload: { agentId: string; status: 'idle' | 'running'; step?: number }): void
    'agent/inbox'(payload: {
      agentId: string
      inbox: Array<{ id: string; kind: 'wake' | 'inject' | 'steer'; text: string }>
    }): void
    'agent/pre-step'(req: PreStepReq, next: () => PreStepReq): PreStepReq
    'agent/post-step'(req: PostStepReq, next: () => PostStepReq): PostStepReq
  }
}
