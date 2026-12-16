import type { Context } from 'cordis'
import type { LlmConfig } from '@biu/host-llm'
import { getChatPort, type ChatServicePort } from '@biu/host-runtime/ports'
import { registerChannelRoutes } from './channels.ts'

export {
  ChannelService,
  MAX_CHANNEL_HANDOFF_HOPS,
  MAX_CHANNEL_UPLOAD_BYTES,
  buildReadonlySessionContextSummary,
  formatIncomingWebhookText,
  normalizeAgentContextMode,
  redactChannelRunEvents,
  registerChannelRoutes,
  resolveMentionedAgents,
  sniffChannelVisionMime,
  type ChannelLlmResolver,
} from './channels.ts'
export { channelsCollection } from './channels-collection.ts'

export const name = 'channels'
export const inject = ['chat', 'sessions', 'tools', 'llm']

export function apply(ctx: Context) {
  const chat = getChatPort(ctx) ?? (ctx as unknown as { chat?: ChatServicePort }).chat
  registerChannelRoutes(ctx, (sessionId) => {
    const port = chat ?? getChatPort(ctx)
    if (!port?.resolveLlm) {
      throw new Error('chat service unavailable')
    }
    return port.resolveLlm<LlmConfig>(sessionId)
  })
}
