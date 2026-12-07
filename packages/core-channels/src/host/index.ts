import type { Context } from 'cordis'
import type { ChatService } from '@biu/core-chat/host'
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
  const chat = ctx.chat as ChatService
  registerChannelRoutes(ctx, (sessionId) => chat.resolveLlm(sessionId))
}
