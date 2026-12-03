import type { AgentsService } from './index.ts'
import type { SystemPromptService } from './system-prompt.ts'
import type { SubagentsService } from './subagents.ts'

declare module 'cordis' {
  interface Context {
    agents: AgentsService
    systemPrompt: SystemPromptService
    subagents: SubagentsService
  }
}
